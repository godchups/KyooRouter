import { CAPABILITIES } from '../capabilities.js';
import type {
  CanonicalEmbeddingRequest,
  CanonicalEmbeddingResponse,
  CanonicalEvent,
  CanonicalRequest,
  CanonicalResponse,
  CanonicalUsage,
  ContentPart,
  FinishReason,
} from '../canonical.js';
import { normalizeFinishReason, textOf } from '../canonical.js';
import { safeFetch, resolveUpstreamTarget } from '../ssrf.js';
import { parseSse } from '../sse.js';
import {
  UpstreamHttpError,
  type ChatHandle,
  type UpstreamAdapter,
  type UpstreamBaseContext,
  type UpstreamCallContext,
  type UpstreamModelInfo,
} from './types.js';

const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_EMBEDDING_TOKENS_PER_CHUNK = 1;

export function defaultBaseUrl(kind: UpstreamBaseContext['provider']['kind']): string {
  switch (kind) {
    case 'openai':
      return 'https://api.openai.com/v1';
    case 'anthropic':
      return 'https://api.anthropic.com';
    case 'gemini':
      return 'https://generativelanguage.googleapis.com';
    default:
      return '';
  }
}

export function joinUrl(base: string, path: string): string {
  const normalizedBase = base.replace(/\/+$/, '');
  return `${normalizedBase}${path.startsWith('/') ? path : `/${path}`}`;
}

function parseJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function sanitizeUpstreamText(text: string, apiKey: string): string {
  let out = text.split(apiKey).join('[REDACTED]');
  out = out.replace(/sk-(?:ant-)?[A-Za-z0-9_-]{8,}/g, '[REDACTED]');
  out = out.replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED]');
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]');
  return out.slice(0, 300);
}

function parseRetryAfter(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, Math.ceil((date - Date.now()) / 1000));
  return undefined;
}

function requestIdFromHeaders(headers: Headers): string | undefined {
  return (
    headers.get('x-request-id') ||
    headers.get('request-id') ||
    headers.get('anthropic-request-id') ||
    headers.get('x-goog-request-id') ||
    undefined
  );
}

async function readBodyLimited(res: any, maxBytes = 64 * 1024): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      const slice = value.length > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.length;
      if (slice.length < value.length) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readUpstreamError(res: any, apiKey: string): Promise<UpstreamHttpError> {
  const status = res.status as number;
  const headers = res.headers as Headers;
  let text = '';
  try {
    text = await readBodyLimited(res);
  } catch {
    text = '';
  }
  const json = parseJson(text);
  const rawCode = json?.error?.code ?? json?.error?.status ?? json?.error?.type ?? `http_${status}`;
  const code = sanitizeUpstreamText(String(rawCode), apiKey).replace(/\s+/g, '_').slice(0, 80) || `http_${status}`;
  const retryAfterSeconds = parseRetryAfter(headers.get('retry-after'));
  // Upstream error bodies can echo user prompts or other sensitive request data.
  // Keep only the status and a normalized error code; never persist or return the body.
  return new UpstreamHttpError({
    status,
    code,
    message: `upstream error (${status})`,
    retryAfterSeconds,
    upstreamRequestId: requestIdFromHeaders(headers),
    providerType: status === 429 ? 'rate_limit_error' : status >= 500 ? 'server_error' : 'invalid_request_error',
  });
}

interface OpenResult {
  res: any;
  close: () => Promise<void>;
  upstreamRequestId?: string;
}

async function openUpstream(
  ctx: UpstreamBaseContext,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<OpenResult> {
  const timeoutSignal = AbortSignal.timeout(ctx.timeoutMs);
  const signal = AbortSignal.any([ctx.signal, timeoutSignal]);
  const resolved = await resolveUpstreamTarget(ctx.baseUrl, ctx.config);
  const finalUrl = new URL(joinUrl(resolved.url.toString(), path));
  const { response: res, close } = await safeFetch(
    { ...resolved, url: finalUrl },
    {
      method: init.method ?? 'GET',
      headers: init.headers,
      body: init.body,
      signal,
    },
  );
  if (!res.ok) {
    const error = await readUpstreamError(res, ctx.apiKey);
    await close();
    throw error;
  }
  return { res, close, upstreamRequestId: requestIdFromHeaders(res.headers) };
}

function usageFromOpenAI(usage: any): CanonicalUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const input = Number(usage.prompt_tokens ?? 0);
  const output = Number(usage.completion_tokens ?? 0);
  const cached = Number(
    usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0,
  );
  return {
    inputTokens: Number.isFinite(input) ? input : 0,
    outputTokens: Number.isFinite(output) ? output : 0,
    cachedTokens: Number.isFinite(cached) ? cached : 0,
    totalTokens: Number(usage.total_tokens ?? input + output),
  };
}

function usageFromAnthropic(usage: any): Partial<CanonicalUsage> | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const partial: Partial<CanonicalUsage> = {};
  if (typeof usage.input_tokens === 'number') partial.inputTokens = usage.input_tokens;
  if (typeof usage.output_tokens === 'number') partial.outputTokens = usage.output_tokens;
  if (typeof usage.cache_read_input_tokens === 'number') partial.cachedTokens = usage.cache_read_input_tokens;
  return partial;
}

function usageFromGemini(usage: any): CanonicalUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const input = Number(usage.promptTokenCount ?? 0);
  const output = Number(usage.candidatesTokenCount ?? 0);
  return {
    inputTokens: Number.isFinite(input) ? input : 0,
    outputTokens: Number.isFinite(output) ? output : 0,
    cachedTokens: Number(usage.cachedContentTokenCount ?? 0),
    totalTokens: Number(usage.totalTokenCount ?? input + output),
  };
}

function mergeUsage(base: CanonicalUsage, update: Partial<CanonicalUsage>): CanonicalUsage {
  return {
    inputTokens: update.inputTokens ?? base.inputTokens,
    outputTokens: update.outputTokens ?? base.outputTokens,
    cachedTokens: update.cachedTokens ?? base.cachedTokens,
    totalTokens:
      update.totalTokens ?? (update.inputTokens ?? base.inputTokens) + (update.outputTokens ?? base.outputTokens),
  };
}

function estimateTextTokens(text: string): number {
  return text.length === 0 ? 0 : Math.max(1, Math.ceil(Buffer.byteLength(text, 'utf8') / 2));
}

export function estimateRequestInputTokens(request: CanonicalRequest): number {
  let total = 0;
  if (request.system) total += estimateTextTokens(request.system);
  for (const message of request.messages) {
    for (const part of message.content) {
      if (part.type === 'text') total += estimateTextTokens(part.text);
      else if (part.type === 'image') total += 1024;
      else if (part.type === 'tool_call') total += estimateTextTokens(part.name + part.arguments);
      else if (part.type === 'tool_result') total += estimateTextTokens(part.content);
    }
  }
  if (request.tools?.length) total += estimateTextTokens(JSON.stringify(request.tools));
  return Math.max(1, total);
}

function estimateUsage(request: CanonicalRequest, outputText: string): CanonicalUsage {
  const inputTokens = estimateRequestInputTokens(request);
  const outputTokens = estimateTextTokens(outputText);
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, estimated: true };
}

function parseToolArgsObject(raw: string): Record<string, unknown> {
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('tool arguments must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function mediaDataUrl(part: Extract<ContentPart, { type: 'image' }>): string {
  return `data:${part.mediaType};base64,${part.data ?? ''}`;
}

// ---------------------------------------------------------------------------
// OpenAI / OpenAI-compatible
// ---------------------------------------------------------------------------

function buildOpenAIMessages(request: CanonicalRequest): any[] {
  const messages: any[] = [];
  if (request.system) messages.push({ role: 'system', content: request.system });
  for (const message of request.messages) {
    if (message.role === 'tool') {
      for (const part of message.content) {
        if (part.type === 'tool_result') {
          messages.push({ role: 'tool', tool_call_id: part.toolCallId, content: part.content });
        } else if (part.type === 'text') {
          messages.push({ role: 'tool', content: part.text });
        }
      }
      continue;
    }
    const toolCalls = message.content.filter((p): p is Extract<ContentPart, { type: 'tool_call' }> => p.type === 'tool_call');
    if (message.role === 'assistant') {
      const text = textOf(message.content);
      messages.push({
        role: 'assistant',
        content: text || (toolCalls.length ? null : ''),
        ...(toolCalls.length
          ? {
              tool_calls: toolCalls.map((call) => ({
                id: call.id,
                type: 'function',
                function: { name: call.name, arguments: call.arguments },
              })),
            }
          : {}),
      });
      continue;
    }
    const hasImages = message.content.some((p) => p.type === 'image');
    if (hasImages) {
      messages.push({
        role: 'user',
        content: message.content.map((part) => {
          if (part.type === 'text') return { type: 'text', text: part.text };
          if (part.type === 'image') {
            return { type: 'image_url', image_url: { url: part.url ?? mediaDataUrl(part) } };
          }
          throw new Error(`cannot translate content part ${part.type} to OpenAI user message`);
        }),
      });
    } else {
      messages.push({ role: 'user', content: textOf(message.content) });
    }
  }
  return messages;
}

function buildOpenAIChatBody(request: CanonicalRequest, model: string, kind: 'openai' | 'openai_compatible', providerConfig: any): any {
  const body: any = {
    model,
    messages: buildOpenAIMessages(request),
    stream: request.stream,
  };
  if (request.maxTokens !== undefined) {
    body[kind === 'openai' ? 'max_completion_tokens' : 'max_tokens'] = request.maxTokens;
  }
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.topP !== undefined) body.top_p = request.topP;
  if (request.stop?.length) body.stop = request.stop;
  if (request.seed !== undefined) body.seed = request.seed;
  if (request.parallelToolCalls !== undefined) body.parallel_tool_calls = request.parallelToolCalls;
  if (request.tools?.length) {
    body.tools = request.tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        ...(tool.description !== undefined ? { description: tool.description } : {}),
        parameters: tool.parameters,
        ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
      },
    }));
  }
  if (request.toolChoice) {
    body.tool_choice =
      request.toolChoice.mode === 'tool'
        ? { type: 'function', function: { name: request.toolChoice.name } }
        : request.toolChoice.mode;
  }
  if (request.responseFormat?.type === 'json_object') {
    body.response_format = { type: 'json_object' };
  } else if (request.responseFormat?.type === 'json_schema') {
    body.response_format = {
      type: 'json_schema',
      json_schema: {
        name: request.responseFormat.name,
        ...(request.responseFormat.description !== undefined ? { description: request.responseFormat.description } : {}),
        schema: request.responseFormat.schema,
        ...(request.responseFormat.strict !== undefined ? { strict: request.responseFormat.strict } : {}),
      },
    };
  }
  if (request.stream && (kind === 'openai' || providerConfig?.streamUsage === true)) {
    body.stream_options = { include_usage: true };
  }
  return body;
}

function parseOpenAIMessageContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: any) => (part?.type === 'text' || part?.type === 'output_text' ? String(part.text ?? '') : ''))
      .join('');
  }
  return '';
}

function parseOpenAIResponse(json: any): CanonicalResponse {
  const choice = json?.choices?.[0];
  if (!choice) throw new Error('upstream response has no choices');
  const message = choice.message ?? {};
  const content: ContentPart[] = [];
  const text = parseOpenAIMessageContent(message.content);
  if (text) content.push({ type: 'text', text });
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  toolCalls.forEach((call: any, index: number) => {
    content.push({
      type: 'tool_call',
      id: String(call.id ?? `call_${index}`),
      name: String(call.function?.name ?? ''),
      arguments: typeof call.function?.arguments === 'string' ? call.function.arguments : JSON.stringify(call.function?.arguments ?? {}),
    });
  });
  return {
    id: String(json.id ?? ''),
    model: typeof json.model === 'string' ? json.model : undefined,
    content,
    finishReason: normalizeFinishReason(choice.finish_reason),
    usage: usageFromOpenAI(json.usage) ?? { inputTokens: 0, outputTokens: 0, estimated: true },
  };
}

async function* openAIStream(
  res: any,
  close: () => Promise<void>,
  request: CanonicalRequest,
): AsyncGenerator<CanonicalEvent> {
  const tools = new Map<number, { id: string; name: string }>();
  let usage: CanonicalUsage | undefined;
  let finishReason: FinishReason | undefined;
  let outputText = '';
  let emittedError = false;
  let sawToolCalls = false;
  try {
    for await (const sseEvent of parseSse(res.body as AsyncIterable<Uint8Array>)) {
      if (sseEvent.data === '[DONE]') break;
      const chunk = parseJson(sseEvent.data);
      if (!chunk) throw new Error('upstream returned invalid JSON in SSE data');
      if (chunk.error) {
        emittedError = true;
        yield {
          type: 'error',
          code: String(chunk.error.code ?? chunk.error.type ?? 'upstream_error').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80),
          message: 'upstream stream error',
        };
        break;
      }
      const chunkUsage = usageFromOpenAI(chunk.usage);
      if (chunkUsage) usage = chunkUsage;
      const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
      for (const choice of choices) {
        const delta = choice.delta ?? {};
        if (typeof delta.content === 'string' && delta.content.length > 0) {
          outputText += delta.content;
          yield { type: 'text_delta', text: delta.content };
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const index = Number(tc.index ?? 0);
            let state = tools.get(index);
            if (!state) {
              state = {
                id: String(tc.id ?? `call_${index}`),
                name: String(tc.function?.name ?? ''),
              };
              sawToolCalls = true;
              tools.set(index, state);
              yield { type: 'tool_call_start', id: state.id, name: state.name };
            }
            if (typeof tc.function?.arguments === 'string' && tc.function.arguments.length > 0) {
              outputText += tc.function.arguments;
              yield { type: 'tool_call_delta', id: state.id, argumentsDelta: tc.function.arguments };
            }
          }
        }
        if (choice.finish_reason) {
          finishReason = normalizeFinishReason(choice.finish_reason);
          for (const state of tools.values()) yield { type: 'tool_call_end', id: state.id };
          tools.clear();
        }
      }
    }
    if (!emittedError) {
      for (const state of tools.values()) yield { type: 'tool_call_end', id: state.id };
      const finalUsage = usage ?? estimateUsage(request, outputText);
      yield { type: 'usage', usage: finalUsage };
      yield { type: 'finish', finishReason: finishReason ?? (sawToolCalls ? 'tool_calls' : 'stop') };
    }
  } finally {
    await close();
  }
}

const openAIAdapterBase = {
  capabilities: CAPABILITIES.openai,
  async listModels(ctx: UpstreamBaseContext): Promise<UpstreamModelInfo[]> {
    const { res, close } = await openUpstream(ctx, '/models', {
      method: 'GET',
      headers: { authorization: `Bearer ${ctx.apiKey}`, accept: 'application/json' },
    });
    try {
      const json = await res.json();
      const data = Array.isArray(json?.data) ? json.data : [];
      return data
        .filter((item: any) => typeof item?.id === 'string')
        .map((item: any) => ({ id: item.id, displayName: item.id }));
    } finally {
      await close();
    }
  },
};

const openAIAdapter: UpstreamAdapter = {
  kind: 'openai',
  defaultBaseUrl: defaultBaseUrl('openai'),
  ...openAIAdapterBase,
  async chat(ctx, request): Promise<ChatHandle> {
    const body = buildOpenAIChatBody(request, ctx.model.remote_id, 'openai', ctx.provider.config ? parseJson(ctx.provider.config) : null);
    const { res, close, upstreamRequestId } = await openUpstream(ctx, '/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.apiKey}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    });
    if (!request.stream) {
      try {
        return { kind: 'json', response: parseOpenAIResponse(await res.json()), upstreamRequestId };
      } finally {
        await close();
      }
    }
    return { kind: 'stream', events: openAIStream(res, close, request), upstreamRequestId };
  },
  async embed(ctx, request) {
    const body: any = { model: ctx.model.remote_id, input: request.inputs, encoding_format: 'float' };
    if (request.dimensions !== undefined) body.dimensions = request.dimensions;
    const { res, close } = await openUpstream(ctx, '/embeddings', {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.apiKey}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    });
    try {
      const json = await res.json();
      const data = Array.isArray(json?.data) ? [...json.data].sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0)) : [];
      const embeddings = data.map((item: any) => (Array.isArray(item.embedding) ? item.embedding.map(Number) : []));
      const promptTokens = Number(json?.usage?.prompt_tokens ?? 0);
      return {
        embeddings,
        usage: { promptTokens, totalTokens: Number(json?.usage?.total_tokens ?? promptTokens) },
      };
    } finally {
      await close();
    }
  },
};

const openAICompatibleAdapter: UpstreamAdapter = {
  kind: 'openai_compatible',
  defaultBaseUrl: '',
  ...openAIAdapterBase,
  capabilities: CAPABILITIES.openai_compatible,
  async chat(ctx, request): Promise<ChatHandle> {
    const body = buildOpenAIChatBody(request, ctx.model.remote_id, 'openai_compatible', ctx.provider.config ? parseJson(ctx.provider.config) : null);
    const { res, close, upstreamRequestId } = await openUpstream(ctx, '/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.apiKey}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    });
    if (!request.stream) {
      try {
        return { kind: 'json', response: parseOpenAIResponse(await res.json()), upstreamRequestId };
      } finally {
        await close();
      }
    }
    return { kind: 'stream', events: openAIStream(res, close, request), upstreamRequestId };
  },
  async embed(ctx, request) {
    return openAIAdapter.embed!(ctx, request);
  },
};

// ---------------------------------------------------------------------------
// Anthropic
// ---------------------------------------------------------------------------

function buildAnthropicMessages(request: CanonicalRequest): any[] {
  const messages: any[] = [];
  const push = (role: 'user' | 'assistant', blocks: any[]) => {
    if (!blocks.length) return;
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  };
  for (const message of request.messages) {
    if (message.role === 'tool') {
      const blocks = message.content
        .filter((p): p is Extract<ContentPart, { type: 'tool_result' }> => p.type === 'tool_result')
        .map((part) => ({
          type: 'tool_result',
          tool_use_id: part.toolCallId,
          content: part.content,
          ...(part.isError ? { is_error: true } : {}),
        }));
      push('user', blocks);
      continue;
    }
    if (message.role === 'assistant') {
      const blocks: any[] = [];
      const text = textOf(message.content);
      if (text) blocks.push({ type: 'text', text });
      for (const part of message.content) {
        if (part.type === 'tool_call') {
          blocks.push({
            type: 'tool_use',
            id: part.id,
            name: part.name,
            input: parseToolArgsObject(part.arguments),
          });
        }
      }
      push('assistant', blocks);
      continue;
    }
    const blocks: any[] = [];
    for (const part of message.content) {
      if (part.type === 'text') blocks.push({ type: 'text', text: part.text });
      else if (part.type === 'image') {
        if (part.url) throw new Error('Anthropic upstream does not support image URLs');
        blocks.push({ type: 'image', source: { type: 'base64', media_type: part.mediaType, data: part.data } });
      } else {
        throw new Error(`cannot translate ${part.type} into Anthropic message`);
      }
    }
    push('user', blocks);
  }
  return messages;
}

function buildAnthropicBody(request: CanonicalRequest, model: string): any {
  const body: any = {
    model,
    max_tokens: request.maxTokens ?? 4096,
    messages: buildAnthropicMessages(request),
    stream: request.stream,
  };
  if (request.system) body.system = request.system;
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.topP !== undefined) body.top_p = request.topP;
  if (request.topK !== undefined) body.top_k = request.topK;
  if (request.stop?.length) body.stop_sequences = request.stop;
  if (request.tools?.length) {
    body.tools = request.tools.map((tool) => ({
      name: tool.name,
      ...(tool.description !== undefined ? { description: tool.description } : {}),
      input_schema: tool.parameters,
    }));
  }
  if (request.toolChoice) {
    if (request.toolChoice.mode === 'tool') {
      body.tool_choice = { type: 'tool', name: request.toolChoice.name, ...(request.parallelToolCalls === false ? { disable_parallel_tool_use: true } : {}) };
    } else if (request.toolChoice.mode === 'required') {
      body.tool_choice = { type: 'any', ...(request.parallelToolCalls === false ? { disable_parallel_tool_use: true } : {}) };
    } else {
      body.tool_choice = { type: request.toolChoice.mode, ...(request.parallelToolCalls === false ? { disable_parallel_tool_use: true } : {}) };
    }
  } else if (request.parallelToolCalls === false && request.tools?.length) {
    body.tool_choice = { type: 'auto', disable_parallel_tool_use: true };
  }
  return body;
}

function anthropicHeaders(apiKey: string): Record<string, string> {
  return {
    'x-api-key': apiKey,
    'anthropic-version': ANTHROPIC_VERSION,
    'content-type': 'application/json',
    accept: 'application/json',
  };
}

function parseAnthropicResponse(json: any): CanonicalResponse {
  const content: ContentPart[] = [];
  for (const block of Array.isArray(json?.content) ? json.content : []) {
    if (block.type === 'text') content.push({ type: 'text', text: String(block.text ?? '') });
    else if (block.type === 'tool_use') {
      content.push({
        type: 'tool_call',
        id: String(block.id),
        name: String(block.name),
        arguments: JSON.stringify(block.input ?? {}),
      });
    }
  }
  const usage = usageFromAnthropic(json?.usage);
  return {
    id: String(json?.id ?? ''),
    model: typeof json?.model === 'string' ? json.model : undefined,
    content,
    finishReason: normalizeFinishReason(json?.stop_reason),
    usage: usage
      ? { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0, cachedTokens: usage.cachedTokens }
      : { inputTokens: 0, outputTokens: 0, estimated: true },
  };
}

async function* anthropicStream(
  res: any,
  close: () => Promise<void>,
  request: CanonicalRequest,
): AsyncGenerator<CanonicalEvent> {
  const toolBlocks = new Map<number, { id: string; name: string }>();
  let usage: CanonicalUsage = { inputTokens: 0, outputTokens: 0 };
  let sawUsage = false;
  let finishReason: FinishReason | undefined;
  let outputText = '';
  let errored = false;
  let sawToolCalls = false;
  try {
    for await (const sseEvent of parseSse(res.body as AsyncIterable<Uint8Array>)) {
      const data = parseJson(sseEvent.data);
      if (!data) continue;
      const type = data.type ?? sseEvent.event;
      if (type === 'message_start') {
        const u = usageFromAnthropic(data.message?.usage);
        if (u) {
          usage = mergeUsage(usage, u);
          sawUsage = true;
        }
        yield { type: 'message_start', id: String(data.message?.id ?? ''), model: data.message?.model };
      } else if (type === 'content_block_start') {
        const block = data.content_block;
        if (block?.type === 'tool_use') {
          sawToolCalls = true;
          toolBlocks.set(Number(data.index), { id: String(block.id), name: String(block.name) });
          yield { type: 'tool_call_start', id: String(block.id), name: String(block.name) };
        }
      } else if (type === 'content_block_delta') {
        const delta = data.delta;
        if (delta?.type === 'text_delta' && delta.text) {
          outputText += delta.text;
          yield { type: 'text_delta', text: String(delta.text) };
        } else if (delta?.type === 'input_json_delta') {
          const tool = toolBlocks.get(Number(data.index));
          if (tool) {
            outputText += String(delta.partial_json ?? '');
            yield { type: 'tool_call_delta', id: tool.id, argumentsDelta: String(delta.partial_json ?? '') };
          }
        } else if (delta?.type === 'thinking_delta') {
          throw new Error('Anthropic upstream returned unsupported thinking content');
        }
      } else if (type === 'content_block_stop') {
        const tool = toolBlocks.get(Number(data.index));
        if (tool) {
          toolBlocks.delete(Number(data.index));
          yield { type: 'tool_call_end', id: tool.id };
        }
      } else if (type === 'message_delta') {
        const u = usageFromAnthropic(data.usage);
        if (u) {
          usage = mergeUsage(usage, u);
          sawUsage = true;
        }
        if (data.delta?.stop_reason) finishReason = normalizeFinishReason(data.delta.stop_reason);
      } else if (type === 'error') {
        errored = true;
        yield {
          type: 'error',
          code: String(data.error?.type ?? 'upstream_error').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80),
          message: 'Anthropic stream error',
        };
        break;
      }
    }
    if (!errored) {
      for (const tool of toolBlocks.values()) yield { type: 'tool_call_end', id: tool.id };
      yield { type: 'usage', usage: sawUsage ? usage : estimateUsage(request, outputText) };
      yield { type: 'finish', finishReason: finishReason ?? (sawToolCalls ? 'tool_calls' : 'stop') };
    }
  } finally {
    await close();
  }
}

const anthropicAdapter: UpstreamAdapter = {
  kind: 'anthropic',
  capabilities: CAPABILITIES.anthropic,
  defaultBaseUrl: defaultBaseUrl('anthropic'),
  async listModels(ctx: UpstreamBaseContext): Promise<UpstreamModelInfo[]> {
    const results: UpstreamModelInfo[] = [];
    let afterId: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const path = `/v1/models?limit=1000${afterId ? `&after_id=${encodeURIComponent(afterId)}` : ''}`;
      const { res, close } = await openUpstream(ctx, path, { method: 'GET', headers: anthropicHeaders(ctx.apiKey) });
      try {
        const json = await res.json();
        const data = Array.isArray(json?.data) ? json.data : [];
        for (const item of data) {
          if (typeof item?.id === 'string') results.push({ id: item.id, displayName: item.display_name ?? item.id });
        }
        if (!json?.has_more || !json?.last_id) break;
        afterId = String(json.last_id);
      } finally {
        await close();
      }
    }
    return results;
  },
  async chat(ctx, request): Promise<ChatHandle> {
    const body = buildAnthropicBody(request, ctx.model.remote_id);
    const { res, close, upstreamRequestId } = await openUpstream(ctx, '/v1/messages', {
      method: 'POST',
      headers: anthropicHeaders(ctx.apiKey),
      body: JSON.stringify(body),
    });
    if (!request.stream) {
      try {
        return { kind: 'json', response: parseAnthropicResponse(await res.json()), upstreamRequestId };
      } finally {
        await close();
      }
    }
    return { kind: 'stream', events: anthropicStream(res, close, request), upstreamRequestId };
  },
};

// ---------------------------------------------------------------------------
// Gemini
// ---------------------------------------------------------------------------

function buildGeminiContents(request: CanonicalRequest): any[] {
  const contents: any[] = [];
  const push = (role: 'user' | 'model', parts: any[]) => {
    if (!parts.length) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };
  for (const message of request.messages) {
    if (message.role === 'tool') {
      const parts: any[] = [];
      for (const part of message.content) {
        if (part.type === 'tool_result') {
          if (!part.name) throw new Error(`Gemini tool result for ${part.toolCallId} has no matching function name`);
          parts.push({
            functionResponse: {
              name: part.name,
              response: part.isError ? { error: part.content } : { result: part.content },
            },
          });
        }
      }
      push('user', parts);
      continue;
    }
    if (message.role === 'assistant') {
      const parts: any[] = [];
      const text = textOf(message.content);
      if (text) parts.push({ text });
      for (const part of message.content) {
        if (part.type === 'tool_call') {
          parts.push({ functionCall: { name: part.name, args: parseToolArgsObject(part.arguments) } });
        }
      }
      push('model', parts);
      continue;
    }
    const parts: any[] = [];
    for (const part of message.content) {
      if (part.type === 'text') parts.push({ text: part.text });
      else if (part.type === 'image') {
        if (part.url) throw new Error('Gemini upstream does not support image URLs');
        parts.push({ inlineData: { mimeType: part.mediaType, data: part.data } });
      } else {
        throw new Error(`cannot translate ${part.type} into Gemini content`);
      }
    }
    push('user', parts);
  }
  return contents;
}

function buildGeminiBody(request: CanonicalRequest): any {
  const body: any = { contents: buildGeminiContents(request) };
  if (request.system) body.systemInstruction = { parts: [{ text: request.system }] };
  if (request.tools?.length) {
    body.tools = [
      {
        functionDeclarations: request.tools.map((tool) => ({
          name: tool.name,
          ...(tool.description !== undefined ? { description: tool.description } : {}),
          parameters: tool.parameters,
        })),
      },
    ];
  }
  if (request.toolChoice) {
    const config: any = {};
    if (request.toolChoice.mode === 'none') config.mode = 'NONE';
    else if (request.toolChoice.mode === 'required') config.mode = 'ANY';
    else if (request.toolChoice.mode === 'tool') {
      config.mode = 'ANY';
      config.allowedFunctionNames = [request.toolChoice.name];
    } else config.mode = 'AUTO';
    body.toolConfig = { functionCallingConfig: config };
  }
  const generationConfig: any = {};
  if (request.maxTokens !== undefined) generationConfig.maxOutputTokens = request.maxTokens;
  if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
  if (request.topP !== undefined) generationConfig.topP = request.topP;
  if (request.topK !== undefined) generationConfig.topK = request.topK;
  if (request.stop?.length) generationConfig.stopSequences = request.stop;
  if (request.seed !== undefined) generationConfig.seed = request.seed;
  if (request.responseFormat?.type === 'json_object') {
    generationConfig.responseMimeType = 'application/json';
  } else if (request.responseFormat?.type === 'json_schema') {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseSchema = request.responseFormat.schema;
  }
  if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;
  return body;
}

function geminiHeaders(apiKey: string): Record<string, string> {
  return { 'x-goog-api-key': apiKey, 'content-type': 'application/json', accept: 'application/json' };
}

function geminiToolCallId(counter: number): string {
  return `gemini_call_${counter}`;
}

function parseGeminiResponse(json: any): CanonicalResponse {
  const candidate = json?.candidates?.[0];
  const content: ContentPart[] = [];
  const parts = candidate?.content?.parts;
  if (Array.isArray(parts)) {
    let counter = 0;
    for (const part of parts) {
      if (typeof part.text === 'string' && part.text.length) content.push({ type: 'text', text: part.text });
      if (part.functionCall) {
        counter += 1;
        content.push({
          type: 'tool_call',
          id: geminiToolCallId(counter),
          name: String(part.functionCall.name ?? ''),
          arguments: JSON.stringify(part.functionCall.args ?? {}),
        });
      }
    }
  }
  let finishReason = normalizeFinishReason(candidate?.finishReason);
  if (!candidate && json?.promptFeedback?.blockReason) finishReason = 'content_filter';
  return {
    id: String(json?.responseId ?? ''),
    model: typeof json?.modelVersion === 'string' ? json.modelVersion : undefined,
    content,
    finishReason,
    usage: usageFromGemini(json?.usageMetadata) ?? { inputTokens: 0, outputTokens: 0, estimated: true },
  };
}

async function* geminiStream(
  res: any,
  close: () => Promise<void>,
  request: CanonicalRequest,
): AsyncGenerator<CanonicalEvent> {
  let usage: CanonicalUsage | undefined;
  let finishReason: FinishReason | undefined;
  let outputText = '';
  let toolCounter = 0;
  try {
    for await (const sseEvent of parseSse(res.body as AsyncIterable<Uint8Array>)) {
      if (!sseEvent.data || sseEvent.data === '[DONE]') continue;
      const chunk = parseJson(sseEvent.data);
      if (!chunk) throw new Error('Gemini upstream returned invalid JSON in SSE data');
      if (chunk.error) {
        yield {
          type: 'error',
          code: String(chunk.error.status ?? chunk.error.code ?? 'upstream_error').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80),
          message: 'Gemini stream error',
        };
        return;
      }
      const chunkUsage = usageFromGemini(chunk.usageMetadata);
      if (chunkUsage) usage = chunkUsage;
      const candidate = chunk.candidates?.[0];
      if (!candidate && chunk.promptFeedback?.blockReason) finishReason = 'content_filter';
      const parts = candidate?.content?.parts;
      if (Array.isArray(parts)) {
        for (const part of parts) {
          if (typeof part.text === 'string' && part.text.length) {
            outputText += part.text;
            yield { type: 'text_delta', text: part.text };
          }
          if (part.functionCall) {
            toolCounter += 1;
            const id = geminiToolCallId(toolCounter);
            const args = JSON.stringify(part.functionCall.args ?? {});
            outputText += args;
            yield { type: 'tool_call_start', id, name: String(part.functionCall.name ?? '') };
            if (args.length) yield { type: 'tool_call_delta', id, argumentsDelta: args };
            yield { type: 'tool_call_end', id };
          }
        }
      }
      if (candidate?.finishReason) finishReason = normalizeFinishReason(candidate.finishReason);
    }
    yield { type: 'usage', usage: usage ?? estimateUsage(request, outputText) };
    yield { type: 'finish', finishReason: finishReason ?? (toolCounter ? 'tool_calls' : 'stop') };
  } finally {
    await close();
  }
}

const geminiAdapter: UpstreamAdapter = {
  kind: 'gemini',
  capabilities: CAPABILITIES.gemini,
  defaultBaseUrl: defaultBaseUrl('gemini'),
  async listModels(ctx: UpstreamBaseContext): Promise<UpstreamModelInfo[]> {
    const results: UpstreamModelInfo[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const path = `/v1beta/models?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      const { res, close } = await openUpstream(ctx, path, {
        method: 'GET',
        headers: { 'x-goog-api-key': ctx.apiKey, accept: 'application/json' },
      });
      try {
        const json = await res.json();
        for (const item of Array.isArray(json?.models) ? json.models : []) {
          if (typeof item?.name !== 'string') continue;
          const id = item.name.replace(/^models\//, '');
          const methods: string[] = Array.isArray(item.supportedGenerationMethods) ? item.supportedGenerationMethods : [];
          if (methods.length && !methods.includes('generateContent') && !methods.includes('embedContent')) continue;
          results.push({ id, displayName: item.displayName ?? id });
        }
        if (!json?.nextPageToken) break;
        pageToken = String(json.nextPageToken);
      } finally {
        await close();
      }
    }
    return results;
  },
  async chat(ctx, request): Promise<ChatHandle> {
    const body = buildGeminiBody(request);
    const method = request.stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
    const path = `/v1beta/models/${encodeURIComponent(ctx.model.remote_id)}:${method}`;
    const { res, close, upstreamRequestId } = await openUpstream(ctx, path, {
      method: 'POST',
      headers: geminiHeaders(ctx.apiKey),
      body: JSON.stringify(body),
    });
    if (!request.stream) {
      try {
        return { kind: 'json', response: parseGeminiResponse(await res.json()), upstreamRequestId };
      } finally {
        await close();
      }
    }
    return { kind: 'stream', events: geminiStream(res, close, request), upstreamRequestId };
  },
  async embed(ctx, request): Promise<CanonicalEmbeddingResponse> {
    const path = `/v1beta/models/${encodeURIComponent(ctx.model.remote_id)}:batchEmbedContents`;
    const body: any = {
      requests: request.inputs.map((text) => ({
        model: `models/${ctx.model.remote_id}`,
        content: { parts: [{ text }] },
        ...(request.dimensions !== undefined ? { outputDimensionality: request.dimensions } : {}),
      })),
    };
    const { res, close } = await openUpstream(ctx, path, {
      method: 'POST',
      headers: geminiHeaders(ctx.apiKey),
      body: JSON.stringify(body),
    });
    try {
      const json = await res.json();
      const embeddings = Array.isArray(json?.embeddings)
        ? json.embeddings.map((item: any) => (Array.isArray(item.values) ? item.values.map(Number) : []))
        : [];
      const promptTokens = request.inputs.reduce((sum, text) => sum + estimateTextTokens(text), 0);
      return { embeddings, usage: { promptTokens, totalTokens: promptTokens } };
    } finally {
      await close();
    }
  },
};

const ADAPTERS: Record<UpstreamBaseContext['provider']['kind'], UpstreamAdapter> = {
  openai: openAIAdapter,
  openai_compatible: openAICompatibleAdapter,
  anthropic: anthropicAdapter,
  gemini: geminiAdapter,
};

export function getAdapter(kind: UpstreamBaseContext['provider']['kind']): UpstreamAdapter {
  const adapter = ADAPTERS[kind];
  if (!adapter) throw new Error(`unknown provider kind: ${kind}`);
  return adapter;
}

export { DEFAULT_EMBEDDING_TOKENS_PER_CHUNK, estimateTextTokens };
