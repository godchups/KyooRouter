export type FinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'error';

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mediaType: string; data?: string; url?: string }
  | { type: 'tool_call'; id: string; name: string; arguments: string }
  | { type: 'tool_result'; toolCallId: string; name?: string; content: string; isError?: boolean };

export interface CanonicalMessage {
  role: 'user' | 'assistant' | 'tool';
  content: ContentPart[];
}

export interface CanonicalTool {
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
  strict?: boolean;
}

export type CanonicalToolChoice =
  | { mode: 'auto' }
  | { mode: 'none' }
  | { mode: 'required' }
  | { mode: 'tool'; name: string };

export type CanonicalResponseFormat =
  | { type: 'text' }
  | { type: 'json_object' }
  | { type: 'json_schema'; name: string; description?: string; schema: Record<string, unknown>; strict?: boolean };

export interface CanonicalRequest {
  model: string;
  system?: string;
  messages: CanonicalMessage[];
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  stop?: string[];
  seed?: number;
  stream: boolean;
  tools?: CanonicalTool[];
  toolChoice?: CanonicalToolChoice;
  parallelToolCalls?: boolean;
  responseFormat?: CanonicalResponseFormat;
}

export interface CanonicalUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  totalTokens?: number;
  estimated?: boolean;
}

export interface CanonicalResponse {
  id: string;
  model?: string;
  content: ContentPart[];
  finishReason: FinishReason;
  usage: CanonicalUsage;
}

export type CanonicalEvent =
  | { type: 'message_start'; id: string; model?: string }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call_start'; id: string; name: string }
  | { type: 'tool_call_delta'; id: string; argumentsDelta: string }
  | { type: 'tool_call_end'; id: string }
  | { type: 'usage'; usage: CanonicalUsage }
  | { type: 'finish'; finishReason: FinishReason }
  | { type: 'error'; code: string; message: string; retryAfterSeconds?: number };

export interface CanonicalEmbeddingRequest {
  model: string;
  inputs: string[];
  dimensions?: number;
}

export interface CanonicalEmbeddingResponse {
  embeddings: number[][];
  usage: { promptTokens: number; totalTokens: number };
}

export function textOf(content: ContentPart[]): string {
  return content
    .filter((part): part is Extract<ContentPart, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('');
}

export function usageTotal(usage: CanonicalUsage): number {
  return usage.totalTokens ?? usage.inputTokens + usage.outputTokens;
}

export function normalizeFinishReason(raw: unknown): FinishReason {
  switch (String(raw ?? '').toLowerCase()) {
    case 'length':
    case 'max_tokens':
    case 'max_output_tokens':
      return 'length';
    case 'tool_calls':
    case 'tool_use':
    case 'function_call':
      return 'tool_calls';
    case 'content_filter':
    case 'safety':
    case 'recitation':
    case 'blocklist':
    case 'prohibited_content':
    case 'spii':
      return 'content_filter';
    case 'error':
      return 'error';
    default:
      return 'stop';
  }
}

/** Fill missing tool_result names using earlier assistant tool_call parts. */
export function enrichToolNames(request: CanonicalRequest): CanonicalRequest {
  const names = new Map<string, string>();
  for (const message of request.messages) {
    for (const part of message.content) {
      if (part.type === 'tool_call') names.set(part.id, part.name);
    }
  }
  return {
    ...request,
    messages: request.messages.map((message) => ({
      ...message,
      content: message.content.map((part) =>
        part.type === 'tool_result' && !part.name && names.has(part.toolCallId)
          ? { ...part, name: names.get(part.toolCallId) }
          : part,
      ),
    })),
  };
}

/** Stable JSON stringify used for cache keys and capability prechecks. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}
