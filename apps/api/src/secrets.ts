import { decryptSecret, encryptSecret } from './crypto.js';

export function providerKeyAad(keyId: string): string {
  return `provider_key:${keyId}`;
}

export function encryptProviderKey(plaintext: string, masterKey: Buffer, keyId: string): string {
  return encryptSecret(plaintext, masterKey, providerKeyAad(keyId));
}

export function decryptProviderKey(ciphertext: string, masterKey: Buffer, keyId: string): string {
  return decryptSecret(ciphertext, masterKey, providerKeyAad(keyId));
}
