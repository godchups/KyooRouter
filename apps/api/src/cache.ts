import type {
  CanonicalEmbeddingResponse,
  CanonicalEvent,
  CanonicalRequest,
  CanonicalResponse,
  CanonicalUsage,
  FinishReason,
} from './canonical.js';
import { stableStringify } from './canonical.js';
import { decryptSecret, encryptSecret, sha256 } from './crypto.js';
import type { Db } from './db.js';
import type { AppSettings } from './settings.js';

export interface CachedPayload {
  response?: CanonicalResponse;
  embedding?: CanonicalEmbeddingResponse;
  events?: CanonicalEvent[];
}

export interface CachePolicy {
  enabled: boolean;
  ttlSeconds: number;
}

export function cachePolicyFor(
  alias: { id: string; cache_enabled: number | null; cache_ttl_seconds: number | null },
  settings: AppSettings,
): CachePolicy {
  const enabled = alias.cache_enabled === null || alias.cache_enabled === undefined
    ? settings.cacheEnabled
    : alias.cache_enabled === 1;
  const ttlSeconds = alias.cache_ttl_seconds ?? settings.cacheTtlSeconds;
  return { enabled, ttlSeconds };
}

export function cacheNamespace(aliasId: string): string {
  return `alias:${aliasId}`;
}

/** Cache key is derived from the canonical request, independent of stream mode and client protocol. */
export function cacheKey(request: CanonicalRequest): string {
  const keyMaterial: CanonicalRequest = { ...request, stream: false };
  return sha256(stableStringify(keyMaterial));
}

export function eventsToResponse(events: CanonicalEvent[], fallback: { id: string; model: string }): CanonicalResponse {
  let text = '';
  const toolCalls = new Map<string, { name: string; args: string; order: number }>();
  let usage: CanonicalUsage = { inputTokens: 0, outputTokens: 0, estimated: true };
  let finishReason: FinishReason = 'stop';
  let id = fallback.id;
  for (const event of events) {
    if (event.type === 'message_start') id = event.id || id;
    else if (event.type === 'text_delta') text += event.text;
    else if (event.type === 'tool_call_start') toolCalls.set(event.id, { name: event.name, args: '', order: toolCalls.size });
    else if (event.type === 'tool_call_delta') {
      const tool = toolCalls.get(event.id);
      if (tool) tool.args += event.argumentsDelta;
    } else if (event.type === 'usage') usage = event.usage;
    else if (event.type === 'finish') finishReason = event.finishReason;
  }
  return {
    id,
    model: fallback.model,
    content: [
      ...(text ? [{ type: 'text' as const, text }] : []),
      ...[...toolCalls.entries()]
        .sort((a, b) => a[1].order - b[1].order)
        .map(([callId, tool]) => ({ type: 'tool_call' as const, id: callId, name: tool.name, arguments: tool.args })),
    ],
    finishReason,
    usage,
  };
}

export function responseToEvents(response: CanonicalResponse): CanonicalEvent[] {
  const events: CanonicalEvent[] = [{ type: 'message_start', id: response.id, model: response.model }];
  for (const part of response.content) {
    if (part.type === 'text') events.push({ type: 'text_delta', text: part.text });
    else if (part.type === 'tool_call') {
      events.push({ type: 'tool_call_start', id: part.id, name: part.name });
      if (part.arguments) events.push({ type: 'tool_call_delta', id: part.id, argumentsDelta: part.arguments });
      events.push({ type: 'tool_call_end', id: part.id });
    }
  }
  events.push({ type: 'usage', usage: response.usage });
  events.push({ type: 'finish', finishReason: response.finishReason });
  return events;
}

export async function getCachedPayload(
  db: Db,
  masterKey: Buffer,
  apiKeyId: string,
  keyHash: string,
): Promise<CachedPayload | null> {
  const now = new Date().toISOString();
  const row = await db.get<{ body_ciphertext: string; expires_at: string }>(
    'SELECT body_ciphertext, expires_at FROM cache_entries WHERE api_key_id = ? AND key_hash = ?',
    [apiKeyId, keyHash],
  );
  if (!row) return null;
  if (row.expires_at <= now) {
    await db.run('DELETE FROM cache_entries WHERE api_key_id = ? AND key_hash = ?', [apiKeyId, keyHash]);
    return null;
  }
  try {
    const payload = JSON.parse(
      decryptSecret(row.body_ciphertext, masterKey, `cache:${apiKeyId}:${keyHash}`),
    ) as CachedPayload;
    await db.run(
      'UPDATE cache_entries SET hit_count = hit_count + 1, last_hit_at = ? WHERE api_key_id = ? AND key_hash = ?',
      [now, apiKeyId, keyHash],
    );
    return payload;
  } catch {
    await db.run('DELETE FROM cache_entries WHERE api_key_id = ? AND key_hash = ?', [apiKeyId, keyHash]);
    return null;
  }
}

export async function putCachedPayload(
  db: Db,
  masterKey: Buffer,
  options: { apiKeyId: string; aliasId: string; keyHash: string; ttlSeconds: number; payload: CachedPayload },
): Promise<void> {
  if (options.ttlSeconds <= 0) return;
  const now = new Date();
  const ciphertext = encryptSecret(
    JSON.stringify(options.payload),
    masterKey,
    `cache:${options.apiKeyId}:${options.keyHash}`,
  );
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + options.ttlSeconds * 1000).toISOString();
  await db.run(
    `INSERT INTO cache_entries (api_key_id, key_hash, namespace, content_type, body_ciphertext, size_bytes, expires_at, created_at, last_hit_at, hit_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0)
     ON CONFLICT (api_key_id, key_hash) DO UPDATE SET
       namespace = excluded.namespace, content_type = excluded.content_type, body_ciphertext = excluded.body_ciphertext,
       size_bytes = excluded.size_bytes, expires_at = excluded.expires_at, created_at = excluded.created_at,
       last_hit_at = NULL, hit_count = 0`,
    [
      options.apiKeyId,
      options.keyHash,
      cacheNamespace(options.aliasId),
      'application/json',
      ciphertext,
      Buffer.byteLength(ciphertext, 'utf8'),
      expiresAt,
      nowIso,
    ],
  );
}

export async function clearCacheForApiKey(db: Db, apiKeyId: string): Promise<number> {
  const result = await db.run('DELETE FROM cache_entries WHERE api_key_id = ?', [apiKeyId]);
  return result.changes;
}

export async function clearCacheForNamespace(db: Db, namespace: string): Promise<number> {
  const result = await db.run('DELETE FROM cache_entries WHERE namespace = ?', [namespace]);
  return result.changes;
}

export async function clearAllCache(db: Db): Promise<number> {
  const result = await db.run('DELETE FROM cache_entries');
  return result.changes;
}
