import type { ApiKeyRow } from './auth.js';
import { assertModelAllowed } from './auth.js';
import {
  cacheKey,
  cachePolicyFor,
  eventsToResponse,
  getCachedPayload,
  putCachedPayload,
  responseToEvents,
  type CachedPayload,
} from './cache.js';
import type {
  CanonicalEmbeddingRequest,
  CanonicalEvent,
  CanonicalRequest,
  CanonicalResponse,
  CanonicalUsage,
} from './canonical.js';
import { enrichToolNames, stableStringify } from './canonical.js';
import { missingCapabilities } from './capabilities.js';
import type { Config } from './config.js';
import { sha256 } from './crypto.js';
import type { Db } from './db.js';
import { AppError, badRequest, upstreamError } from './errors.js';
import {
  executeChat,
  executeEmbedding,
  RequestCancelledError,
  type AttemptRecord,
} from './executor.js';
import {
  consumeRpmOnly,
  computeInputTokenBound,
  reserveCompletion,
  settleReservation,
  type ReservationResult,
} from './quota.js';
import { loadCandidates, orderCandidates, ROUTING_STRATEGIES, type AliasRow, type Candidate, type RoutingStrategy } from './routing.js';
import type { AppSettings } from './settings.js';
import { getSettings } from './settings.js';
import {
  insertRequestAttempts,
  insertRequestStart,
  updateRequestFinish,
  type ActiveRegistry,
} from './telemetry.js';
import { estimateRequestInputTokens, getAdapter } from './upstream/adapters.js';
import type { IngressProtocol, ParsedChatRequest } from './protocol/ingress.js';
import {
  parseAnthropicBody,
  parseEmbeddingsBody,
  parseOpenAIChatBody,
  parseResponsesBody,
} from './protocol/ingress.js';
import { createStreamEncoder, formatResponse } from './protocol/egress.js';

export interface GenerationIO {
  signal: AbortSignal;
  writeHead: () => void;
  write: (chunk: string) => void;
  end: () => void;
}

export interface HandleGenerationInput {
  protocol: Exclude<IngressProtocol, 'openai_embeddings'>;
  rawBody: unknown;
  requestId: string;
  apiKey: ApiKeyRow | null;
  userId: string | null;
  signal: AbortSignal;
  io?: GenerationIO;
  bypassQuota?: boolean;
}

export type GenerationOutput = { kind: 'json'; body: unknown } | { kind: 'stream' };

export interface HandleEmbeddingsInput {
  rawBody: unknown;
  requestId: string;
  apiKey: ApiKeyRow | null;
  userId: string | null;
  signal: AbortSignal;
  bypassQuota?: boolean;
}

function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.length > 300 ? `${raw.slice(0, 300)}…` : raw;
}

function costForModel(
  candidate: Candidate,
  usage: { inputTokens: number; outputTokens: number; cachedTokens?: number },
): number | null {
  const inputPrice = candidate.model.input_price_microusd_per_mtok;
  const outputPrice = candidate.model.output_price_microusd_per_mtok;
  if (inputPrice === null || inputPrice === undefined || outputPrice === null || outputPrice === undefined) return null;
  if (!Number.isFinite(inputPrice) || !Number.isFinite(outputPrice)) return null;
  const cached = Math.min(usage.cachedTokens ?? 0, usage.inputTokens);
  const cachedPrice = candidate.model.cached_input_price_microusd_per_mtok ?? inputPrice;
  const numerator =
    (usage.inputTokens - cached) * inputPrice +
    cached * cachedPrice +
    usage.outputTokens * outputPrice;
  return Math.max(0, Math.ceil(numerator / 1_000_000));
}

function usageTokens(usage: CanonicalUsage): { prompt: number; completion: number; cached: number; total: number } {
  const prompt = Math.max(0, Math.floor(usage.inputTokens));
  const completion = Math.max(0, Math.floor(usage.outputTokens));
  return { prompt, completion, cached: Math.max(0, Math.floor(usage.cachedTokens ?? 0)), total: prompt + completion };
}

function resolvedModelName(candidate: Candidate): string {
  return `${candidate.provider.name}/${candidate.model.remote_id}`;
}

function parseForProtocol(protocol: HandleGenerationInput['protocol'], rawBody: unknown): ParsedChatRequest {
  switch (protocol) {
    case 'openai_chat':
      return parseOpenAIChatBody(rawBody);
    case 'openai_responses':
      return parseResponsesBody(rawBody);
    case 'anthropic_messages':
      return parseAnthropicBody(rawBody);
  }
}

function orderCandidatesForStrategy(
  alias: AliasRow,
  candidates: Candidate[],
  inputTokens: number,
  outputTokens: number,
  state: { rrCursor: number; swrrWeights?: Record<string, number> },
  latencyByTargetId?: Record<string, number | null>,
): ReturnType<typeof orderCandidates> {
  const strategy: RoutingStrategy = ROUTING_STRATEGIES.includes(alias.strategy) ? alias.strategy : 'priority';
  return orderCandidates(candidates, strategy, {
    cursor: state.rrCursor,
    swrrWeights: state.swrrWeights,
    latencyByTargetId,
    inputTokens,
    outputTokens,
  });
}

export class Gateway {
  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly active: ActiveRegistry,
  ) {}

  private async getAlias(name: string): Promise<AliasRow | undefined> {
    return this.db.get<AliasRow>('SELECT * FROM model_aliases WHERE name = ? AND enabled = 1', [name]);
  }

  private async orderForRequest(
    alias: AliasRow,
    candidates: Candidate[],
    inputTokens: number,
    outputTokens: number,
  ): Promise<Candidate[]> {
    const stateRow = await this.db.get<{ rr_cursor: number; swrr_weights: string | null }>(
      'SELECT rr_cursor, swrr_weights FROM routing_state WHERE alias_id = ?',
      [alias.id],
    );
    let swrrWeights: Record<string, number> | undefined;
    if (stateRow?.swrr_weights) {
      try {
        swrrWeights = JSON.parse(stateRow.swrr_weights);
      } catch {
        swrrWeights = undefined;
      }
    }
    const state = { rrCursor: Number(stateRow?.rr_cursor ?? 0), swrrWeights };
    let latency: Record<string, number | null> | undefined;
    if (alias.strategy === 'lowest_latency') {
      latency = {};
      const since = new Date(Date.now() - 15 * 60 * 1000).toISOString();
      for (const candidate of candidates) {
        const row = await this.db.get<{ avg_latency: number | null; samples: number }>(
          `SELECT AVG(latency_ms) AS avg_latency, COUNT(*) AS samples FROM requests
           WHERE provider_model_id = ? AND started_at >= ? AND status = 'success' AND latency_ms IS NOT NULL`,
          [candidate.model.id, since],
        );
        latency[candidate.targetId] =
          Number(row?.samples ?? 0) > 0 && row?.avg_latency !== null && row?.avg_latency !== undefined
            ? Number(row.avg_latency)
            : null;
      }
    }
    const ordered = orderCandidatesForStrategy(alias, candidates, inputTokens, outputTokens, state, latency);
    if (alias.strategy === 'round_robin' || alias.strategy === 'weighted') {
      const now = new Date().toISOString();
      const nextWeights = ordered.nextState.swrrWeights ? JSON.stringify(ordered.nextState.swrrWeights) : null;
      const existing = await this.db.get('SELECT alias_id FROM routing_state WHERE alias_id = ?', [alias.id]);
      if (existing) {
        await this.db.run('UPDATE routing_state SET rr_cursor = ?, swrr_weights = ?, updated_at = ? WHERE alias_id = ?', [
          ordered.nextState.rrCursor,
          nextWeights,
          now,
          alias.id,
        ]);
      } else {
        await this.db.run('INSERT INTO routing_state (alias_id, rr_cursor, swrr_weights, updated_at) VALUES (?, ?, ?, ?)', [
          alias.id,
          ordered.nextState.rrCursor,
          nextWeights,
          now,
        ]);
      }
    }
    return ordered.order;
  }

  private async logFailure(options: {
    requestId: string;
    startedMs: number;
    attempts: AttemptAttempts;
    error: unknown;
    status?: string;
    httpStatus?: number;
    errorCode?: string;
    committed?: boolean;
  }): Promise<void> {
    const appError = options.error instanceof AppError ? options.error : undefined;
    const status = options.status ?? (options.error instanceof RequestCancelledError ? 'cancelled' : 'error');
    const httpStatus =
      options.httpStatus ?? (options.error instanceof RequestCancelledError ? 499 : appError?.status ?? 500);
    const code = options.errorCode ?? (options.error instanceof RequestCancelledError ? 'client_closed' : appError?.code ?? 'internal_error');
    const message = errorMessage(options.error);
    const nowIso = new Date().toISOString();
    await insertRequestAttempts(this.db, options.requestId, options.attempts.list);
    await updateRequestFinish(this.db, options.requestId, {
      completedAt: nowIso,
      status,
      httpStatus,
      errorCode: code,
      errorMessage: message,
      latencyMs: Date.now() - options.startedMs,
      committed: options.committed ?? false,
      fallbackCount: Math.max(0, options.attempts.list.length - 1),
      attemptCount: options.attempts.list.length,
    });
  }

  async handleGeneration(input: HandleGenerationInput): Promise<GenerationOutput> {
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    const parsed = parseForProtocol(input.protocol, input.rawBody);
    const request = parsed.request;
    const protocol = input.protocol;
    const attempts: AttemptAttempts = { list: [] };

    await insertRequestStart(this.db, {
      id: input.requestId,
      startedAt,
      userId: input.userId,
      apiKeyId: input.apiKey?.id ?? null,
      ingress: protocol,
      requestedModel: request.model,
      aliasId: null,
      stream: request.stream,
    });
    this.active.add({
      requestId: input.requestId,
      startedAt,
      userId: input.userId,
      apiKeyId: input.apiKey?.id ?? null,
      keyPrefix: input.apiKey?.prefix ?? null,
      model: request.model,
      provider: null,
      providerModel: null,
      stream: request.stream,
      status: 'routing',
    });

    let reservation: ReservationResult | undefined;
    let failureLogged = false;
    const logFail = async (options: Parameters<Gateway['logFailure']>[0]) => {
      failureLogged = true;
      await this.logFailure(options);
    };
    try {
      const alias = await this.getAlias(request.model);
      if (!alias) {
        throw new AppError({
          status: 404,
          code: 'model_not_found',
          message: `model "${request.model}" was not found`,
          type: 'not_found_error',
        });
      }
      await this.db.run('UPDATE requests SET alias_id = ? WHERE id = ?', [alias.id, input.requestId]);
      if (input.apiKey) assertModelAllowed(input.apiKey, request.model);

      const settings: AppSettings = await getSettings(this.db);
      const allCandidates = await loadCandidates(this.db, alias.id);
      if (!allCandidates.length) {
        throw upstreamError(`model "${request.model}" has no enabled upstream targets`, 'no_available_upstream', 503);
      }
      const capable: Candidate[] = [];
      const missingByProvider: string[] = [];
      for (const candidate of allCandidates) {
        const adapter = getAdapter(candidate.provider.kind);
        const missing = missingCapabilities(request, adapter.capabilities);
        if (missing.length) missingByProvider.push(`${candidate.provider.name}: ${missing.join(', ')}`);
        else capable.push(candidate);
      }
      if (!capable.length) {
        const features = [...new Set(missingByProvider.map((item) => item.split(': ').slice(1).join(': ')))];
        throw new AppError({
          status: 400,
          code: 'unsupported_feature',
          message: `no upstream target can translate this request without dropping features (${missingByProvider.join('; ')})`,
          param: features[0]?.split(', ')[0] ?? null,
          details: { missing: missingByProvider },
        });
      }

      const policy = cachePolicyFor(alias, settings);
      const meta = { id: input.requestId, model: alias.name };

      // Exact-match cache lookup happens before quota reservation: cache hits bypass token/cost quota.
      if (input.apiKey && !input.bypassQuota && policy.enabled) {
        const keyHash = cacheKey(request);
        const cached = await getCachedPayload(this.db, this.config.masterKey, input.apiKey.id, keyHash);
        if (cached?.response) {
          await consumeRpmOnly(this.db, input.apiKey.id);
          const cachedResponse: CanonicalResponse = { ...cached.response, model: alias.name };
          const usage = cachedResponse.usage;
          const counts = usageTokens(usage);
          if (request.stream) {
            if (!input.io) throw new Error('streaming requires a stream IO adapter');
            const encoder = createStreamEncoder(protocol, meta, { includeUsage: parsed.includeUsage });
            input.io.writeHead();
            input.io.write(encoder.start());
            let firstContent = true;
            let ttftMs: number | null = null;
            for (const event of cached.events ?? responseToEvents(cachedResponse)) {
              input.io.write(encoder.encode(event));
              if (firstContent && (event.type === 'text_delta' || event.type === 'tool_call_start')) {
                ttftMs = Date.now() - startedMs;
                firstContent = false;
              }
            }
            input.io.write(encoder.end());
            input.io.end();
            await updateRequestFinish(this.db, input.requestId, {
              completedAt: new Date().toISOString(),
              resolvedModel: alias.name,
              status: 'success',
              httpStatus: 200,
              finishReason: cachedResponse.finishReason,
              promptTokens: counts.prompt,
              completionTokens: counts.completion,
              cachedTokens: counts.cached,
              totalTokens: counts.total,
              costMicrousd: 0,
              priceKnown: true,
              latencyMs: Date.now() - startedMs,
              ttftMs,
              cacheHit: true,
              committed: true,
              usageSource: 'cache',
              attemptCount: 0,
            });
            return { kind: 'stream' };
          }
          await updateRequestFinish(this.db, input.requestId, {
            completedAt: new Date().toISOString(),
            resolvedModel: alias.name,
            status: 'success',
            httpStatus: 200,
            finishReason: cachedResponse.finishReason,
            promptTokens: counts.prompt,
            completionTokens: counts.completion,
            cachedTokens: counts.cached,
            totalTokens: counts.total,
            costMicrousd: 0,
            priceKnown: true,
            latencyMs: Date.now() - startedMs,
            ttftMs: null,
            cacheHit: true,
            committed: true,
            usageSource: 'cache',
            attemptCount: 0,
          });
          return { kind: 'json', body: formatResponse(protocol, cachedResponse, meta) };
        }
      }

      const inputTokensForRouting = estimateRequestInputTokens(request);
      const outputTokensForRouting = request.maxTokens ?? settings.defaultMaxOutputTokens;
      const ordered = await this.orderForRequest(alias, capable, inputTokensForRouting, outputTokensForRouting);

      let maxOutputCap: number | undefined;
      for (const candidate of capable) {
        if (candidate.model.max_output_tokens !== null && candidate.model.max_output_tokens !== undefined) {
          maxOutputCap = maxOutputCap === undefined ? candidate.model.max_output_tokens : Math.min(maxOutputCap, candidate.model.max_output_tokens);
        }
      }
      const allInputPrices = capable.every((c) => c.model.input_price_microusd_per_mtok !== null && c.model.input_price_microusd_per_mtok !== undefined);
      const allOutputPrices = capable.every((c) => c.model.output_price_microusd_per_mtok !== null && c.model.output_price_microusd_per_mtok !== undefined);
      const worstInputPrice = allInputPrices
        ? Math.max(...capable.map((c) => c.model.input_price_microusd_per_mtok as number))
        : null;
      const worstOutputPrice = allOutputPrices
        ? Math.max(...capable.map((c) => c.model.output_price_microusd_per_mtok as number))
        : null;

      const desiredMax = Math.max(1, Math.min(settings.defaultMaxOutputTokens, maxOutputCap ?? Infinity));
      if (request.maxTokens !== undefined && request.maxTokens > (maxOutputCap ?? Infinity)) {
        throw badRequest(`max_tokens (${request.maxTokens}) exceeds the model limit (${maxOutputCap})`, 'invalid_request', 'max_tokens');
      }

      let effectiveMaxTokens = request.maxTokens ?? desiredMax;
      if (input.apiKey && !input.bypassQuota) {
        reservation = await reserveCompletion(this.db, {
          apiKeyId: input.apiKey.id,
          requestId: input.requestId,
          inputBoundTokens: computeInputTokenBound(request),
          requestedMaxTokens: request.maxTokens,
          maxOutputCap,
          defaultMaxOutputTokens: settings.defaultMaxOutputTokens,
          worstInputPriceMicrousdPerMtok: worstInputPrice,
          worstOutputPriceMicrousdPerMtok: worstOutputPrice,
          reservationTtlMs: this.config.requestTimeoutMs + 60000,
        });
        effectiveMaxTokens = reservation.effectiveMaxTokens;
      }

      const effectiveRequest: CanonicalRequest = { ...request, maxTokens: effectiveMaxTokens };
      const budgetConstrained = request.maxTokens === undefined && effectiveMaxTokens < desiredMax;
      const cacheStoreAllowed = Boolean(input.apiKey) && !input.bypassQuota && policy.enabled && !budgetConstrained;

      let result;
      try {
        result = await executeChat({
          db: this.db,
          config: this.config,
          requestId: input.requestId,
          request: enrichToolNames(effectiveRequest),
          candidates: ordered,
          attempts: attempts.list,
          settings,
          signal: input.signal,
        });
      } catch (error) {
        if (reservation) await settleReservation(this.db, reservation.reservationId, 0, 0);
        await logFail({
          requestId: input.requestId,
          startedMs,
          attempts,
          error,
          httpStatus: error instanceof AppError ? error.status : undefined,
        });
        throw error;
      }

      this.active.update(input.requestId, {
        provider: result.target.provider.name,
        providerModel: result.target.model.remote_id,
        status: result.kind === 'stream' ? 'streaming' : 'upstream_responding',
      });

      if (result.kind === 'json') {
        const response: CanonicalResponse = { ...result.response!, model: alias.name };
        const usage = response.usage;
        const counts = usageTokens(usage);
        const cost = costForModel(result.target, usage);
        if (reservation) {
          if (usage.estimated) {
            await settleReservation(this.db, reservation.reservationId, reservation.reservedTokens, reservation.reservedCostMicrousd);
          } else {
            await settleReservation(this.db, reservation.reservationId, counts.total, cost ?? 0);
          }
        }
        if (attempts.list.length) attempts.list[attempts.list.length - 1].committed = true;
        await insertRequestAttempts(this.db, input.requestId, attempts.list);
        await updateRequestFinish(this.db, input.requestId, {
          completedAt: new Date().toISOString(),
          resolvedModel: resolvedModelName(result.target),
          providerId: result.target.provider.id,
          providerModelId: result.target.model.id,
          status: 'success',
          httpStatus: 200,
          finishReason: response.finishReason,
          promptTokens: counts.prompt,
          completionTokens: counts.completion,
          cachedTokens: counts.cached,
          totalTokens: counts.total,
          costMicrousd: cost,
          priceKnown: cost !== null,
          latencyMs: Date.now() - startedMs,
          ttftMs: null,
          cacheHit: false,
          committed: true,
          fallbackCount: Math.max(0, attempts.list.length - 1),
          usageSource: usage.estimated ? 'estimated' : 'upstream',
          attemptCount: attempts.list.length,
        });
        if (cacheStoreAllowed) {
          await putCachedPayload(this.db, this.config.masterKey, {
            apiKeyId: input.apiKey!.id,
            aliasId: alias.id,
            keyHash: cacheKey(request),
            ttlSeconds: policy.ttlSeconds,
            payload: { response },
          });
        }
        return { kind: 'json', body: formatResponse(protocol, response, meta) };
      }

      // Streaming response
      if (!input.io) throw new Error('streaming requires a stream IO adapter');
      const io = input.io;
      const encoder = createStreamEncoder(protocol, meta, { includeUsage: parsed.includeUsage });
      const iterator = result.events!;
      let first: IteratorResult<CanonicalEvent>;
      try {
        first = await iterator.next();
      } catch (error) {
        if (reservation) await settleReservation(this.db, reservation.reservationId, 0, 0);
        await logFail({ requestId: input.requestId, startedMs, attempts, error });
        throw error;
      }
      const firstEvent = first.done ? undefined : first.value;
      if (!firstEvent || firstEvent.type === 'error') {
        await iterator.return(undefined as never).catch(() => undefined);
        const error = upstreamError(
          firstEvent ? `${firstEvent.code}: ${firstEvent.message}` : 'upstream returned an empty stream',
          firstEvent ? firstEvent.code : 'empty_stream',
          502,
        );
        if (reservation) await settleReservation(this.db, reservation.reservationId, 0, 0);
        await logFail({ requestId: input.requestId, startedMs, attempts, error });
        throw error;
      }

      const collected: CanonicalEvent[] = [];
      let usage: CanonicalUsage | undefined;
      let ttftMs: number | null = null;
      let streamError: string | undefined;
      let clientClosed = false;
      let committed = false;

      try {
        io.writeHead();
        committed = true;
        io.write(encoder.start());
        let next: IteratorResult<CanonicalEvent> = first;
        while (!next.done) {
          if (io.signal.aborted) {
            clientClosed = true;
            break;
          }
          const event = next.value;
          collected.push(event);
          if (event.type === 'usage') usage = event.usage;
          if (event.type === 'error') {
            streamError = `${event.code}: ${event.message}`;
            io.write(encoder.encode(event));
            break;
          }
          io.write(encoder.encode(event));
          if (ttftMs === null && (event.type === 'text_delta' || event.type === 'tool_call_start')) {
            ttftMs = Date.now() - startedMs;
          }
          next = await iterator.next();
        }
        if (!clientClosed && !streamError) io.write(encoder.end());
        if (!clientClosed) io.end();
      } catch (error) {
        if (io.signal.aborted) {
          clientClosed = true;
        } else {
          streamError = errorMessage(error);
          try {
            io.write(
              encoder.encode({
                type: 'error',
                code: 'upstream_stream_error',
                message: 'upstream stream was interrupted',
              }),
            );
            io.write(encoder.end());
            io.end();
          } catch {
            // socket already gone
          }
        }
      } finally {
        if (clientClosed) {
          await iterator.return(undefined as never).catch(() => undefined);
        }
      }

      if (attempts.list.length) attempts.list[attempts.list.length - 1].committed = committed;

      if (clientClosed) {
        // If usage was already received we charge actual usage; otherwise charge the reservation
        // to prevent a cancelled stream from bypassing quota.
        if (reservation) {
          if (usage && !usage.estimated) {
            const counts = usageTokens(usage);
            const cost = costForModel(result.target, usage);
            await settleReservation(this.db, reservation.reservationId, counts.total, cost ?? 0);
          } else {
            await settleReservation(this.db, reservation.reservationId, reservation.reservedTokens, reservation.reservedCostMicrousd);
          }
        }
        await insertRequestAttempts(this.db, input.requestId, attempts.list);
        await updateRequestFinish(this.db, input.requestId, {
          completedAt: new Date().toISOString(),
          resolvedModel: resolvedModelName(result.target),
          providerId: result.target.provider.id,
          providerModelId: result.target.model.id,
          status: 'cancelled',
          httpStatus: 499,
          errorCode: 'client_closed',
          errorMessage: 'client disconnected before the stream completed',
          latencyMs: Date.now() - startedMs,
          ttftMs,
          committed: true,
          usageSource: 'reserved',
          attemptCount: attempts.list.length,
        });
        return { kind: 'stream' };
      }

      const aggregate = eventsToResponse(collected, { id: input.requestId, model: alias.name });
      if (streamError) {
        if (reservation) await settleReservation(this.db, reservation.reservationId, reservation.reservedTokens, reservation.reservedCostMicrousd);
        await insertRequestAttempts(this.db, input.requestId, attempts.list);
        await updateRequestFinish(this.db, input.requestId, {
          completedAt: new Date().toISOString(),
          resolvedModel: resolvedModelName(result.target),
          providerId: result.target.provider.id,
          providerModelId: result.target.model.id,
          status: 'stream_interrupted',
          httpStatus: 200,
          errorCode: 'upstream_stream_error',
          errorMessage: streamError,
          latencyMs: Date.now() - startedMs,
          ttftMs,
          committed: true,
          usageSource: 'reserved',
          attemptCount: attempts.list.length,
        });
        return { kind: 'stream' };
      }

      const finalUsage: CanonicalUsage = usage ?? aggregate.usage;
      const counts = usageTokens(finalUsage);
      const cost = costForModel(result.target, finalUsage);
      if (reservation) {
        if (finalUsage.estimated || !usage) {
          await settleReservation(this.db, reservation.reservationId, reservation.reservedTokens, reservation.reservedCostMicrousd);
        } else {
          await settleReservation(this.db, reservation.reservationId, counts.total, cost ?? 0);
        }
      }
      await insertRequestAttempts(this.db, input.requestId, attempts.list);
      await updateRequestFinish(this.db, input.requestId, {
        completedAt: new Date().toISOString(),
        resolvedModel: resolvedModelName(result.target),
        providerId: result.target.provider.id,
        providerModelId: result.target.model.id,
        status: 'success',
        httpStatus: 200,
        finishReason: aggregate.finishReason,
        promptTokens: counts.prompt,
        completionTokens: counts.completion,
        cachedTokens: counts.cached,
        totalTokens: counts.total,
        costMicrousd: cost,
        priceKnown: cost !== null,
        latencyMs: Date.now() - startedMs,
        ttftMs,
        committed: true,
        fallbackCount: Math.max(0, attempts.list.length - 1),
        usageSource: finalUsage.estimated || !usage ? 'estimated' : 'upstream',
        attemptCount: attempts.list.length,
      });
      if (cacheStoreAllowed) {
        await putCachedPayload(this.db, this.config.masterKey, {
          apiKeyId: input.apiKey!.id,
          aliasId: alias.id,
          keyHash: cacheKey(request),
          ttlSeconds: policy.ttlSeconds,
          payload: { response: aggregate, events: collected },
        });
      }
      return { kind: 'stream' };
    } catch (error) {
      if (!failureLogged) {
        if (reservation) await settleReservation(this.db, reservation.reservationId, 0, 0);
        await logFail({
          requestId: input.requestId,
          startedMs,
          attempts,
          error,
          httpStatus: error instanceof AppError ? error.status : undefined,
        });
      }
      throw error;
    } finally {
      this.active.remove(input.requestId);
    }
  }

  async handleEmbeddings(input: HandleEmbeddingsInput): Promise<GenerationOutput> {
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    const request = parseEmbeddingsBody(input.rawBody);
    const attempts: AttemptAttempts = { list: [] };
    let reservation: ReservationResult | undefined;
    let failureLogged = false;
    const logFail = async (options: Parameters<Gateway['logFailure']>[0]) => {
      failureLogged = true;
      await this.logFailure(options);
    };

    await insertRequestStart(this.db, {
      id: input.requestId,
      startedAt,
      userId: input.userId,
      apiKeyId: input.apiKey?.id ?? null,
      ingress: 'openai_embeddings',
      requestedModel: request.model,
      aliasId: null,
      stream: false,
    });
    this.active.add({
      requestId: input.requestId,
      startedAt,
      userId: input.userId,
      apiKeyId: input.apiKey?.id ?? null,
      keyPrefix: input.apiKey?.prefix ?? null,
      model: request.model,
      provider: null,
      providerModel: null,
      stream: false,
      status: 'routing',
    });

    try {
      const alias = await this.getAlias(request.model);
      if (!alias) {
        throw new AppError({ status: 404, code: 'model_not_found', message: `model "${request.model}" was not found`, type: 'not_found_error' });
      }
      await this.db.run('UPDATE requests SET alias_id = ? WHERE id = ?', [alias.id, input.requestId]);
      if (input.apiKey) assertModelAllowed(input.apiKey, request.model);

      const settings = await getSettings(this.db);
      const allCandidates = await loadCandidates(this.db, alias.id);
      const capable = allCandidates.filter((candidate) => {
        const adapter = getAdapter(candidate.provider.kind);
        return Boolean(adapter.embed) && adapter.capabilities.embeddings;
      });
      if (!capable.length) {
        throw new AppError({
          status: 400,
          code: 'unsupported_feature',
          message: 'no upstream target supports embeddings for this model',
          param: 'embeddings',
        });
      }

      const policy = cachePolicyFor(alias, settings);
      const embeddingCacheKey = sha256(`embeddings:${stableStringify({ model: alias.name, inputs: request.inputs, dimensions: request.dimensions ?? null })}`);
      const formatEmbedding = (embedding: { embeddings: number[][]; usage: { promptTokens: number; totalTokens: number } }) => ({
        object: 'list',
        data: embedding.embeddings.map((values, index) => ({ object: 'embedding', index, embedding: values })),
        model: alias.name,
        usage: { prompt_tokens: embedding.usage.promptTokens, total_tokens: embedding.usage.totalTokens },
      });

      if (input.apiKey && !input.bypassQuota && policy.enabled) {
        const cached = await getCachedPayload(this.db, this.config.masterKey, input.apiKey.id, embeddingCacheKey);
        if (cached?.embedding) {
          await consumeRpmOnly(this.db, input.apiKey.id);
          await updateRequestFinish(this.db, input.requestId, {
            completedAt: new Date().toISOString(),
            resolvedModel: alias.name,
            status: 'success',
            httpStatus: 200,
            finishReason: 'stop',
            promptTokens: cached.embedding.usage.promptTokens,
            completionTokens: 0,
            totalTokens: cached.embedding.usage.totalTokens,
            costMicrousd: 0,
            priceKnown: true,
            latencyMs: Date.now() - startedMs,
            cacheHit: true,
            committed: true,
            usageSource: 'cache',
            attemptCount: 0,
          });
          return { kind: 'json', body: formatEmbedding(cached.embedding) };
        }
      }

      const inputBound = Math.max(1, Buffer.byteLength(JSON.stringify(request.inputs), 'utf8'));
      const allInputPrices = capable.every((c) => c.model.input_price_microusd_per_mtok !== null && c.model.input_price_microusd_per_mtok !== undefined);
      const worstInputPrice = allInputPrices ? Math.max(...capable.map((c) => c.model.input_price_microusd_per_mtok as number)) : null;

      if (input.apiKey && !input.bypassQuota) {
        reservation = await reserveCompletion(this.db, {
          apiKeyId: input.apiKey.id,
          requestId: input.requestId,
          inputBoundTokens: inputBound,
          requestedMaxTokens: 1,
          maxOutputCap: 1,
          defaultMaxOutputTokens: 1,
          worstInputPriceMicrousdPerMtok: worstInputPrice,
          worstOutputPriceMicrousdPerMtok: 0,
          reservationTtlMs: this.config.requestTimeoutMs + 60000,
        });
      }

      const ordered = await this.orderForRequest(alias, capable, inputBound, 0);
      let result;
      try {
        result = await executeEmbedding({
          db: this.db,
          config: this.config,
          requestId: input.requestId,
          request: request as CanonicalEmbeddingRequest,
          candidates: ordered,
          attempts: attempts.list,
          settings,
          signal: input.signal,
        });
      } catch (error) {
        if (reservation) await settleReservation(this.db, reservation.reservationId, 0, 0);
        await logFail({ requestId: input.requestId, startedMs, attempts, error });
        throw error;
      }
      this.active.update(input.requestId, {
        provider: result.target.provider.name,
        providerModel: result.target.model.remote_id,
        status: 'upstream_responding',
      });

      const usage = result.response.usage;
      const promptTokens = usage.promptTokens > 0 ? usage.promptTokens : inputBound;
      const inputPrice = result.target.model.input_price_microusd_per_mtok;
      const cost = inputPrice === null || inputPrice === undefined ? null : Math.ceil((promptTokens * inputPrice) / 1_000_000);
      if (reservation) {
        await settleReservation(this.db, reservation.reservationId, promptTokens, cost ?? 0);
      }
      if (attempts.list.length) attempts.list[attempts.list.length - 1].committed = true;
      await insertRequestAttempts(this.db, input.requestId, attempts.list);
      await updateRequestFinish(this.db, input.requestId, {
        completedAt: new Date().toISOString(),
        resolvedModel: resolvedModelName(result.target),
        providerId: result.target.provider.id,
        providerModelId: result.target.model.id,
        status: 'success',
        httpStatus: 200,
        finishReason: 'stop',
        promptTokens,
        completionTokens: 0,
        cachedTokens: 0,
        totalTokens: promptTokens,
        costMicrousd: cost,
        priceKnown: cost !== null,
        latencyMs: Date.now() - startedMs,
        ttftMs: null,
        committed: true,
        fallbackCount: Math.max(0, attempts.list.length - 1),
        usageSource: 'upstream',
        attemptCount: attempts.list.length,
      });
      if (input.apiKey && !input.bypassQuota && policy.enabled && !(reservation && reservation.effectiveMaxTokens < 1)) {
        await putCachedPayload(this.db, this.config.masterKey, {
          apiKeyId: input.apiKey.id,
          aliasId: alias.id,
          keyHash: embeddingCacheKey,
          ttlSeconds: policy.ttlSeconds,
          payload: { embedding: result.response },
        });
      }
      return { kind: 'json', body: formatEmbedding(result.response) };
    } catch (error) {
      if (!failureLogged) {
        if (reservation) await settleReservation(this.db, reservation.reservationId, 0, 0);
        await logFail({
          requestId: input.requestId,
          startedMs,
          attempts,
          error,
          httpStatus: error instanceof AppError ? error.status : undefined,
        });
      }
      throw error;
    } finally {
      this.active.remove(input.requestId);
    }
  }
}

interface AttemptAttempts {
  list: AttemptRecord[];
}
