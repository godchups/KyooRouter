import type {
  CanonicalEmbeddingRequest,
  CanonicalMessage,
  CanonicalRequest,
  CanonicalResponseFormat,
  CanonicalTool,
  CanonicalToolChoice,
  ContentPart,
} from '../canonical.js';
import { badRequest, unsupportedFeature, unsupportedParameter } from '../errors.js';

export type IngressProtocol =
  | 'openai_chat'
  | 'openai_responses'
  | 'openai_embeddings'
  | 'anthropic_messages';

type Json = Record<string, any>;

function record(value: unknown, label: string): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw badRequest(`${label} must be an object`);
  }
  return value as Json;
}

function rejectUnknownKeys(obj: Json, allowed: string[], label: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw unsupportedParameter(`${label}.${key}`);
  }
}

function rejectPresent(obj: Json, keys: string[], label: string, featurePrefix = ''): void {
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) {
      throw unsupportedFeature(`${featurePrefix}${label}.${key}`);
    }
  }
}

function optNumber(obj: Json, key: string, opts: { min?: number; max?: number; integer?: boolean } = {}): number | undefined {
  const value = obj[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw badRequest(`${key} must be a number`);
  if (opts.integer && !Number.isInteger(value)) throw badRequest(`${key} must be an integer`);
  if (opts.min !== undefined && value < opts.min) throw badRequest(`${key} must be >= ${opts.min}`);
  if (opts.max !== undefined && value > opts.max) throw badRequest(`${key} must be <= ${opts.max}`);
  return value;
}

function optBool(obj: Json, key: string): boolean | undefined {
  const value = obj[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw badRequest(`${key} must be a boolean`);
  return value;
}

function requiredString(obj: Json, key: string): string {
  const value = obj[key];
  if (typeof value !== 'string' || !value.length) throw badRequest(`${key} is required and must be a non-empty string`);
  return value;
}

function parseStop(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return [value];
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return value as string[];
  throw badRequest('stop must be a string or an array of strings');
}

function parseDataUrl(value: string): { mediaType: string; data: string } {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(value);
  if (!match || !match[1].startsWith('image/')) {
    throw badRequest('image data URL must be a base64 data URL with an image/* media type');
  }
  return { mediaType: match[1], data: match[2] };
}

function parseImageUrl(value: unknown): Extract<ContentPart, { type: 'image' }> {
  let url: string;
  if (typeof value === 'string') {
    url = value;
  } else {
    const obj = record(value, 'image_url');
    rejectUnknownKeys(obj, ['url', 'detail'], 'image_url');
    if (obj.detail !== undefined && obj.detail !== null && obj.detail !== 'auto') {
      throw unsupportedFeature('image detail level other than auto');
    }
    if (typeof obj.url !== 'string' || !obj.url) throw badRequest('image_url.url is required');
    url = obj.url;
  }
  if (url.startsWith('data:')) {
    const parsed = parseDataUrl(url);
    return { type: 'image', mediaType: parsed.mediaType, data: parsed.data };
  }
  if (!/^https?:\/\//i.test(url)) throw badRequest('image URL must be http(s) or a base64 data URL');
  return { type: 'image', mediaType: 'image/*', url };
}

function parseToolChoiceOpenAI(value: unknown): CanonicalToolChoice | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === 'auto' || value === 'none' || value === 'required') return { mode: value };
  const obj = record(value, 'tool_choice');
  if (obj.type !== 'function' || !obj.function || typeof obj.function.name !== 'string') {
    throw unsupportedFeature('tool_choice mode other than auto/none/required/function');
  }
  return { mode: 'tool', name: obj.function.name };
}

function parseToolsOpenAI(value: unknown): CanonicalTool[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw badRequest('tools must be an array');
  return value.map((raw, index) => {
    const tool = record(raw, `tools[${index}]`);
    if (tool.type !== 'function') throw unsupportedFeature(`tool type ${String(tool.type)}`);
    rejectUnknownKeys(tool, ['type', 'function'], `tools[${index}]`);
    const fn = record(tool.function, `tools[${index}].function`);
    rejectUnknownKeys(fn, ['name', 'description', 'parameters', 'strict'], `tools[${index}].function`);
    const name = requiredString(fn, 'name');
    if (fn.parameters !== undefined && (typeof fn.parameters !== 'object' || fn.parameters === null || Array.isArray(fn.parameters))) {
      throw badRequest(`tools[${index}].function.parameters must be an object`);
    }
    const result: CanonicalTool = {
      name,
      parameters: fn.parameters ?? { type: 'object', properties: {} },
    };
    if (typeof fn.description === 'string') result.description = fn.description;
    if (fn.strict === true) result.strict = true;
    if (fn.strict !== undefined && typeof fn.strict !== 'boolean') throw badRequest('tools[].function.strict must be boolean');
    return result;
  });
}

function parseResponseFormatOpenAI(value: unknown): CanonicalResponseFormat | undefined {
  if (value === undefined || value === null) return undefined;
  const obj = record(value, 'response_format');
  if (obj.type === 'text') return { type: 'text' };
  if (obj.type === 'json_object') return { type: 'json_object' };
  if (obj.type === 'json_schema') {
    rejectUnknownKeys(obj, ['type', 'json_schema'], 'response_format');
    const js = record(obj.json_schema, 'response_format.json_schema');
    rejectUnknownKeys(js, ['name', 'description', 'schema', 'strict'], 'response_format.json_schema');
    const name = requiredString(js, 'name');
    if (!js.schema || typeof js.schema !== 'object' || Array.isArray(js.schema)) {
      throw badRequest('response_format.json_schema.schema must be an object');
    }
    return {
      type: 'json_schema',
      name,
      description: typeof js.description === 'string' ? js.description : undefined,
      schema: js.schema,
      strict: typeof js.strict === 'boolean' ? js.strict : undefined,
    };
  }
  throw unsupportedFeature(`response_format type ${String(obj.type)}`);
}

function parseOpenAIChatMessage(raw: unknown, index: number): { role: 'system' | 'user' | 'assistant' | 'tool'; content: ContentPart[] } {
  const msg = record(raw, `messages[${index}]`);
  rejectUnknownKeys(
    msg,
    ['role', 'content', 'name', 'tool_calls', 'tool_call_id', 'refusal', 'audio', 'function_call'],
    `messages[${index}]`,
  );
  rejectPresent(msg, ['refusal', 'audio', 'function_call'], `messages[${index}]`);
  const role = msg.role;
  if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(role)) {
    throw badRequest(`messages[${index}].role is invalid`);
  }
  const content: ContentPart[] = [];

  if (typeof msg.content === 'string') {
    content.push({ type: 'text', text: msg.content });
  } else if (Array.isArray(msg.content)) {
    msg.content.forEach((rawPart: unknown, partIndex: number) => {
      const part = record(rawPart, `messages[${index}].content[${partIndex}]`);
      if (part.type === 'text' && typeof part.text === 'string') {
        content.push({ type: 'text', text: part.text });
      } else if (part.type === 'image_url' && role === 'user') {
        content.push(parseImageUrl(part.image_url));
      } else {
        throw unsupportedFeature(`message content part type ${String(part.type)}`);
      }
    });
  } else if (msg.content !== null && msg.content !== undefined) {
    throw badRequest(`messages[${index}].content must be a string or array`);
  }

  if (role === 'assistant' && msg.tool_calls !== undefined && msg.tool_calls !== null) {
    if (!Array.isArray(msg.tool_calls)) throw badRequest('tool_calls must be an array');
    msg.tool_calls.forEach((rawCall: unknown, callIndex: number) => {
      const call = record(rawCall, `messages[${index}].tool_calls[${callIndex}]`);
      if (call.type !== 'function') throw unsupportedFeature(`tool call type ${String(call.type)}`);
      const fn = record(call.function, `tool_calls[${callIndex}].function`);
      if (typeof call.id !== 'string' || !call.id || typeof fn.name !== 'string' || !fn.name) {
        throw badRequest('tool call id, function.name are required');
      }
      content.push({
        type: 'tool_call',
        id: call.id,
        name: fn.name,
        arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
      });
    });
  }

  if (role === 'tool') {
    const callId = msg.tool_call_id;
    if (typeof callId !== 'string' || !callId) throw badRequest('tool message requires tool_call_id');
    return {
      role: 'tool',
      content: [{ type: 'tool_result', toolCallId: callId, content: content.map((p) => (p.type === 'text' ? p.text : '')).join('') }],
    };
  }
  if (role === 'system' || role === 'developer') return { role: 'system', content };
  if (role === 'assistant') return { role: 'assistant', content };
  return { role: 'user', content };
}

export interface ParsedChatRequest {
  request: CanonicalRequest;
  includeUsage: boolean;
}

export function parseOpenAIChatBody(rawBody: unknown): ParsedChatRequest {
  const body = record(rawBody, 'body');
  rejectUnknownKeys(
    body,
    [
      'model',
      'messages',
      'stream',
      'stream_options',
      'max_tokens',
      'max_completion_tokens',
      'temperature',
      'top_p',
      'top_k',
      'stop',
      'tools',
      'tool_choice',
      'parallel_tool_calls',
      'response_format',
      'seed',
      'user',
      'metadata',
      'n',
      'logprobs',
      'top_logprobs',
      'presence_penalty',
      'frequency_penalty',
      'logit_bias',
      'audio',
      'modalities',
      'prediction',
      'reasoning_effort',
      'store',
      'service_tier',
      'functions',
      'function_call',
      'web_search_options',
    ],
    'body',
  );
  if (body.n !== undefined && body.n !== null && body.n !== 1) throw unsupportedFeature('n greater than 1');
  if (body.logprobs === true) throw unsupportedFeature('logprobs');
  if (body.top_logprobs !== undefined && body.top_logprobs !== null && body.top_logprobs !== 0) throw unsupportedFeature('top_logprobs');
  for (const key of ['presence_penalty', 'frequency_penalty']) {
    if (body[key] !== undefined && body[key] !== null && body[key] !== 0) throw unsupportedFeature(key);
  }
  if (body.logit_bias && Object.keys(body.logit_bias).length) throw unsupportedFeature('logit_bias');
  rejectPresent(body, ['audio', 'prediction', 'reasoning_effort', 'service_tier', 'functions', 'function_call', 'web_search_options'], 'body');
  if (body.modalities !== undefined && body.modalities !== null) {
    if (!Array.isArray(body.modalities) || body.modalities.length !== 1 || body.modalities[0] !== 'text') {
      throw unsupportedFeature('modalities other than text');
    }
  }
  if (body.store === true) throw unsupportedFeature('store=true (this router does not store responses)');
  if (body.stream_options !== undefined && body.stream_options !== null) {
    const so = record(body.stream_options, 'stream_options');
    rejectUnknownKeys(so, ['include_usage'], 'stream_options');
  }

  const model = requiredString(body, 'model');
  if (!Array.isArray(body.messages) || body.messages.length === 0) throw badRequest('messages must be a non-empty array');
  const parsed = body.messages.map((message: unknown, index: number) => parseOpenAIChatMessage(message, index));
  const systemParts: string[] = [];
  const messages: CanonicalMessage[] = [];
  for (const message of parsed) {
    if (message.role === 'system') {
      const text = message.content.filter((p) => p.type === 'text').map((p) => (p.type === 'text' ? p.text : '')).join('');
      if (text) systemParts.push(text);
    } else {
      messages.push({ role: message.role as 'user' | 'assistant' | 'tool', content: message.content });
    }
  }

  const request: CanonicalRequest = {
    model,
    messages,
    stream: optBool(body, 'stream') ?? false,
  };
  if (systemParts.length) request.system = systemParts.join('\n');
  const maxTokens = optNumber(body, 'max_completion_tokens', { min: 1, integer: true }) ?? optNumber(body, 'max_tokens', { min: 1, integer: true });
  if (maxTokens !== undefined) request.maxTokens = maxTokens;
  const temperature = optNumber(body, 'temperature', { min: 0, max: 2 });
  if (temperature !== undefined) request.temperature = temperature;
  const topP = optNumber(body, 'top_p', { min: 0, max: 1 });
  if (topP !== undefined) request.topP = topP;
  const topK = optNumber(body, 'top_k', { min: 1, integer: true });
  if (topK !== undefined) request.topK = topK;
  const stop = parseStop(body.stop);
  if (stop !== undefined) request.stop = stop;
  const seed = optNumber(body, 'seed', { integer: true });
  if (seed !== undefined) request.seed = seed;
  const tools = parseToolsOpenAI(body.tools);
  if (tools !== undefined) request.tools = tools;
  const toolChoice = parseToolChoiceOpenAI(body.tool_choice);
  if (toolChoice !== undefined) request.toolChoice = toolChoice;
  const parallel = optBool(body, 'parallel_tool_calls');
  if (parallel !== undefined) request.parallelToolCalls = parallel;
  const responseFormat = parseResponseFormatOpenAI(body.response_format);
  if (responseFormat !== undefined) request.responseFormat = responseFormat;
  if (request.toolChoice && !request.tools?.length) {
    throw badRequest('tool_choice requires tools');
  }
  return { request, includeUsage: body.stream_options?.include_usage === true };
}

function parseAnthropicContent(
  rawContent: unknown,
  role: 'user' | 'assistant',
  label: string,
): ContentPart[] {
  const parts: ContentPart[] = [];
  if (typeof rawContent === 'string') {
    parts.push({ type: 'text', text: rawContent });
    return parts;
  }
  if (!Array.isArray(rawContent)) throw badRequest(`${label} must be a string or array`);
  rawContent.forEach((rawBlock, index) => {
    const block = record(rawBlock, `${label}[${index}]`);
    if (block.type === 'text') {
      if (typeof block.text !== 'string') throw badRequest(`${label}[${index}].text must be a string`);
      if (block.cache_control !== undefined) throw unsupportedFeature('prompt caching (cache_control)');
      parts.push({ type: 'text', text: block.text });
    } else if (block.type === 'image' && role === 'user') {
      const source = record(block.source, `${label}[${index}].source`);
      if (source.type === 'base64') {
        if (typeof source.media_type !== 'string' || !source.media_type.startsWith('image/') || typeof source.data !== 'string') {
          throw badRequest('base64 image source requires image media_type and data');
        }
        parts.push({ type: 'image', mediaType: source.media_type, data: source.data });
      } else if (source.type === 'url' && typeof source.url === 'string') {
        parts.push({ type: 'image', mediaType: 'image/*', url: source.url });
      } else {
        throw unsupportedFeature(`Anthropic image source type ${String(source.type)}`);
      }
    } else if (block.type === 'tool_use' && role === 'assistant') {
      if (typeof block.id !== 'string' || typeof block.name !== 'string') throw badRequest('tool_use requires id and name');
      parts.push({
        type: 'tool_call',
        id: block.id,
        name: block.name,
        arguments: JSON.stringify(block.input ?? {}),
      });
    } else if (block.type === 'tool_result' && role === 'user') {
      if (typeof block.tool_use_id !== 'string') throw badRequest('tool_result requires tool_use_id');
      let content = '';
      if (typeof block.content === 'string') content = block.content;
      else if (Array.isArray(block.content)) {
        content = block.content
          .map((rawInner: unknown) => {
            const inner = record(rawInner, 'tool_result content');
            if (inner.type !== 'text') throw unsupportedFeature(`tool_result content type ${String(inner.type)}`);
            return inner.text;
          })
          .join('');
      } else if (block.content !== undefined) throw badRequest('tool_result.content must be a string or array');
      parts.push({
        type: 'tool_result',
        toolCallId: block.tool_use_id,
        content,
        isError: block.is_error === true,
      });
    } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
      throw unsupportedFeature('extended thinking');
    } else {
      throw unsupportedFeature(`Anthropic content block type ${String(block.type)}`);
    }
  });
  return parts;
}

function normalizeToolResultMessages(messages: CanonicalMessage[]): CanonicalMessage[] {
  const out: CanonicalMessage[] = [];
  for (const message of messages) {
    let pending: ContentPart[] = [];
    const flush = () => {
      if (pending.length) {
        out.push({ role: message.role, content: pending });
        pending = [];
      }
    };
    for (const part of message.content) {
      if (part.type === 'tool_result') {
        flush();
        out.push({ role: 'tool', content: [part] });
      } else {
        pending.push(part);
      }
    }
    flush();
  }
  return out;
}

export function parseAnthropicBody(rawBody: unknown): ParsedChatRequest {
  const body = record(rawBody, 'body');
  rejectUnknownKeys(
    body,
    ['model', 'messages', 'max_tokens', 'system', 'stream', 'temperature', 'top_p', 'top_k', 'stop_sequences', 'tools', 'tool_choice', 'metadata', 'thinking', 'service_tier'],
    'body',
  );
  rejectPresent(body, ['thinking', 'service_tier'], 'body');
  const model = requiredString(body, 'model');
  if (!Array.isArray(body.messages) || body.messages.length === 0) throw badRequest('messages must be a non-empty array');
  const rawMessages: CanonicalMessage[] = body.messages.map((raw: unknown, index: number) => {
    const msg = record(raw, `messages[${index}]`);
    rejectUnknownKeys(msg, ['role', 'content'], `messages[${index}]`);
    if (msg.role !== 'user' && msg.role !== 'assistant') throw badRequest(`messages[${index}].role must be user or assistant`);
    const content = parseAnthropicContent(msg.content, msg.role, `messages[${index}].content`);
    if (msg.role === 'user' && content.some((part) => part.type === 'tool_result') && content.some((part) => part.type === 'image')) {
      throw unsupportedFeature('image inside tool_result message');
    }
    return { role: msg.role, content };
  });
  const messages: CanonicalMessage[] = normalizeToolResultMessages(rawMessages);
  let system: string | undefined;
  if (typeof body.system === 'string') system = body.system;
  else if (Array.isArray(body.system)) {
    system = body.system
      .map((raw: unknown, index: number) => {
        const block = record(raw, `system[${index}]`);
        if (block.type !== 'text' || typeof block.text !== 'string') throw unsupportedFeature('non-text system block');
        if (block.cache_control !== undefined) throw unsupportedFeature('prompt caching (cache_control)');
        return block.text;
      })
      .join('\n');
  } else if (body.system !== undefined && body.system !== null) {
    throw badRequest('system must be a string or array');
  }
  const maxTokens = optNumber(body, 'max_tokens', { min: 1, integer: true });
  if (maxTokens === undefined) throw badRequest('max_tokens is required');

  const request: CanonicalRequest = {
    model,
    messages,
    maxTokens,
    stream: optBool(body, 'stream') ?? false,
  };
  if (system) request.system = system;
  const temperature = optNumber(body, 'temperature', { min: 0, max: 1 });
  if (temperature !== undefined) request.temperature = temperature;
  const topP = optNumber(body, 'top_p', { min: 0, max: 1 });
  if (topP !== undefined) request.topP = topP;
  const topK = optNumber(body, 'top_k', { min: 1, integer: true });
  if (topK !== undefined) request.topK = topK;
  const stop = parseStop(body.stop_sequences);
  if (stop !== undefined) request.stop = stop;

  if (body.tools !== undefined && body.tools !== null) {
    if (!Array.isArray(body.tools)) throw badRequest('tools must be an array');
    request.tools = body.tools.map((raw: unknown, index: number) => {
      const tool = record(raw, `tools[${index}]`);
      rejectUnknownKeys(tool, ['name', 'description', 'input_schema', 'cache_control', 'strict'], `tools[${index}]`);
      if (tool.cache_control !== undefined) throw unsupportedFeature('prompt caching (cache_control)');
      if (tool.strict === true) throw unsupportedFeature('strict tool schemas');
      const name = requiredString(tool, 'name');
      const parameters = tool.input_schema;
      if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
        throw badRequest(`tools[${index}].input_schema must be an object`);
      }
      const out: CanonicalTool = { name, parameters };
      if (typeof tool.description === 'string') out.description = tool.description;
      return out;
    });
  }
  if (body.tool_choice !== undefined && body.tool_choice !== null) {
    const choice = record(body.tool_choice, 'tool_choice');
    rejectUnknownKeys(choice, ['type', 'name', 'disable_parallel_tool_use'], 'tool_choice');
    if (choice.disable_parallel_tool_use === true) request.parallelToolCalls = false;
    if (choice.type === 'auto') request.toolChoice = { mode: 'auto' };
    else if (choice.type === 'none') request.toolChoice = { mode: 'none' };
    else if (choice.type === 'any') request.toolChoice = { mode: 'required' };
    else if (choice.type === 'tool' && typeof choice.name === 'string') request.toolChoice = { mode: 'tool', name: choice.name };
    else throw unsupportedFeature(`Anthropic tool_choice type ${String(choice.type)}`);
    if (!request.tools?.length) throw badRequest('tool_choice requires tools');
  }
  return { request, includeUsage: true };
}

function parseResponsesContent(rawContent: unknown, role: string, label: string): ContentPart[] {
  const parts: ContentPart[] = [];
  if (typeof rawContent === 'string') {
    parts.push({ type: 'text', text: rawContent });
    return parts;
  }
  if (!Array.isArray(rawContent)) throw badRequest(`${label} must be a string or array`);
  rawContent.forEach((rawPart, index) => {
    const part = record(rawPart, `${label}[${index}]`);
    if ((part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') {
      parts.push({ type: 'text', text: part.text });
    } else if (part.type === 'input_image' && role === 'user') {
      parts.push(parseImageUrl(part.image_url));
    } else if (part.type === 'refusal') {
      throw unsupportedFeature('refusal content part');
    } else {
      throw unsupportedFeature(`Responses content part type ${String(part.type)}`);
    }
  });
  return parts;
}

export function parseResponsesBody(rawBody: unknown): ParsedChatRequest {
  const body = record(rawBody, 'body');
  rejectUnknownKeys(
    body,
    ['model', 'input', 'instructions', 'max_output_tokens', 'temperature', 'top_p', 'stream', 'tools', 'tool_choice', 'parallel_tool_calls', 'text', 'metadata', 'user', 'store', 'previous_response_id', 'truncation', 'reasoning', 'background', 'include', 'service_tier', 'top_logprobs'],
    'body',
  );
  rejectPresent(body, ['previous_response_id', 'reasoning', 'include', 'service_tier'], 'body');
  if (body.background === true) throw unsupportedFeature('background mode');
  if (body.store === true) throw unsupportedFeature('store=true (this router does not store responses)');
  if (body.truncation !== undefined && body.truncation !== null && body.truncation !== 'disabled') throw unsupportedFeature('truncation');
  if (body.top_logprobs !== undefined && body.top_logprobs !== null && body.top_logprobs !== 0) throw unsupportedFeature('top_logprobs');
  const model = requiredString(body, 'model');
  const messages: CanonicalMessage[] = [];
  const systemParts: string[] = [];
  if (typeof body.instructions === 'string' && body.instructions) systemParts.push(body.instructions);
  else if (body.instructions !== undefined && body.instructions !== null) throw badRequest('instructions must be a string');

  if (typeof body.input === 'string') {
    messages.push({ role: 'user', content: [{ type: 'text', text: body.input }] });
  } else if (Array.isArray(body.input)) {
    body.input.forEach((rawItem: unknown, index: number) => {
      const item = record(rawItem, `input[${index}]`);
      if (item.type === 'function_call') {
        if (typeof item.call_id !== 'string' || typeof item.name !== 'string') throw badRequest('function_call requires call_id and name');
        messages.push({
          role: 'assistant',
          content: [{ type: 'tool_call', id: item.call_id, name: item.name, arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}) }],
        });
        return;
      }
      if (item.type === 'function_call_output') {
        if (typeof item.call_id !== 'string') throw badRequest('function_call_output requires call_id');
        const output = typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '');
        messages.push({ role: 'tool', content: [{ type: 'tool_result', toolCallId: item.call_id, content: output }] });
        return;
      }
      if (item.type !== undefined && item.type !== 'message') {
        throw unsupportedFeature(`Responses input item type ${String(item.type)}`);
      }
      const role = item.role;
      if (!['system', 'developer', 'user', 'assistant'].includes(role)) throw badRequest(`input[${index}].role is invalid`);
      const content = parseResponsesContent(item.content, role, `input[${index}].content`);
      if (role === 'system' || role === 'developer') {
        systemParts.push(content.filter((p) => p.type === 'text').map((p) => (p.type === 'text' ? p.text : '')).join(''));
      } else {
        messages.push({ role, content });
      }
    });
  } else {
    throw badRequest('input is required and must be a string or array');
  }
  if (!messages.length) throw badRequest('input must contain at least one message');

  const request: CanonicalRequest = {
    model,
    messages,
    stream: optBool(body, 'stream') ?? false,
  };
  if (systemParts.length) request.system = systemParts.join('\n');
  const maxTokens = optNumber(body, 'max_output_tokens', { min: 1, integer: true });
  if (maxTokens !== undefined) request.maxTokens = maxTokens;
  const temperature = optNumber(body, 'temperature', { min: 0, max: 2 });
  if (temperature !== undefined) request.temperature = temperature;
  const topP = optNumber(body, 'top_p', { min: 0, max: 1 });
  if (topP !== undefined) request.topP = topP;
  const parallel = optBool(body, 'parallel_tool_calls');
  if (parallel !== undefined) request.parallelToolCalls = parallel;

  if (body.tools !== undefined && body.tools !== null) {
    if (!Array.isArray(body.tools)) throw badRequest('tools must be an array');
    request.tools = body.tools.map((raw: unknown, index: number) => {
      const tool = record(raw, `tools[${index}]`);
      if (tool.type !== 'function') throw unsupportedFeature(`tool type ${String(tool.type)}`);
      rejectUnknownKeys(tool, ['type', 'name', 'description', 'parameters', 'strict'], `tools[${index}]`);
      const name = requiredString(tool, 'name');
      if (tool.parameters !== undefined && (typeof tool.parameters !== 'object' || tool.parameters === null || Array.isArray(tool.parameters))) {
        throw badRequest(`tools[${index}].parameters must be an object`);
      }
      const out: CanonicalTool = { name, parameters: tool.parameters ?? { type: 'object', properties: {} } };
      if (typeof tool.description === 'string') out.description = tool.description;
      if (tool.strict === true) out.strict = true;
      return out;
    });
  }
  if (body.tool_choice !== undefined && body.tool_choice !== null) {
    if (body.tool_choice === 'auto' || body.tool_choice === 'none' || body.tool_choice === 'required') {
      request.toolChoice = { mode: body.tool_choice };
    } else {
      const choice = record(body.tool_choice, 'tool_choice');
      if (choice.type === 'function' && typeof choice.name === 'string') request.toolChoice = { mode: 'tool', name: choice.name };
      else throw unsupportedFeature(`Responses tool_choice ${String(choice.type)}`);
    }
    if (!request.tools?.length) throw badRequest('tool_choice requires tools');
  }
  if (body.text !== undefined && body.text !== null) {
    const text = record(body.text, 'text');
    rejectUnknownKeys(text, ['format', 'verbosity'], 'text');
    if (text.verbosity !== undefined && text.verbosity !== null) throw unsupportedFeature('text.verbosity');
    if (text.format !== undefined && text.format !== null) {
      const format = record(text.format, 'text.format');
      if (format.type === 'text') request.responseFormat = { type: 'text' };
      else if (format.type === 'json_object') request.responseFormat = { type: 'json_object' };
      else if (format.type === 'json_schema') {
        rejectUnknownKeys(format, ['type', 'name', 'description', 'schema', 'strict'], 'text.format');
        const name = requiredString(format, 'name');
        if (!format.schema || typeof format.schema !== 'object' || Array.isArray(format.schema)) throw badRequest('text.format.schema must be an object');
        request.responseFormat = {
          type: 'json_schema',
          name,
          description: typeof format.description === 'string' ? format.description : undefined,
          schema: format.schema,
          strict: typeof format.strict === 'boolean' ? format.strict : undefined,
        };
      } else throw unsupportedFeature(`text.format type ${String(format.type)}`);
    }
  }
  return { request, includeUsage: true };
}

export function parseEmbeddingsBody(rawBody: unknown): CanonicalEmbeddingRequest {
  const body = record(rawBody, 'body');
  rejectUnknownKeys(body, ['model', 'input', 'encoding_format', 'dimensions', 'user'], 'body');
  const model = requiredString(body, 'model');
  let inputs: string[];
  if (typeof body.input === 'string') inputs = [body.input];
  else if (Array.isArray(body.input) && body.input.length > 0 && body.input.every((item: unknown) => typeof item === 'string')) inputs = body.input;
  else throw badRequest('input must be a non-empty string or array of strings');
  if (body.encoding_format !== undefined && body.encoding_format !== null && body.encoding_format !== 'float') {
    throw unsupportedFeature('embeddings encoding_format other than float');
  }
  const dimensions = optNumber(body, 'dimensions', { min: 1, integer: true });
  const result: CanonicalEmbeddingRequest = { model, inputs };
  if (dimensions !== undefined) result.dimensions = dimensions;
  return result;
}
