import { describe, expect, it } from 'vitest';
import { safeLogUrl } from '../../src/app.js';
import { isBlockedAddress, validateUpstreamUrlSyntax } from '../../src/ssrf.js';

describe('log URL sanitization', () => {
  it('removes query strings and fragments before URL logging', () => {
    expect(safeLogUrl('/invite?token=super-secret-token')).toBe('/invite');
    expect(safeLogUrl('/api/logs?limit=50&apiKeyId=abc')).toBe('/api/logs');
    expect(safeLogUrl('/v1/models')).toBe('/v1/models');
    expect(safeLogUrl(undefined)).toBe('');
    expect(safeLogUrl('')).toBe('');
  });
});

describe('additional SSRF edge cases', () => {
  it('blocks NAT64 and 6to4 forms as non-unicast', () => {
    expect(isBlockedAddress('64:ff9b::7f00:1')).toBe(true);
    expect(isBlockedAddress('2002:7f00:1::')).toBe(true);
    expect(isBlockedAddress('2001:db8::1')).toBe(true);
  });

  it('rejects base URLs containing a query string', () => {
    expect(() =>
      validateUpstreamUrlSyntax('https://api.example.com/v1?redirect=http://127.0.0.1', {
        allowInsecureUpstreamHttp: false,
      }),
    ).toThrow(/query string/);
  });
});
