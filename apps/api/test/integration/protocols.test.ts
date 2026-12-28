import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addProviderKey,
  createAlias,
  createClientKey,
  createHarness,
  createProvider,
  fetchProviderModels,
  patchModel,
  setProviderBaseUrl,
  type Harness,
} from '../helpers/harness.js';
import { MockUpstream } from '../helpers/mock-upstream.js';

let mock: MockUpstream;
let h: Harness;
let clientSecret: string;
let openaiProviderId: string;
let anthropicProviderId: string;
let geminiProviderId: string;

function modelFor(providerId: string, remoteId: string) {
  return h.db.get<{ id: string }>('SELECT id FROM provider_models WHERE provider_id = ? AND remote_id = ?', [providerId, remoteId]);
}

beforeAll(async () => {
  mock = new MockUpstream();
  await mock.start();
  h = await createHarness();

  openaiProviderId = await createProvider(h, { name: 'mock-openai', kind: 'openai_compatible', baseUrl: `${mock.baseUrl}/openai/v1` });
  await addProviderKey(h, openaiProviderId, 'openai-key', 'sk-mock-openai-key-123456');

  anthropicProviderId = await createProvider(h, { name: 'mock-anthropic', kind: 'anthropic' });
  await setProviderBaseUrl(h, anthropicProviderId, `${mock.baseUrl}/anthropic`);
  await addProviderKey(h, anthropicProviderId, 'anthropic-key', 'sk-ant-mock-key-123456');

  geminiProviderId = await createProvider(h, { name: 'mock-gemini', kind: 'gemini' });
  await setProviderBaseUrl(h, geminiProviderId, `${mock.baseUrl}/gemini`);
  await addProviderKey(h, geminiProviderId, 'gemini-key', 'AIza-mock-gemini-key-123456');

  const openaiModels = await fetchProviderModels(h, openaiProviderId);
  const anthropicModels = await fetchProviderModels(h, anthropicProviderId);
  const geminiModels = await fetchProviderModels(h, geminiProviderId);
  expect(openaiModels).toHaveLength(2);
  expect(anthropicModels).toHaveLength(2);
  expect(geminiModels).toHaveLength(2);

  for (const provider of [openaiProviderId, anthropicProviderId, geminiProviderId]) {
    const model = await modelFor(provider, 'mock-openai');
    await patchModel(h, model!.id, {
      inputPriceUsdPerMtok: 1,
      outputPriceUsdPerMtok: 2,
      maxOutputTokens: 100,
      contextWindow: 100000,
    });
  }

  const openaiModel = await modelFor(openaiProviderId, 'mock-openai');
  const anthropicModel = await modelFor(anthropicProviderId, 'mock-openai');
  const geminiModel = await modelFor(geminiProviderId, 'mock-openai');

  await createAlias(h, { name: 'openai-text', strategy: 'priority', targets: [{ providerModelId: openaiModel!.id }] });
  await createAlias(h, { name: 'anthropic-text', strategy: 'priority', targets: [{ providerModelId: anthropicModel!.id }] });
  await createAlias(h, { name: 'gemini-text', strategy: 'priority', targets: [{ providerModelId: geminiModel!.id }] });

  clientSecret = (await createClientKey(h, { name: 'protocol-client', rpmLimit: 10000 })).secret;
});

afterAll(async () => {
  await h.close();
  await mock.close();
});

describe('protocol compatibility', () => {
  it('serves the official OpenAI SDK for non-streaming, streaming, and tool calls', async () => {
    const client = new OpenAI({ apiKey: clientSecret, baseURL: `${h.baseUrl}/v1`, maxRetries: 0 });
    const completion = await client.chat.completions.create({
      model: 'openai-text',
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(completion.choices[0].message.content).toBe('mock-openai(mock-openai): hello');
    expect(completion.usage?.total_tokens).toBe(15);
    expect(completion.model).toBe('openai-text');

    const stream = await client.chat.completions.create({
      model: 'openai-text',
      messages: [{ role: 'user', content: 'streamed hello' }],
      stream: true,
    });
    let text = '';
    for await (const chunk of stream) {
      text += chunk.choices[0]?.delta?.content ?? '';
    }
    expect(text).toBe('mock-openai(mock-openai): streamed hello');

    const toolCompletion = await client.chat.completions.create({
      model: 'openai-text',
      messages: [{ role: 'user', content: 'CALL_TOOL please' }],
      tools: [
        {
          type: 'function',
          function: { name: 'lookup', description: 'lookup', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
        },
      ],
    });
    expect(toolCompletion.choices[0].finish_reason).toBe('tool_calls');
    expect(toolCompletion.choices[0].message.tool_calls?.[0].function.name).toBe('lookup');
    expect(toolCompletion.choices[0].message.tool_calls?.[0].function.arguments).toBe('{"q":"test"}');
  });

  it('serves the official Anthropic SDK for non-streaming and streaming', async () => {
    const client = new Anthropic({ apiKey: clientSecret, baseURL: h.baseUrl, maxRetries: 0 });
    const message = await client.messages.create({
      model: 'anthropic-text',
      max_tokens: 50,
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(message.type).toBe('message');
    expect(message.role).toBe('assistant');
    expect(message.model).toBe('anthropic-text');
    const textBlock = message.content.find((block) => block.type === 'text');
    expect(textBlock && textBlock.type === 'text' ? textBlock.text : '').toBe('mock-anthropic(mock-openai): hello');
    expect(message.usage.input_tokens).toBe(12);
    expect(message.usage.output_tokens).toBe(4);

    const stream = client.messages.stream({
      model: 'anthropic-text',
      max_tokens: 50,
      messages: [{ role: 'user', content: 'streamed hello' }],
    });
    let text = '';
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') text += event.delta.text;
    }
    expect(text).toBe('mock-anthropic(mock-openai): streamed hello');
    const final = await stream.finalMessage();
    expect(final.stop_reason).toBe('end_turn');
    expect(final.usage.input_tokens).toBe(12);
    expect(final.usage.output_tokens).toBe(4);
  });

  it('cross-translates Anthropic ingress to Gemini upstream (JSON and SSE)', async () => {
    const nonStream = await h.api(
      'POST',
      '/v1/messages',
      { model: 'gemini-text', max_tokens: 50, messages: [{ role: 'user', content: 'hello gemini' }] },
      undefined,
      { 'x-api-key': clientSecret },
    );
    expect(nonStream.status).toBe(200);
    expect(nonStream.body.type).toBe('message');
    expect(nonStream.body.model).toBe('gemini-text');
    expect(nonStream.body.content).toEqual([{ type: 'text', text: 'mock-gemini(unknown): hello gemini' }]);
    expect(nonStream.body.usage).toMatchObject({ input_tokens: 9, output_tokens: 3 });

    const stream = await h.api(
      'POST',
      '/v1/messages',
      { model: 'gemini-text', max_tokens: 50, stream: true, messages: [{ role: 'user', content: 'stream gemini' }] },
      undefined,
      { 'x-api-key': clientSecret },
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    let text = '';
    for (const line of stream.text.split('\n')) {
      if (!line.startsWith('data: ')) continue;
      const payload = JSON.parse(line.slice(6));
      if (payload.type === 'content_block_delta' && payload.delta?.type === 'text_delta') text += payload.delta.text;
    }
    expect(text).toBe('mock-gemini(unknown): stream gemini');
    expect(stream.text).toContain('event: message_stop');
  });

  it('cross-translates OpenAI ingress to Anthropic upstream, including tool calls and streaming', async () => {
    const nonStream = await h.api(
      'POST',
      '/v1/chat/completions',
      { model: 'anthropic-text', messages: [{ role: 'user', content: 'hello claude' }] },
      undefined,
      { authorization: `Bearer ${clientSecret}` },
    );
    expect(nonStream.status).toBe(200);
    expect(nonStream.body.choices[0].message.content).toBe('mock-anthropic(mock-openai): hello claude');
    expect(nonStream.body.choices[0].finish_reason).toBe('stop');

    const stream = await h.api(
      'POST',
      '/v1/chat/completions',
      { model: 'anthropic-text', stream: true, messages: [{ role: 'user', content: 'stream claude' }] },
      undefined,
      { authorization: `Bearer ${clientSecret}` },
    );
    expect(stream.status).toBe(200);
    let text = '';
    for (const line of stream.text.split('\n')) {
      if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
      const payload = JSON.parse(line.slice(6));
      text += payload.choices?.[0]?.delta?.content ?? '';
    }
    expect(text).toBe('mock-anthropic(mock-openai): stream claude');
    expect(stream.text.trim().endsWith('data: [DONE]')).toBe(true);

    const tool = await h.api(
      'POST',
      '/v1/chat/completions',
      {
        model: 'anthropic-text',
        messages: [{ role: 'user', content: 'CALL_TOOL' }],
        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
      },
      undefined,
      { authorization: `Bearer ${clientSecret}` },
    );
    expect(tool.status).toBe(200);
    expect(tool.body.choices[0].message.tool_calls[0]).toMatchObject({
      id: 'toolu_mock_1',
      function: { name: 'lookup', arguments: '{"q":"test"}' },
    });
  });

  it('works with the official OpenAI SDK responses resource (JSON and streaming)', async () => {
    const client = new OpenAI({ apiKey: clientSecret, baseURL: `${h.baseUrl}/v1`, maxRetries: 0 });
    const response = await client.responses.create({ model: 'openai-text', input: 'sdk responses' });
    expect(response.status).toBe('completed');
    expect((response as any).output[0].content[0].text).toBe('mock-openai(mock-openai): sdk responses');

    const stream = await client.responses.create({ model: 'openai-text', input: 'sdk responses stream', stream: true });
    let text = '';
    let lastType = '';
    for await (const event of stream) {
      lastType = event.type;
      if (event.type === 'response.output_text.delta') text += event.delta;
    }
    expect(text).toBe('mock-openai(mock-openai): sdk responses stream');
    expect(lastType).toBe('response.completed');
  });

  it('serves /v1/responses (JSON and SSE), /v1/models and /v1/embeddings', async () => {
    const headers = { authorization: `Bearer ${clientSecret}` };
    const models = await h.api('GET', '/v1/models', undefined, undefined, headers);
    expect(models.status).toBe(200);
    expect(models.body.object).toBe('list');
    expect(models.body.data.map((m: any) => m.id)).toEqual(expect.arrayContaining(['openai-text', 'anthropic-text', 'gemini-text']));
    expect(models.body.data[0]).toMatchObject({ object: 'model', owned_by: 'kyoorouter' });

    const nonStream = await h.api('POST', '/v1/responses', { model: 'openai-text', input: 'hello responses', max_output_tokens: 20 }, undefined, headers);
    expect(nonStream.status).toBe(200);
    expect(nonStream.body.object).toBe('response');
    expect(nonStream.body.status).toBe('completed');
    expect(nonStream.body.output[0].content[0].text).toBe('mock-openai(mock-openai): hello responses');

    const stream = await h.api('POST', '/v1/responses', { model: 'openai-text', input: 'stream responses', stream: true }, undefined, headers);
    expect(stream.status).toBe(200);
    const payloads = stream.text
      .split('\n\n')
      .filter((block) => block.trim().startsWith('event:') || block.trim().startsWith('data:'))
      .map((block) => {
        const line = block.split('\n').find((l) => l.startsWith('data: '));
        return line ? JSON.parse(line.slice(6)) : null;
      })
      .filter(Boolean);
    const deltas = payloads.filter((p) => p.type === 'response.output_text.delta').map((p) => p.delta).join('');
    expect(deltas).toBe('mock-openai(mock-openai): stream responses');
    expect(payloads[payloads.length - 1].type).toBe('response.completed');
    expect(payloads[payloads.length - 1].response.output[0].content[0].text).toBe('mock-openai(mock-openai): stream responses');

    const embeddings = await h.api('POST', '/v1/embeddings', { model: 'openai-text', input: ['a', 'b'] }, undefined, headers);
    expect(embeddings.status).toBe(200);
    expect(embeddings.body.object).toBe('list');
    expect(embeddings.body.data).toHaveLength(2);
    expect(embeddings.body.data[0]).toMatchObject({ object: 'embedding', index: 0, embedding: [0.1, 0.2, 0.3] });
    expect(embeddings.body.model).toBe('openai-text');
  });

  it('translates base64 images and structured output into each upstream request shape', async () => {
    const auth = { authorization: `Bearer ${clientSecret}` };
    const imageUrl = 'data:image/png;base64,aGVsbG8=';
    const imageMessage = [{ role: 'user', content: [{ type: 'text', text: 'describe' }, { type: 'image_url', image_url: { url: imageUrl } }] }];

    mock.resetCalls();
    const openaiRes = await h.api('POST', '/v1/chat/completions', {
      model: 'openai-text',
      messages: imageMessage,
      response_format: { type: 'json_schema', json_schema: { name: 'out', schema: { type: 'object', properties: { caption: { type: 'string' } } } } },
    }, undefined, auth);
    expect(openaiRes.status).toBe(200);
    const openaiCall = mock.calls.find((c) => c.kind === 'openai_chat')!;
    expect(openaiCall.body.messages[0].content[1]).toEqual({ type: 'image_url', image_url: { url: imageUrl } });
    expect(openaiCall.body.response_format).toMatchObject({ type: 'json_schema', json_schema: { name: 'out' } });
    expect(openaiCall.body.max_completion_tokens).toBeUndefined();
    expect(openaiCall.body.max_tokens).toBe(100);

    mock.resetCalls();
    const anthropicRes = await h.api('POST', '/v1/chat/completions', { model: 'anthropic-text', messages: imageMessage }, undefined, auth);
    expect(anthropicRes.status).toBe(200);
    const anthropicCall = mock.calls.find((c) => c.kind === 'anthropic_chat')!;
    expect(anthropicCall.body.messages[0].content[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } });

    mock.resetCalls();
    const geminiRes = await h.api('POST', '/v1/chat/completions', {
      model: 'gemini-text',
      messages: imageMessage,
      response_format: { type: 'json_schema', json_schema: { name: 'out', schema: { type: 'object', properties: { caption: { type: 'string' } } } } },
    }, undefined, auth);
    expect(geminiRes.status).toBe(200);
    const geminiCall = mock.calls.find((c) => c.kind === 'gemini_chat')!;
    expect(geminiCall.body.contents[0].parts[1]).toEqual({ inlineData: { mimeType: 'image/png', data: 'aGVsbG8=' } });
    expect(geminiCall.body.generationConfig).toMatchObject({ responseMimeType: 'application/json', responseSchema: { type: 'object' } });
  });

  it('translates Anthropic tool_use/tool_result history into OpenAI tool messages', async () => {
    mock.resetCalls();
    const res = await h.api(
      'POST',
      '/v1/messages',
      {
        model: 'openai-text',
        max_tokens: 50,
        tools: [{ name: 'lookup', input_schema: { type: 'object', properties: { q: { type: 'string' } } } }],
        messages: [
          { role: 'user', content: 'CALL_TOOL' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'found' }, { type: 'text', text: 'now summarize' }] },
        ],
      },
      undefined,
      { 'x-api-key': clientSecret },
    );
    expect(res.status).toBe(200);
    const call = mock.calls.find((c) => c.kind === 'openai_chat')!;
    const assistant = call.body.messages.find((m: any) => m.role === 'assistant');
    expect(assistant.tool_calls[0]).toMatchObject({ id: 'toolu_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } });
    const toolMessage = call.body.messages.find((m: any) => m.role === 'tool');
    expect(toolMessage).toEqual({ role: 'tool', tool_call_id: 'toolu_1', content: 'found' });
    const lastUser = call.body.messages[call.body.messages.length - 1];
    expect(lastUser).toEqual({ role: 'user', content: 'now summarize' });
  });

  it('never persists or returns upstream error bodies that might echo prompt content', async () => {
    mock.onOpenAIChat = async ({ reply }) => {
      reply.code(400);
      return { error: { message: 'SECRET_PROMPT_MARKER from provider', type: 'invalid_request_error', code: 'bad_request' } };
    };
    try {
      const res = await h.api(
        'POST',
        '/v1/chat/completions',
        { model: 'openai-text', messages: [{ role: 'user', content: 'SECRET_PROMPT_MARKER' }] },
        undefined,
        { authorization: `Bearer ${clientSecret}` },
      );
      expect(res.status).toBe(400);
      expect(res.body.error.message).toBe('upstream error (400)');
      expect(res.text).not.toContain('SECRET_PROMPT_MARKER');
      const log = await h.api('GET', `/api/logs/${res.headers.get('x-request-id')}`, undefined, h.adminCookie);
      expect(log.body.request.errorCode).toBe('upstream_rejected_request');
      expect(log.body.request.errorMessage).toBe('upstream error (400)');
      expect(JSON.stringify(log.body)).not.toContain('SECRET_PROMPT_MARKER');
      const dbRows = await h.db.query<Record<string, unknown>>('SELECT error_message FROM requests WHERE id = ?', [res.headers.get('x-request-id')]);
      expect(JSON.stringify(dbRows)).not.toContain('SECRET_PROMPT_MARKER');
    } finally {
      mock.onOpenAIChat = null;
    }
  });

  it('returns clear protocol-native errors for untranslatable features without calling upstream', async () => {
    mock.resetCalls();
    const structured = await h.api(
      'POST',
      '/v1/chat/completions',
      {
        model: 'anthropic-text',
        messages: [{ role: 'user', content: 'hi' }],
        response_format: { type: 'json_schema', json_schema: { name: 'out', schema: { type: 'object' } } },
      },
      undefined,
      { authorization: `Bearer ${clientSecret}` },
    );
    expect(structured.status).toBe(400);
    expect(structured.body.error.code).toBe('unsupported_feature');
    expect(structured.body.error.message).toContain('structured output: json_schema');
    expect(mock.count('anthropic_chat')).toBe(0);
    const structuredLog = await h.api('GET', `/api/logs/${structured.headers.get('x-request-id')}`, undefined, h.adminCookie);
    expect(structuredLog.body.request.status).toBe('error');
    expect(structuredLog.body.request.errorCode).toBe('unsupported_feature');
    expect(structuredLog.body.request.httpStatus).toBe(400);

    const imageUrl = await h.api(
      'POST',
      '/v1/chat/completions',
      { model: 'anthropic-text', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/image.png' } }] }] },
      undefined,
      { authorization: `Bearer ${clientSecret}` },
    );
    expect(imageUrl.status).toBe(400);
    expect(imageUrl.body.error.code).toBe('unsupported_feature');
    expect(imageUrl.body.error.message).toContain('image URL input');
    expect(mock.count('anthropic_chat')).toBe(0);

    const unknownParam = await h.api(
      'POST',
      '/v1/chat/completions',
      { model: 'openai-text', messages: [{ role: 'user', content: 'hi' }], mystery: true },
      undefined,
      { authorization: `Bearer ${clientSecret}` },
    );
    expect(unknownParam.status).toBe(400);
    expect(unknownParam.body.error.code).toBe('unsupported_parameter');

    const missingAuth = await h.api('POST', '/v1/messages', { model: 'anthropic-text', max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] });
    expect(missingAuth.status).toBe(401);
    expect(missingAuth.body).toEqual({ type: 'error', error: { type: 'authentication_error', message: 'invalid or missing API key' } });

    const unknownModel = await h.api(
      'POST',
      '/v1/chat/completions',
      { model: 'does-not-exist', messages: [{ role: 'user', content: 'hi' }] },
      undefined,
      { authorization: `Bearer ${clientSecret}` },
    );
    expect(unknownModel.status).toBe(404);
    expect(unknownModel.body.error.code).toBe('model_not_found');
    const unknownLog = await h.api('GET', `/api/logs/${unknownModel.headers.get('x-request-id')}`, undefined, h.adminCookie);
    expect(unknownLog.body.request.status).toBe('error');
    expect(unknownLog.body.request.errorCode).toBe('model_not_found');
  });
});
