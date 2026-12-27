import { describe, expect, it } from 'vitest';
import {
  isBlockedAddress,
  resolveUpstreamTarget,
  validateUpstreamUrlSyntax,
} from '../../src/ssrf.js';

const baseConfig = {
  allowInsecureUpstreamHttp: false,
  allowPrivateUpstreams: false,
  allowedUpstreamHosts: [],
};

describe('SSRF address validation', () => {
  it('allows only public unicast addresses', () => {
    expect(isBlockedAddress('8.8.8.8')).toBe(false);
    expect(isBlockedAddress('93.184.216.34')).toBe(false);
    expect(isBlockedAddress('2001:4860:4860::8888')).toBe(false);
    expect(isBlockedAddress('127.0.0.1')).toBe(true);
    expect(isBlockedAddress('10.0.0.5')).toBe(true);
    expect(isBlockedAddress('172.16.1.1')).toBe(true);
    expect(isBlockedAddress('192.168.1.1')).toBe(true);
    expect(isBlockedAddress('169.254.169.254')).toBe(true);
    expect(isBlockedAddress('100.64.0.1')).toBe(true);
    expect(isBlockedAddress('0.0.0.0')).toBe(true);
    expect(isBlockedAddress('::1')).toBe(true);
    expect(isBlockedAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isBlockedAddress('fc00::1')).toBe(true);
    expect(isBlockedAddress('fe80::1')).toBe(true);
    expect(isBlockedAddress('not-an-ip')).toBe(true);
  });
});

describe('SSRF URL validation', () => {
  it('requires https, no credentials, and a normal port', () => {
    expect(validateUpstreamUrlSyntax('https://api.example.com/v1', baseConfig).host).toBe('api.example.com');
    expect(() => validateUpstreamUrlSyntax('http://api.example.com/v1', baseConfig)).toThrow(/https/);
    expect(validateUpstreamUrlSyntax('http://api.example.com/v1', { allowInsecureUpstreamHttp: true }).protocol).toBe('http:');
    expect(() => validateUpstreamUrlSyntax('https://user:pass@api.example.com/v1', baseConfig)).toThrow(/credentials/);
    expect(() => validateUpstreamUrlSyntax('https://api.example.com:25/v1', baseConfig)).toThrow(/port/);
    expect(() => validateUpstreamUrlSyntax('ftp://api.example.com/v1', baseConfig)).toThrow(/http or https/);
  });

  it('blocks hostnames that resolve to private addresses', async () => {
    await expect(
      resolveUpstreamTarget('https://internal.example/v1', baseConfig, async () => [{ address: '10.1.2.3', family: 4 }]),
    ).rejects.toThrow(/private, loopback/);
    await expect(
      resolveUpstreamTarget('https://mixed.example/v1', baseConfig, async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ]),
    ).rejects.toThrow(/private, loopback/);
  });

  it('blocks rebinding to a private address on a later validation', async () => {
    let call = 0;
    const lookup = async () => {
      call += 1;
      return call === 1
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '169.254.169.254', family: 4 }];
    };
    const first = await resolveUpstreamTarget('https://rebind.example/v1', baseConfig, lookup);
    expect(first.address).toBe('93.184.216.34');
    await expect(resolveUpstreamTarget('https://rebind.example/v1', baseConfig, lookup)).rejects.toThrow(/private, loopback/);
  });

  it('allows private targets only with an explicit opt-in or exact host allowlist', async () => {
    const lookup = async () => [{ address: '127.0.0.1', family: 4 }];
    await expect(resolveUpstreamTarget('http://localhost:8080/v1', { ...baseConfig, allowInsecureUpstreamHttp: true }, lookup)).rejects.toThrow(/private, loopback/);
    const allowed = await resolveUpstreamTarget(
      'http://localhost:8080/v1',
      { ...baseConfig, allowInsecureUpstreamHttp: true, allowedUpstreamHosts: ['localhost'] },
      lookup,
    );
    expect(allowed).toMatchObject({ address: '127.0.0.1', family: 4, hostname: 'localhost' });
    const privateAllowed = await resolveUpstreamTarget(
      'https://internal.example/v1',
      { ...baseConfig, allowPrivateUpstreams: true },
      lookup,
    );
    expect(privateAllowed.address).toBe('127.0.0.1');
  });
});
