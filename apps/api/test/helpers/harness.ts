import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import type { Config } from '../../src/config.js';
import { migrateDb, openDb, type Db } from '../../src/db.js';

export interface Harness {
  dir: string;
  config: Config;
  db: Db;
  app: FastifyInstance;
  baseUrl: string;
  adminCookie: string;
  api: (method: string, route: string, body?: unknown, cookie?: string, headers?: Record<string, string>) => Promise<HttpResult>;
  close: () => Promise<void>;
}

export interface HttpResult {
  status: number;
  body: any;
  text: string;
  headers: Headers;
}

export function makeTestConfig(dir: string, overrides: Partial<Config> = {}): Config {
  return {
    nodeEnv: 'test',
    host: '127.0.0.1',
    port: 0,
    dbDriver: 'sqlite',
    databaseUrl: '',
    sqlitePath: path.join(dir, 'test.sqlite'),
    masterKey: Buffer.alloc(32, 7),
    apiKeyPepper: 'unit-test-pepper',
    allowInsecureUpstreamHttp: true,
    allowPrivateUpstreams: true,
    allowedUpstreamHosts: [],
    requestTimeoutMs: 5000,
    logLevel: 'silent',
    staticDir: path.join(dir, 'no-dashboard'),
    dashboardEnabled: false,
    cookieSecure: false,
    ...overrides,
  };
}

export async function createHarness(
  overrides: Partial<Config> = {},
  options: { skipSetup?: boolean } = {},
): Promise<Harness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kyoorouter-test-'));
  let adminClient: pg.Client | undefined;
  let createdDatabase: string | undefined;
  let effectiveOverrides = overrides;

  // When TEST_DATABASE_URL is set, every harness gets its own temporary PostgreSQL
  // database. That lets the exact same integration suite run against PostgreSQL
  // without touching an existing database.
  if (process.env.TEST_DATABASE_URL) {
    adminClient = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await adminClient.connect();
    createdDatabase = `kyoo_test_${randomBytes(6).toString('hex')}`;
    await adminClient.query(`CREATE DATABASE "${createdDatabase}"`);
    const testUrl = new URL(process.env.TEST_DATABASE_URL);
    testUrl.pathname = `/${createdDatabase}`;
    effectiveOverrides = {
      ...overrides,
      dbDriver: 'postgres',
      databaseUrl: testUrl.toString(),
    };
  }

  const config = makeTestConfig(dir, effectiveOverrides);
  const db = await openDb(config);
  await migrateDb(db);
  const { app } = await buildApp(config, db);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('could not determine test port');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  async function api(
    method: string,
    route: string,
    body?: unknown,
    cookie?: string,
    headers: Record<string, string> = {},
  ): Promise<HttpResult> {
    const finalHeaders: Record<string, string> = { ...headers };
    if (body !== undefined) finalHeaders['content-type'] = 'application/json';
    if (cookie) finalHeaders.cookie = cookie;
    const res = await fetch(baseUrl + route, {
      method,
      headers: finalHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: any = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    return { status: res.status, body: parsed, text, headers: res.headers };
  }

  let adminCookie = '';
  if (!options.skipSetup) {
    const setup = await api('POST', '/api/auth/setup', { email: 'admin@example.com', password: 'password123' });
    if (setup.status !== 200) throw new Error(`setup failed: ${setup.status} ${setup.text}`);
    adminCookie = (setup.headers.get('set-cookie') ?? '').split(';')[0];
  }

  return {
    dir,
    config,
    db,
    app,
    baseUrl,
    adminCookie,
    api,
    close: async () => {
      await app.close();
      await db.close();
      if (adminClient && createdDatabase) {
        // Give closed pool sockets a moment to finish their shutdown handshake before dropping.
        await new Promise((resolve) => setTimeout(resolve, 150));
        try {
          await adminClient.query(`DROP DATABASE IF EXISTS "${createdDatabase}"`);
        } catch {
          await adminClient.query(`DROP DATABASE IF EXISTS "${createdDatabase}" WITH (FORCE)`);
        }
        await adminClient.end();
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function createProvider(
  h: Harness,
  input: { name: string; kind: 'openai' | 'anthropic' | 'gemini' | 'openai_compatible'; baseUrl?: string; timeoutMs?: number },
): Promise<string> {
  const res = await h.api('POST', '/api/providers', input, h.adminCookie);
  if (res.status !== 200) throw new Error(`createProvider failed: ${res.status} ${res.text}`);
  return res.body.provider.id;
}

export async function addProviderKey(h: Harness, providerId: string, label: string, apiKey: string): Promise<string> {
  const res = await h.api('POST', `/api/providers/${providerId}/keys`, { label, apiKey }, h.adminCookie);
  if (res.status !== 200) throw new Error(`addProviderKey failed: ${res.status} ${res.text}`);
  return res.body.key.id;
}

export async function fetchProviderModels(h: Harness, providerId: string): Promise<any[]> {
  const res = await h.api('POST', `/api/providers/${providerId}/models/fetch`, {}, h.adminCookie);
  if (res.status !== 200) throw new Error(`fetchProviderModels failed: ${res.status} ${res.text}`);
  return res.body.items;
}

export async function patchModel(h: Harness, modelId: string, patch: Record<string, unknown>): Promise<void> {
  const res = await h.api('PATCH', `/api/models/${modelId}`, patch, h.adminCookie);
  if (res.status !== 200) throw new Error(`patchModel failed: ${res.status} ${res.text}`);
}

export async function createAlias(h: Harness, input: Record<string, unknown>): Promise<any> {
  const res = await h.api('POST', '/api/aliases', input, h.adminCookie);
  if (res.status !== 200) throw new Error(`createAlias failed: ${res.status} ${res.text}`);
  return res.body.alias;
}

export async function createClientKey(h: Harness, input: Record<string, unknown>): Promise<{ id: string; secret: string }> {
  const res = await h.api('POST', '/api/keys', input, h.adminCookie);
  if (res.status !== 200) throw new Error(`createClientKey failed: ${res.status} ${res.text}`);
  return { id: res.body.key.id, secret: res.body.secret };
}

export async function setProviderBaseUrl(h: Harness, providerId: string, baseUrl: string): Promise<void> {
  await h.db.run('UPDATE providers SET base_url = ? WHERE id = ?', [baseUrl, providerId]);
}

export async function setSettings(h: Harness, patch: Record<string, unknown>): Promise<void> {
  const res = await h.api('PATCH', '/api/settings', patch, h.adminCookie);
  if (res.status !== 200) throw new Error(`setSettings failed: ${res.status} ${res.text}`);
}
