export type Dialect = 'sqlite' | 'postgres';

export interface Migration {
  name: string;
  statements: string[];
}

function schemaStatements(dialect: Dialect): string[] {
  const INT = dialect === 'postgres' ? 'BIGINT' : 'INTEGER';
  return [
    `CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL,
      disabled_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS invitations (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      role TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      accepted_at TEXT,
      accepted_by TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT,
      revoked_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      prefix TEXT NOT NULL UNIQUE,
      key_hash TEXT NOT NULL,
      key_last4 TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      expires_at TEXT,
      allowed_models TEXT,
      rpm_limit ${INT},
      tpm_limit ${INT},
      token_quota ${INT},
      cost_quota_microusd ${INT},
      used_tokens ${INT} NOT NULL DEFAULT 0,
      used_cost_microusd ${INT} NOT NULL DEFAULT 0,
      reserved_tokens ${INT} NOT NULL DEFAULT 0,
      reserved_cost_microusd ${INT} NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_used_at TEXT,
      rotated_at TEXT,
      revoked_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS quota_reservations (
      id TEXT PRIMARY KEY,
      api_key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL UNIQUE,
      reserved_tokens ${INT} NOT NULL,
      reserved_cost_microusd ${INT} NOT NULL,
      expires_at TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at TEXT NOT NULL,
      settled_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS rate_limit_windows (
      api_key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
      window_start ${INT} NOT NULL,
      requests ${INT} NOT NULL DEFAULT 0,
      tokens ${INT} NOT NULL DEFAULT 0,
      reserved_tokens ${INT} NOT NULL DEFAULT 0,
      PRIMARY KEY (api_key_id, window_start)
    )`,
    `CREATE TABLE IF NOT EXISTS providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      base_url TEXT,
      enabled ${INT} NOT NULL DEFAULT 1,
      timeout_ms ${INT},
      config TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS provider_api_keys (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
      label TEXT NOT NULL,
      key_ciphertext TEXT NOT NULL,
      key_last4 TEXT NOT NULL,
      enabled ${INT} NOT NULL DEFAULT 1,
      cooldown_until TEXT,
      consecutive_failures ${INT} NOT NULL DEFAULT 0,
      last_used_at TEXT,
      last_error_code TEXT,
      last_error_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS provider_models (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
      remote_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      context_window ${INT},
      max_output_tokens ${INT},
      input_price_microusd_per_mtok ${INT},
      output_price_microusd_per_mtok ${INT},
      cached_input_price_microusd_per_mtok ${INT},
      enabled ${INT} NOT NULL DEFAULT 1,
      last_seen_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (provider_id, remote_id)
    )`,
    `CREATE TABLE IF NOT EXISTS model_aliases (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      strategy TEXT NOT NULL,
      enabled ${INT} NOT NULL DEFAULT 1,
      cache_enabled ${INT},
      cache_ttl_seconds ${INT},
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS alias_targets (
      id TEXT PRIMARY KEY,
      alias_id TEXT NOT NULL REFERENCES model_aliases(id) ON DELETE CASCADE,
      provider_model_id TEXT NOT NULL REFERENCES provider_models(id) ON DELETE CASCADE,
      priority ${INT} NOT NULL DEFAULT 0,
      weight ${INT} NOT NULL DEFAULT 1,
      enabled ${INT} NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      UNIQUE (alias_id, provider_model_id)
    )`,
    `CREATE TABLE IF NOT EXISTS routing_state (
      alias_id TEXT PRIMARY KEY REFERENCES model_aliases(id) ON DELETE CASCADE,
      rr_cursor ${INT} NOT NULL DEFAULT 0,
      swrr_weights TEXT,
      updated_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS circuit_breakers (
      provider_id TEXT PRIMARY KEY REFERENCES providers(id) ON DELETE CASCADE,
      state TEXT NOT NULL DEFAULT 'closed',
      consecutive_failures ${INT} NOT NULL DEFAULT 0,
      open_until TEXT,
      updated_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS requests (
      id TEXT PRIMARY KEY,
      started_at TEXT NOT NULL,
      completed_at TEXT,
      user_id TEXT,
      api_key_id TEXT,
      ingress TEXT NOT NULL,
      requested_model TEXT NOT NULL,
      alias_id TEXT,
      resolved_model TEXT,
      provider_id TEXT,
      provider_model_id TEXT,
      stream ${INT} NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      http_status INTEGER,
      error_code TEXT,
      error_message TEXT,
      finish_reason TEXT,
      prompt_tokens ${INT},
      completion_tokens ${INT},
      cached_tokens ${INT},
      total_tokens ${INT},
      cost_microusd ${INT},
      price_known ${INT} NOT NULL DEFAULT 0,
      latency_ms ${INT},
      ttft_ms ${INT},
      cache_hit ${INT} NOT NULL DEFAULT 0,
      committed ${INT} NOT NULL DEFAULT 0,
      fallback_count ${INT} NOT NULL DEFAULT 0,
      usage_source TEXT,
      attempt_count ${INT} NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS request_attempts (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL,
      seq ${INT} NOT NULL,
      provider_id TEXT,
      provider_api_key_id TEXT,
      provider_model_id TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      outcome TEXT NOT NULL,
      http_status INTEGER,
      error_code TEXT,
      retry_after_ms ${INT},
      backoff_ms ${INT},
      committed ${INT} NOT NULL DEFAULT 0,
      upstream_request_id TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS cache_entries (
      api_key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
      key_hash TEXT NOT NULL,
      namespace TEXT NOT NULL,
      content_type TEXT NOT NULL,
      body_ciphertext TEXT NOT NULL,
      size_bytes ${INT} NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_hit_at TEXT,
      hit_count ${INT} NOT NULL DEFAULT 0,
      PRIMARY KEY (api_key_id, key_hash)
    )`,
    `CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      actor_user_id TEXT,
      action TEXT NOT NULL,
      entity_type TEXT,
      entity_id TEXT,
      metadata TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_requests_started_at ON requests(started_at)`,
    `CREATE INDEX IF NOT EXISTS idx_requests_api_key ON requests(api_key_id, started_at)`,
    `CREATE INDEX IF NOT EXISTS idx_requests_status ON requests(status)`,
    `CREATE INDEX IF NOT EXISTS idx_request_attempts_request ON request_attempts(request_id, seq)`,
    `CREATE INDEX IF NOT EXISTS idx_cache_expires ON cache_entries(expires_at)`,
    `CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_provider_models_provider ON provider_models(provider_id)`,
  ];
}

export function getMigrations(dialect: Dialect): Migration[] {
  return [{ name: '0001_initial', statements: schemaStatements(dialect) }];
}
