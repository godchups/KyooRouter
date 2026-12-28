import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from '../helpers/harness.js';

let h: Harness;
let staticDir: string;

beforeAll(async () => {
  staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kyoorouter-static-'));
  fs.mkdirSync(path.join(staticDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><html><body><div id="root">KyooRouter dashboard</div><script src="/assets/app.js"></script></body></html>');
  fs.writeFileSync(path.join(staticDir, 'assets', 'app.js'), 'console.log("dashboard asset");');
  h = await createHarness({ dashboardEnabled: true, staticDir });
});

afterAll(async () => {
  await h.close();
  fs.rmSync(staticDir, { recursive: true, force: true });
});

describe('dashboard static serving', () => {
  it('serves the SPA shell for root and client-side routes', async () => {
    const root = await fetch(`${h.baseUrl}/`, { headers: { accept: 'text/html' } });
    expect(root.status).toBe(200);
    expect(await root.text()).toContain('KyooRouter dashboard');
    const spaRoute = await fetch(`${h.baseUrl}/keys`, { headers: { accept: 'text/html' } });
    expect(spaRoute.status).toBe(200);
    expect(await spaRoute.text()).toContain('KyooRouter dashboard');
    const asset = await fetch(`${h.baseUrl}/assets/app.js`);
    expect(asset.status).toBe(200);
    expect(await asset.text()).toContain('dashboard asset');
  });

  it('keeps unknown API routes as protocol-native JSON 404s', async () => {
    const api404 = await h.api('GET', '/api/does-not-exist', undefined, h.adminCookie);
    expect(api404.status).toBe(404);
    expect(api404.body.error.code).toBe('not_found');
    const v1NotFound = await h.api('POST', '/v1/messages', { model: 'x', max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] }, undefined, { 'x-api-key': 'kr_00000000_invalid' });
    expect(v1NotFound.status).toBe(401);
    expect(v1NotFound.body).toEqual({ type: 'error', error: { type: 'authentication_error', message: 'invalid or missing API key' } });
  });

  it('sets baseline browser security headers', async () => {
    const root = await fetch(`${h.baseUrl}/`, { headers: { accept: 'text/html' } });
    expect(root.headers.get('x-content-type-options')).toBe('nosniff');
    expect(root.headers.get('x-frame-options')).toBe('DENY');
    expect(root.headers.get('referrer-policy')).toBe('no-referrer');
    expect(root.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(root.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    const apiRes = await h.api('GET', '/api/auth/status');
    expect(apiRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(apiRes.headers.get('cache-control')).toBe('no-store');
  });

  it('exposes liveness and readiness endpoints', async () => {
    const health = await h.api('GET', '/healthz');
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ status: 'ok' });
    const ready = await h.api('GET', '/readyz');
    expect(ready.status).toBe(200);
    expect(ready.body).toEqual({ status: 'ready', db: h.db.dialect });
  });
});
