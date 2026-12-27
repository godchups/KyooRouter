import { describe, expect, it } from 'vitest';
import { parseSse } from '../../src/sse.js';

async function* chunks(parts: string[]) {
  for (const part of parts) yield part;
}

async function collect(parts: string[]) {
  const events = [];
  for await (const event of parseSse(chunks(parts))) events.push(event);
  return events;
}

describe('SSE parser', () => {
  it('handles events split across arbitrary chunks', async () => {
    const events = await collect([
      'event: message_start\nda',
      'ta: {"type":"message_start"}\n\n: comment\ndata: {"type":"content_bl',
      'ock_delta","x":1}\r\n\r\ndata: [DONE]\n\n',
    ]);
    expect(events).toEqual([
      { event: 'message_start', data: '{"type":"message_start"}' },
      { data: '{"type":"content_block_delta","x":1}' },
      { data: '[DONE]' },
    ]);
  });

  it('joins multi-line data fields and ignores comments', async () => {
    const events = await collect([': keepalive\n', 'data: line one\ndata: line two\n\n']);
    expect(events).toEqual([{ data: 'line one\nline two' }]);
  });

  it('dispatches a trailing event even without a final blank line', async () => {
    const events = await collect(['data: {"ok":true}']);
    expect(events).toEqual([{ data: '{"ok":true}' }]);
  });
});
