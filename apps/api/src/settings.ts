import type { Db } from './db.js';

export interface AppSettings {
  cacheEnabled: boolean;
  cacheTtlSeconds: number;
  defaultMaxOutputTokens: number;
  maxAttempts: number;
  maxAttemptsPerTarget: number;
  retryBaseMs: number;
  retryMaxMs: number;
  breakerFailureThreshold: number;
  breakerCooldownMs: number;
  keyDefaultCooldownMs: number;
  maxRetryAfterWaitMs: number;
}

export const DEFAULT_SETTINGS: AppSettings = {
  cacheEnabled: false,
  cacheTtlSeconds: 3600,
  defaultMaxOutputTokens: 4096,
  maxAttempts: 8,
  maxAttemptsPerTarget: 3,
  retryBaseMs: 250,
  retryMaxMs: 8000,
  breakerFailureThreshold: 5,
  breakerCooldownMs: 30000,
  keyDefaultCooldownMs: 60000,
  maxRetryAfterWaitMs: 30000,
};

export const EDITABLE_SETTINGS: Array<keyof AppSettings> = [
  'cacheEnabled',
  'cacheTtlSeconds',
  'defaultMaxOutputTokens',
  'maxAttempts',
  'maxAttemptsPerTarget',
  'retryBaseMs',
  'retryMaxMs',
  'breakerFailureThreshold',
  'breakerCooldownMs',
  'keyDefaultCooldownMs',
  'maxRetryAfterWaitMs',
];

export async function getSettings(db: Db): Promise<AppSettings> {
  const rows = await db.query<{ key: string; value: string }>('SELECT key, value FROM settings');
  const result: AppSettings = { ...DEFAULT_SETTINGS };
  for (const row of rows) {
    if (!(row.key in DEFAULT_SETTINGS)) continue;
    try {
      const parsed = JSON.parse(row.value);
      (result as unknown as Record<string, unknown>)[row.key] = parsed;
    } catch {
      // Ignore corrupt optional setting rows and keep the safe default.
    }
  }
  return result;
}

export async function updateSettings(
  db: Db,
  updates: Partial<AppSettings>,
  actorUserId: string | null,
): Promise<AppSettings> {
  const now = new Date().toISOString();
  await db.tx(async (tx) => {
    for (const key of EDITABLE_SETTINGS) {
      if (!(key in updates)) continue;
      const value = updates[key];
      if (value === undefined) continue;
      const existing = await tx.get('SELECT key FROM settings WHERE key = ?', [key]);
      if (existing) {
        await tx.run('UPDATE settings SET value = ?, updated_at = ?, updated_by = ? WHERE key = ?', [
          JSON.stringify(value),
          now,
          actorUserId,
          key,
        ]);
      } else {
        await tx.run('INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)', [
          key,
          JSON.stringify(value),
          now,
          actorUserId,
        ]);
      }
    }
  });
  return getSettings(db);
}
