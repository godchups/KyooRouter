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
let providerA: string;
let providerB: string;
let providerC: string;
let modelA: string;
let modelB: string;
let modelC: string;
let keyA2: string;
let clientSecret: string;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeAll(async () => {
  mock = new MockUpstream();
  await mock.start();
  h = await createHarness();

  mock.modelIds = ['model-a'];
  providerA = await createProvider(h, { name: 'provider-a', kind: 'openai_compatible', baseUrl: `${mock.baseUrl}/openai/v1` });
  await addProviderKey(h, providerA, 'key-a1', 'sk-key-a1-000000');
  keyA2 = await addProviderKey(h, providerA, 'key-a2', 'sk-key-a2-000000');
  const modelsA = await fetchProviderModels(h, providerA);
  modelA = modelsA[0].id;

  mock.modelIds = ['model-b'];
  providerB = await createProvider(h, { name: 'provider-b', kind: 'openai_compatible', baseUrl: `${mock.baseUrl}/openai/v1` });
  await addProviderKey(h, providerB, 'key-b1', 'sk-key-b1-000000');
  const modelsB = await fetchProviderModels(h, providerB);
  modelB = modelsB[0].id;

  mock.modelIds = ['model-c'];
  providerC = await createProvider(h, { name: 'provider-c', kind: 'openai_compatible', baseUrl: `${mock.baseUrl}/openai/v1` });
  await addProviderKey(h, providerC, 'key-c1', 'sk-key-c1-000000');
  const modelsC = await fetchProviderModels(h, providerC);
  modelC = modelsC[0].id;

  for (const id of [modelA, modelB, modelC]) {
    await patchModel(h, id, { inputPriceUsdPerMtok: 1, outputPriceUsdPerMtok: 2, maxOutputTokens: 100 });
  }

  await createAlias(h, {
    name: 'fallback-alias',
    strategy: 'priority',
    targets: [
      { providerModelId: modelA, priority: 0 },
      { providerModelId: modelB, priority: 1 },
    ],
  });
  await createAlias(h, {
    name: 'a-only',
    strategy: 'priority',
    targets: [{ providerModelId: modelA }],
  });
  await createAlias(h, {
    name: 'c-only',
    strategy: 'priority',
    targets: [{ providerModelId: modelC }],
  });
  clientSecret = (await createClientKey(h, { name: 'routing-client', rpmLimit: 10000 })).secret;
});

afterAll(async () => {
  await h.close();
  await mock.close();
});

beforeEach(async () => {
  mock.onOpenAIChat = null;
  mock.onAnthropicChat = null;
  mock.onGeminiChat = null;
  mock.resetCalls();
  await h.db.run('UPDATE provider_api_keys SET cooldown_until = NULL, consecutive_failures = 0, last_error_code = NULL');
  await h.db.run('DELETE FROM circuit_breakers');
  await setSettings(h, {
    retryBaseMs: 10,
    retryMaxMs: 20,
    maxAttempts: 8,
    maxAttemptsPerTarget: 2,
    breakerFailureThreshold: 5,
    breakerCooldownMs: 60000,
    keyDefaultCooldownMs: 60000,
    maxRetryAfterWaitMs: 2000,
  });
});

function chat(body: Record<string, unknown>) {
  return h.api('POST', '/v1/chat/completions', body, undefined, { authorization: `Bearer ${clientSecret}` });
}

async function logForRequestId(requestId: string) {
  const res = await h.api('GET', `/api/logs/${requestId}`, undefined, h.adminCookie);
  expect(res.status).toBe(200);
  return res.body;
}

describe('retry, fallback, key rotation and failure isolation', () => {
  it('rotates to another provider key on 429 and respects Retry-After for cooldown', async () => {
    mock.onOpenAIChat = async ({ body, req, reply, call }) => {
      if ((call.headers.authorization ?? '').includes('sk-key-a1-000000')) {
        reply.code(429).header('retry-after', '1');
        return { error: { message: 'rate limited upstream', type: 'rate_limit_error', code: 'rate_limit_exceeded' } };
      }
      return mock.defaultOpenAIChat(req, reply, body);
    };
    const res = await chat({ model: 'fallback-alias', messages: [{ role: 'user', content: 'hello' }] });
    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toContain('model-a');
    expect(mock.count('openai_chat')).toBe(2);

    const keys = await h.db.query<{ label: string; cooldown_until: string | null }>('SELECT label, cooldown_until FROM provider_api_keys WHERE provider_id = ? ORDER BY label', [providerA]);
    expect(keys.find((k) => k.label === 'key-a1')!.cooldown_until).not.toBeNull();
    expect(keys.find((k) => k.label === 'key-a2')!.cooldown_until).toBeNull();

    const log = await logForRequestId(res.headers.get('x-request-id')!);
    expect(log.request.status).toBe('success');
    expect(log.attempts.map((a: any) => a.outcome)).toEqual(['rate_limited', 'success']);
    expect(log.attempts[0].retryAfterMs).toBe(1000);
    expect(log.attempts[0].httpStatus).toBe(429);
  });

  it('honours Retry-After by waiting before reusing the only key when it fits the budget', async () => {
    let callCount = 0;
    mock.onOpenAIChat = async ({ body, req, reply }) => {
      callCount += 1;
      if (callCount === 1) {
        reply.code(429).header('retry-after', '1');
        return { error: { message: 'slow down', type: 'rate_limit_error', code: 'rate_limit' } };
      }
      return mock.defaultOpenAIChat(req, reply, body);
    };
    const started = Date.now();
    const res = await chat({ model: 'c-only', messages: [{ role: 'user', content: 'wait for me' }] });
    const elapsed = Date.now() - started;
    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toContain('model-c');
    expect(callCount).toBe(2);
    expect(elapsed).toBeGreaterThanOrEqual(950);
    const log = await logForRequestId(res.headers.get('x-request-id')!);
    expect(log.request.fallbackCount).toBe(1);
  });

  it('retries 500 with backoff and falls back to the next target', async () => {
    mock.onOpenAIChat = async ({ body, req, reply }) => {
      if (body.model === 'model-a') {
        reply.code(500);
        return { error: { message: 'upstream exploded', type: 'server_error' } };
      }
      return mock.defaultOpenAIChat(req, reply, body);
    };
    const res = await chat({ model: 'fallback-alias', messages: [{ role: 'user', content: 'hello' }] });
    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toContain('model-b');
    const log = await logForRequestId(res.headers.get('x-request-id')!);
    expect(log.request.resolvedModel).toBe('provider-b/model-b');
    expect(log.attempts.map((a: any) => a.outcome)).toEqual(['http_error', 'http_error', 'success']);
    expect(log.attempts[0].backoffMs).toBeGreaterThanOrEqual(8);
    expect(log.attempts[0].backoffMs).toBeLessThanOrEqual(20);
    expect(log.request.fallbackCount).toBe(2);
  });

  it('times out a stalled provider and falls back', async () => {
    const patched = await h.api('PATCH', `/api/providers/${providerA}`, { timeoutMs: 100 }, h.adminCookie);
    expect(patched.status).toBe(200);
    mock.onOpenAIChat = async ({ body, req, reply }) => {
      if (body.model === 'model-a') {
        await sleep(500);
        if (!reply.raw.destroyed) return mock.defaultOpenAIChat(req, reply, body);
        return reply;
      }
      return mock.defaultOpenAIChat(req, reply, body);
    };
    const res = await chat({ model: 'fallback-alias', messages: [{ role: 'user', content: 'hello' }] });
    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toContain('model-b');
    const log = await logForRequestId(res.headers.get('x-request-id')!);
    expect(log.attempts.map((a: any) => a.outcome)).toEqual(['timeout', 'timeout', 'success']);
    await h.api('PATCH', `/api/providers/${providerA}`, { timeoutMs: null }, h.adminCookie);
  });

  it('opens the circuit breaker after repeated provider failures and skips that provider', async () => {
    await setSettings(h, { breakerFailureThreshold: 2, maxAttemptsPerTarget: 2 });
    mock.onOpenAIChat = async ({ body, req, reply }) => {
      if (body.model === 'model-a') {
        reply.code(503);
        return { error: { message: 'provider down', type: 'server_error' } };
      }
      return mock.defaultOpenAIChat(req, reply, body);
    };
    const first = await chat({ model: 'fallback-alias', messages: [{ role: 'user', content: 'one' }] });
    expect(first.status).toBe(200);
    expect(mock.count('openai_chat')).toBe(3);
    const breaker = await h.db.get<{ state: string }>('SELECT state FROM circuit_breakers WHERE provider_id = ?', [providerA]);
    expect(breaker!.state).toBe('open');

    const before = mock.count('openai_chat');
    const second = await chat({ model: 'fallback-alias', messages: [{ role: 'user', content: 'two' }] });
    expect(second.status).toBe(200);
    expect(second.body.choices[0].message.content).toContain('model-b');
    expect(mock.count('openai_chat')).toBe(before + 1);
    const log = await logForRequestId(second.headers.get('x-request-id')!);
    expect(log.attempts[0].outcome).toBe('skipped_circuit_open');
    expect(log.attempts[1].outcome).toBe('success');
  });

  it('does not fall back after a stream has started, and reports a stream interruption', async () => {
    mock.onOpenAIChat = async ({ body, req, reply }) => {
      if (body.model === 'model-a') {
        reply.hijack();
        reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
        reply.raw.write(
          `data: ${JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'partial ' }, finish_reason: null }] })}\n\n`,
        );
        await sleep(20);
        reply.raw.destroy();
        return reply;
      }
      return mock.defaultOpenAIChat(req, reply, body);
    };
    const res = await chat({ model: 'fallback-alias', stream: true, messages: [{ role: 'user', content: 'stream' }] });
    expect(res.status).toBe(200);
    expect(res.text).toContain('partial ');
    expect(res.text).toContain('upstream_stream_error');
    expect(res.text).not.toContain('model-b');
    expect(mock.calls.filter((call) => call.kind === 'openai_chat' && call.body?.model === 'model-b')).toHaveLength(0);
    const log = await logForRequestId(res.headers.get('x-request-id')!);
    expect(log.request.status).toBe('stream_interrupted');
    expect(log.request.committed).toBe(true);
    expect(log.request.providerId).toBe(providerA);
  });

  it('propagates cancellation of an already-committed stream to the upstream and logs cancelled', async () => {
    let upstreamClosed = false;
    mock.onOpenAIChat = async ({ body, req, reply }) => {
      if (body.model !== 'model-a') return mock.defaultOpenAIChat(req, reply, body);
      reply.hijack();
      reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
      reply.raw.once('close', () => {
        upstreamClosed = true;
      });
      for (let i = 0; i < 100 && !reply.raw.destroyed; i += 1) {
        reply.raw.write(
          `data: ${JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { content: `chunk-${i} ` }, finish_reason: null }] })}\n\n`,
        );
        await sleep(25);
      }
      if (!reply.raw.destroyed) reply.raw.end();
      return reply;
    };
    const res = await fetch(`${h.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${clientSecret}` },
      body: JSON.stringify({ model: 'fallback-alias', stream: true, messages: [{ role: 'user', content: 'stream then cancel' }] }),
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('chunk-0');
    await reader.cancel();
    await sleep(350);
    expect(upstreamClosed).toBe(true);
    expect(mock.calls.filter((call) => call.kind === 'openai_chat' && call.body?.model === 'model-b')).toHaveLength(0);
    const log = await h.db.get<{ status: string; committed: number; error_code: string | null }>(
      "SELECT status, committed, error_code FROM requests WHERE requested_model = 'fallback-alias' AND stream = 1 ORDER BY started_at DESC LIMIT 1",
    );
    expect(log!.status).toBe('cancelled');
    expect(log!.committed).toBe(1);
    expect(log!.error_code).toBe('client_closed');
    const key = await h.db.get<{ reserved_tokens: number }>('SELECT reserved_tokens FROM api_keys WHERE prefix = ?', [clientSecret.split('_')[1]]);
    expect(key!.reserved_tokens).toBe(0);
  });

  it('propagates client cancellation to the upstream request and releases the reservation', async () => {
    let upstreamClosed = false;
    mock.onOpenAIChat = async ({ body, req, reply }) => {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2000);
        reply.raw.once('close', () => {
          clearTimeout(timer);
          upstreamClosed = true;
          resolve();
        });
      });
      if (!reply.raw.destroyed) return mock.defaultOpenAIChat(req, reply, body);
      return reply;
    };
    const controller = new AbortController();
    const pending = fetch(`${h.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${clientSecret}` },
      body: JSON.stringify({ model: 'a-only', messages: [{ role: 'user', content: 'cancel me' }] }),
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 120);
    await expect(pending).rejects.toThrow();
    await sleep(300);
    expect(upstreamClosed).toBe(true);

    const key = await h.db.get<{ reserved_tokens: number }>(
      'SELECT reserved_tokens FROM api_keys WHERE prefix = ?',
      [clientSecret.split('_')[1]],
    );
    expect(key!.reserved_tokens).toBe(0);
    const log = await h.db.get<{ status: string; error_code: string | null; committed: number }>(
      "SELECT status, error_code, committed FROM requests WHERE requested_model = 'a-only' ORDER BY started_at DESC LIMIT 1",
    );
    expect(log!.status).toBe('cancelled');
    expect(log!.error_code).toBe('client_closed');
    expect(log!.committed).toBe(0);
  });
});
