import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addProviderKey,
  createHarness,
  createProvider,
  type Harness,
} from '../helpers/harness.js';
import { MockUpstream } from '../helpers/mock-upstream.js';

let mock: MockUpstream;
let h: Harness;

beforeAll(async () => {
  mock = new MockUpstream();
  await mock.start();
  h = await createHarness({ allowPrivateUpstreams: false, allowedUpstreamHosts: [] });
});

afterAll(async () => {
  await h.close();
  await mock.close();
});

describe('custom upstream base URL SSRF protection', () => {
  it('accepts the URL at configuration time but blocks fetching models from a private address', async () => {
    const providerId = await createProvider(h, {
      name: 'local-upstream',
      kind: 'openai_compatible',
      baseUrl: `${mock.baseUrl}/openai/v1`,
    });
    await addProviderKey(h, providerId, 'key', 'sk-ssrf-test-000000');

    const fetchResult = await h.api('POST', `/api/providers/${providerId}/models/fetch`, {}, h.adminCookie);
    expect(fetchResult.status).toBe(502);
    expect(fetchResult.body.error.code).toBe('model_fetch_failed');
    expect(fetchResult.body.error.message).toMatch(/private, loopback/);
    expect(mock.calls).toHaveLength(0);

    const testResult = await h.api('POST', `/api/providers/${providerId}/test`, {}, h.adminCookie);
    expect(testResult.status).toBe(200);
    expect(testResult.body.ok).toBe(false);
    expect(testResult.body.error.message).toMatch(/private, loopback/);
    expect(mock.calls).toHaveLength(0);
  });

  it('rejects non-http(s) and credentialed base URLs when creating a provider', async () => {
    const badScheme = await h.api('POST', '/api/providers', { name: 'bad-scheme', kind: 'openai_compatible', baseUrl: 'ftp://example.com/v1' }, h.adminCookie);
    expect(badScheme.status).toBe(400);
    expect(badScheme.body.error.param).toBe('baseUrl');
    const credentials = await h.api('POST', '/api/providers', { name: 'creds', kind: 'openai_compatible', baseUrl: 'https://user:pass@example.com/v1' }, h.adminCookie);
    expect(credentials.status).toBe(400);
    expect(credentials.body.error.message).toMatch(/credentials/);
  });
});
