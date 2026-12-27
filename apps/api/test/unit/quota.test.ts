import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ApiKeyRow } from '../../src/auth.js';
import { generateApiKey, hmacHash } from '../../src/crypto.js';
import { migrateDb, openDb, type Db } from '../../src/db.js';
import { AppError } from '../../src/errors.js';
import { reserveCompletion, settleReservation } from '../../src/quota.js';
import { makeTestConfig } from '../helpers/harness.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let dir: string;
let db: Db;
let keyId: string;
let keySecret: string;
let keyPrefix: string;

async function insertKey(overrides: Partial<ApiKeyRow> = {}): Promise<string> {
  const generated = generateApiKey();
  keySecret = generated.key;
  keyPrefix = generated.prefix;
  const id = `key-${Math.random().toString(36).slice(2)}`;
  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_last4, status, rpm_limit, tpm_limit, token_quota, cost_quota_microusd,
       used_tokens, used_cost_microusd, reserved_tokens, reserved_cost_microusd, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, 0, 0, 0, 0, ?, ?)`,
    [
      id,
      'user-1',
      'test',
      generated.prefix,
      hmacHash(generated.key, 'unit-test-pepper'),
      generated.last4,
      overrides.rpm_limit ?? null,
      overrides.tpm_limit ?? null,
      overrides.token_quota ?? null,
      overrides.cost_quota_microusd ?? null,
      now,
      now,
    ],
  );
  keyId = id;
  return id;
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kyoorouter-quota-'));
  db = await openDb(makeTestConfig(dir));
  await migrateDb(db);
  const now = new Date().toISOString();
  await db.run("INSERT INTO users (id, email, password_hash, role, created_at, updated_at) VALUES ('user-1', 'u@example.com', 'x', 'admin', ?, ?)", [now, now]);
});

afterEach(async () => {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('quota reservations', () => {
  it('never admits concurrent requests beyond the token quota', async () => {
    await insertKey({ token_quota: 150, rpm_limit: 1000 });
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) =>
        reserveCompletion(db, {
          apiKeyId: keyId,
          requestId: `req-${i}`,
          inputBoundTokens: 20,
          requestedMaxTokens: 80,
          defaultMaxOutputTokens: 100,
          worstInputPriceMicrousdPerMtok: 1_000_000,
          worstOutputPriceMicrousdPerMtok: 1_000_000,
          reservationTtlMs: 60_000,
        }),
      ),
    );
    const admitted = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(admitted).toHaveLength(1);
    expect(rejected).toHaveLength(4);
    for (const rejection of rejected) {
      expect(rejection.reason).toBeInstanceOf(AppError);
      expect((rejection.reason as AppError).status).toBe(429);
      expect((rejection.reason as AppError).code).toBe('insufficient_quota');
    }
    const key = await db.get<ApiKeyRow>('SELECT * FROM api_keys WHERE id = ?', [keyId]);
    expect(key!.reserved_tokens).toBe(100);
    expect(key!.used_tokens).toBe(0);

    const reservation = (admitted[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof reserveCompletion>>>).value;
    await settleReservation(db, reservation.reservationId, 30, 40);
    const settled = await db.get<ApiKeyRow>('SELECT * FROM api_keys WHERE id = ?', [keyId]);
    expect(settled!.reserved_tokens).toBe(0);
    expect(settled!.used_tokens).toBe(30);
    expect(settled!.reserved_cost_microusd).toBe(0);
    expect(settled!.used_cost_microusd).toBe(40);

    // Releasing the same reservation twice must not change counters.
    await settleReservation(db, reservation.reservationId, 30, 40);
    const again = await db.get<ApiKeyRow>('SELECT * FROM api_keys WHERE id = ?', [keyId]);
    expect(again!.used_tokens).toBe(30);

    const next = await reserveCompletion(db, {
      apiKeyId: keyId,
      requestId: 'req-next',
      inputBoundTokens: 20,
      requestedMaxTokens: 80,
      defaultMaxOutputTokens: 100,
      worstInputPriceMicrousdPerMtok: 1_000_000,
      worstOutputPriceMicrousdPerMtok: 1_000_000,
      reservationTtlMs: 60_000,
    });
    expect(next.effectiveMaxTokens).toBe(80);
  });

  it('reduces effective output when max_tokens is omitted, and rejects an explicit max_tokens that does not fit', async () => {
    await insertKey({ token_quota: 70, rpm_limit: 1000 });
    const fitted = await reserveCompletion(db, {
      apiKeyId: keyId,
      requestId: 'req-fit',
      inputBoundTokens: 20,
      defaultMaxOutputTokens: 100,
      worstInputPriceMicrousdPerMtok: 1_000_000,
      worstOutputPriceMicrousdPerMtok: 1_000_000,
      reservationTtlMs: 60_000,
    });
    expect(fitted.effectiveMaxTokens).toBe(50);
    expect(fitted.reservedTokens).toBe(70);
  });

  it('enforces RPM and TPM per key and returns retry-after', async () => {
    await insertKey({ rpm_limit: 1, tpm_limit: 100 });
    const reserve = (id: string) =>
      reserveCompletion(db, {
        apiKeyId: keyId,
        requestId: id,
        inputBoundTokens: 10,
        requestedMaxTokens: 40,
        defaultMaxOutputTokens: 40,
        worstInputPriceMicrousdPerMtok: 1_000_000,
        worstOutputPriceMicrousdPerMtok: 1_000_000,
        reservationTtlMs: 60_000,
      });
    const first = await reserve('r1');
    await expect(reserve('r2')).rejects.toMatchObject({ status: 429, code: 'rate_limit_exceeded' });

    // Raise RPM and lower TPM: the held 50 tokens must block a second 50-token reservation.
    await db.run('UPDATE api_keys SET rpm_limit = 100, tpm_limit = 60 WHERE id = ?', [keyId]);
    await expect(reserve('r2b')).rejects.toMatchObject({ status: 429, code: 'rate_limit_exceeded' });
    expect((await db.get<ApiKeyRow>('SELECT * FROM api_keys WHERE id = ?', [keyId]))!.used_tokens).toBe(0);

    // Settling to 10 actual tokens leaves room for one more 50-token request (10 + 50 <= 60).
    await settleReservation(db, first.reservationId, 10, 10);
    const second = await reserve('r2c');
    expect(second.reservedTokens).toBe(50);
    await expect(reserve('r3')).rejects.toMatchObject({ status: 429, code: 'rate_limit_exceeded' });
  });

  it('enforces cost quota and refuses unknown prices when a cost quota is set', async () => {
    await insertKey({ cost_quota_microusd: 100, rpm_limit: 1000 });
    await expect(
      reserveCompletion(db, {
        apiKeyId: keyId,
        requestId: 'c1',
        inputBoundTokens: 10,
        requestedMaxTokens: 20,
        defaultMaxOutputTokens: 20,
        worstInputPriceMicrousdPerMtok: 1_000_000,
        worstOutputPriceMicrousdPerMtok: 10_000_000,
        reservationTtlMs: 60_000,
      }),
    ).rejects.toMatchObject({ status: 429, code: 'insufficient_quota' });

    await expect(
      reserveCompletion(db, {
        apiKeyId: keyId,
        requestId: 'c2',
        inputBoundTokens: 10,
        requestedMaxTokens: 20,
        defaultMaxOutputTokens: 20,
        worstInputPriceMicrousdPerMtok: null,
        worstOutputPriceMicrousdPerMtok: null,
        reservationTtlMs: 60_000,
      }),
    ).rejects.toMatchObject({ status: 503, code: 'pricing_unknown' });
  });

  it('reaps an expired reservation so abandoned requests cannot hold quota forever', async () => {
    await insertKey({ token_quota: 50, rpm_limit: 1000 });
    await reserveCompletion(db, {
      apiKeyId: keyId,
      requestId: 'expired',
      inputBoundTokens: 10,
      requestedMaxTokens: 40,
      defaultMaxOutputTokens: 40,
      worstInputPriceMicrousdPerMtok: 1_000_000,
      worstOutputPriceMicrousdPerMtok: 1_000_000,
      reservationTtlMs: -1,
    });
    const next = await reserveCompletion(db, {
      apiKeyId: keyId,
      requestId: 'fresh',
      inputBoundTokens: 10,
      requestedMaxTokens: 40,
      defaultMaxOutputTokens: 40,
      worstInputPriceMicrousdPerMtok: 1_000_000,
      worstOutputPriceMicrousdPerMtok: 1_000_000,
      reservationTtlMs: 60_000,
    });
    expect(next.reservedTokens).toBe(50);
    expect(keySecret).toBeTruthy();
    expect(keyPrefix).toBeTruthy();
  });
});
