#!/usr/bin/env node
/**
 * Optional live smoke test. Requires a running KyooRouter and a real client API key.
 *
 *   KYOO_BASE_URL=http://localhost:3000 KYOO_API_KEY=kr_... KYOO_MODEL=your-alias \
 *     node scripts/live-smoke.mjs
 */
const base = (process.env.KYOO_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
const key = process.env.KYOO_API_KEY || '';
const model = process.env.KYOO_MODEL || '';
if (!key || !model) {
  console.error('Usage: KYOO_API_KEY=kr_... KYOO_MODEL=<alias> [KYOO_BASE_URL=http://localhost:3000] node scripts/live-smoke.mjs');
  process.exit(2);
}

const headers = { 'content-type': 'application/json', authorization: `Bearer ${key}` };

console.log(`→ POST ${base}/v1/chat/completions (non-stream, model=${model})`);
const res = await fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with exactly: pong' }], max_tokens: 20 }),
});
const body = await res.text();
console.log(`← HTTP ${res.status}`);
console.log(body);
if (!res.ok) process.exit(1);

console.log(`→ POST ${base}/v1/chat/completions (stream, model=${model})`);
const streamRes = await fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: 'Count from 1 to 3.' }], max_tokens: 30 }),
});
console.log(`← HTTP ${streamRes.status} ${streamRes.headers.get('content-type') || ''}`);
if (!streamRes.ok || !streamRes.body) {
  console.log(await streamRes.text());
  process.exit(1);
}
const decoder = new TextDecoder();
let text = '';
let buffer = '';
for await (const chunk of streamRes.body) {
  buffer += decoder.decode(chunk, { stream: true });
  const lines = buffer.split('\n');
  buffer = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
    try {
      const payload = JSON.parse(line.slice(6));
      text += payload.choices?.[0]?.delta?.content ?? '';
    } catch {
      // ignore partial/non-JSON data lines
    }
  }
}
console.log('streamed text:', text);
console.log('live smoke finished');
