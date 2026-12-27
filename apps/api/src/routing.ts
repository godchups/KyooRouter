import type { Db } from './db.js';
import type { AppSettings } from './settings.js';
import type { ModelRecord, ProviderRecord } from './upstream/types.js';

export type RoutingStrategy = 'priority' | 'round_robin' | 'weighted' | 'cheapest' | 'lowest_latency';
export const ROUTING_STRATEGIES: RoutingStrategy[] = [
  'priority',
  'round_robin',
  'weighted',
  'cheapest',
  'lowest_latency',
];

export interface AliasRow {
  id: string;
  name: string;
  strategy: RoutingStrategy;
  enabled: number;
  cache_enabled: number | null;
  cache_ttl_seconds: number | null;
  created_at: string;
  updated_at: string;
}

export interface Candidate {
  targetId: string;
  priority: number;
  weight: number;
  provider: ProviderRecord;
  model: ModelRecord;
}

export interface OrderContext {
  cursor: number;
  swrrWeights?: Record<string, number>;
  latencyByTargetId?: Record<string, number | null>;
  inputTokens: number;
  outputTokens: number;
}

export interface OrderedCandidates {
  order: Candidate[];
  nextState: { rrCursor: number; swrrWeights?: Record<string, number> };
}

export function estimatedCostMicros(candidate: Candidate, inputTokens: number, outputTokens: number): number | null {
  const inPrice = candidate.model.input_price_microusd_per_mtok;
  const outPrice = candidate.model.output_price_microusd_per_mtok;
  if (inPrice === null || inPrice === undefined || outPrice === null || outPrice === undefined) return null;
  return (inputTokens * inPrice + outputTokens * outPrice) / 1_000_000;
}

function comparePriority(a: Candidate, b: Candidate): number {
  return a.priority - b.priority || a.targetId.localeCompare(b.targetId);
}

export function orderCandidates(
  candidates: Candidate[],
  strategy: RoutingStrategy,
  context: OrderContext,
): OrderedCandidates {
  const list = [...candidates];
  if (list.length <= 1) return { order: list, nextState: { rrCursor: 0 } };

  if (strategy === 'priority') {
    list.sort(comparePriority);
    return { order: list, nextState: { rrCursor: context.cursor } };
  }

  if (strategy === 'round_robin') {
    list.sort(comparePriority);
    const start = ((context.cursor % list.length) + list.length) % list.length;
    const order = [...list.slice(start), ...list.slice(0, start)];
    return { order, nextState: { rrCursor: (start + 1) % list.length } };
  }

  if (strategy === 'weighted') {
    // Smooth weighted round-robin: update current weights and pick the maximum.
    list.sort(comparePriority);
    const previous = context.swrrWeights ?? {};
    const totalWeight = list.reduce((sum, item) => sum + Math.max(1, item.weight), 0);
    const current: Record<string, number> = {};
    for (const item of list) current[item.targetId] = (previous[item.targetId] ?? 0) + Math.max(1, item.weight);
    let chosen = list[0];
    for (const item of list) {
      if (current[item.targetId] > current[chosen.targetId]) chosen = item;
    }
    current[chosen.targetId] -= totalWeight;
    const rest = list.filter((item) => item.targetId !== chosen.targetId).sort((a, b) => b.weight - a.weight || comparePriority(a, b));
    return { order: [chosen, ...rest], nextState: { rrCursor: context.cursor, swrrWeights: current } };
  }

  if (strategy === 'cheapest') {
    const scored = list.map((item) => ({
      item,
      cost: estimatedCostMicros(item, context.inputTokens, context.outputTokens),
    }));
    scored.sort((a, b) => {
      if (a.cost === null && b.cost === null) return comparePriority(a.item, b.item);
      if (a.cost === null) return 1;
      if (b.cost === null) return -1;
      return a.cost - b.cost || comparePriority(a.item, b.item);
    });
    return { order: scored.map((entry) => entry.item), nextState: { rrCursor: context.cursor } };
  }

  // lowest_latency (also the fallback for any unknown strategy name)
  const latency = context.latencyByTargetId ?? {};
  return {
    order: [...list].sort((a, b) => {
      const la = latency[a.targetId];
      const lb = latency[b.targetId];
      const va = la === null || la === undefined ? Infinity : la;
      const vb = lb === null || lb === undefined ? Infinity : lb;
      return va - vb || comparePriority(a, b);
    }),
    nextState: { rrCursor: context.cursor },
  };
}

export async function loadCandidates(db: Db, aliasId: string): Promise<Candidate[]> {
  const rows = await db.query<{
    target_id: string;
    priority: number;
    weight: number;
    provider_id: string;
    provider_name: string;
    provider_kind: ProviderRecord['kind'];
    provider_base_url: string | null;
    provider_enabled: number;
    provider_timeout_ms: number | null;
    provider_config: string | null;
    provider_created_at: string;
    provider_updated_at: string;
    model_id: string;
    provider_id_model: string;
    remote_id: string;
    display_name: string;
    context_window: number | null;
    max_output_tokens: number | null;
    input_price_microusd_per_mtok: number | null;
    output_price_microusd_per_mtok: number | null;
    cached_input_price_microusd_per_mtok: number | null;
    model_enabled: number;
    last_seen_at: string | null;
    model_created_at: string;
    model_updated_at: string;
  }>(
    `SELECT t.id AS target_id, t.priority, t.weight,
            p.id AS provider_id, p.name AS provider_name, p.kind AS provider_kind, p.base_url AS provider_base_url,
            p.enabled AS provider_enabled, p.timeout_ms AS provider_timeout_ms, p.config AS provider_config,
            p.created_at AS provider_created_at, p.updated_at AS provider_updated_at,
            m.id AS model_id, m.provider_id AS provider_id_model, m.remote_id, m.display_name, m.context_window, m.max_output_tokens,
            m.input_price_microusd_per_mtok, m.output_price_microusd_per_mtok, m.cached_input_price_microusd_per_mtok,
            m.enabled AS model_enabled, m.last_seen_at, m.created_at AS model_created_at, m.updated_at AS model_updated_at
     FROM alias_targets t
     JOIN provider_models m ON m.id = t.provider_model_id
     JOIN providers p ON p.id = m.provider_id
     WHERE t.alias_id = ? AND t.enabled = 1 AND m.enabled = 1 AND p.enabled = 1
     ORDER BY t.priority ASC, t.created_at ASC`,
    [aliasId],
  );
  return rows.map((row) => ({
    targetId: row.target_id,
    priority: row.priority,
    weight: row.weight,
    provider: {
      id: row.provider_id,
      name: row.provider_name,
      kind: row.provider_kind,
      base_url: row.provider_base_url,
      enabled: row.provider_enabled,
      timeout_ms: row.provider_timeout_ms,
      config: row.provider_config,
      created_at: row.provider_created_at,
      updated_at: row.provider_updated_at,
    },
    model: {
      id: row.model_id,
      provider_id: row.provider_id_model,
      remote_id: row.remote_id,
      display_name: row.display_name,
      context_window: row.context_window,
      max_output_tokens: row.max_output_tokens,
      input_price_microusd_per_mtok: row.input_price_microusd_per_mtok,
      output_price_microusd_per_mtok: row.output_price_microusd_per_mtok,
      cached_input_price_microusd_per_mtok: row.cached_input_price_microusd_per_mtok,
      enabled: row.model_enabled,
      last_seen_at: row.last_seen_at,
      created_at: row.model_created_at,
      updated_at: row.model_updated_at,
    },
  }));
}

export async function getLatencyByTarget(db: Db, candidates: Candidate[]): Promise<Record<string, number | null>> {
  const result: Record<string, number | null> = {};
  const since = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  for (const candidate of candidates) {
    const row = await db.get<{ avg_latency: number | null; samples: number }>(
      `SELECT AVG(latency_ms) AS avg_latency, COUNT(*) AS samples FROM requests
       WHERE provider_model_id = ? AND started_at >= ? AND status = 'success' AND latency_ms IS NOT NULL`,
      [candidate.model.id, since],
    );
    const samples = Number(row?.samples ?? 0);
    result[candidate.targetId] = samples > 0 && row?.avg_latency !== null && row?.avg_latency !== undefined ? Number(row.avg_latency) : null;
  }
  return result;
}

export async function getRoutingState(
  db: Db,
  aliasId: string,
): Promise<{ rrCursor: number; swrrWeights?: Record<string, number> }> {
  const row = await db.get<{ rr_cursor: number; swrr_weights: string | null }>(
    'SELECT rr_cursor, swrr_weights FROM routing_state WHERE alias_id = ?',
    [aliasId],
  );
  let swrrWeights: Record<string, number> | undefined;
  if (row?.swrr_weights) {
    try {
      swrrWeights = JSON.parse(row.swrr_weights);
    } catch {
      swrrWeights = undefined;
    }
  }
  return { rrCursor: Number(row?.rr_cursor ?? 0), swrrWeights };
}

export async function saveRoutingState(
  db: Db,
  aliasId: string,
  state: { rrCursor: number; swrrWeights?: Record<string, number> },
): Promise<void> {
  const now = new Date().toISOString();
  const existing = await db.get('SELECT alias_id FROM routing_state WHERE alias_id = ?', [aliasId]);
  if (existing) {
    await db.run('UPDATE routing_state SET rr_cursor = ?, swrr_weights = ?, updated_at = ? WHERE alias_id = ?', [
      state.rrCursor,
      state.swrrWeights ? JSON.stringify(state.swrrWeights) : null,
      now,
      aliasId,
    ]);
  } else {
    await db.run('INSERT INTO routing_state (alias_id, rr_cursor, swrr_weights, updated_at) VALUES (?, ?, ?, ?)', [
      aliasId,
      state.rrCursor,
      state.swrrWeights ? JSON.stringify(state.swrrWeights) : null,
      now,
    ]);
  }
}

// ---------------------------------------------------------------------------
// Circuit breaker (per provider)
// ---------------------------------------------------------------------------

export async function canUseProvider(db: Db, providerId: string, now = Date.now()): Promise<boolean> {
  const row = await db.get<{ state: string; open_until: string | null }>(
    'SELECT state, open_until FROM circuit_breakers WHERE provider_id = ?',
    [providerId],
  );
  if (!row || row.state === 'closed') return true;
  if (row.state === 'open') {
    if (row.open_until && Date.parse(row.open_until) <= now) {
      await db.run("UPDATE circuit_breakers SET state = 'half_open', updated_at = ? WHERE provider_id = ?", [new Date(now).toISOString(), providerId]);
      return true;
    }
    return false;
  }
  return true; // half_open allows a probe
}

export async function recordProviderSuccess(db: Db, providerId: string): Promise<void> {
  const now = new Date().toISOString();
  const existing = await db.get('SELECT provider_id FROM circuit_breakers WHERE provider_id = ?', [providerId]);
  if (existing) {
    await db.run("UPDATE circuit_breakers SET state = 'closed', consecutive_failures = 0, open_until = NULL, updated_at = ? WHERE provider_id = ?", [now, providerId]);
  } else {
    await db.run("INSERT INTO circuit_breakers (provider_id, state, consecutive_failures, open_until, updated_at) VALUES (?, 'closed', 0, NULL, ?)", [providerId, now]);
  }
}

export async function recordProviderFailure(db: Db, providerId: string, settings: AppSettings, now = Date.now()): Promise<boolean> {
  const nowIso = new Date(now).toISOString();
  const row = await db.get<{ state: string; consecutive_failures: number }>(
    'SELECT state, consecutive_failures FROM circuit_breakers WHERE provider_id = ?',
    [providerId],
  );
  const failures = (row?.consecutive_failures ?? 0) + 1;
  const shouldOpen = row?.state === 'half_open' || failures >= settings.breakerFailureThreshold;
  const openUntil = shouldOpen ? new Date(now + settings.breakerCooldownMs).toISOString() : null;
  const state = shouldOpen ? 'open' : 'closed';
  if (row) {
    await db.run('UPDATE circuit_breakers SET state = ?, consecutive_failures = ?, open_until = ?, updated_at = ? WHERE provider_id = ?', [
      state,
      failures,
      openUntil,
      nowIso,
      providerId,
    ]);
  } else {
    await db.run('INSERT INTO circuit_breakers (provider_id, state, consecutive_failures, open_until, updated_at) VALUES (?, ?, ?, ?, ?)', [
      providerId,
      state,
      failures,
      openUntil,
      nowIso,
    ]);
  }
  return shouldOpen;
}

// ---------------------------------------------------------------------------
// Provider API key selection / cooldown
// ---------------------------------------------------------------------------

export interface ProviderKeyRow {
  id: string;
  provider_id: string;
  label: string;
  key_ciphertext: string;
  key_last4: string;
  enabled: number;
  cooldown_until: string | null;
  consecutive_failures: number;
  last_used_at: string | null;
  last_error_code: string | null;
  last_error_at: string | null;
  created_at: string;
  updated_at: string;
}

export async function listUsableProviderKeys(db: Db, providerId: string, now = Date.now()): Promise<ProviderKeyRow[]> {
  const nowIso = new Date(now).toISOString();
  return db.query<ProviderKeyRow>(
    `SELECT * FROM provider_api_keys
     WHERE provider_id = ? AND enabled = 1 AND (cooldown_until IS NULL OR cooldown_until <= ?)
     ORDER BY CASE WHEN last_used_at IS NULL THEN 0 ELSE 1 END, last_used_at ASC, created_at ASC`,
    [providerId, nowIso],
  );
}

export async function markProviderKeyUsed(db: Db, keyId: string): Promise<void> {
  await db.run('UPDATE provider_api_keys SET last_used_at = ? WHERE id = ?', [new Date().toISOString(), keyId]);
}

export async function coolDownProviderKey(
  db: Db,
  keyId: string,
  retryAfterSeconds: number,
  errorCode: string,
): Promise<string> {
  const now = Date.now();
  const until = new Date(now + Math.max(1, retryAfterSeconds) * 1000).toISOString();
  const existing = await db.get<{ cooldown_until: string | null }>('SELECT cooldown_until FROM provider_api_keys WHERE id = ?', [keyId]);
  const cooldownUntil = existing?.cooldown_until && existing.cooldown_until > until ? existing.cooldown_until : until;
  await db.run(
    'UPDATE provider_api_keys SET cooldown_until = ?, consecutive_failures = consecutive_failures + 1, last_error_code = ?, last_error_at = ?, updated_at = ? WHERE id = ?',
    [cooldownUntil, errorCode, new Date(now).toISOString(), new Date(now).toISOString(), keyId],
  );
  return cooldownUntil;
}

export async function recordProviderKeySuccess(db: Db, keyId: string): Promise<void> {
  await db.run('UPDATE provider_api_keys SET consecutive_failures = 0, last_error_code = NULL, updated_at = ? WHERE id = ?', [
    new Date().toISOString(),
    keyId,
  ]);
}

export async function recordProviderKeyFailure(db: Db, keyId: string, errorCode: string): Promise<void> {
  const now = new Date().toISOString();
  await db.run('UPDATE provider_api_keys SET consecutive_failures = consecutive_failures + 1, last_error_code = ?, last_error_at = ?, updated_at = ? WHERE id = ?', [
    errorCode,
    now,
    now,
    keyId,
  ]);
}
