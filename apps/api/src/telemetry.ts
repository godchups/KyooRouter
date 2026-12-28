import { randomUUID } from 'node:crypto';
import type { Db } from './db.js';
import type { AttemptRecord } from './executor.js';

export interface ActiveRequest {
  requestId: string;
  startedAt: string;
  userId: string | null;
  apiKeyId: string | null;
  keyPrefix: string | null;
  model: string;
  provider: string | null;
  providerModel: string | null;
  stream: boolean;
  status: string;
}

export class ActiveRegistry {
  private readonly active = new Map<string, ActiveRequest>();

  add(entry: ActiveRequest): void {
    this.active.set(entry.requestId, entry);
  }

  update(requestId: string, patch: Partial<ActiveRequest>): void {
    const current = this.active.get(requestId);
    if (current) this.active.set(requestId, { ...current, ...patch });
  }

  remove(requestId: string): void {
    this.active.delete(requestId);
  }

  list(): ActiveRequest[] {
    return [...this.active.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }
}

export function newRequestId(): string {
  return `req_${randomUUID()}`;
}

export interface RequestStartRow {
  id: string;
  startedAt: string;
  userId: string | null;
  apiKeyId: string | null;
  ingress: string;
  requestedModel: string;
  aliasId: string | null;
  stream: boolean;
}

export async function insertRequestStart(db: Db, row: RequestStartRow): Promise<void> {
  await db.run(
    `INSERT INTO requests (id, started_at, user_id, api_key_id, ingress, requested_model, alias_id, stream, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running')`,
    [row.id, row.startedAt, row.userId, row.apiKeyId, row.ingress, row.requestedModel, row.aliasId, row.stream ? 1 : 0],
  );
}

export interface RequestFinishPatch {
  completedAt: string;
  resolvedModel?: string | null;
  providerId?: string | null;
  providerModelId?: string | null;
  status: string;
  httpStatus?: number | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  finishReason?: string | null;
  promptTokens?: number | null;
  completionTokens?: number | null;
  cachedTokens?: number | null;
  totalTokens?: number | null;
  costMicrousd?: number | null;
  priceKnown?: boolean;
  latencyMs?: number | null;
  ttftMs?: number | null;
  cacheHit?: boolean;
  committed?: boolean;
  fallbackCount?: number;
  usageSource?: string | null;
  attemptCount?: number;
}

export async function updateRequestFinish(db: Db, requestId: string, patch: RequestFinishPatch): Promise<void> {
  await db.run(
    `UPDATE requests SET completed_at = ?, resolved_model = ?, provider_id = ?, provider_model_id = ?, status = ?, http_status = ?,
       error_code = ?, error_message = ?, finish_reason = ?, prompt_tokens = ?, completion_tokens = ?, cached_tokens = ?,
       total_tokens = ?, cost_microusd = ?, price_known = ?, latency_ms = ?, ttft_ms = ?, cache_hit = ?, committed = ?,
       fallback_count = ?, usage_source = ?, attempt_count = ?
     WHERE id = ?`,
    [
      patch.completedAt,
      patch.resolvedModel ?? null,
      patch.providerId ?? null,
      patch.providerModelId ?? null,
      patch.status,
      patch.httpStatus ?? null,
      patch.errorCode ?? null,
      patch.errorMessage ?? null,
      patch.finishReason ?? null,
      patch.promptTokens ?? null,
      patch.completionTokens ?? null,
      patch.cachedTokens ?? null,
      patch.totalTokens ?? null,
      patch.costMicrousd ?? null,
      patch.priceKnown ? 1 : 0,
      patch.latencyMs ?? null,
      patch.ttftMs ?? null,
      patch.cacheHit ? 1 : 0,
      patch.committed ? 1 : 0,
      patch.fallbackCount ?? 0,
      patch.usageSource ?? null,
      patch.attemptCount ?? 0,
      requestId,
    ],
  );
}

export async function insertRequestAttempts(db: Db, requestId: string, attempts: AttemptRecord[]): Promise<void> {
  let seq = 0;
  for (const attempt of attempts) {
    seq += 1;
    await db.run(
      `INSERT INTO request_attempts (id, request_id, seq, provider_id, provider_api_key_id, provider_model_id, started_at, finished_at,
         outcome, http_status, error_code, retry_after_ms, backoff_ms, committed, upstream_request_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        randomUUID(),
        requestId,
        seq,
        attempt.providerId,
        attempt.providerApiKeyId,
        attempt.providerModelId,
        attempt.startedAt,
        attempt.finishedAt,
        attempt.outcome,
        attempt.httpStatus ?? null,
        attempt.errorCode ?? null,
        attempt.retryAfterMs ?? null,
        attempt.backoffMs ?? null,
        attempt.committed ? 1 : 0,
        attempt.upstreamRequestId ?? null,
      ],
    );
  }
}

export interface StatsOverview {
  hours: number;
  totals: {
    requests: number;
    success: number;
    errors: number;
    cancelled: number;
    cacheHits: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    costMicrousd: number;
    avgLatencyMs: number | null;
    avgTtftMs: number | null;
    p50LatencyMs: number | null;
    p95LatencyMs: number | null;
    successRate: number;
  };
  series: Array<{
    bucket: string;
    requests: number;
    success: number;
    errors: number;
    totalTokens: number;
    costMicrousd: number;
    avgLatencyMs: number | null;
  }>;
  topModels: Array<{ model: string; requests: number; totalTokens: number; costMicrousd: number }>;
}

/** Nearest-rank percentile from an ascending-sorted list. */
export function percentile(sortedAscending: number[], p: number): number | null {
  if (!sortedAscending.length) return null;
  const rank = Math.ceil((Math.min(100, Math.max(0, p)) / 100) * sortedAscending.length);
  const index = Math.min(sortedAscending.length - 1, Math.max(0, rank - 1));
  return sortedAscending[index];
}

export async function getStatsOverview(db: Db, hours = 24, userId?: string): Promise<StatsOverview> {
  const safeHours = Math.min(24 * 30, Math.max(1, Math.floor(hours)));
  const since = new Date(Date.now() - safeHours * 3600 * 1000).toISOString();
  const scope = userId ?? null;
  const scopeSql = scope === null ? '' : ' AND user_id = ?';
  const scopeParams = scope === null ? [] : [scope];
  const totals = await db.get<{
    requests: number;
    success: number;
    errors: number;
    cancelled: number;
    cache_hits: number;
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cost_microusd: number;
    avg_latency_ms: number | null;
    avg_ttft_ms: number | null;
  }>(
    `SELECT COUNT(*) AS requests,
            SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success,
            SUM(CASE WHEN status IN ('error', 'stream_interrupted') THEN 1 ELSE 0 END) AS errors,
            SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
            SUM(CASE WHEN cache_hit = 1 THEN 1 ELSE 0 END) AS cache_hits,
            COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
            COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
            COALESCE(SUM(total_tokens), 0) AS total_tokens,
            COALESCE(SUM(cost_microusd), 0) AS cost_microusd,
            AVG(latency_ms) AS avg_latency_ms,
            AVG(ttft_ms) AS avg_ttft_ms
     FROM requests WHERE started_at >= ?${scopeSql}`,
    [since, ...scopeParams],
  );
  const seriesRows = await db.query<{
    bucket: string;
    requests: number;
    success: number;
    errors: number;
    total_tokens: number;
    cost_microusd: number;
    avg_latency_ms: number | null;
  }>(
    `SELECT substr(started_at, 1, 13) || ':00:00Z' AS bucket,
            COUNT(*) AS requests,
            SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success,
            SUM(CASE WHEN status IN ('error', 'stream_interrupted') THEN 1 ELSE 0 END) AS errors,
            COALESCE(SUM(total_tokens), 0) AS total_tokens,
            COALESCE(SUM(cost_microusd), 0) AS cost_microusd,
            AVG(latency_ms) AS avg_latency_ms
     FROM requests WHERE started_at >= ?${scopeSql} GROUP BY substr(started_at, 1, 13) ORDER BY bucket ASC`,
    [since, ...scopeParams],
  );
  const topRows = await db.query<{ model: string; requests: number; total_tokens: number; cost_microusd: number }>(
    `SELECT COALESCE(resolved_model, requested_model) AS model, COUNT(*) AS requests,
            COALESCE(SUM(total_tokens), 0) AS total_tokens, COALESCE(SUM(cost_microusd), 0) AS cost_microusd
     FROM requests WHERE started_at >= ?${scopeSql} GROUP BY COALESCE(resolved_model, requested_model)
     ORDER BY requests DESC LIMIT 8`,
    [since, ...scopeParams],
  );
  const latencyRows = await db.query<{ latency_ms: number }>(
    `SELECT latency_ms FROM requests WHERE started_at >= ?${scopeSql} AND latency_ms IS NOT NULL ORDER BY latency_ms ASC`,
    [since, ...scopeParams],
  );
  const latencies = latencyRows.map((row) => Number(row.latency_ms));
  const p50 = percentile(latencies, 50);
  const p95 = percentile(latencies, 95);
  const requestCount = Number(totals?.requests ?? 0);
  const success = Number(totals?.success ?? 0);
  return {
    hours: safeHours,
    totals: {
      requests: requestCount,
      success,
      errors: Number(totals?.errors ?? 0),
      cancelled: Number(totals?.cancelled ?? 0),
      cacheHits: Number(totals?.cache_hits ?? 0),
      promptTokens: Number(totals?.prompt_tokens ?? 0),
      completionTokens: Number(totals?.completion_tokens ?? 0),
      totalTokens: Number(totals?.total_tokens ?? 0),
      costMicrousd: Number(totals?.cost_microusd ?? 0),
      avgLatencyMs: totals?.avg_latency_ms === null || totals?.avg_latency_ms === undefined ? null : Number(totals.avg_latency_ms),
      avgTtftMs: totals?.avg_ttft_ms === null || totals?.avg_ttft_ms === undefined ? null : Number(totals.avg_ttft_ms),
      p50LatencyMs: p50,
      p95LatencyMs: p95,
      successRate: requestCount ? success / requestCount : 0,
    },
    series: seriesRows.map((row) => ({
      bucket: row.bucket,
      requests: Number(row.requests),
      success: Number(row.success),
      errors: Number(row.errors),
      totalTokens: Number(row.total_tokens),
      costMicrousd: Number(row.cost_microusd),
      avgLatencyMs: row.avg_latency_ms === null ? null : Number(row.avg_latency_ms),
    })),
    topModels: topRows.map((row) => ({
      model: row.model,
      requests: Number(row.requests),
      totalTokens: Number(row.total_tokens),
      costMicrousd: Number(row.cost_microusd),
    })),
  };
}
