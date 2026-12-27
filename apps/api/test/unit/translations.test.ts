import { describe, expect, it } from 'vitest';
import type { CanonicalEvent, CanonicalRequest, CanonicalResponse } from '../../src/canonical.js';
import { CAPABILITIES, missingCapabilities, requiredFeatures } from '../../src/capabilities.js';
import { errorBody, formatResponse, createStreamEncoder } from '../../src/protocol/egress.js';
import {
  parseAnthropicBody,
  parseEmbeddingsBody,
  parseOpenAIChatBody,
  parseResponsesBody,
} from '../../src/protocol/ingress.js';
import { AppError } from '../../src/errors.js';

function expectAppError(fn: () => unknown, code: string, messagePart?: string) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    const appError = error as AppError;
    expect(appError.code).toBe(code);
    if (messagePart) expect(appError.message).toContain(messagePart);
    return appError;
  }
  throw new Error('expected an error');
}

const imageDataUrl = 'data:image/png;base64,aGVsbG8=';

describe('OpenAI Chat ingress', () => {
  it('translates system, multimodal input, tools, tool results and structured output', () => {
    const parsed = parseOpenAIChatBody({
      model: 'smart',
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: [{ type: 'text', text: 'describe' }, { type: 'image_url', image_url: { url: imageDataUrl } }] },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'result' },
      ],
      max_completion_tokens: 50,
      temperature: 0.2,
      tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }],
      tool_choice: { type: 'function', function: { name: 'lookup' } },
      response_format: { type: 'json_schema', json_schema: { name: 'out', schema: { type: 'object' }, strict: true } },
      stream: false,
    });
    expect(parsed.request.system).toBe('be brief');
    expect(parsed.request.messages[0].content[1]).toEqual({ type: 'image', mediaType: 'image/png', data: 'aGVsbG8=' });
    expect(parsed.request.messages[1].content[0]).toMatchObject({ type: 'tool_call', id: 'call_1', name: 'lookup' });
    expect(parsed.request.messages[2]).toMatchObject({ role: 'tool', content: [{ type: 'tool_result', toolCallId: 'call_1', content: 'result' }] });
    expect(parsed.request.maxTokens).toBe(50);
    expect(parsed.request.toolChoice).toEqual({ mode: 'tool', name: 'lookup' });
    expect(parsed.request.responseFormat?.type).toBe('json_schema');
    expect(parsed.request.tools?.[0].name).toBe('lookup');
  });

  it('rejects unsupported parameters instead of dropping them', () => {
    expectAppError(
      () => parseOpenAIChatBody({ model: 'm', messages: [{ role: 'user', content: 'hi' }], logprobs: true }),
      'unsupported_feature',
      'logprobs',
    );
    expectAppError(
      () => parseOpenAIChatBody({ model: 'm', messages: [{ role: 'user', content: 'hi' }], n: 2 }),
      'unsupported_feature',
      'n greater than 1',
    );
    expectAppError(
      () => parseOpenAIChatBody({ model: 'm', messages: [{ role: 'user', content: 'hi' }], mystery: 1 }),
      'unsupported_parameter',
      'body.mystery',
    );
    expectAppError(
      () => parseOpenAIChatBody({ model: 'm', messages: [{ role: 'user', content: [{ type: 'input_audio', data: 'x' }] }] }),
      'unsupported_feature',
    );
  });
});

describe('Anthropic Messages ingress', () => {
  it('translates system, images, tool_use and tool_result', () => {
    const parsed = parseAnthropicBody({
      model: 'claude-alias',
      max_tokens: 100,
      system: [{ type: 'text', text: 'sys' }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
      ],
      tools: [{ name: 'lookup', description: 'look', input_schema: { type: 'object' } }],
      tool_choice: { type: 'any', disable_parallel_tool_use: true },
      stream: true,
    });
    expect(parsed.request.system).toBe('sys');
    expect(parsed.request.messages[0].content[1]).toMatchObject({ type: 'image', mediaType: 'image/png' });
    expect(parsed.request.messages[1].content[0]).toMatchObject({ type: 'tool_call', id: 'toolu_1', name: 'lookup', arguments: '{"q":"x"}' });
    expect(parsed.request.messages[2].content[0]).toMatchObject({ type: 'tool_result', toolCallId: 'toolu_1', content: 'ok' });
    expect(parsed.request.toolChoice).toEqual({ mode: 'required' });
    expect(parsed.request.parallelToolCalls).toBe(false);
    expect(parsed.request.stream).toBe(true);
  });

  it('rejects blocks that cannot be translated', () => {
    expectAppError(
      () => parseAnthropicBody({ model: 'm', max_tokens: 5, messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }] }] }),
      'unsupported_feature',
      'thinking',
    );
    expectAppError(
      () => parseAnthropicBody({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
      'invalid_request',
      'max_tokens',
    );
    expectAppError(
      () => parseAnthropicBody({ model: 'm', max_tokens: 5, system: [{ type: 'text', text: 'x', cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: 'hi' }] }),
      'unsupported_feature',
      'cache_control',
    );
  });
});

describe('OpenAI Responses ingress', () => {
  it('translates input items and text.format', () => {
    const parsed = parseResponsesBody({
      model: 'alias',
      instructions: 'sys',
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
        { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":1}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'found' },
      ],
      max_output_tokens: 20,
      text: { format: { type: 'json_schema', name: 'x', schema: { type: 'object' } } },
    });
    expect(parsed.request.system).toBe('sys');
    expect(parsed.request.messages[0].content[0]).toEqual({ type: 'text', text: 'hello' });
    expect(parsed.request.messages[1].content[0]).toMatchObject({ type: 'tool_call', id: 'call_1', name: 'lookup' });
    expect(parsed.request.messages[2].content[0]).toMatchObject({ type: 'tool_result', toolCallId: 'call_1', content: 'found' });
    expect(parsed.request.responseFormat?.type).toBe('json_schema');
  });

  it('rejects stateful Responses features explicitly', () => {
    expectAppError(
      () => parseResponsesBody({ model: 'a', input: 'hi', previous_response_id: 'resp_1' }),
      'unsupported_feature',
      'previous_response_id',
    );
    expectAppError(
      () => parseResponsesBody({ model: 'a', input: 'hi', store: true }),
      'unsupported_feature',
      'store=true',
    );
  });
});

describe('embeddings ingress', () => {
  it('accepts strings and arrays and rejects base64 encoding', () => {
    expect(parseEmbeddingsBody({ model: 'e', input: 'hello' }).inputs).toEqual(['hello']);
    expect(parseEmbeddingsBody({ model: 'e', input: ['a', 'b'], dimensions: 4 })).toMatchObject({ inputs: ['a', 'b'], dimensions: 4 });
    expectAppError(() => parseEmbeddingsBody({ model: 'e', input: 'a', encoding_format: 'base64' }), 'unsupported_feature');
  });
});

describe('capability checks', () => {
  const base: CanonicalRequest = { model: 'm', stream: false, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] };

  it('reports missing features per adapter', () => {
    const structured: CanonicalRequest = { ...base, responseFormat: { type: 'json_schema', name: 'x', schema: { type: 'object' } } };
    expect(missingCapabilities(structured, CAPABILITIES.anthropic)).toContain('structured output: json_schema');
    expect(missingCapabilities(structured, CAPABILITIES.openai)).toEqual([]);
    expect(missingCapabilities(structured, CAPABILITIES.gemini)).toEqual([]);

    const urlImage: CanonicalRequest = { ...base, messages: [{ role: 'user', content: [{ type: 'image', mediaType: 'image/*', url: 'https://example.com/a.png' }] }] };
    expect(missingCapabilities(urlImage, CAPABILITIES.anthropic)).toContain('image URL input');
    expect(missingCapabilities(urlImage, CAPABILITIES.openai)).toEqual([]);
    expect(requiredFeatures(urlImage)).toContain('image URL input');
  });
});

describe('response formatting', () => {
  const response: CanonicalResponse = {
    id: 'u1',
    content: [
      { type: 'text', text: 'hello' },
      { type: 'tool_call', id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' },
    ],
    finishReason: 'tool_calls',
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cachedTokens: 2 },
  };
  const meta = { id: 'req_1', model: 'alias' };

  it('formats OpenAI Chat', () => {
    const body: any = formatResponse('openai_chat', response, meta);
    expect(body.object).toBe('chat.completion');
    expect(body.model).toBe('alias');
    expect(body.choices[0].message.content).toBe('hello');
    expect(body.choices[0].message.tool_calls[0].function).toEqual({ name: 'lookup', arguments: '{"q":"x"}' });
    expect(body.choices[0].finish_reason).toBe('tool_calls');
    expect(body.usage.total_tokens).toBe(15);
  });

  it('formats Anthropic Messages', () => {
    const body: any = formatResponse('anthropic_messages', response, meta);
    expect(body.type).toBe('message');
    expect(body.content).toEqual([
      { type: 'text', text: 'hello' },
      { type: 'tool_use', id: 'call_1', name: 'lookup', input: { q: 'x' } },
    ]);
    expect(body.stop_reason).toBe('tool_use');
    expect(body.usage).toMatchObject({ input_tokens: 10, output_tokens: 5 });
  });

  it('formats OpenAI Responses', () => {
    const body: any = formatResponse('openai_responses', response, meta);
    expect(body.object).toBe('response');
    expect(body.output[0].content[0].text).toBe('hello');
    expect(body.output[1]).toMatchObject({ type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' });
    expect(body.usage.total_tokens).toBe(15);
  });

  it('formats protocol-native errors', () => {
    const error = new AppError({ status: 400, code: 'unsupported_feature', message: 'no', param: 'logprobs' });
    expect(errorBody('openai_chat', error)).toMatchObject({ error: { code: 'unsupported_feature', param: 'logprobs' } });
    expect(errorBody('anthropic_messages', error)).toEqual({ type: 'error', error: { type: 'invalid_request_error', message: 'no' } });
  });
});

describe('stream encoders', () => {
  const events: CanonicalEvent[] = [
    { type: 'message_start', id: 'm1', model: 'alias' },
    { type: 'text_delta', text: 'Hi ' },
    { type: 'tool_call_start', id: 'call_1', name: 'lookup' },
    { type: 'tool_call_delta', id: 'call_1', argumentsDelta: '{"q":"x"}' },
    { type: 'tool_call_end', id: 'call_1' },
    { type: 'text_delta', text: 'there' },
    { type: 'usage', usage: { inputTokens: 4, outputTokens: 3 } },
    { type: 'finish', finishReason: 'tool_calls' },
  ];

  function encodeAll(protocol: 'openai_chat' | 'anthropic_messages' | 'openai_responses', includeUsage = true): string {
    const encoder = createStreamEncoder(protocol, { id: 'req_1', model: 'alias' }, { includeUsage });
    let out = encoder.start();
    for (const event of events) out += encoder.encode(event);
    out += encoder.end();
    return out;
  }

  it('OpenAI Chat stream contains deltas, tool call, usage and [DONE]', () => {
    const out = encodeAll('openai_chat');
    expect(out).toContain('"role":"assistant"');
    expect(out).toContain('"content":"Hi "');
    expect(out).toContain('"name":"lookup"');
    expect(out).toContain('"arguments":"{\\"q\\":\\"x\\"}"');
    expect(out).toContain('"finish_reason":"tool_calls"');
    expect(out).toContain('"usage":{"prompt_tokens":4');
    expect(out.trim().endsWith('data: [DONE]')).toBe(true);
    expect(out).not.toContain('data: [DONE]\n\ndata:');
  });

  it('Anthropic stream has ordered native events', () => {
    const out = encodeAll('anthropic_messages');
    const names = [...out.matchAll(/event: ([a-z_]+)/g)].map((m) => m[1]);
    expect(names[0]).toBe('message_start');
    expect(names).toContain('content_block_start');
    expect(names).toContain('content_block_delta');
    expect(names).toContain('content_block_stop');
    expect(names[names.length - 2]).toBe('message_delta');
    expect(names[names.length - 1]).toBe('message_stop');
    expect(out).toContain('"type":"text_delta","text":"Hi "');
    expect(out).toContain('"type":"input_json_delta","partial_json":"{\\"q\\":\\"x\\"}"');
    expect(out).toContain('"stop_reason":"tool_use"');
    // Text after a tool block must open a new block at the next index.
    expect(out).toContain('"index":2,"delta":{"type":"text_delta","text":"there"}');
  });

  it('Responses stream includes lifecycle events and final completed response', () => {
    const out = encodeAll('openai_responses');
    const payloads = out
      .split('\n\n')
      .filter(Boolean)
      .map((block) => JSON.parse(block.split('data: ')[1]));
    const types = payloads.map((p) => p.type);
    expect(types[0]).toBe('response.created');
    expect(types).toContain('response.output_text.delta');
    expect(types).toContain('response.function_call_arguments.delta');
    expect(types[types.length - 1]).toBe('response.completed');
    const final = payloads[payloads.length - 1];
    expect(final.response.output).toHaveLength(2);
    expect(final.response.output[1].arguments).toBe('{"q":"x"}');
    expect(payloads.map((p) => p.sequence_number)).toEqual(payloads.map((_, i) => i));
  });
});
