import type { ApiKeyRow } from './auth.js';
import type { CanonicalRequest } from './canonical.js';
import { randomUUID } from 'node:crypto';
import type { Db } from './db.js';
import { AppError, rateLimited } from './errors.js';

const WINDOW_MS = 60_000;
const MICRO = 1_000_000;

export interface ReservationRow {
  id: string;
  api_key_id: string;
  request_id: string;
  reserved_tokens: number;
  reserved_cost_microusd: number;
  expires_at: string;
  state: string;
  created_at: string;
  settled_at: string | null;
}

/**
 * Conservative upper bound on input tokens for quota admission.
 * For byte-level tokenizers a token cannot contain fewer bytes than one,
 * so UTF-8 byte length plus structural overhead is a safe upper bound.
 */
export function computeInputTokenBound(request: CanonicalRequest): number {
  let bytes = 0;
  if (request.system) bytes += Buffer.byteLength(request.system, 'utf8');
  for (const message of request.messages) {
    bytes += 32;
    for (const part of message.content) {
      if (part.type === 'text') bytes += Buffer.byteLength(part.text, 'utf8');
      else if (part.type === 'image') bytes += 4096;
      else if (part.type === 'tool_call') bytes += Buffer.byteLength(part.name + part.arguments, 'utf8') + 16;
      else if (part.type === 'tool_result') bytes += Buffer.byteLength(part.content, 'utf8') + 16;
    }
  }
  if (request.tools?.length) bytes += Buffer.byteLength(JSON.stringify(request.tools), 'utf8');
  return Math.max(1, bytes);
}

function costMicros(tokens: number, priceMicrousdPerMtok: number): number {
  return Math.ceil((tokens * priceMicrousdPerMtok) / MICRO);
}

async function lockApiKey(tx: Db, apiKeyId: string): Promise<ApiKeyRow | undefined> {
  const sql =
    tx.dialect === 'postgres'
      ? 'SELECT * FROM api_keys WHERE id = ? FOR UPDATE'
      : 'SELECT * FROM api_keys WHERE id = ?';
  return tx.get<ApiKeyRow>(sql, [apiKeyId]);
}

async function releaseWindowTokens(tx: Db, apiKeyId: string, createdAt: string, tokens: number, actualTokens: number) {
  const windowStart = Math.floor(Date.parse(createdAt) / WINDOW_MS) * WINDOW_MS;
  const row = await tx.get<{ requests: number; tokens: number; reserved_tokens: number }>(
    'SELECT requests, tokens, reserved_tokens FROM rate_limit_windows WHERE api_key_id = ? AND window_start = ?',
    [apiKeyId, windowStart],
  );
  if (!row) return;
  const reserved = Math.max(0, row.reserved_tokens - tokens);
  const used = row.tokens + actualTokens;
  await tx.run(
    'UPDATE rate_limit_windows SET reserved_tokens = ?, tokens = ? WHERE api_key_id = ? AND window_start = ?',
    [reserved, used, apiKeyId, windowStart],
  );
}

async function reapExpiredReservations(tx: Db, apiKeyId: string, nowIso: string): Promise<void> {
  const expired = await tx.query<ReservationRow>(
    "SELECT * FROM quota_reservations WHERE api_key_id = ? AND state = 'held' AND expires_at < ?",
    [apiKeyId, nowIso],
  );
  if (!expired.length) return;
  const key = await lockApiKey(tx, apiKeyId);
  if (!key) return;
  let reservedTokens = key.reserved_tokens;
  let reservedCost = key.reserved_cost_microusd;
  for (const reservation of expired) {
    reservedTokens = Math.max(0, reservedTokens - reservation.reserved_tokens);
    reservedCost = Math.max(0, reservedCost - reservation.reserved_cost_microusd);
    await releaseWindowTokens(tx, apiKeyId, reservation.created_at, reservation.reserved_tokens, 0);
    await tx.run("UPDATE quota_reservations SET state = 'released', settled_at = ? WHERE id = ? AND state = 'held'", [
      nowIso,
      reservation.id,
    ]);
  }
  await tx.run('UPDATE api_keys SET reserved_tokens = ?, reserved_cost_microusd = ? WHERE id = ?', [
    reservedTokens,
    reservedCost,
    apiKeyId,
  ]);
}

export interface ReserveCompletionOptions {
  apiKeyId: string;
  requestId: string;
  inputBoundTokens: number;
  requestedMaxTokens?: number;
  maxOutputCap?: number;
  defaultMaxOutputTokens: number;
  worstInputPriceMicrousdPerMtok: number | null;
  worstOutputPriceMicrousdPerMtok: number | null;
  reservationTtlMs: number;
}

export interface ReservationResult {
  reservationId: string;
  effectiveMaxTokens: number;
  reservedTokens: number;
  reservedCostMicrousd: number;
  apiKey: ApiKeyRow;
}

export async function reserveCompletion(db: Db, options: ReserveCompletionOptions): Promise<ReservationResult> {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  return db.tx(async (tx) => {
    const locked = await lockApiKey(tx, options.apiKeyId);
    if (!locked) throw new AppError({ status: 401, code: 'invalid_api_key', message: 'API key not found', type: 'authentication_error' });
    await reapExpiredReservations(tx, options.apiKeyId, nowIso);
    const key = (await lockApiKey(tx, options.apiKeyId))!;
    if (key.status !== 'active' || key.revoked_at) {
      throw new AppError({ status: 401, code: 'invalid_api_key', message: 'API key has been revoked', type: 'authentication_error' });
    }
    if (key.expires_at && key.expires_at <= nowIso) {
      throw new AppError({ status: 401, code: 'invalid_api_key', message: 'API key has expired', type: 'authentication_error' });
    }

    const cap = options.maxOutputCap ?? Infinity;
    if (options.requestedMaxTokens !== undefined && options.requestedMaxTokens > cap) {
      throw new AppError({
        status: 400,
        code: 'invalid_request',
        message: `max_tokens (${options.requestedMaxTokens}) exceeds the model limit (${cap})`,
        param: 'max_tokens',
      });
    }
    const desired =
      options.requestedMaxTokens ?? Math.max(1, Math.min(options.defaultMaxOutputTokens, cap));

    const inputBound = options.inputBoundTokens;
    const tokenQuota = key.token_quota;
    const costQuota = key.cost_quota_microusd;
    const needsCost = costQuota !== null && costQuota !== undefined;
    if (needsCost && (options.worstInputPriceMicrousdPerMtok === null || options.worstOutputPriceMicrousdPerMtok === null)) {
      throw new AppError({
        status: 503,
        code: 'pricing_unknown',
        message: 'cost quota is configured but a candidate model has no price; set model prices in the dashboard',
        type: 'server_error',
      });
    }
    const inputPrice = options.worstInputPriceMicrousdPerMtok ?? 0;
    const outputPrice = options.worstOutputPriceMicrousdPerMtok ?? 0;

    const tokenRemaining = tokenQuota !== null && tokenQuota !== undefined ? tokenQuota - key.used_tokens - key.reserved_tokens : Infinity;
    const costRemaining = needsCost ? (costQuota as number) - key.used_cost_microusd - key.reserved_cost_microusd : Infinity;

    const quotaExceeded = (message: string) =>
      rateLimited(message, 'insufficient_quota', 60);

    const tokenAffordable = tokenRemaining === Infinity ? Infinity : Math.floor(tokenRemaining - inputBound);
    if (tokenAffordable < 1) throw quotaExceeded('token quota exceeded');
    const inputWorstCost = (inputBound * inputPrice) / MICRO;
    if (costRemaining !== Infinity && costRemaining < inputWorstCost) throw quotaExceeded('cost quota exceeded');
    const costAffordable =
      costRemaining === Infinity || outputPrice === 0
        ? Infinity
        : Math.floor((costRemaining * MICRO - inputBound * inputPrice) / outputPrice);
    if (costAffordable < 1) throw quotaExceeded('cost quota exceeded');

    const affordable = Math.floor(Math.min(tokenAffordable, costAffordable));
    if (options.requestedMaxTokens !== undefined && affordable < options.requestedMaxTokens) {
      throw quotaExceeded('quota is insufficient for max_tokens');
    }
    const effectiveMaxTokens = Math.max(1, Math.min(desired, affordable));
    const reserveTokens = inputBound + effectiveMaxTokens;
    const reserveCost =
      options.worstInputPriceMicrousdPerMtok === null || options.worstOutputPriceMicrousdPerMtok === null
        ? 0
        : costMicros(inputBound, inputPrice) + costMicros(effectiveMaxTokens, outputPrice);

    if (tokenQuota !== null && tokenQuota !== undefined && key.used_tokens + key.reserved_tokens + reserveTokens > tokenQuota) {
      throw quotaExceeded('token quota exceeded');
    }
    if (needsCost && key.used_cost_microusd + key.reserved_cost_microusd + reserveCost > (costQuota as number)) {
      throw quotaExceeded('cost quota exceeded');
    }

    const windowStart = Math.floor(now / WINDOW_MS) * WINDOW_MS;
    const retryAfter = Math.max(1, Math.ceil((windowStart + WINDOW_MS - now) / 1000));
    const window = await tx.get<{ requests: number; tokens: number; reserved_tokens: number }>(
      'SELECT requests, tokens, reserved_tokens FROM rate_limit_windows WHERE api_key_id = ? AND window_start = ?',
      [options.apiKeyId, windowStart],
    );
    const currentRequests = window?.requests ?? 0;
    const currentTokens = (window?.tokens ?? 0) + (window?.reserved_tokens ?? 0);
    if (key.rpm_limit !== null && key.rpm_limit !== undefined && currentRequests + 1 > key.rpm_limit) {
      throw rateLimited('requests-per-minute limit exceeded', 'rate_limit_exceeded', retryAfter);
    }
    if (key.tpm_limit !== null && key.tpm_limit !== undefined && currentTokens + reserveTokens > key.tpm_limit) {
      throw rateLimited('tokens-per-minute limit exceeded', 'rate_limit_exceeded', retryAfter);
    }
    if (window) {
      await tx.run(
        'UPDATE rate_limit_windows SET requests = ?, reserved_tokens = ? WHERE api_key_id = ? AND window_start = ?',
        [currentRequests + 1, (window.reserved_tokens ?? 0) + reserveTokens, options.apiKeyId, windowStart],
      );
    } else {
      await tx.run(
        'INSERT INTO rate_limit_windows (api_key_id, window_start, requests, tokens, reserved_tokens) VALUES (?, ?, 1, 0, ?)',
        [options.apiKeyId, windowStart, reserveTokens],
      );
    }

    await tx.run(
      'UPDATE api_keys SET reserved_tokens = ?, reserved_cost_microusd = ? WHERE id = ?',
      [key.reserved_tokens + reserveTokens, key.reserved_cost_microusd + reserveCost, options.apiKeyId],
    );
    const reservationId = randomUUID();
    await tx.run(
      `INSERT INTO quota_reservations (id, api_key_id, request_id, reserved_tokens, reserved_cost_microusd, expires_at, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'held', ?)`,
      [reservationId, options.apiKeyId, options.requestId, reserveTokens, reserveCost, new Date(now + options.reservationTtlMs).toISOString(), nowIso],
    );
    const updated = (await lockApiKey(tx, options.apiKeyId))!;
    return { reservationId, effectiveMaxTokens, reservedTokens: reserveTokens, reservedCostMicrousd: reserveCost, apiKey: updated };
  });
}

/** Cache hits consume RPM only; they do not consume token or cost quota. */
export async function consumeRpmOnly(db: Db, apiKeyId: string): Promise<void> {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  await db.tx(async (tx) => {
    const key = await lockApiKey(tx, apiKeyId);
    if (!key) throw new AppError({ status: 401, code: 'invalid_api_key', message: 'API key not found', type: 'authentication_error' });
    await reapExpiredReservations(tx, apiKeyId, nowIso);
    const windowStart = Math.floor(now / WINDOW_MS) * WINDOW_MS;
    const retryAfter = Math.max(1, Math.ceil((windowStart + WINDOW_MS - now) / 1000));
    const window = await tx.get<{ requests: number }>(
      'SELECT requests FROM rate_limit_windows WHERE api_key_id = ? AND window_start = ?',
      [apiKeyId, windowStart],
    );
    if (key.rpm_limit !== null && key.rpm_limit !== undefined && (window?.requests ?? 0) + 1 > key.rpm_limit) {
      throw rateLimited('requests-per-minute limit exceeded', 'rate_limit_exceeded', retryAfter);
    }
    if (window) {
      await tx.run(
        'UPDATE rate_limit_windows SET requests = requests + 1 WHERE api_key_id = ? AND window_start = ?',
        [apiKeyId, windowStart],
      );
    } else {
      await tx.run(
        'INSERT INTO rate_limit_windows (api_key_id, window_start, requests, tokens, reserved_tokens) VALUES (?, ?, 1, 0, 0)',
        [apiKeyId, windowStart],
      );
    }
  });
}

export interface SettlementResult {
  chargedTokens: number;
  chargedCostMicrousd: number;
  overageTokens: number;
  overageCostMicrousd: number;
}

export async function settleReservation(
  db: Db,
  reservationId: string,
  chargedTokens: number,
  chargedCostMicrousd: number,
): Promise<SettlementResult> {
  const nowIso = new Date().toISOString();
  return db.tx(async (tx) => {
    const pre = await tx.get<ReservationRow>('SELECT * FROM quota_reservations WHERE id = ?', [reservationId]);
    if (!pre) return { chargedTokens: 0, chargedCostMicrousd: 0, overageTokens: 0, overageCostMicrousd: 0 };
    const key = await lockApiKey(tx, pre.api_key_id);
    if (!key) return { chargedTokens: 0, chargedCostMicrousd: 0, overageTokens: 0, overageCostMicrousd: 0 };
    const reservation = await tx.get<ReservationRow>('SELECT * FROM quota_reservations WHERE id = ?', [reservationId]);
    if (!reservation || reservation.state !== 'held') {
      return { chargedTokens: 0, chargedCostMicrousd: 0, overageTokens: 0, overageCostMicrousd: 0 };
    }
    const safeTokens = Math.max(0, Math.floor(chargedTokens));
    const safeCost = Math.max(0, Math.ceil(chargedCostMicrousd));
    const appliedTokens = Math.min(reservation.reserved_tokens, safeTokens);
    const appliedCost = Math.min(reservation.reserved_cost_microusd, safeCost);

    await tx.run(
      'UPDATE api_keys SET used_tokens = ?, used_cost_microusd = ?, reserved_tokens = ?, reserved_cost_microusd = ? WHERE id = ?',
      [
        key.used_tokens + appliedTokens,
        key.used_cost_microusd + appliedCost,
        Math.max(0, key.reserved_tokens - reservation.reserved_tokens),
        Math.max(0, key.reserved_cost_microusd - reservation.reserved_cost_microusd),
        reservation.api_key_id,
      ],
    );
    await releaseWindowTokens(tx, reservation.api_key_id, reservation.created_at, reservation.reserved_tokens, appliedTokens);
    const state = appliedTokens > 0 || appliedCost > 0 ? 'settled' : 'released';
    await tx.run('UPDATE quota_reservations SET state = ?, settled_at = ? WHERE id = ? AND state = ?', [
      state,
      nowIso,
      reservationId,
      'held',
    ]);
    return {
      chargedTokens: appliedTokens,
      chargedCostMicrousd: appliedCost,
      overageTokens: Math.max(0, safeTokens - reservation.reserved_tokens),
      overageCostMicrousd: Math.max(0, safeCost - reservation.reserved_cost_microusd),
    };
  });
}

export async function releaseReservation(db: Db, reservationId: string): Promise<SettlementResult> {
  return settleReservation(db, reservationId, 0, 0);
}

export async function reapAllExpiredReservations(db: Db): Promise<void> {
  const nowIso = new Date().toISOString();
  const keys = await db.query<{ api_key_id: string }>(
    "SELECT DISTINCT api_key_id FROM quota_reservations WHERE state = 'held' AND expires_at < ?",
    [nowIso],
  );
  for (const row of keys) {
    await db.tx(async (tx) => {
      await reapExpiredReservations(tx, row.api_key_id, nowIso);
    });
  }
  const oldWindow = Date.now() - 24 * 60 * 60 * 1000;
  await db.run('DELETE FROM rate_limit_windows WHERE window_start < ?', [Math.floor(oldWindow / WINDOW_MS) * WINDOW_MS]);
}
