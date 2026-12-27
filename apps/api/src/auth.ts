import type { Config } from './config.js';
import { hmacHash, parseApiKeyPrefix, safeEqual } from './crypto.js';
import type { Db } from './db.js';
import { forbidden, unauthorized } from './errors.js';

export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  role: 'admin' | 'member';
  disabled_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ApiKeyRow {
  id: string;
  user_id: string;
  name: string;
  prefix: string;
  key_hash: string;
  key_last4: string;
  status: string;
  expires_at: string | null;
  allowed_models: string | null;
  rpm_limit: number | null;
  tpm_limit: number | null;
  token_quota: number | null;
  cost_quota_microusd: number | null;
  used_tokens: number;
  used_cost_microusd: number;
  reserved_tokens: number;
  reserved_cost_microusd: number;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
  rotated_at: string | null;
  revoked_at: string | null;
}

export function publicUser(user: UserRow) {
  return {
    id: user.id,
    email: user.email,
    role: user.role,
    disabledAt: user.disabled_at,
    createdAt: user.created_at,
  };
}

export function publicApiKey(key: ApiKeyRow) {
  return {
    id: key.id,
    userId: key.user_id,
    name: key.name,
    prefix: key.prefix,
    last4: key.key_last4,
    maskedKey: `kr_${key.prefix}_…${key.key_last4}`,
    status: key.status,
    expiresAt: key.expires_at,
    allowedModels: key.allowed_models ? JSON.parse(key.allowed_models) : null,
    rpmLimit: key.rpm_limit,
    tpmLimit: key.tpm_limit,
    tokenQuota: key.token_quota,
    costQuotaMicrousd: key.cost_quota_microusd,
    usedTokens: key.used_tokens,
    usedCostMicrousd: key.used_cost_microusd,
    reservedTokens: key.reserved_tokens,
    reservedCostMicrousd: key.reserved_cost_microusd,
    createdAt: key.created_at,
    lastUsedAt: key.last_used_at,
    rotatedAt: key.rotated_at,
    revokedAt: key.revoked_at,
  };
}

export function isModelAllowed(key: Pick<ApiKeyRow, 'allowed_models'>, model: string): boolean {
  if (!key.allowed_models) return true;
  try {
    const allowed = JSON.parse(key.allowed_models);
    if (!Array.isArray(allowed)) return true;
    return allowed.some((entry) => {
      if (typeof entry !== 'string') return false;
      if (entry === '*') return true;
      if (entry.endsWith('*')) return model.startsWith(entry.slice(0, -1));
      return entry === model;
    });
  } catch {
    return true;
  }
}

export async function authenticateApiKey(
  db: Db,
  rawKey: string | undefined,
  config: Config,
): Promise<ApiKeyRow> {
  if (!rawKey) throw unauthorized();
  const prefix = parseApiKeyPrefix(rawKey);
  if (!prefix) throw unauthorized();
  const key = await db.get<ApiKeyRow>('SELECT * FROM api_keys WHERE prefix = ?', [prefix]);
  if (!key) throw unauthorized();
  const expected = hmacHash(rawKey, config.apiKeyPepper);
  if (!safeEqual(expected, key.key_hash)) throw unauthorized();
  const now = new Date().toISOString();
  if (key.status !== 'active' || key.revoked_at) throw unauthorized('API key has been revoked');
  if (key.expires_at && key.expires_at <= now) throw unauthorized('API key has expired');
  await db.run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', [now, key.id]);
  key.last_used_at = now;
  return key;
}

export function assertModelAllowed(key: ApiKeyRow, model: string): void {
  if (!isModelAllowed(key, model)) {
    throw forbidden(`model "${model}" is not allowed for this API key`, 'model_not_allowed');
  }
}

export async function getSessionUser(
  db: Db,
  rawSessionToken: string | undefined,
): Promise<UserRow | undefined> {
  if (!rawSessionToken) return undefined;
  const { sha256 } = await import('./crypto.js');
  const tokenHash = sha256(rawSessionToken);
  const row = await db.get<UserRow & { session_id: string; session_expires_at: string; session_revoked_at: string | null; session_user_id: string }>(
    `SELECT u.*, s.id AS session_id, s.expires_at AS session_expires_at, s.revoked_at AS session_revoked_at, s.user_id AS session_user_id
     FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
    [tokenHash],
  );
  if (!row) return undefined;
  const now = new Date().toISOString();
  if (row.session_revoked_at || row.session_expires_at <= now) return undefined;
  if (row.disabled_at) return undefined;
  await db.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', [now, row.session_id]);
  return {
    id: row.id,
    email: row.email,
    password_hash: row.password_hash,
    role: row.role,
    disabled_at: row.disabled_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}
