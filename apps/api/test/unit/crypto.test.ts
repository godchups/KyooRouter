import { describe, expect, it } from 'vitest';
import {
  decryptSecret,
  encryptSecret,
  generateApiKey,
  hmacHash,
  parseApiKeyPrefix,
  safeEqual,
} from '../../src/crypto.js';
import { decryptProviderKey, encryptProviderKey } from '../../src/secrets.js';

const master = Buffer.alloc(32, 9);

describe('AES-256-GCM secret storage', () => {
  it('round-trips an upstream key and uses a random IV each time', () => {
    const a = encryptSecret('sk-upstream-secret', master, 'provider_key:k1');
    const b = encryptSecret('sk-upstream-secret', master, 'provider_key:k1');
    expect(a).not.toBe(b);
    expect(a.startsWith('v1.')).toBe(true);
    expect(a).not.toContain('sk-upstream-secret');
    expect(decryptSecret(a, master, 'provider_key:k1')).toBe('sk-upstream-secret');
  });

  it('rejects tampered ciphertext and wrong AAD', () => {
    const encrypted = encryptSecret('sk-upstream-secret', master, 'provider_key:k1');
    const parts = encrypted.split('.');
    const tampered = [parts[0], parts[1], parts[2], `${parts[3].slice(0, -2)}AA`].join('.');
    expect(() => decryptSecret(tampered, master, 'provider_key:k1')).toThrow();
    expect(() => decryptSecret(encrypted, master, 'provider_key:k2')).toThrow();
    expect(() => decryptSecret(encrypted, Buffer.alloc(32, 1), 'provider_key:k1')).toThrow();
  });

  it('provider key helpers bind the key id via AAD', () => {
    const encrypted = encryptProviderKey('sk-abc', master, 'key-1');
    expect(decryptProviderKey(encrypted, master, 'key-1')).toBe('sk-abc');
    expect(() => decryptProviderKey(encrypted, master, 'key-2')).toThrow();
  });
});

describe('client API key hashing', () => {
  it('generates a prefixed key, hashes it with the pepper, and compares safely', () => {
    const generated = generateApiKey();
    expect(generated.key).toMatch(/^kr_[0-9a-f]{8}_/);
    expect(parseApiKeyPrefix(generated.key)).toBe(generated.prefix);
    expect(generated.key.endsWith(generated.last4)).toBe(true);

    const hash = hmacHash(generated.key, 'pepper-a');
    expect(hash).not.toContain(generated.key);
    expect(hmacHash(generated.key, 'pepper-a')).toBe(hash);
    expect(hmacHash(generated.key, 'pepper-b')).not.toBe(hash);
    expect(safeEqual(hash, hmacHash(generated.key, 'pepper-a'))).toBe(true);
    expect(safeEqual(hash, hmacHash(`${generated.key}x`, 'pepper-a'))).toBe(false);
  });

  it('rejects malformed client keys', () => {
    expect(parseApiKeyPrefix('not-a-key')).toBeNull();
    expect(parseApiKeyPrefix('kr_zzzzzzzz_secret')).toBeNull();
  });
});
