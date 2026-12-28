import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  addProviderKey,
  createAlias,
  createClientKey,
  createHarness,
  createProvider,
  fetchProviderModels,
  patchModel,
  setSettings,
  type Harness,
} from '../helpers/harness.js';
import { MockUpstream } from '../helpers/mock-upstream.js';

let mock: MockUpstream;
let h: Harness;
let providerId: string;
let modelId: string;
let aliasId: string;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function sseText(raw: string): string {
  let text = '';
  for (const line of raw.split('\n')) {
    if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
    const payload = JSON.parse(line.slice(6));
    text += payload.choices?.[0]?.delta?.content ?? '';
  }
  return text;
}

beforeAll(async () => {
  mock = new MockUpstream();
  await mock.start();
  h = await createHarness();
  mock.modelIds = ['model-a'];
  providerId = await createProvider(h, { name: 'provider-a', kind: 'openai_compatible', baseUrl: `${mock.baseUrl}/openai/v1` });
  await addProviderKey(h, providerId, 'key-a1', 'sk-super-secret-upstream-key-123456');
  const models = await fetchProviderModels(h, providerId);
  modelId = models[0].id;
  await patchModel(h, modelId, {
    inputPriceUsdPerMtok: 1,
    outputPriceUsdPerMtok: 2,
    maxOutputTokens: 100,
  });
  const alias = await createAlias(h, { name: 'quota-alias', strategy: 'priority', targets: [{ providerModelId: modelId }] });
  aliasId = alias.id;
  await createAlias(h, { name: 'other-alias', strategy: 'priority', targets: [{ providerModelId: modelId }] });
});

afterAll(async () => {
  await h.close();
  await mock.close();
});

beforeEach(async () => {
  mock.onOpenAIChat = null;
  mock.resetCalls();
  await h.db.run('UPDATE provider_api_keys SET cooldown_until = NULL, consecutive_failures = 0, last_error_code = NULL');
  await h.db.run('DELETE FROM circuit_breakers');
  await h.api('PATCH', `/api/aliases/${aliasId}`, { cacheEnabled: false, cacheTtlSeconds: null }, h.adminCookie);
  await setSettings(h, {
    retryBaseMs: 5,
    retryMaxMs: 10,
    maxAttempts: 6,
    maxAttemptsPerTarget: 2,
    maxRetryAfterWaitMs: 2000,
  });
});

function chat(secret: string, content: string, extra: Record<string, unknown> = {}) {
  return h.api(
    'POST',
    '/v1/chat/completions',
    { model: 'quota-alias', messages: [{ role: 'user', content }], max_tokens: 80, ...extra },
    undefined,
    { authorization: `Bearer ${secret}` },
  );
}

describe('quota, rate limits and reservations over HTTP', () => {
  it('does not let concurrent requests overrun a token quota', async () => {
    const key = await createClientKey(h, { name: 'quota-key', tokenQuota: 150, rpmLimit: 1000 });
    mock.onOpenAIChat = async ({ body, req, reply }) => {
      await sleep(250);
      return mock.defaultOpenAIChat(req, reply, body);
    };
    const results = await Promise.all([
      chat(key.secret, 'slow'),
      chat(key.secret, 'slow'),
      chat(key.secret, 'slow'),
      chat(key.secret, 'slow'),
    ]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    const rejected = results.filter((r) => r.status !== 200);
    expect(rejected).toHaveLength(3);
    for (const r of rejected) {
      expect(r.status).toBe(429);
      expect(r.body.error.code).toBe('insufficient_quota');
      expect(r.headers.get('retry-after')).toBeTruthy();
    }
    expect(mock.count('openai_chat')).toBe(1);
    const row = await h.db.get<{ used_tokens: number; reserved_tokens: number }>('SELECT used_tokens, reserved_tokens FROM api_keys WHERE id = ?', [key.id]);
    expect(row!.reserved_tokens).toBe(0);
    expect(row!.used_tokens).toBeLessThanOrEqual(150);
    expect(row!.used_tokens).toBe(15);
  });

  it('releases the reservation when the upstream request fails, so the key can be used afterwards', async () => {
    const key = await createClientKey(h, { name: 'release-key', tokenQuota: 150, rpmLimit: 1000 });
    mock.onOpenAIChat = async ({ reply }) => {
      reply.code(500);
      return { error: { message: 'boom', type: 'server_error' } };
    };
    const failed = await chat(key.secret, 'will fail');
    expect(failed.status).toBe(502);
    const row = await h.db.get<{ used_tokens: number; reserved_tokens: number }>('SELECT used_tokens, reserved_tokens FROM api_keys WHERE id = ?', [key.id]);
    expect(row).toEqual({ used_tokens: 0, reserved_tokens: 0 });

    mock.onOpenAIChat = null;
    const ok = await chat(key.secret, 'now works');
    expect(ok.status).toBe(200);
  });

  it('enforces RPM and returns Retry-After', async () => {
    const key = await createClientKey(h, { name: 'rpm-key', rpmLimit: 2 });
    expect((await chat(key.secret, 'one')).status).toBe(200);
    expect((await chat(key.secret, 'two')).status).toBe(200);
    const third = await chat(key.secret, 'three');
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('rate_limit_exceeded');
    expect(Number(third.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(Number(third.headers.get('retry-after'))).toBeLessThanOrEqual(60);
  });

  it('reports p50 and p95 latency in the overview statistics', async () => {
    const { randomUUID } = await import('node:crypto');
    const { sha256 } = await import('../../src/crypto.js');
    const token = 'stats-test-session-token';
    const userId = 'stats-user';
    const now = new Date();
    const nowIso = now.toISOString();
    await h.db.run(
      'INSERT INTO users (id, email, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      [userId, 'stats@example.com', 'not-used', 'member', nowIso, nowIso],
    );
    await h.db.run(
      'INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
      [randomUUID(), userId, sha256(token), new Date(now.getTime() + 3600_000).toISOString(), nowIso, nowIso],
    );
    const start = Date.now() - 60_000;
    for (const [index, latency] of [100, 200, 300, 400].entries()) {
      await h.db.run(
        `INSERT INTO requests (id, started_at, user_id, ingress, requested_model, stream, status, latency_ms)
         VALUES (?, ?, ?, 'openai_chat', 'quota-alias', 0, 'success', ?)`,
        [`req-percentile-${index}`, new Date(start + index * 1000).toISOString(), userId, latency],
      );
    }
    const res = await h.api('GET', '/api/stats/overview?hours=1', undefined, `kyoo_session=${token}`);
    expect(res.status).toBe(200);
    expect(res.body.totals.requests).toBe(4);
    expect(res.body.totals.p50LatencyMs).toBe(200);
    expect(res.body.totals.p95LatencyMs).toBe(400);
    await h.db.run('DELETE FROM requests WHERE user_id = ?', [userId]);
    await h.db.run('DELETE FROM users WHERE id = ?', [userId]);
  });

  it('enforces cost quota, records cost from model prices, and refuses unknown prices when a cost quota is set', async () => {
    const tooSmall = await createClientKey(h, { name: 'cost-small', costQuotaUsd: 0.0001, rpmLimit: 1000 });
    const rejected = await chat(tooSmall.secret, 'cost test');
    expect(rejected.status).toBe(429);
    expect(rejected.body.error.code).toBe('insufficient_quota');

    const enough = await createClientKey(h, { name: 'cost-ok', costQuotaUsd: 0.00025, rpmLimit: 1000 });
    const ok = await chat(enough.secret, 'cost test');
    expect(ok.status).toBe(200);
    const detail = await h.api('GET', `/api/logs/${ok.headers.get('x-request-id')}`, undefined, h.adminCookie);
    expect(detail.body.request.costMicrousd).toBe(20);
    expect(detail.body.request.priceKnown).toBe(true);
    const row = await h.db.get<{ used_cost_microusd: number }>('SELECT used_cost_microusd FROM api_keys WHERE id = ?', [enough.id]);
    expect(row!.used_cost_microusd).toBe(20);

    // A model without a price cannot be used with a cost-quota key.
    await patchModel(h, modelId, { inputPriceUsdPerMtok: null, outputPriceUsdPerMtok: null });
    const unknownPrice = await chat(enough.secret, 'cost test');
    expect(unknownPrice.status).toBe(503);
    expect(unknownPrice.body.error.code).toBe('pricing_unknown');
    await patchModel(h, modelId, { inputPriceUsdPerMtok: 1, outputPriceUsdPerMtok: 2 });
  });
});

describe('exact-match cache', () => {
  it('is isolated per API key, only stores ciphertext, expires by TTL, and can be purged', async () => {
    await h.api('PATCH', `/api/aliases/${aliasId}`, { cacheEnabled: true, cacheTtlSeconds: 60 }, h.adminCookie);
    const keyA = await createClientKey(h, { name: 'cache-a', rpmLimit: 1000 });
    const keyB = await createClientKey(h, { name: 'cache-b', rpmLimit: 1000 });

    const first = await chat(keyA.secret, 'cache me');
    expect(first.status).toBe(200);
    expect(mock.count('openai_chat')).toBe(1);
    const second = await chat(keyA.secret, 'cache me');
    expect(second.status).toBe(200);
    expect(second.body.choices[0].message.content).toBe(first.body.choices[0].message.content);
    expect(mock.count('openai_chat')).toBe(1);
    const secondLog = await h.api('GET', `/api/logs/${second.headers.get('x-request-id')}`, undefined, h.adminCookie);
    expect(secondLog.body.request.cacheHit).toBe(true);
    expect(secondLog.body.request.costMicrousd).toBe(0);
    expect(secondLog.body.request.usageSource).toBe('cache');
    expect(secondLog.body.request.totalTokens).toBe(15);

    // A streaming request with the same canonical prompt hits the cached response and is replayed as SSE.
    const streamHit = await chat(keyA.secret, 'cache me', { stream: true });
    expect(streamHit.status).toBe(200);
    expect(streamHit.headers.get('content-type')).toContain('text/event-stream');
    expect(sseText(streamHit.text)).toBe('mock-openai(model-a): cache me');
    expect(streamHit.text).toContain('data: [DONE]');
    expect(mock.count('openai_chat')).toBe(1);
    const streamHitLog = await h.api('GET', `/api/logs/${streamHit.headers.get('x-request-id')}`, undefined, h.adminCookie);
    expect(streamHitLog.body.request.cacheHit).toBe(true);

    const otherKey = await chat(keyB.secret, 'cache me');
    expect(otherKey.status).toBe(200);
    expect(mock.count('openai_chat')).toBe(2);
    const otherLog = await h.api('GET', `/api/logs/${otherKey.headers.get('x-request-id')}`, undefined, h.adminCookie);
    expect(otherLog.body.request.cacheHit).toBe(false);

    const differentPrompt = await chat(keyA.secret, 'different');
    expect(differentPrompt.status).toBe(200);
    expect(mock.count('openai_chat')).toBe(3);

    // Neither request log rows nor encrypted cache bodies contain prompts/responses in clear text.
    const requestRows = await h.db.query<Record<string, unknown>>('SELECT * FROM requests');
    const serializedLogs = JSON.stringify(requestRows);
    expect(serializedLogs).not.toContain('cache me');
    expect(serializedLogs).not.toContain('mock-openai');
    const cacheRows = await h.db.query<{ body_ciphertext: string }>('SELECT body_ciphertext FROM cache_entries');
    expect(cacheRows.length).toBeGreaterThanOrEqual(1);
    for (const row of cacheRows) {
      expect(row.body_ciphertext).not.toContain('mock-openai');
      expect(row.body_ciphertext).not.toContain('cache me');
    }

    const cacheStats = await h.api('GET', `/api/keys/${keyA.id}/cache`, undefined, h.adminCookie);
    expect(cacheStats.body.entries).toBe(2);
    expect(cacheStats.body.hits).toBe(2);

    const purged = await h.api('DELETE', `/api/keys/${keyA.id}/cache`, undefined, h.adminCookie);
    expect(purged.status).toBe(200);
    expect(purged.body.deleted).toBe(2);
    const before = mock.count('openai_chat');
    const afterPurge = await chat(keyA.secret, 'cache me');
    expect(afterPurge.status).toBe(200);
    expect(mock.count('openai_chat')).toBe(before + 1);

    // Force expiry and confirm the next call goes upstream.
    await h.db.run('UPDATE cache_entries SET expires_at = ? WHERE api_key_id = ?', [new Date(Date.now() - 1000).toISOString(), keyA.id]);
    const beforeExpired = mock.count('openai_chat');
    const afterExpiry = await chat(keyA.secret, 'cache me');
    expect(afterExpiry.status).toBe(200);
    expect(mock.count('openai_chat')).toBe(beforeExpired + 1);
    const afterExpiryLog = await h.api('GET', `/api/logs/${afterExpiry.headers.get('x-request-id')}`, undefined, h.adminCookie);
    expect(afterExpiryLog.body.request.cacheHit).toBe(false);
  });

  it('caches a streaming response and replays it as SSE for the same key', async () => {
    await h.api('PATCH', `/api/aliases/${aliasId}`, { cacheEnabled: true, cacheTtlSeconds: 60 }, h.adminCookie);
    const key = await createClientKey(h, { name: 'cache-stream', rpmLimit: 1000 });
    const first = await chat(key.secret, 'stream cache please', { stream: true });
    expect(first.status).toBe(200);
    expect(sseText(first.text)).toBe('mock-openai(model-a): stream cache please');
    const callsAfterFirst = mock.count('openai_chat');
    const second = await chat(key.secret, 'stream cache please', { stream: true });
    expect(second.status).toBe(200);
    expect(sseText(second.text)).toBe('mock-openai(model-a): stream cache please');
    expect(second.text).toContain('data: [DONE]');
    expect(mock.count('openai_chat')).toBe(callsAfterFirst);
    const log = await h.api('GET', `/api/logs/${second.headers.get('x-request-id')}`, undefined, h.adminCookie);
    expect(log.body.request.cacheHit).toBe(true);
    expect(log.body.request.usageSource).toBe('cache');
    expect(log.body.request.costMicrousd).toBe(0);
  });

  it('does not cache failed responses', async () => {
    await h.api('PATCH', `/api/aliases/${aliasId}`, { cacheEnabled: true, cacheTtlSeconds: 60 }, h.adminCookie);
    const key = await createClientKey(h, { name: 'cache-fail', rpmLimit: 1000 });
    mock.onOpenAIChat = async ({ reply }) => {
      reply.code(500);
      return { error: { message: 'boom', type: 'server_error' } };
    };
    const failed = await chat(key.secret, 'no cache');
    expect(failed.status).toBe(502);
    const count = await h.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM cache_entries WHERE api_key_id = ?', [key.id]);
    expect(Number(count!.count)).toBe(0);
  });
});

describe('API key lifecycle, roles and invitations', () => {
  it('enforces model allowlists, rotation, expiry and revocation', async () => {
    const key = await createClientKey(h, {
      name: 'restricted',
      allowedModels: ['quota-alias'],
      rpmLimit: 1000,
    });
    const allowed = await chat(key.secret, 'allowed');
    expect(allowed.status).toBe(200);

    const denied = await h.api(
      'POST',
      '/v1/chat/completions',
      { model: 'other-alias', messages: [{ role: 'user', content: 'denied' }] },
      undefined,
      { authorization: `Bearer ${key.secret}` },
    );
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('model_not_allowed');

    const rotated = await h.api('POST', `/api/keys/${key.id}/rotate`, {}, h.adminCookie);
    expect(rotated.status).toBe(200);
    expect(rotated.body.secret).not.toBe(key.secret);
    expect(rotated.body.key.prefix).not.toBe(key.secret.split('_')[1]);
    expect((await chat(key.secret, 'old secret')).status).toBe(401);
    expect((await chat(rotated.body.secret, 'new secret')).status).toBe(200);
    // Restriction survives rotation.
    const stillDenied = await h.api(
      'POST',
      '/v1/chat/completions',
      { model: 'other-alias', messages: [{ role: 'user', content: 'denied' }] },
      undefined,
      { authorization: `Bearer ${rotated.body.secret}` },
    );
    expect(stillDenied.status).toBe(403);

    const expired = await createClientKey(h, { name: 'expired-key', expiresAt: new Date(Date.now() - 60_000).toISOString() });
    const expiredRes = await chat(expired.secret, 'expired');
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.body.error.message).toContain('expired');

    const revoked = await h.api('POST', `/api/keys/${key.id}/revoke`, {}, h.adminCookie);
    expect(revoked.status).toBe(200);
    expect(revoked.body.key.status).toBe('revoked');
    const revokedRes = await chat(rotated.body.secret, 'revoked');
    expect(revokedRes.status).toBe(401);
    expect(revokedRes.body.error.message).toContain('revoked');
  });

  it('supports invitations and separates member from admin permissions', async () => {
    const invitation = await h.api('POST', '/api/invitations', { email: 'member@example.com', role: 'member' }, h.adminCookie);
    expect(invitation.status).toBe(200);
    expect(invitation.body.invitePath).toContain('/invite#token=');
    expect(invitation.body.invitePath).not.toContain('?');

    // Invitation tokens are stored hashed.
    const stored = await h.db.get<{ token_hash: string }>('SELECT token_hash FROM invitations WHERE id = ?', [invitation.body.invitation.id]);
    expect(stored!.token_hash).not.toBe(invitation.body.token);
    expect(stored!.token_hash).toHaveLength(64);

    const accepted = await h.api('POST', '/api/auth/accept-invite', {
      token: invitation.body.token,
      password: 'member-pass-123',
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body.user).toMatchObject({ email: 'member@example.com', role: 'member' });
    const memberCookie = (accepted.headers.get('set-cookie') ?? '').split(';')[0];
    expect(memberCookie.startsWith('kyoo_session=')).toBe(true);

    // Invite cannot be reused.
    const reuse = await h.api('POST', '/api/auth/accept-invite', { token: invitation.body.token, password: 'another-pass-123' });
    expect(reuse.status).toBe(400);

    expect((await h.api('GET', '/api/providers', undefined, memberCookie)).status).toBe(403);
    expect((await h.api('GET', '/api/users', undefined, memberCookie)).status).toBe(403);
    expect((await h.api('GET', '/api/settings', undefined, memberCookie)).status).toBe(403);
    const memberKeys = await h.api('GET', '/api/keys', undefined, memberCookie);
    expect(memberKeys.status).toBe(200);
    expect(memberKeys.body.items).toEqual([]);
    const created = await h.api('POST', '/api/keys', { name: 'member-own-key' }, memberCookie);
    expect(created.status).toBe(200);
    expect(created.body.secret).toMatch(/^kr_/);
    const ownKeys = await h.api('GET', '/api/keys', undefined, memberCookie);
    expect(ownKeys.body.items).toHaveLength(1);
    expect(ownKeys.body.items[0].ownerEmail).toBe('member@example.com');

    const users = await h.api('GET', '/api/users', undefined, h.adminCookie);
    expect(users.body.items.map((u: any) => u.email).sort()).toEqual(['admin@example.com', 'member@example.com']);
  });

  it('never returns upstream key material from provider APIs', async () => {
    const res = await h.api('GET', '/api/providers', undefined, h.adminCookie);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('sk-super-secret-upstream-key-123456');
    expect(res.text).not.toContain('key_ciphertext');
    expect(res.text).not.toContain('v1.');
    const row = await h.db.get<{ key_ciphertext: string }>('SELECT key_ciphertext FROM provider_api_keys LIMIT 1');
    expect(row!.key_ciphertext).toMatch(/^v1\./);
    expect(row!.key_ciphertext).not.toContain('sk-super-secret-upstream-key-123456');
  });
});
