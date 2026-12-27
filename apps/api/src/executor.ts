import type { CanonicalEmbeddingRequest, CanonicalEmbeddingResponse, CanonicalEvent, CanonicalRequest, CanonicalResponse } from './canonical.js';
import { missingCapabilities } from './capabilities.js';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { AppError, upstreamError } from './errors.js';
import {
  canUseProvider,
  coolDownProviderKey,
  listUsableProviderKeys,
  markProviderKeyUsed,
  recordProviderFailure,
  recordProviderKeyFailure,
  recordProviderKeySuccess,
  recordProviderSuccess,
  type Candidate,
} from './routing.js';
import { decryptProviderKey } from './secrets.js';
import type { AppSettings } from './settings.js';
import { getAdapter } from './upstream/adapters.js';
import { UpstreamHttpError, type ChatHandle } from './upstream/types.js';

export class RequestCancelledError extends Error {
  constructor() {
    super('request cancelled by client');
    this.name = 'RequestCancelledError';
  }
}

export interface AttemptRecord {
  providerId: string | null;
  providerApiKeyId: string | null;
  providerModelId: string | null;
  startedAt: string;
  finishedAt: string;
  outcome: string;
  httpStatus?: number | null;
  errorCode?: string | null;
  retryAfterMs?: number | null;
  backoffMs?: number | null;
  committed: boolean;
  upstreamRequestId?: string | null;
}

export interface ExecuteResult {
  target: Candidate;
  providerKeyId: string;
  kind: 'json' | 'stream';
  response?: CanonicalResponse;
  events?: AsyncGenerator<CanonicalEvent>;
  upstreamRequestId?: string;
}

export interface ExecuteChatOptions {
  db: Db;
  config: Config;
  requestId: string;
  request: CanonicalRequest;
  candidates: Candidate[];
  attempts: AttemptRecord[];
  settings: AppSettings;
  signal: AbortSignal;
}

const MAX_AUTH_COOLDOWN_SECONDS = 600;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal.aborted) return Promise.reject(new RequestCancelledError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new RequestCancelledError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function backoffFor(attempt: number, settings: AppSettings): number {
  const raw = Math.min(settings.retryMaxMs, settings.retryBaseMs * 2 ** Math.max(0, attempt - 1));
  // Small jitter to avoid synchronized retries, still exponential and bounded.
  return Math.max(0, Math.round(raw * (0.8 + Math.random() * 0.2)));
}

function isAbortLike(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError' || error.message === 'This operation was aborted')
  );
}

async function* prependEvent(
  first: CanonicalEvent,
  iterator: AsyncGenerator<CanonicalEvent>,
): AsyncGenerator<CanonicalEvent> {
  let finished = false;
  try {
    yield first;
    while (true) {
      const next = await iterator.next();
      if (next.done) {
        finished = true;
        break;
      }
      yield next.value;
    }
  } finally {
    if (!finished) {
      await iterator.return(undefined as never).catch(() => undefined);
    }
  }
}

function firstStreamEvent(handle: Extract<ChatHandle, { kind: 'stream' }>): AsyncGenerator<CanonicalEvent> {
  return handle.events;
}

export interface ExecuteEmbeddingOptions {
  db: Db;
  config: Config;
  requestId: string;
  request: CanonicalEmbeddingRequest;
  candidates: Candidate[];
  attempts: AttemptRecord[];
  settings: AppSettings;
  signal: AbortSignal;
}

export interface ExecuteEmbeddingResult {
  target: Candidate;
  providerKeyId: string;
  response: CanonicalEmbeddingResponse;
  upstreamRequestId?: string;
}

export async function executeEmbedding(options: ExecuteEmbeddingOptions): Promise<ExecuteEmbeddingResult> {
  const { db, config, attempts, settings, signal } = options;
  const deadline = Date.now() + config.requestTimeoutMs;
  let totalAttempts = 0;
  let lastError: AppError | undefined;

  for (const candidate of options.candidates) {
    if (signal.aborted) throw new RequestCancelledError();
    const adapter = getAdapter(candidate.provider.kind);
    if (!adapter.embed || !adapter.capabilities.embeddings) {
      attempts.push({
        providerId: candidate.provider.id,
        providerApiKeyId: null,
        providerModelId: candidate.model.id,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        outcome: 'skipped_capability',
        errorCode: 'missing:embeddings',
        committed: false,
      });
      lastError = new AppError({
        status: 400,
        code: 'unsupported_feature',
        message: `upstream ${candidate.provider.name} (${candidate.provider.kind}) does not support embeddings`,
        param: 'embeddings',
      });
      continue;
    }
    if (!(await canUseProvider(db, candidate.provider.id))) {
      lastError = upstreamError(`circuit breaker is open for provider ${candidate.provider.name}`, 'provider_unavailable', 503);
      continue;
    }

    let targetAttempts = 0;
    const initialKeyCount = (await listUsableProviderKeys(db, candidate.provider.id)).length;
    const targetAttemptLimit = Math.max(settings.maxAttemptsPerTarget, initialKeyCount);
    while (totalAttempts < settings.maxAttempts && targetAttempts < targetAttemptLimit) {
      if (signal.aborted) throw new RequestCancelledError();
      const usableKeys = await listUsableProviderKeys(db, candidate.provider.id);
      if (!usableKeys.length) {
        const cooling = await db.get<{ next_until: string | null }>(
          'SELECT MIN(cooldown_until) AS next_until FROM provider_api_keys WHERE provider_id = ? AND enabled = 1 AND cooldown_until IS NOT NULL',
          [candidate.provider.id],
        );
        const waitMs = cooling?.next_until ? Date.parse(cooling.next_until) - Date.now() : 0;
        if (waitMs > 0 && waitMs <= settings.maxRetryAfterWaitMs && Date.now() + waitMs < deadline - 50) {
          await sleep(waitMs, signal);
          continue;
        }
        lastError = upstreamError(`no available API key for provider ${candidate.provider.name}`, 'provider_unavailable', 503);
        break;
      }
      const providerKey = usableKeys[0];
      const attemptStartedAt = new Date().toISOString();
      await markProviderKeyUsed(db, providerKey.id);
      totalAttempts += 1;
      targetAttempts += 1;
      const pushAttempt = (partial: Partial<AttemptRecord> & { outcome: string }) => {
        attempts.push({
          providerId: candidate.provider.id,
          providerApiKeyId: providerKey.id,
          providerModelId: candidate.model.id,
          startedAt: attemptStartedAt,
          finishedAt: new Date().toISOString(),
          committed: false,
          ...partial,
        });
      };
      try {
        const apiKey = decryptProviderKey(providerKey.key_ciphertext, config.masterKey, providerKey.id);
        const ctx = {
          provider: candidate.provider,
          model: candidate.model,
          apiKey,
          baseUrl: candidate.provider.base_url || adapter.defaultBaseUrl,
          config,
          signal,
          timeoutMs: candidate.provider.timeout_ms ?? config.requestTimeoutMs,
        };
        const response = await adapter.embed(ctx, options.request);
        await recordProviderKeySuccess(db, providerKey.id);
        await recordProviderSuccess(db, candidate.provider.id);
        pushAttempt({ outcome: 'success' });
        return { target: candidate, providerKeyId: providerKey.id, response };
      } catch (error) {
        if (error instanceof RequestCancelledError || signal.aborted) {
          pushAttempt({ outcome: 'cancelled', errorCode: 'client_closed' });
          throw new RequestCancelledError();
        }
        if (error instanceof UpstreamHttpError) {
          if (error.status === 429) {
            const retryAfter = error.retryAfterSeconds ?? Math.ceil(settings.keyDefaultCooldownMs / 1000);
            await coolDownProviderKey(db, providerKey.id, retryAfter, error.code);
            pushAttempt({ outcome: 'rate_limited', httpStatus: 429, errorCode: error.code, retryAfterMs: retryAfter * 1000 });
            lastError = new AppError({
              status: 429,
              code: 'rate_limit_exceeded',
              message: error.message,
              type: 'rate_limit_error',
              retryAfterSeconds: Math.max(1, retryAfter),
            });
            continue;
          }
          if (error.status === 401 || error.status === 403) {
            await coolDownProviderKey(db, providerKey.id, MAX_AUTH_COOLDOWN_SECONDS, error.code);
            pushAttempt({ outcome: 'auth_error', httpStatus: error.status, errorCode: error.code });
            lastError = upstreamError(error.message, 'upstream_auth_error', 502);
            continue;
          }
          if (error.status === 408 || error.status >= 500) {
            await recordProviderKeyFailure(db, providerKey.id, error.code);
            await recordProviderFailure(db, candidate.provider.id, settings);
            const delay = backoffFor(targetAttempts, settings);
            pushAttempt({ outcome: 'http_error', httpStatus: error.status, errorCode: error.code, backoffMs: delay });
            lastError = upstreamError(error.message, 'upstream_error', 502);
            if (totalAttempts < settings.maxAttempts && targetAttempts < targetAttemptLimit && Date.now() + delay < deadline) {
              await sleep(delay, signal);
            }
            continue;
          }
          pushAttempt({ outcome: 'http_error', httpStatus: error.status, errorCode: error.code });
          throw new AppError({ status: 400, code: 'upstream_rejected_request', message: error.message });
        }
        await recordProviderKeyFailure(db, providerKey.id, isAbortLike(error) ? 'upstream_timeout' : 'network_error');
        await recordProviderFailure(db, candidate.provider.id, settings);
        const delay = backoffFor(targetAttempts, settings);
        pushAttempt({ outcome: isAbortLike(error) ? 'timeout' : 'network_error', errorCode: isAbortLike(error) ? 'upstream_timeout' : 'network_error', backoffMs: delay });
        lastError = upstreamError(isAbortLike(error) ? 'upstream request timed out' : `upstream request failed: ${error instanceof Error ? error.message : String(error)}`, 'upstream_error', isAbortLike(error) ? 504 : 502);
        if (totalAttempts < settings.maxAttempts && targetAttempts < targetAttemptLimit && Date.now() + delay < deadline) {
          await sleep(delay, signal);
        }
      }
    }
  }
  throw lastError ?? upstreamError('no upstream target is available', 'no_available_upstream', 503);
}

export async function executeChat(options: ExecuteChatOptions): Promise<ExecuteResult> {
  const { db, config, request, attempts, settings, signal } = options;
  const deadline = Date.now() + config.requestTimeoutMs;
  let totalAttempts = 0;
  let lastError: AppError | undefined;

  for (const candidate of options.candidates) {
    if (signal.aborted) throw new RequestCancelledError();
    const adapter = getAdapter(candidate.provider.kind);
    const missing = missingCapabilities(request, adapter.capabilities);
    if (missing.length) {
      attempts.push({
        providerId: candidate.provider.id,
        providerApiKeyId: null,
        providerModelId: candidate.model.id,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        outcome: 'skipped_capability',
        errorCode: `missing:${missing.join(',')}`,
        committed: false,
      });
      lastError = new AppError({
        status: 400,
        code: 'unsupported_feature',
        message: `upstream ${candidate.provider.name} (${candidate.provider.kind}) cannot translate: ${missing.join(', ')}`,
        param: missing[0],
      });
      continue;
    }
    if (!(await canUseProvider(db, candidate.provider.id))) {
      attempts.push({
        providerId: candidate.provider.id,
        providerApiKeyId: null,
        providerModelId: candidate.model.id,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        outcome: 'skipped_circuit_open',
        errorCode: 'circuit_open',
        committed: false,
      });
      lastError = upstreamError(`circuit breaker is open for provider ${candidate.provider.name}`, 'provider_unavailable', 503);
      continue;
    }

    let targetAttempts = 0;
    const initialKeyCount = (await listUsableProviderKeys(db, candidate.provider.id)).length;
    const targetAttemptLimit = Math.max(settings.maxAttemptsPerTarget, initialKeyCount);
    while (totalAttempts < settings.maxAttempts && targetAttempts < targetAttemptLimit) {
      if (signal.aborted) throw new RequestCancelledError();

      const usableKeys = await listUsableProviderKeys(db, candidate.provider.id);
      if (usableKeys.length === 0) {
        // All keys may be cooling down. Honour Retry-After only when it fits the budget.
        const cooling = await db.get<{ next_until: string | null }>(
          'SELECT MIN(cooldown_until) AS next_until FROM provider_api_keys WHERE provider_id = ? AND enabled = 1 AND cooldown_until IS NOT NULL',
          [candidate.provider.id],
        );
        const waitMs = cooling?.next_until ? Date.parse(cooling.next_until) - Date.now() : 0;
        if (waitMs > 0 && waitMs <= settings.maxRetryAfterWaitMs && Date.now() + waitMs < deadline - 50) {
          await sleep(waitMs, signal);
          continue;
        }
        attempts.push({
          providerId: candidate.provider.id,
          providerApiKeyId: null,
          providerModelId: candidate.model.id,
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          outcome: 'skipped_no_key',
          errorCode: 'no_available_key',
          committed: false,
        });
        lastError = upstreamError(`no available API key for provider ${candidate.provider.name}`, 'provider_unavailable', 503);
        break;
      }

      const providerKey = usableKeys[0];
      const attemptStartedAt = new Date().toISOString();
      await markProviderKeyUsed(db, providerKey.id);
      totalAttempts += 1;
      targetAttempts += 1;

      const pushAttempt = (partial: Partial<AttemptRecord> & { outcome: string }) => {
        attempts.push({
          providerId: candidate.provider.id,
          providerApiKeyId: providerKey.id,
          providerModelId: candidate.model.id,
          startedAt: attemptStartedAt,
          finishedAt: new Date().toISOString(),
          committed: false,
          ...partial,
        });
      };

      try {
        const apiKey = decryptProviderKey(providerKey.key_ciphertext, config.masterKey, providerKey.id);
        const ctx = {
          provider: candidate.provider,
          model: candidate.model,
          apiKey,
          baseUrl: candidate.provider.base_url || adapter.defaultBaseUrl,
          config,
          signal,
          timeoutMs: candidate.provider.timeout_ms ?? config.requestTimeoutMs,
        };
        const handle = await adapter.chat(ctx, request);

        if (handle.kind === 'json') {
          await recordProviderKeySuccess(db, providerKey.id);
          await recordProviderSuccess(db, candidate.provider.id);
          pushAttempt({ outcome: 'success', upstreamRequestId: handle.upstreamRequestId ?? null });
          return {
            target: candidate,
            providerKeyId: providerKey.id,
            kind: 'json',
            response: handle.response,
            upstreamRequestId: handle.upstreamRequestId,
          };
        }

        const iterator = firstStreamEvent(handle);
        const first = await iterator.next();
        if (first.done) {
          throw new UpstreamHttpError({ status: 503, code: 'empty_stream', message: 'upstream returned an empty stream' });
        }
        if (first.value.type === 'error') {
          await iterator.return(undefined as never).catch(() => undefined);
          throw new UpstreamHttpError({
            status: first.value.code.includes('rate') ? 429 : 503,
            code: first.value.code,
            message: first.value.message,
            retryAfterSeconds: first.value.retryAfterSeconds,
          });
        }
        await recordProviderKeySuccess(db, providerKey.id);
        await recordProviderSuccess(db, candidate.provider.id);
        pushAttempt({ outcome: 'success', upstreamRequestId: handle.upstreamRequestId ?? null, committed: false });
        return {
          target: candidate,
          providerKeyId: providerKey.id,
          kind: 'stream',
          events: prependEvent(first.value, iterator),
          upstreamRequestId: handle.upstreamRequestId,
        };
      } catch (error) {
        if (error instanceof RequestCancelledError || signal.aborted) {
          pushAttempt({ outcome: 'cancelled', errorCode: 'client_closed' });
          throw new RequestCancelledError();
        }

        if (error instanceof UpstreamHttpError) {
          const status = error.status;
          if (status === 429) {
            const retryAfter = error.retryAfterSeconds ?? Math.ceil(settings.keyDefaultCooldownMs / 1000);
            await coolDownProviderKey(db, providerKey.id, retryAfter, error.code);
            pushAttempt({
              outcome: 'rate_limited',
              httpStatus: 429,
              errorCode: error.code,
              retryAfterMs: retryAfter * 1000,
              upstreamRequestId: error.upstreamRequestId ?? null,
            });
            lastError = new AppError({
              status: 429,
              code: 'rate_limit_exceeded',
              message: error.message,
              type: 'rate_limit_error',
              retryAfterSeconds: Math.max(1, retryAfter),
            });
            continue;
          }
          if (status === 401 || status === 403) {
            await coolDownProviderKey(db, providerKey.id, MAX_AUTH_COOLDOWN_SECONDS, error.code);
            pushAttempt({
              outcome: 'auth_error',
              httpStatus: status,
              errorCode: error.code,
              upstreamRequestId: error.upstreamRequestId ?? null,
            });
            lastError = upstreamError(error.message, 'upstream_auth_error', 502);
            continue;
          }
          if (status === 408 || status >= 500) {
            await recordProviderKeyFailure(db, providerKey.id, error.code);
            await recordProviderFailure(db, candidate.provider.id, settings);
            const delay = backoffFor(targetAttempts, settings);
            pushAttempt({
              outcome: 'http_error',
              httpStatus: status,
              errorCode: error.code,
              backoffMs: delay,
              upstreamRequestId: error.upstreamRequestId ?? null,
            });
            lastError = upstreamError(error.message, 'upstream_error', 502);
            if (totalAttempts < settings.maxAttempts && targetAttempts < targetAttemptLimit && Date.now() + delay < deadline) {
              await sleep(delay, signal);
            }
            continue;
          }
          // Non-retryable request error from upstream.
          await recordProviderKeyFailure(db, providerKey.id, error.code);
          pushAttempt({
            outcome: 'http_error',
            httpStatus: status,
            errorCode: error.code,
            upstreamRequestId: error.upstreamRequestId ?? null,
          });
          throw new AppError({
            status: 400,
            code: 'upstream_rejected_request',
            message: error.message,
            param: null,
          });
        }

        // Network error or timeout.
        if (isAbortLike(error)) {
          await recordProviderKeyFailure(db, providerKey.id, 'upstream_timeout');
          await recordProviderFailure(db, candidate.provider.id, settings);
          const delay = backoffFor(targetAttempts, settings);
          pushAttempt({ outcome: 'timeout', errorCode: 'upstream_timeout', backoffMs: delay });
          lastError = upstreamError('upstream request timed out', 'upstream_timeout', 504);
          if (totalAttempts < settings.maxAttempts && targetAttempts < targetAttemptLimit && Date.now() + delay < deadline) {
            await sleep(delay, signal);
          }
          continue;
        }

        await recordProviderKeyFailure(db, providerKey.id, 'network_error');
        await recordProviderFailure(db, candidate.provider.id, settings);
        const delay = backoffFor(targetAttempts, settings);
        pushAttempt({
          outcome: 'network_error',
          errorCode: 'network_error',
          backoffMs: delay,
        });
        lastError = upstreamError(`upstream request failed: ${error instanceof Error ? error.message : String(error)}`, 'upstream_unreachable', 502);
        if (totalAttempts < settings.maxAttempts && targetAttempts < targetAttemptLimit && Date.now() + delay < deadline) {
          await sleep(delay, signal);
        }
      }
    }
  }

  throw lastError ?? upstreamError('no upstream target is available', 'no_available_upstream', 503);
}
