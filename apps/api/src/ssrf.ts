import dns from 'node:dns/promises';
import net from 'node:net';
import ipaddr from 'ipaddr.js';
import { Agent, fetch as undiciFetch, type Response as UndiciResponse } from 'undici';
import type { Config } from './config.js';

export interface ResolvedTarget {
  url: URL;
  address: string;
  family: 4 | 6;
  hostname: string;
}

export type LookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const defaultLookup: LookupFn = async (hostname) =>
  dns.lookup(hostname, { all: true, verbatim: true });

function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

export function isBlockedAddress(address: string): boolean {
  try {
    const parsed = ipaddr.process(address);
    return parsed.range() !== 'unicast';
  } catch {
    return true;
  }
}

function isIpLiteral(hostname: string): boolean {
  return net.isIP(stripBrackets(hostname)) !== 0;
}

export function validateUpstreamUrlSyntax(
  rawUrl: string,
  config: Pick<Config, 'allowInsecureUpstreamHttp'>,
): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('invalid upstream base URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('upstream URL must use http or https');
  }
  if (url.protocol === 'http:' && !config.allowInsecureUpstreamHttp) {
    throw new Error('upstream URL must use https (set ALLOW_INSECURE_UPSTREAM_HTTP=true for local development)');
  }
  if (url.username || url.password) {
    throw new Error('upstream URL must not contain credentials');
  }
  if (url.hash) {
    throw new Error('upstream URL must not contain a fragment');
  }
  if (url.search) {
    throw new Error('upstream base URL must not contain a query string');
  }
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('invalid upstream port');
  }
  if (port < 1024 && port !== 80 && port !== 443) {
    throw new Error('upstream port is not allowed');
  }
  return url;
}

export async function resolveUpstreamTarget(
  rawUrl: string,
  config: Pick<
    Config,
    'allowInsecureUpstreamHttp' | 'allowPrivateUpstreams' | 'allowedUpstreamHosts'
  >,
  lookup: LookupFn = defaultLookup,
): Promise<ResolvedTarget> {
  const url = validateUpstreamUrlSyntax(rawUrl, config);
  const hostname = stripBrackets(url.hostname).toLowerCase();
  const allowPrivate =
    config.allowPrivateUpstreams || config.allowedUpstreamHosts.includes(hostname);

  let records: Array<{ address: string; family: number }>;
  if (isIpLiteral(hostname)) {
    const family = net.isIP(hostname);
    records = [{ address: hostname, family }];
  } else {
    try {
      records = await lookup(hostname);
    } catch {
      throw new Error(`could not resolve upstream host: ${hostname}`);
    }
  }
  if (!records.length) {
    throw new Error(`could not resolve upstream host: ${hostname}`);
  }

  if (!allowPrivate) {
    for (const record of records) {
      if (isBlockedAddress(record.address)) {
        throw new Error('upstream host resolves to a private, loopback, link-local, or reserved address');
      }
    }
  }

  const chosen = records[0];
  return {
    url,
    address: chosen.address,
    family: chosen.family === 6 ? 6 : 4,
    hostname,
  };
}

export interface SafeFetchResult {
  response: UndiciResponse;
  close: () => Promise<void>;
}

/**
 * Fetch an already-validated upstream URL. DNS is pinned to the address that was
 * validated, redirects are disabled, and the agent is returned for closing after
 * the response body has been consumed.
 */
export async function safeFetch(
  target: ResolvedTarget,
  init: RequestInit & { dispatcher?: unknown } = {},
): Promise<SafeFetchResult> {
  const lookup = (
    _hostname: string,
    options: { all?: boolean } | ((...args: unknown[]) => void),
    callback?: (...args: unknown[]) => void,
  ) => {
    const cb = (typeof options === 'function' ? options : callback) as (...args: unknown[]) => void;
    const opts = typeof options === 'function' ? {} : options;
    if (opts.all) {
      cb(null, [{ address: target.address, family: target.family }]);
    } else {
      cb(null, target.address, target.family);
    }
  };

  const agent = new Agent({ connect: { lookup: lookup as never } });
  const { dispatcher: _ignored, ...rest } = init;
  try {
    const response = (await undiciFetch(target.url, {
      ...(rest as object),
      dispatcher: agent,
      redirect: 'error',
    })) as UndiciResponse;
    return {
      response,
      close: async () => {
        await agent.close().catch(() => undefined);
      },
    };
  } catch (error) {
    await agent.close().catch(() => undefined);
    throw error;
  }
}
