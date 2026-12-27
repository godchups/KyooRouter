import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface Config {
  nodeEnv: string;
  host: string;
  port: number;
  dbDriver: 'sqlite' | 'postgres';
  databaseUrl: string;
  sqlitePath: string;
  masterKey: Buffer;
  apiKeyPepper: string;
  allowInsecureUpstreamHttp: boolean;
  allowPrivateUpstreams: boolean;
  allowedUpstreamHosts: string[];
  requestTimeoutMs: number;
  logLevel: string;
  staticDir: string;
  dashboardEnabled: boolean;
  cookieSecure: boolean;
}

export function parseMasterKey(raw: string): Buffer {
  const value = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    return Buffer.from(value, 'hex');
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length !== 32) {
    throw new Error(
      'MASTER_ENCRYPTION_KEY must be 32 bytes encoded as base64 or 64 hex characters.',
    );
  }
  return decoded;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  dotenv.config({ path: env.ENV_FILE || path.resolve(process.cwd(), '.env'), quiet: true });

  const nodeEnv = env.NODE_ENV || 'development';
  const dbDriver: 'sqlite' | 'postgres' =
    env.DATABASE_DRIVER === 'postgres' || env.DATABASE_DRIVER === 'postgresql'
      ? 'postgres'
      : env.DATABASE_DRIVER === 'sqlite'
        ? 'sqlite'
        : env.DATABASE_URL
          ? 'postgres'
          : 'sqlite';

  const masterKeyRaw = env.MASTER_ENCRYPTION_KEY;
  if (!masterKeyRaw) {
    throw new Error(
      'MASTER_ENCRYPTION_KEY is required. Run `npm run init:env` to create a local .env file.',
    );
  }
  const masterKey = parseMasterKey(masterKeyRaw);
  const apiKeyPepper = env.API_KEY_PEPPER || masterKey.toString('hex');
  const sqlitePath =
    env.SQLITE_PATH || path.resolve(process.cwd(), 'data', 'kyoorouter.sqlite');
  const databaseUrl =
    env.DATABASE_URL || 'postgres://kyoorouter:kyoorouter@localhost:5432/kyoorouter';

  return {
    nodeEnv,
    host: env.HOST || '0.0.0.0',
    port: Number(env.PORT || 3000),
    dbDriver,
    databaseUrl,
    sqlitePath,
    masterKey,
    apiKeyPepper,
    allowInsecureUpstreamHttp: env.ALLOW_INSECURE_UPSTREAM_HTTP === 'true',
    allowPrivateUpstreams: env.ALLOW_PRIVATE_UPSTREAMS === 'true',
    allowedUpstreamHosts: (env.ALLOWED_UPSTREAM_HOSTS || '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
    requestTimeoutMs: Number(env.REQUEST_TIMEOUT_MS || 120000),
    logLevel: env.LOG_LEVEL || (nodeEnv === 'test' ? 'silent' : 'info'),
    staticDir: env.DASHBOARD_DIST || path.resolve(__dirname, '../../dashboard/dist'),
    dashboardEnabled: env.DASHBOARD_ENABLED !== 'false',
    cookieSecure:
      env.COOKIE_SECURE !== undefined ? env.COOKIE_SECURE === 'true' : nodeEnv === 'production',
  };
}
