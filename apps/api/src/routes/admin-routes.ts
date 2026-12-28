import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { publicApiKey, type ApiKeyRow, type UserRow } from '../auth.js';
import { cacheNamespace, clearCacheForApiKey, clearCacheForNamespace } from '../cache.js';
import { generateApiKey, hmacHash } from '../crypto.js';
import { AppError, badRequest, forbidden, notFound } from '../errors.js';
import type { AliasRow } from '../routing.js';
import { ROUTING_STRATEGIES } from '../routing.js';
import { decryptProviderKey, encryptProviderKey } from '../secrets.js';
import { EDITABLE_SETTINGS, getSettings, updateSettings } from '../settings.js';
import { getStatsOverview } from '../telemetry.js';
import { defaultBaseUrl, getAdapter } from '../upstream/adapters.js';
import type { ModelRecord, ProviderRecord } from '../upstream/types.js';
import { validateUpstreamUrlSyntax } from '../ssrf.js';
import {
  assertSameOrigin,
  asRecord,
  optionalInteger,
  requireAdmin,
  requireBodyString,
  requireUser,
  type AppServices,
} from './helpers.js';

const MODEL_NAME_RE = /^[A-Za-z0-9._:/-]{1,100}$/;

function cleanBaseUrl(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw badRequest('baseUrl must be a string', 'invalid_request', 'baseUrl');
  return value.trim().replace(/\/+$/, '');
}

function sanitizeErrorMessage(error: unknown, apiKey: string): string {
  let text = error instanceof Error ? error.message : String(error);
  text = text.split(apiKey).join('[REDACTED]');
  text = text.replace(/sk-(?:ant-)?[A-Za-z0-9_-]{8,}/g, '[REDACTED]');
  text = text.replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED]');
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]');
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function publicModel(row: ModelRecord, provider?: Pick<ProviderRecord, 'name' | 'kind'>) {
  const price = (value: number | null | undefined) => (value === null || value === undefined ? null : value / 1_000_000);
  return {
    id: row.id,
    providerId: row.provider_id,
    providerName: provider?.name,
    providerKind: provider?.kind,
    remoteId: row.remote_id,
    displayName: row.display_name,
    contextWindow: row.context_window,
    maxOutputTokens: row.max_output_tokens,
    inputPriceUsdPerMtok: price(row.input_price_microusd_per_mtok),
    outputPriceUsdPerMtok: price(row.output_price_microusd_per_mtok),
    cachedInputPriceUsdPerMtok: price(row.cached_input_price_microusd_per_mtok),
    enabled: row.enabled === 1,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function publicProviderKey(row: {
  id: string;
  label: string;
  key_last4: string;
  enabled: number;
  cooldown_until: string | null;
  consecutive_failures: number;
  last_used_at: string | null;
  last_error_code: string | null;
  last_error_at: string | null;
  created_at: string;
}) {
  return {
    id: row.id,
    label: row.label,
    last4: row.key_last4,
    maskedKey: `••••${row.key_last4}`,
    enabled: row.enabled === 1,
    cooldownUntil: row.cooldown_until,
    consecutiveFailures: row.consecutive_failures,
    lastUsedAt: row.last_used_at,
    lastErrorCode: row.last_error_code,
    lastErrorAt: row.last_error_at,
    createdAt: row.created_at,
  };
}

function assertKeyAccess(user: UserRow, key: ApiKeyRow): void {
  if (user.role !== 'admin' && key.user_id !== user.id) throw forbidden('you do not have access to this API key');
}

function convertPrice(value: unknown, label: string): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw badRequest(`${label} must be a non-negative number or null`, 'invalid_request', label);
  }
  return Math.round(value * 1_000_000);
}

function parseAllowedModels(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw badRequest('allowedModels must be an array of non-empty strings or null', 'invalid_request', 'allowedModels');
  }
  return JSON.stringify([...new Set(value.map((item: string) => item.trim()))]);
}

async function getProviderOrThrow(services: AppServices, id: string): Promise<ProviderRecord> {
  const provider = await services.db.get<ProviderRecord>('SELECT * FROM providers WHERE id = ?', [id]);
  if (!provider) throw notFound('provider not found', 'provider_not_found');
  return provider;
}

async function serializeProvider(services: AppServices, provider: ProviderRecord) {
  const keys = await services.db.query<{
    id: string;
    label: string;
    key_last4: string;
    enabled: number;
    cooldown_until: string | null;
    consecutive_failures: number;
    last_used_at: string | null;
    last_error_code: string | null;
    last_error_at: string | null;
    created_at: string;
  }>('SELECT id, label, key_last4, enabled, cooldown_until, consecutive_failures, last_used_at, last_error_code, last_error_at, created_at FROM provider_api_keys WHERE provider_id = ? ORDER BY created_at ASC', [provider.id]);
  const breaker = await services.db.get<{ state: string; consecutive_failures: number; open_until: string | null }>(
    'SELECT state, consecutive_failures, open_until FROM circuit_breakers WHERE provider_id = ?',
    [provider.id],
  );
  const count = await services.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM provider_models WHERE provider_id = ?', [provider.id]);
  const adapter = getAdapter(provider.kind);
  return {
    id: provider.id,
    name: provider.name,
    kind: provider.kind,
    baseUrl: provider.base_url || adapter.defaultBaseUrl,
    usesDefaultBaseUrl: !provider.base_url,
    enabled: provider.enabled === 1,
    timeoutMs: provider.timeout_ms,
    config: provider.config ? JSON.parse(provider.config) : null,
    createdAt: provider.created_at,
    updatedAt: provider.updated_at,
    keys: keys.map(publicProviderKey),
    breaker: {
      state: breaker?.state ?? 'closed',
      consecutiveFailures: breaker?.consecutive_failures ?? 0,
      openUntil: breaker?.open_until ?? null,
    },
    modelCount: Number(count?.count ?? 0),
  };
}

async function selectProviderKey(services: AppServices, providerId: string, keyId?: string) {
  const row = keyId
    ? await services.db.get<{
        id: string;
        key_ciphertext: string;
        label: string;
        enabled: number;
      }>('SELECT id, key_ciphertext, label, enabled FROM provider_api_keys WHERE id = ? AND provider_id = ?', [keyId, providerId])
    : await services.db.get<{
        id: string;
        key_ciphertext: string;
        label: string;
        enabled: number;
      }>('SELECT id, key_ciphertext, label, enabled FROM provider_api_keys WHERE provider_id = ? AND enabled = 1 ORDER BY created_at ASC LIMIT 1', [providerId]);
  if (!row) throw notFound('no provider API key is available', 'provider_key_not_found');
  return row;
}

async function serializeAlias(services: AppServices, alias: AliasRow) {
  const targets = await services.db.query<{
    target_id: string;
    priority: number;
    weight: number;
    target_enabled: number;
    model_id: string;
    provider_id: string;
    provider_name: string;
    provider_kind: ProviderRecord['kind'];
    remote_id: string;
    display_name: string;
    max_output_tokens: number | null;
    input_price_microusd_per_mtok: number | null;
    output_price_microusd_per_mtok: number | null;
  }>(
    `SELECT t.id AS target_id, t.priority, t.weight, t.enabled AS target_enabled, m.id AS model_id, p.id AS provider_id,
            p.name AS provider_name, p.kind AS provider_kind, m.remote_id, m.display_name, m.max_output_tokens,
            m.input_price_microusd_per_mtok, m.output_price_microusd_per_mtok
     FROM alias_targets t JOIN provider_models m ON m.id = t.provider_model_id JOIN providers p ON p.id = m.provider_id
     WHERE t.alias_id = ? ORDER BY t.priority ASC, t.created_at ASC`,
    [alias.id],
  );
  return {
    id: alias.id,
    name: alias.name,
    strategy: alias.strategy,
    enabled: alias.enabled === 1,
    cacheEnabled: alias.cache_enabled === null ? null : alias.cache_enabled === 1,
    cacheTtlSeconds: alias.cache_ttl_seconds,
    createdAt: alias.created_at,
    updatedAt: alias.updated_at,
    targets: targets.map((t) => ({
      id: t.target_id,
      providerModelId: t.model_id,
      providerId: t.provider_id,
      providerName: t.provider_name,
      providerKind: t.provider_kind,
      remoteId: t.remote_id,
      displayName: t.display_name,
      priority: t.priority,
      weight: t.weight,
      enabled: t.target_enabled === 1,
      maxOutputTokens: t.max_output_tokens,
      inputPriceUsdPerMtok: t.input_price_microusd_per_mtok === null ? null : t.input_price_microusd_per_mtok / 1_000_000,
      outputPriceUsdPerMtok: t.output_price_microusd_per_mtok === null ? null : t.output_price_microusd_per_mtok / 1_000_000,
    })),
  };
}

function parseAliasInput(body: Record<string, any>, requireName: boolean) {
  const result: { name?: string; strategy?: string; enabled?: number; cacheEnabled?: number | null; cacheTtlSeconds?: number | null } = {};
  if (requireName || body.name !== undefined) {
    if (typeof body.name !== 'string' || !MODEL_NAME_RE.test(body.name)) {
      throw badRequest('name must match [A-Za-z0-9._:/-]{1,100}', 'invalid_request', 'name');
    }
    result.name = body.name;
  }
  if (requireName || body.strategy !== undefined) {
    if (!ROUTING_STRATEGIES.includes(body.strategy)) {
      throw badRequest(`strategy must be one of ${ROUTING_STRATEGIES.join(', ')}`, 'invalid_request', 'strategy');
    }
    result.strategy = body.strategy;
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw badRequest('enabled must be boolean', 'invalid_request', 'enabled');
    result.enabled = body.enabled ? 1 : 0;
  }
  if (body.cacheEnabled !== undefined) {
    if (body.cacheEnabled !== null && typeof body.cacheEnabled !== 'boolean') throw badRequest('cacheEnabled must be boolean or null', 'invalid_request', 'cacheEnabled');
    result.cacheEnabled = body.cacheEnabled === null ? null : body.cacheEnabled ? 1 : 0;
  }
  if (body.cacheTtlSeconds !== undefined) {
    if (body.cacheTtlSeconds !== null && (typeof body.cacheTtlSeconds !== 'number' || !Number.isInteger(body.cacheTtlSeconds) || body.cacheTtlSeconds < 0)) {
      throw badRequest('cacheTtlSeconds must be a non-negative integer or null', 'invalid_request', 'cacheTtlSeconds');
    }
    result.cacheTtlSeconds = body.cacheTtlSeconds;
  }
  return result;
}

function parseTargets(value: unknown): Array<{ providerModelId: string; priority: number; weight: number; enabled: number }> {
  if (!Array.isArray(value) || value.length === 0) throw badRequest('targets must be a non-empty array', 'invalid_request', 'targets');
  const seen = new Set<string>();
  return value.map((raw, index) => {
    const target = asRecord(raw, `targets[${index}]`);
    if (typeof target.providerModelId !== 'string' || !target.providerModelId) throw badRequest('targets[].providerModelId is required', 'invalid_request', 'targets');
    if (seen.has(target.providerModelId)) throw badRequest('targets must not contain duplicates', 'invalid_request', 'targets');
    seen.add(target.providerModelId);
    const priority = target.priority === undefined ? index : Number(target.priority);
    const weight = target.weight === undefined ? 1 : Number(target.weight);
    if (!Number.isInteger(priority) || priority < 0) throw badRequest('targets[].priority must be a non-negative integer', 'invalid_request', 'targets');
    if (!Number.isInteger(weight) || weight < 1) throw badRequest('targets[].weight must be an integer >= 1', 'invalid_request', 'targets');
    return { providerModelId: target.providerModelId, priority, weight, enabled: target.enabled === false ? 0 : 1 };
  });
}

async function insertAliasTargets(services: AppServices, aliasId: string, targets: ReturnType<typeof parseTargets>) {
  const now = new Date().toISOString();
  for (const target of targets) {
    const model = await services.db.get('SELECT id FROM provider_models WHERE id = ?', [target.providerModelId]);
    if (!model) throw badRequest(`provider model ${target.providerModelId} does not exist`, 'invalid_request', 'targets');
    await services.db.run(
      'INSERT INTO alias_targets (id, alias_id, provider_model_id, priority, weight, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [randomUUID(), aliasId, target.providerModelId, target.priority, target.weight, target.enabled, now],
    );
  }
}

export function registerAdminRoutes(app: FastifyInstance, services: AppServices): void {
  // -------------------------------------------------------------------------
  // Client API keys
  // -------------------------------------------------------------------------
  app.get('/api/keys', async (request) => {
    const user = await requireUser(services, request);
    const rows = await services.db.query<ApiKeyRow & { owner_email: string }>(
      `SELECT k.*, u.email AS owner_email FROM api_keys k JOIN users u ON u.id = k.user_id
       ${user.role === 'admin' ? '' : 'WHERE k.user_id = ?'} ORDER BY k.created_at DESC`,
      user.role === 'admin' ? [] : [user.id],
    );
    return { items: rows.map((row) => ({ ...publicApiKey(row), ownerEmail: row.owner_email })) };
  });

  app.post('/api/keys', async (request) => {
    const user = await requireUser(services, request);
    assertSameOrigin(request);
    const body = asRecord(request.body);
    const name = requireBodyString(body, 'name', 100);
    let expiresAt: string | null = null;
    if (body.expiresAt !== undefined && body.expiresAt !== null && body.expiresAt !== '') {
      if (typeof body.expiresAt !== 'string' || Number.isNaN(Date.parse(body.expiresAt))) throw badRequest('expiresAt must be an ISO date', 'invalid_request', 'expiresAt');
      expiresAt = new Date(body.expiresAt).toISOString();
    }
    const allowedModels = parseAllowedModels(body.allowedModels) ?? null;
    const rpmLimit = optionalInteger(body.rpmLimit, 'rpmLimit', 1) ?? null;
    const tpmLimit = optionalInteger(body.tpmLimit, 'tpmLimit', 1) ?? null;
    const tokenQuota = optionalInteger(body.tokenQuota, 'tokenQuota', 1) ?? null;
    const costQuota = convertPrice(body.costQuotaUsd, 'costQuotaUsd');
    const costQuotaMicrousd = costQuota === undefined || costQuota === null ? null : costQuota;
    const generated = generateApiKey();
    const id = randomUUID();
    const now = new Date().toISOString();
    await services.db.run(
      `INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_last4, status, expires_at, allowed_models, rpm_limit, tpm_limit,
         token_quota, cost_quota_microusd, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, user.id, name, generated.prefix, hmacHash(generated.key, services.config.apiKeyPepper), generated.last4, expiresAt, allowedModels, rpmLimit, tpmLimit, tokenQuota, costQuotaMicrousd, now, now],
    );
    const row = await services.db.get<ApiKeyRow>('SELECT * FROM api_keys WHERE id = ?', [id]);
    return { key: publicApiKey(row!), secret: generated.key };
  });

  app.patch('/api/keys/:id', async (request) => {
    const user = await requireUser(services, request);
    assertSameOrigin(request);
    const params = request.params as { id: string };
    const row = await services.db.get<ApiKeyRow>('SELECT * FROM api_keys WHERE id = ?', [params.id]);
    if (!row) throw notFound('API key not found', 'api_key_not_found');
    assertKeyAccess(user, row);
    const body = asRecord(request.body);
    const name = body.name === undefined ? row.name : requireBodyString(body, 'name', 100);
    let expiresAt = row.expires_at;
    if (body.expiresAt !== undefined) {
      if (body.expiresAt === null || body.expiresAt === '') expiresAt = null;
      else if (typeof body.expiresAt !== 'string' || Number.isNaN(Date.parse(body.expiresAt))) throw badRequest('expiresAt must be an ISO date or null', 'invalid_request', 'expiresAt');
      else expiresAt = new Date(body.expiresAt).toISOString();
    }
    const allowedModels = parseAllowedModels(body.allowedModels);
    const rpmLimit = optionalInteger(body.rpmLimit, 'rpmLimit', 1);
    const tpmLimit = optionalInteger(body.tpmLimit, 'tpmLimit', 1);
    const tokenQuota = optionalInteger(body.tokenQuota, 'tokenQuota', 1);
    const costQuota = convertPrice(body.costQuotaUsd, 'costQuotaUsd');
    await services.db.run(
      `UPDATE api_keys SET name = ?, expires_at = ?, allowed_models = ?, rpm_limit = ?, tpm_limit = ?, token_quota = ?, cost_quota_microusd = ?, updated_at = ? WHERE id = ?`,
      [
        name,
        expiresAt,
        allowedModels === undefined ? row.allowed_models : allowedModels,
        rpmLimit === undefined ? row.rpm_limit : rpmLimit,
        tpmLimit === undefined ? row.tpm_limit : tpmLimit,
        tokenQuota === undefined ? row.token_quota : tokenQuota,
        costQuota === undefined ? row.cost_quota_microusd : costQuota,
        new Date().toISOString(),
        row.id,
      ],
    );
    const updated = await services.db.get<ApiKeyRow>('SELECT * FROM api_keys WHERE id = ?', [row.id]);
    return { key: publicApiKey(updated!) };
  });

  app.post('/api/keys/:id/rotate', async (request) => {
    const user = await requireUser(services, request);
    assertSameOrigin(request);
    const params = request.params as { id: string };
    const row = await services.db.get<ApiKeyRow>('SELECT * FROM api_keys WHERE id = ?', [params.id]);
    if (!row) throw notFound('API key not found', 'api_key_not_found');
    assertKeyAccess(user, row);
    if (row.status !== 'active') throw badRequest('only active API keys can be rotated', 'invalid_request');
    const generated = generateApiKey();
    const now = new Date().toISOString();
    await services.db.run(
      'UPDATE api_keys SET prefix = ?, key_hash = ?, key_last4 = ?, rotated_at = ?, updated_at = ? WHERE id = ?',
      [generated.prefix, hmacHash(generated.key, services.config.apiKeyPepper), generated.last4, now, now, row.id],
    );
    await clearCacheForApiKey(services.db, row.id);
    const updated = await services.db.get<ApiKeyRow>('SELECT * FROM api_keys WHERE id = ?', [row.id]);
    return { key: publicApiKey(updated!), secret: generated.key };
  });

  app.post('/api/keys/:id/revoke', async (request) => {
    const user = await requireUser(services, request);
    assertSameOrigin(request);
    const params = request.params as { id: string };
    const row = await services.db.get<ApiKeyRow>('SELECT * FROM api_keys WHERE id = ?', [params.id]);
    if (!row) throw notFound('API key not found', 'api_key_not_found');
    assertKeyAccess(user, row);
    const now = new Date().toISOString();
    await services.db.run("UPDATE api_keys SET status = 'revoked', revoked_at = ?, updated_at = ? WHERE id = ?", [now, now, row.id]);
    await clearCacheForApiKey(services.db, row.id);
    const updated = await services.db.get<ApiKeyRow>('SELECT * FROM api_keys WHERE id = ?', [row.id]);
    return { key: publicApiKey(updated!) };
  });

  app.get('/api/keys/:id/cache', async (request) => {
    const user = await requireUser(services, request);
    const params = request.params as { id: string };
    const row = await services.db.get<ApiKeyRow>('SELECT * FROM api_keys WHERE id = ?', [params.id]);
    if (!row) throw notFound('API key not found', 'api_key_not_found');
    assertKeyAccess(user, row);
    const stats = await services.db.get<{ entries: number; bytes: number; hits: number }>(
      'SELECT COUNT(*) AS entries, COALESCE(SUM(size_bytes), 0) AS bytes, COALESCE(SUM(hit_count), 0) AS hits FROM cache_entries WHERE api_key_id = ?',
      [row.id],
    );
    return {
      entries: Number(stats?.entries ?? 0),
      bytes: Number(stats?.bytes ?? 0),
      hits: Number(stats?.hits ?? 0),
    };
  });

  app.delete('/api/keys/:id/cache', async (request) => {
    const user = await requireUser(services, request);
    assertSameOrigin(request);
    const params = request.params as { id: string };
    const row = await services.db.get<ApiKeyRow>('SELECT * FROM api_keys WHERE id = ?', [params.id]);
    if (!row) throw notFound('API key not found', 'api_key_not_found');
    assertKeyAccess(user, row);
    const deleted = await clearCacheForApiKey(services.db, row.id);
    return { ok: true, deleted };
  });

  // -------------------------------------------------------------------------
  // Providers and upstream keys/models
  // -------------------------------------------------------------------------
  app.get('/api/providers', async (request) => {
    await requireAdmin(services, request);
    const rows = await services.db.query<ProviderRecord>('SELECT * FROM providers ORDER BY created_at ASC');
    const items = [];
    for (const row of rows) items.push(await serializeProvider(services, row));
    return { items };
  });

  app.post('/api/providers', async (request) => {
    await requireAdmin(services, request);
    assertSameOrigin(request);
    const body = asRecord(request.body);
    const name = requireBodyString(body, 'name', 100);
    const kinds = ['openai', 'anthropic', 'gemini', 'openai_compatible'];
    if (!kinds.includes(body.kind)) throw badRequest(`kind must be one of ${kinds.join(', ')}`, 'invalid_request', 'kind');
    const kind = body.kind as ProviderRecord['kind'];
    const baseUrl = cleanBaseUrl(body.baseUrl);
    if (kind === 'openai_compatible') {
      if (!baseUrl) throw badRequest('baseUrl is required for openai_compatible providers', 'invalid_request', 'baseUrl');
      try {
        validateUpstreamUrlSyntax(baseUrl, services.config);
      } catch (error) {
        throw badRequest(error instanceof Error ? error.message : 'invalid baseUrl', 'invalid_request', 'baseUrl');
      }
    } else if (baseUrl) {
      throw badRequest('baseUrl is only configurable for openai_compatible providers', 'invalid_request', 'baseUrl');
    }
    const timeoutMs = optionalInteger(body.timeoutMs, 'timeoutMs', 100);
    if (timeoutMs !== undefined && timeoutMs !== null && timeoutMs > 600000) throw badRequest('timeoutMs must be <= 600000', 'invalid_request', 'timeoutMs');
    const id = randomUUID();
    const now = new Date().toISOString();
    try {
      await services.db.run('INSERT INTO providers (id, name, kind, base_url, enabled, timeout_ms, config, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)', [
        id,
        name,
        kind,
        kind === 'openai_compatible' ? baseUrl : null,
        timeoutMs ?? null,
        body.config && typeof body.config === 'object' ? JSON.stringify(body.config) : null,
        now,
        now,
      ]);
    } catch {
      throw new AppError({ status: 409, code: 'provider_name_conflict', message: 'a provider with this name already exists' });
    }
    const provider = await getProviderOrThrow(services, id);
    return { provider: await serializeProvider(services, provider) };
  });

  app.patch('/api/providers/:id', async (request) => {
    await requireAdmin(services, request);
    assertSameOrigin(request);
    const params = request.params as { id: string };
    const provider = await getProviderOrThrow(services, params.id);
    const body = asRecord(request.body);
    const name = body.name === undefined ? provider.name : requireBodyString(body, 'name', 100);
    let enabled = provider.enabled;
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw badRequest('enabled must be boolean', 'invalid_request', 'enabled');
      enabled = body.enabled ? 1 : 0;
    }
    let timeoutMs = provider.timeout_ms;
    if (body.timeoutMs !== undefined) {
      if (body.timeoutMs === null) timeoutMs = null;
      else {
        const parsed = optionalInteger(body.timeoutMs, 'timeoutMs', 100);
        if (parsed !== undefined && parsed !== null && parsed > 600000) throw badRequest('timeoutMs must be <= 600000', 'invalid_request', 'timeoutMs');
        timeoutMs = parsed ?? null;
      }
    }
    let baseUrl = provider.base_url;
    if (body.baseUrl !== undefined) {
      const cleaned = cleanBaseUrl(body.baseUrl);
      if (provider.kind !== 'openai_compatible') throw badRequest('baseUrl is only configurable for openai_compatible providers', 'invalid_request', 'baseUrl');
      if (!cleaned) throw badRequest('baseUrl is required for openai_compatible providers', 'invalid_request', 'baseUrl');
      try {
        validateUpstreamUrlSyntax(cleaned, services.config);
      } catch (error) {
        throw badRequest(error instanceof Error ? error.message : 'invalid baseUrl', 'invalid_request', 'baseUrl');
      }
      baseUrl = cleaned;
    }
    await services.db.run('UPDATE providers SET name = ?, enabled = ?, timeout_ms = ?, base_url = ?, updated_at = ? WHERE id = ?', [
      name,
      enabled,
      timeoutMs,
      baseUrl,
      new Date().toISOString(),
      provider.id,
    ]);
    return { provider: await serializeProvider(services, await getProviderOrThrow(services, provider.id)) };
  });

  app.post('/api/providers/:id/keys', async (request) => {
    await requireAdmin(services, request);
    assertSameOrigin(request);
    const params = request.params as { id: string };
    const provider = await getProviderOrThrow(services, params.id);
    const body = asRecord(request.body);
    const label = requireBodyString(body, 'label', 100);
    const apiKey = requireBodyString(body, 'apiKey', 1000);
    const id = randomUUID();
    const now = new Date().toISOString();
    await services.db.run(
      'INSERT INTO provider_api_keys (id, provider_id, label, key_ciphertext, key_last4, enabled, consecutive_failures, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?)',
      [id, provider.id, label, encryptProviderKey(apiKey, services.config.masterKey, id), apiKey.slice(-4), now, now],
    );
    const row = await services.db.get<{
      id: string; label: string; key_last4: string; enabled: number; cooldown_until: string | null; consecutive_failures: number;
      last_used_at: string | null; last_error_code: string | null; last_error_at: string | null; created_at: string;
    }>('SELECT id, label, key_last4, enabled, cooldown_until, consecutive_failures, last_used_at, last_error_code, last_error_at, created_at FROM provider_api_keys WHERE id = ?', [id]);
    return { key: publicProviderKey(row!) };
  });

  app.patch('/api/providers/:id/keys/:keyId', async (request) => {
    await requireAdmin(services, request);
    assertSameOrigin(request);
    const params = request.params as { id: string; keyId: string };
    const provider = await getProviderOrThrow(services, params.id);
    const key = await services.db.get('SELECT id, enabled FROM provider_api_keys WHERE id = ? AND provider_id = ?', [params.keyId, provider.id]);
    if (!key) throw notFound('provider API key not found', 'provider_key_not_found');
    const body = asRecord(request.body);
    if (typeof body.enabled !== 'boolean') throw badRequest('enabled must be boolean', 'invalid_request', 'enabled');
    await services.db.run('UPDATE provider_api_keys SET enabled = ?, updated_at = ? WHERE id = ?', [body.enabled ? 1 : 0, new Date().toISOString(), params.keyId]);
    return { ok: true };
  });

  app.post('/api/providers/:id/keys/:keyId/reset', async (request) => {
    await requireAdmin(services, request);
    assertSameOrigin(request);
    const params = request.params as { id: string; keyId: string };
    const provider = await getProviderOrThrow(services, params.id);
    const key = await services.db.get('SELECT id FROM provider_api_keys WHERE id = ? AND provider_id = ?', [params.keyId, provider.id]);
    if (!key) throw notFound('provider API key not found', 'provider_key_not_found');
    await services.db.run("UPDATE provider_api_keys SET cooldown_until = NULL, consecutive_failures = 0, last_error_code = NULL, updated_at = ? WHERE id = ?", [new Date().toISOString(), params.keyId]);
    return { ok: true };
  });

  app.delete('/api/providers/:id/keys/:keyId', async (request) => {
    await requireAdmin(services, request);
    assertSameOrigin(request);
    const params = request.params as { id: string; keyId: string };
    const provider = await getProviderOrThrow(services, params.id);
    await services.db.run('DELETE FROM provider_api_keys WHERE id = ? AND provider_id = ?', [params.keyId, provider.id]);
    return { ok: true };
  });

  app.post('/api/providers/:id/test', async (request) => {
    await requireAdmin(services, request);
    assertSameOrigin(request);
    const params = request.params as { id: string };
    const provider = await getProviderOrThrow(services, params.id);
    const body = asRecord(request.body ?? {});
    const keyRow = await selectProviderKey(services, provider.id, typeof body.keyId === 'string' ? body.keyId : undefined);
    const adapter = getAdapter(provider.kind);
    const started = Date.now();
    let apiKey = '';
    try {
      apiKey = decryptProviderKey(keyRow.key_ciphertext, services.config.masterKey, keyRow.id);
      const models = await adapter.listModels({
        provider,
        apiKey,
        baseUrl: provider.base_url || adapter.defaultBaseUrl,
        config: services.config,
        signal: AbortSignal.timeout(15000),
        timeoutMs: 15000,
      });
      return { ok: true, latencyMs: Date.now() - started, modelCount: models.length, sampleModels: models.slice(0, 5) };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: { message: sanitizeErrorMessage(error, apiKey) },
      };
    }
  });

  app.post('/api/providers/:id/models/fetch', async (request) => {
    await requireAdmin(services, request);
    assertSameOrigin(request);
    const params = request.params as { id: string };
    const provider = await getProviderOrThrow(services, params.id);
    const keyRow = await selectProviderKey(services, provider.id);
    const adapter = getAdapter(provider.kind);
    const apiKey = decryptProviderKey(keyRow.key_ciphertext, services.config.masterKey, keyRow.id);
    let models;
    try {
      models = await adapter.listModels({
        provider,
        apiKey,
        baseUrl: provider.base_url || adapter.defaultBaseUrl,
        config: services.config,
        signal: AbortSignal.timeout(30000),
        timeoutMs: 30000,
      });
    } catch (error) {
      const message = sanitizeErrorMessage(error, apiKey);
      throw new AppError({ status: 502, code: 'model_fetch_failed', message, type: 'server_error' });
    }
    const now = new Date().toISOString();
    await services.db.tx(async (tx) => {
      for (const model of models) {
        const existing = await tx.get<{ id: string }>('SELECT id FROM provider_models WHERE provider_id = ? AND remote_id = ?', [provider.id, model.id]);
        if (existing) {
          await tx.run('UPDATE provider_models SET display_name = ?, last_seen_at = ?, updated_at = ? WHERE id = ?', [
            model.displayName ?? model.id,
            now,
            now,
            existing.id,
          ]);
        } else {
          await tx.run(
            `INSERT INTO provider_models (id, provider_id, remote_id, display_name, enabled, last_seen_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
            [randomUUID(), provider.id, model.id, model.displayName ?? model.id, now, now, now],
          );
        }
      }
    });
    const rows = await services.db.query<ModelRecord>('SELECT * FROM provider_models WHERE provider_id = ? ORDER BY remote_id ASC', [provider.id]);
    return { items: rows.map((row) => publicModel(row, provider)) };
  });

  app.get('/api/models', async (request) => {
    await requireAdmin(services, request);
    const rows = await services.db.query<ModelRecord & { provider_name: string; provider_kind: ProviderRecord['kind'] }>(
      `SELECT m.*, p.name AS provider_name, p.kind AS provider_kind FROM provider_models m JOIN providers p ON p.id = m.provider_id
       ORDER BY p.name ASC, m.remote_id ASC`,
    );
    return {
      items: rows.map((row) => ({
        ...publicModel(row, { name: row.provider_name, kind: row.provider_kind }),
        providerName: row.provider_name,
        providerKind: row.provider_kind,
      })),
    };
  });

  app.patch('/api/models/:id', async (request) => {
    await requireAdmin(services, request);
    assertSameOrigin(request);
    const params = request.params as { id: string };
    const model = await services.db.get<ModelRecord>('SELECT * FROM provider_models WHERE id = ?', [params.id]);
    if (!model) throw notFound('model not found', 'model_not_found');
    const body = asRecord(request.body);
    let enabled = model.enabled;
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw badRequest('enabled must be boolean', 'invalid_request', 'enabled');
      enabled = body.enabled ? 1 : 0;
    }
    const displayName = body.displayName === undefined ? model.display_name : requireBodyString(body, 'displayName', 200);
    const contextWindow = optionalInteger(body.contextWindow, 'contextWindow', 1);
    const maxOutputTokens = optionalInteger(body.maxOutputTokens, 'maxOutputTokens', 1);
    const inputPrice = convertPrice(body.inputPriceUsdPerMtok, 'inputPriceUsdPerMtok');
    const outputPrice = convertPrice(body.outputPriceUsdPerMtok, 'outputPriceUsdPerMtok');
    const cachedInputPrice = convertPrice(body.cachedInputPriceUsdPerMtok, 'cachedInputPriceUsdPerMtok');
    await services.db.run(
      `UPDATE provider_models SET display_name = ?, enabled = ?, context_window = ?, max_output_tokens = ?, input_price_microusd_per_mtok = ?,
         output_price_microusd_per_mtok = ?, cached_input_price_microusd_per_mtok = ?, updated_at = ? WHERE id = ?`,
      [
        displayName,
        enabled,
        contextWindow === undefined ? model.context_window : contextWindow,
        maxOutputTokens === undefined ? model.max_output_tokens : maxOutputTokens,
        inputPrice === undefined ? model.input_price_microusd_per_mtok : inputPrice,
        outputPrice === undefined ? model.output_price_microusd_per_mtok : outputPrice,
        cachedInputPrice === undefined ? model.cached_input_price_microusd_per_mtok : cachedInputPrice,
        new Date().toISOString(),
        model.id,
      ],
    );
    const updated = await services.db.get<ModelRecord>('SELECT * FROM provider_models WHERE id = ?', [model.id]);
    return { model: publicModel(updated!) };
  });

  // -------------------------------------------------------------------------
  // Model aliases
  // -------------------------------------------------------------------------
  app.get('/api/aliases', async (request) => {
    await requireAdmin(services, request);
    const rows = await services.db.query<AliasRow>('SELECT * FROM model_aliases ORDER BY name ASC');
    const items = [];
    for (const row of rows) items.push(await serializeAlias(services, row));
    return { items };
  });

  app.post('/api/aliases', async (request) => {
    await requireAdmin(services, request);
    assertSameOrigin(request);
    const body = asRecord(request.body);
    const parsed = parseAliasInput(body, true);
    const targets = parseTargets(body.targets);
    const id = randomUUID();
    const now = new Date().toISOString();
    try {
      await services.db.tx(async (tx) => {
        await tx.run('INSERT INTO model_aliases (id, name, strategy, enabled, cache_enabled, cache_ttl_seconds, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
          id,
          parsed.name,
          parsed.strategy,
          parsed.enabled ?? 1,
          parsed.cacheEnabled ?? null,
          parsed.cacheTtlSeconds ?? null,
          now,
          now,
        ]);
      });
      await insertAliasTargets(services, id, targets);
    } catch (error) {
      if (error instanceof AppError) {
        await services.db.run('DELETE FROM model_aliases WHERE id = ?', [id]);
        throw error;
      }
      await services.db.run('DELETE FROM model_aliases WHERE id = ?', [id]);
      throw new AppError({ status: 409, code: 'alias_name_conflict', message: 'an alias with this name already exists' });
    }
    const alias = await services.db.get<AliasRow>('SELECT * FROM model_aliases WHERE id = ?', [id]);
    return { alias: await serializeAlias(services, alias!) };
  });

  app.patch('/api/aliases/:id', async (request) => {
    await requireAdmin(services, request);
    assertSameOrigin(request);
    const params = request.params as { id: string };
    const alias = await services.db.get<AliasRow>('SELECT * FROM model_aliases WHERE id = ?', [params.id]);
    if (!alias) throw notFound('alias not found', 'alias_not_found');
    const body = asRecord(request.body);
    const parsed = parseAliasInput(body, false);
    const targets = body.targets === undefined ? undefined : parseTargets(body.targets);
    await services.db.tx(async (tx) => {
      await tx.run('UPDATE model_aliases SET name = ?, strategy = ?, enabled = ?, cache_enabled = ?, cache_ttl_seconds = ?, updated_at = ? WHERE id = ?', [
        parsed.name ?? alias.name,
        parsed.strategy ?? alias.strategy,
        parsed.enabled ?? alias.enabled,
        parsed.cacheEnabled === undefined ? alias.cache_enabled : parsed.cacheEnabled,
        parsed.cacheTtlSeconds === undefined ? alias.cache_ttl_seconds : parsed.cacheTtlSeconds,
        new Date().toISOString(),
        alias.id,
      ]);
    });
    if (targets) {
      await services.db.run('DELETE FROM alias_targets WHERE alias_id = ?', [alias.id]);
      await insertAliasTargets(services, alias.id, targets);
      await services.db.run('DELETE FROM routing_state WHERE alias_id = ?', [alias.id]);
    } else if (parsed.strategy && parsed.strategy !== alias.strategy) {
      await services.db.run('DELETE FROM routing_state WHERE alias_id = ?', [alias.id]);
    }
    await clearCacheForNamespace(services.db, cacheNamespace(alias.id));
    const updated = await services.db.get<AliasRow>('SELECT * FROM model_aliases WHERE id = ?', [alias.id]);
    return { alias: await serializeAlias(services, updated!) };
  });

  app.delete('/api/aliases/:id', async (request) => {
    await requireAdmin(services, request);
    assertSameOrigin(request);
    const params = request.params as { id: string };
    const alias = await services.db.get<AliasRow>('SELECT * FROM model_aliases WHERE id = ?', [params.id]);
    if (!alias) throw notFound('alias not found', 'alias_not_found');
    await clearCacheForNamespace(services.db, cacheNamespace(alias.id));
    await services.db.run('DELETE FROM model_aliases WHERE id = ?', [alias.id]);
    return { ok: true };
  });

  // -------------------------------------------------------------------------
  // Logs, stats, active requests, health, settings, playground
  // -------------------------------------------------------------------------
  app.get('/api/catalog', async (request) => {
    await requireUser(services, request);
    const rows = await services.db.query<{ name: string }>('SELECT name FROM model_aliases WHERE enabled = 1 ORDER BY name ASC');
    return { aliases: rows.map((row) => row.name) };
  });

  app.get('/api/logs', async (request) => {
    const user = await requireUser(services, request);
    const query = request.query as Record<string, string | undefined>;
    const limit = Math.min(200, Math.max(1, Number(query.limit || 50) || 50));
    const offset = Math.max(0, Number(query.offset || 0) || 0);
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (user.role !== 'admin') {
      conditions.push('r.user_id = ?');
      params.push(user.id);
    }
    for (const [param, column] of [
      ['status', 'r.status'],
      ['model', 'r.requested_model'],
      ['apiKeyId', 'r.api_key_id'],
      ['providerId', 'r.provider_id'],
      ['ingress', 'r.ingress'],
    ] as const) {
      if (query[param]) {
        conditions.push(`${column} = ?`);
        params.push(query[param]);
      }
    }
    if (query.from) {
      conditions.push('r.started_at >= ?');
      params.push(query.from);
    }
    if (query.to) {
      conditions.push('r.started_at <= ?');
      params.push(query.to);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const total = await services.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM requests r ${where}`, params);
    const rows = await services.db.query<Record<string, any>>(
      `SELECT r.*, u.email AS user_email, k.name AS api_key_name, k.prefix AS api_key_prefix, p.name AS provider_name
       FROM requests r LEFT JOIN users u ON u.id = r.user_id LEFT JOIN api_keys k ON k.id = r.api_key_id LEFT JOIN providers p ON p.id = r.provider_id
       ${where} ORDER BY r.started_at DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    return {
      total: Number(total?.count ?? 0),
      limit,
      offset,
      items: rows.map((row) => ({
        id: row.id,
        startedAt: row.started_at,
        completedAt: row.completed_at,
        userId: row.user_id,
        userEmail: row.user_email,
        apiKeyId: row.api_key_id,
        apiKeyName: row.api_key_name,
        apiKeyPrefix: row.api_key_prefix,
        ingress: row.ingress,
        requestedModel: row.requested_model,
        resolvedModel: row.resolved_model,
        providerId: row.provider_id,
        providerName: row.provider_name,
        stream: row.stream === 1,
        status: row.status,
        httpStatus: row.http_status,
        errorCode: row.error_code,
        errorMessage: row.error_message,
        finishReason: row.finish_reason,
        promptTokens: row.prompt_tokens,
        completionTokens: row.completion_tokens,
        cachedTokens: row.cached_tokens,
        totalTokens: row.total_tokens,
        costMicrousd: row.cost_microusd,
        priceKnown: row.price_known === 1,
        latencyMs: row.latency_ms,
        ttftMs: row.ttft_ms,
        cacheHit: row.cache_hit === 1,
        committed: row.committed === 1,
        fallbackCount: row.fallback_count,
        usageSource: row.usage_source,
        attemptCount: row.attempt_count,
      })),
    };
  });

  app.get('/api/logs/:id', async (request) => {
    const user = await requireUser(services, request);
    const params = request.params as { id: string };
    const row = await services.db.get<Record<string, any>>(
      `SELECT r.*, u.email AS user_email, k.name AS api_key_name, k.prefix AS api_key_prefix, p.name AS provider_name
       FROM requests r LEFT JOIN users u ON u.id = r.user_id LEFT JOIN api_keys k ON k.id = r.api_key_id LEFT JOIN providers p ON p.id = r.provider_id WHERE r.id = ?`,
      [params.id],
    );
    if (!row) throw notFound('request log not found', 'log_not_found');
    if (user.role !== 'admin' && row.user_id !== user.id) throw forbidden('you do not have access to this request log');
    const attempts = await services.db.query<Record<string, any>>(
      `SELECT a.*, p.name AS provider_name, m.remote_id AS remote_model_id, k.label AS provider_key_label
       FROM request_attempts a LEFT JOIN providers p ON p.id = a.provider_id LEFT JOIN provider_models m ON m.id = a.provider_model_id
       LEFT JOIN provider_api_keys k ON k.id = a.provider_api_key_id WHERE a.request_id = ? ORDER BY a.seq ASC`,
      [row.id],
    );
    return {
      request: {
        id: row.id,
        startedAt: row.started_at,
        completedAt: row.completed_at,
        userEmail: row.user_email,
        apiKeyName: row.api_key_name,
        ingress: row.ingress,
        requestedModel: row.requested_model,
        resolvedModel: row.resolved_model,
        providerId: row.provider_id,
        providerModelId: row.provider_model_id,
        providerName: row.provider_name,
        stream: row.stream === 1,
        status: row.status,
        httpStatus: row.http_status,
        errorCode: row.error_code,
        errorMessage: row.error_message,
        finishReason: row.finish_reason,
        promptTokens: row.prompt_tokens,
        completionTokens: row.completion_tokens,
        cachedTokens: row.cached_tokens,
        totalTokens: row.total_tokens,
        costMicrousd: row.cost_microusd,
        priceKnown: row.price_known === 1,
        latencyMs: row.latency_ms,
        ttftMs: row.ttft_ms,
        cacheHit: row.cache_hit === 1,
        committed: row.committed === 1,
        fallbackCount: row.fallback_count,
        usageSource: row.usage_source,
        attemptCount: row.attempt_count,
      },
      attempts: attempts.map((a) => ({
        seq: a.seq,
        providerName: a.provider_name,
        remoteModelId: a.remote_model_id,
        providerKeyLabel: a.provider_key_label,
        startedAt: a.started_at,
        finishedAt: a.finished_at,
        outcome: a.outcome,
        httpStatus: a.http_status,
        errorCode: a.error_code,
        retryAfterMs: a.retry_after_ms,
        backoffMs: a.backoff_ms,
        committed: a.committed === 1,
        upstreamRequestId: a.upstream_request_id,
      })),
    };
  });

  app.get('/api/stats/overview', async (request) => {
    const user = await requireUser(services, request);
    const query = request.query as { hours?: string };
    const hours = Number(query.hours || 24) || 24;
    return getStatsOverview(services.db, hours, user.role === 'admin' ? undefined : user.id);
  });

  app.get('/api/active', async (request) => {
    const user = await requireUser(services, request);
    const items = services.active.list().filter((item) => user.role === 'admin' || item.userId === user.id);
    return { items };
  });

  app.get('/api/health', async (request) => {
    await requireAdmin(services, request);
    const dbOk = await services.db.get<{ ok: number }>('SELECT 1 AS ok');
    const cache = await services.db.get<{ entries: number; bytes: number }>('SELECT COUNT(*) AS entries, COALESCE(SUM(size_bytes), 0) AS bytes FROM cache_entries');
    const providers = await services.db.query<{
      id: string; name: string; kind: string; enabled: number; breaker_state: string | null; open_until: string | null;
      active_keys: number; cooling_keys: number;
    }>(
      `SELECT p.id, p.name, p.kind, p.enabled,
              (SELECT state FROM circuit_breakers c WHERE c.provider_id = p.id) AS breaker_state,
              (SELECT open_until FROM circuit_breakers c WHERE c.provider_id = p.id) AS open_until,
              (SELECT COUNT(*) FROM provider_api_keys k WHERE k.provider_id = p.id AND k.enabled = 1 AND (k.cooldown_until IS NULL OR k.cooldown_until <= ?)) AS active_keys,
              (SELECT COUNT(*) FROM provider_api_keys k WHERE k.provider_id = p.id AND k.enabled = 1 AND k.cooldown_until > ?) AS cooling_keys
       FROM providers p ORDER BY p.name ASC`,
      [new Date().toISOString(), new Date().toISOString()],
    );
    return {
      status: 'ok',
      db: { ok: Number(dbOk?.ok ?? 0) === 1, dialect: services.db.dialect },
      uptimeSeconds: Math.floor(process.uptime()),
      activeRequests: services.active.list().length,
      cache: { entries: Number(cache?.entries ?? 0), bytes: Number(cache?.bytes ?? 0) },
      providers: providers.map((p) => ({
        id: p.id,
        name: p.name,
        kind: p.kind,
        enabled: p.enabled === 1,
        breakerState: p.breaker_state ?? 'closed',
        openUntil: p.open_until,
        activeKeys: Number(p.active_keys),
        coolingKeys: Number(p.cooling_keys),
      })),
    };
  });

  app.get('/api/settings', async (request) => {
    await requireAdmin(services, request);
    return { settings: await getSettings(services.db) };
  });

  app.patch('/api/settings', async (request) => {
    const admin = await requireAdmin(services, request);
    assertSameOrigin(request);
    const body = asRecord(request.body);
    const defaults = await getSettings(services.db);
    const updates: Record<string, unknown> = {};
    for (const key of EDITABLE_SETTINGS) {
      if (body[key] === undefined) continue;
      const expected = typeof (defaults as any)[key];
      if (typeof body[key] !== expected) throw badRequest(`${key} must be a ${expected}`, 'invalid_request', key);
      if (expected === 'number' && (!Number.isFinite(body[key]) || body[key] < 0)) throw badRequest(`${key} must be a non-negative number`, 'invalid_request', key);
      updates[key] = body[key];
    }
    if (updates.cacheEnabled === false) {
      // Keep existing entries but stop serving/storing new ones; admin can purge from the UI.
    }
    const settings = await updateSettings(services.db, updates, admin.id);
    return { settings };
  });

  app.post('/api/playground', async (request, reply) => {
    const user = await requireUser(services, request);
    assertSameOrigin(request);
    const body = asRecord(request.body);
    const model = requireBodyString(body, 'model', 100);
    const prompt = requireBodyString(body, 'prompt', 100000);
    const messages: Array<{ role: string; content: string }> = [];
    if (typeof body.system === 'string' && body.system.trim()) messages.push({ role: 'system', content: body.system });
    messages.push({ role: 'user', content: prompt });
    const raw: Record<string, unknown> = { model, messages, stream: false };
    if (body.maxTokens !== undefined && body.maxTokens !== null) raw.max_tokens = body.maxTokens;
    if (body.temperature !== undefined && body.temperature !== null) raw.temperature = body.temperature;
    const requestId = `req_${randomUUID()}`;
    const controller = new AbortController();
    const onClose = () => {
      if (!reply.raw.writableEnded) controller.abort();
    };
    request.raw.on('aborted', onClose);
    reply.raw.on('close', onClose);
    try {
      const output = await services.gateway.handleGeneration({
        protocol: 'openai_chat',
        rawBody: raw,
        requestId,
        apiKey: null,
        userId: user.id,
        signal: controller.signal,
        bypassQuota: true,
      });
      if (output.kind !== 'json') throw new AppError({ status: 500, code: 'internal_error', message: 'unexpected stream response from playground' });
      return { requestId, response: output.body };
    } finally {
      request.raw.off('aborted', onClose);
      reply.raw.off('close', onClose);
    }
  });
}
