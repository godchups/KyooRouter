import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

export interface MockCall {
  kind:
    | 'openai_chat'
    | 'openai_embeddings'
    | 'openai_models'
    | 'anthropic_chat'
    | 'anthropic_models'
    | 'gemini_chat'
    | 'gemini_embeddings'
    | 'gemini_models';
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: any;
}

export interface MockHandlerContext {
  req: FastifyRequest;
  reply: FastifyReply;
  body: any;
  call: MockCall;
}

export type MockHandler = (ctx: MockHandlerContext) => unknown | Promise<unknown>;

function sseData(data: unknown): string {
  return `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
}

function sseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function lastUserText(body: any): string {
  const messages = Array.isArray(body?.messages) ? body.messages : Array.isArray(body?.contents) ? body.contents : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const content = messages[i]?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      const text = content
        .map((part: any) => (typeof part === 'string' ? part : part?.text ?? ''))
        .join('');
      if (text) return text;
    }
    const parts = messages[i]?.parts;
    if (Array.isArray(parts)) {
      const text = parts.map((part: any) => part?.text ?? '').join('');
      if (text) return text;
    }
  }
  return '';
}

export class MockUpstream {
  readonly app: FastifyInstance;
  readonly calls: MockCall[] = [];
  modelIds: string[] = ['mock-openai', 'mock-openai-2'];
  onOpenAIChat: MockHandler | null = null;
  onAnthropicChat: MockHandler | null = null;
  onGeminiChat: MockHandler | null = null;
  onEmbeddings: MockHandler | null = null;
  baseUrl = '';

  constructor() {
    this.app = Fastify({ logger: false });
    this.registerRoutes();
  }

  count(kind: MockCall['kind']): number {
    return this.calls.filter((call) => call.kind === kind).length;
  }

  resetCalls(): void {
    this.calls.length = 0;
  }

  async start(): Promise<void> {
    await this.app.listen({ host: '127.0.0.1', port: 0 });
    const address = this.app.server.address();
    if (!address || typeof address === 'string') throw new Error('mock upstream failed to bind');
    this.baseUrl = `http://127.0.0.1:${address.port}`;
  }

  async close(): Promise<void> {
    await this.app.close();
  }

  private registerRoutes(): void {
    const app = this.app;

    app.get('/openai/v1/models', async (req) => {
      this.calls.push({ kind: 'openai_models', path: req.url, headers: req.headers, body: null });
      return { object: 'list', data: this.modelIds.map((id) => ({ id, object: 'model' })) };
    });

    app.post('/openai/v1/embeddings', async (req, reply) => {
      const call: MockCall = { kind: 'openai_embeddings', path: req.url, headers: req.headers, body: req.body };
      this.calls.push(call);
      if (this.onEmbeddings) return this.onEmbeddings({ req, reply, body: req.body, call });
      const input = Array.isArray((req.body as any)?.input) ? (req.body as any).input : [(req.body as any)?.input];
      return {
        object: 'list',
        data: input.map((_: unknown, index: number) => ({ object: 'embedding', index, embedding: [0.1, 0.2, 0.3] })),
        model: (req.body as any)?.model,
        usage: { prompt_tokens: 3, total_tokens: 3 },
      };
    });

    app.post('/openai/v1/chat/completions', async (req, reply) => {
      const call: MockCall = { kind: 'openai_chat', path: req.url, headers: req.headers, body: req.body };
      this.calls.push(call);
      if (this.onOpenAIChat) return this.onOpenAIChat({ req, reply, body: req.body, call });
      return this.defaultOpenAIChat(req, reply, req.body as any);
    });

    app.get('/anthropic/v1/models', async (req) => {
      this.calls.push({ kind: 'anthropic_models', path: req.url, headers: req.headers, body: null });
      return { data: this.modelIds.map((id) => ({ id, type: 'model', display_name: id })), has_more: false, first_id: this.modelIds[0], last_id: this.modelIds[this.modelIds.length - 1] };
    });

    app.post('/anthropic/v1/messages', async (req, reply) => {
      const call: MockCall = { kind: 'anthropic_chat', path: req.url, headers: req.headers, body: req.body };
      this.calls.push(call);
      if (this.onAnthropicChat) return this.onAnthropicChat({ req, reply, body: req.body, call });
      return this.defaultAnthropicChat(req, reply, req.body as any);
    });

    app.get('/gemini/v1beta/models', async (req) => {
      this.calls.push({ kind: 'gemini_models', path: req.url, headers: req.headers, body: null });
      return {
        models: this.modelIds.map((id) => ({ name: `models/${id}`, displayName: id, supportedGenerationMethods: ['generateContent', 'embedContent'] })),
      };
    });

    app.post('/gemini/v1beta/models/:action', async (req, reply) => {
      const action = (req.params as { action: string }).action;
      if (action.endsWith(':batchEmbedContents')) {
        const call: MockCall = { kind: 'gemini_embeddings', path: req.url, headers: req.headers, body: req.body };
        this.calls.push(call);
        if (this.onEmbeddings) return this.onEmbeddings({ req, reply, body: req.body, call });
        const count = Array.isArray((req.body as any)?.requests) ? (req.body as any).requests.length : 1;
        return { embeddings: Array.from({ length: count }, () => ({ values: [0.4, 0.5, 0.6] })) };
      }
      const call: MockCall = { kind: 'gemini_chat', path: req.url, headers: req.headers, body: req.body };
      this.calls.push(call);
      if (this.onGeminiChat) return this.onGeminiChat({ req, reply, body: req.body, call });
      return this.defaultGeminiChat(req, reply, req.body as any, action);
    });
  }

  defaultOpenAIChat(req: FastifyRequest, reply: FastifyReply, body: any): unknown {
    const prompt = lastUserText(body);
    const wantsTool = prompt.includes('CALL_TOOL');
    const text = `mock-openai(${body.model}): ${prompt}`;
    if (!body.stream) {
      return {
        id: 'chatcmpl-mock',
        object: 'chat.completion',
        created: 1,
        model: body.model,
        choices: [
          {
            index: 0,
            message: wantsTool
              ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_mock_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"test"}' } }] }
              : { role: 'assistant', content: text },
            finish_reason: wantsTool ? 'tool_calls' : 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      };
    }
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta: any, finish: string | null = null) =>
      sseData({ id: 'chatcmpl-mock', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] });
    reply.raw.write(chunk({ role: 'assistant', content: '' }));
    if (wantsTool) {
      reply.raw.write(chunk({ tool_calls: [{ index: 0, id: 'call_mock_1', type: 'function', function: { name: 'lookup', arguments: '' } }] }));
      reply.raw.write(chunk({ tool_calls: [{ index: 0, function: { arguments: '{"q":"test"}' } }] }));
      reply.raw.write(chunk({}, 'tool_calls'));
    } else {
      const first = text.slice(0, Math.max(1, Math.floor(text.length / 2)));
      const second = text.slice(first.length);
      reply.raw.write(chunk({ content: first }));
      if (second) reply.raw.write(chunk({ content: second }));
      reply.raw.write(chunk({}, 'stop'));
    }
    reply.raw.write(
      sseData({ id: 'chatcmpl-mock', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }),
    );
    reply.raw.write('data: [DONE]\n\n');
    reply.raw.end();
    return reply;
  }

  defaultAnthropicChat(req: FastifyRequest, reply: FastifyReply, body: any): unknown {
    const prompt = lastUserText(body);
    const wantsTool = prompt.includes('CALL_TOOL');
    const text = `mock-anthropic(${body.model}): ${prompt}`;
    if (!body.stream) {
      return {
        id: 'msg_mock',
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: wantsTool
          ? [{ type: 'tool_use', id: 'toolu_mock_1', name: 'lookup', input: { q: 'test' } }]
          : [{ type: 'text', text }],
        stop_reason: wantsTool ? 'tool_use' : 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 12, output_tokens: 4 },
      };
    }
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
    reply.raw.write(
      sseEvent('message_start', {
        type: 'message_start',
        message: { id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 0 } },
      }),
    );
    if (wantsTool) {
      reply.raw.write(sseEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_mock_1', name: 'lookup', input: {} } }));
      reply.raw.write(sseEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"q":"test"}' } }));
      reply.raw.write(sseEvent('content_block_stop', { type: 'content_block_stop', index: 0 }));
    } else {
      reply.raw.write(sseEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
      const first = text.slice(0, Math.max(1, Math.floor(text.length / 2)));
      reply.raw.write(sseEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: first } }));
      reply.raw.write(sseEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(first.length) } }));
      reply.raw.write(sseEvent('content_block_stop', { type: 'content_block_stop', index: 0 }));
    }
    reply.raw.write(
      sseEvent('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: wantsTool ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: 4 },
      }),
    );
    reply.raw.write(sseEvent('message_stop', { type: 'message_stop' }));
    reply.raw.end();
    return reply;
  }

  defaultGeminiChat(req: FastifyRequest, reply: FastifyReply, body: any, action: string): unknown {
    const prompt = lastUserText(body);
    const wantsTool = prompt.includes('CALL_TOOL');
    const text = `mock-gemini(${body.model ?? 'unknown'}): ${prompt}`;
    const streaming = action.endsWith(':streamGenerateContent');
    if (!streaming) {
      return {
        responseId: 'gemini_mock',
        modelVersion: 'mock-gemini',
        candidates: [
          {
            content: {
              role: 'model',
              parts: wantsTool ? [{ functionCall: { name: 'lookup', args: { q: 'test' } } }] : [{ text }],
            },
            finishReason: wantsTool ? 'STOP' : 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 3, totalTokenCount: 12 },
      };
    }
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
    const splitAt = Math.max(1, Math.floor(text.length / 2));
    const firstParts = wantsTool
      ? [{ functionCall: { name: 'lookup', args: { q: 'test' } } }]
      : [{ text: text.slice(0, splitAt) }];
    reply.raw.write(
      sseData({
        responseId: 'gemini_mock',
        modelVersion: 'mock-gemini',
        candidates: [{ content: { role: 'model', parts: firstParts } }],
      }),
    );
    reply.raw.write(
      sseData({
        responseId: 'gemini_mock',
        modelVersion: 'mock-gemini',
        candidates: [
          {
            content: { role: 'model', parts: wantsTool ? [] : [{ text: text.slice(splitAt) }] },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 3, totalTokenCount: 12 },
      }),
    );
    reply.raw.end();
    return reply;
  }
}
