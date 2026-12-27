import type {
  CanonicalEvent,
  CanonicalResponse,
  CanonicalUsage,
  ContentPart,
  FinishReason,
} from '../canonical.js';
import { textOf } from '../canonical.js';
import { AppError } from '../errors.js';
import type { IngressProtocol } from './ingress.js';

export interface ResponseMeta {
  id: string;
  model: string;
}

export interface StreamEncoder {
  start(): string;
  encode(event: CanonicalEvent): string;
  end(): string;
}

const STOP_REASON_ANTHROPIC: Record<FinishReason, string> = {
  stop: 'end_turn',
  length: 'max_tokens',
  tool_calls: 'tool_use',
  content_filter: 'refusal',
  error: 'end_turn',
};

const FINISH_OPENAI: Record<FinishReason, string> = {
  stop: 'stop',
  length: 'length',
  tool_calls: 'tool_calls',
  content_filter: 'content_filter',
  error: 'stop',
};

function sse(data: unknown, event?: string): string {
  return `${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
}

function parseToolArguments(raw: string): Record<string, unknown> {
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('tool arguments must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function usageOpenAI(usage: CanonicalUsage) {
  return {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.inputTokens + usage.outputTokens,
    prompt_tokens_details: { cached_tokens: usage.cachedTokens ?? 0 },
  };
}

function usageAnthropic(usage: CanonicalUsage) {
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    ...(usage.cachedTokens ? { cache_read_input_tokens: usage.cachedTokens } : {}),
  };
}

function usageResponses(usage: CanonicalUsage) {
  return {
    input_tokens: usage.inputTokens,
    input_tokens_details: { cached_tokens: usage.cachedTokens ?? 0 },
    output_tokens: usage.outputTokens,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: usage.inputTokens + usage.outputTokens,
  };
}

function responsesOutput(response: CanonicalResponse, meta: ResponseMeta) {
  const output: Record<string, unknown>[] = [];
  const text = textOf(response.content);
  if (text) {
    output.push({
      id: `msg_${meta.id}`,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    });
  }
  let toolIndex = 0;
  for (const part of response.content) {
    if (part.type === 'tool_call') {
      toolIndex += 1;
      output.push({
        id: `fc_${meta.id}_${toolIndex}`,
        type: 'function_call',
        status: 'completed',
        call_id: part.id,
        name: part.name,
        arguments: part.arguments,
      });
    }
  }
  return output;
}

function responsesObject(response: CanonicalResponse, meta: ResponseMeta) {
  const incomplete = response.finishReason === 'length' || response.finishReason === 'content_filter';
  return {
    id: `resp_${meta.id}`,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: incomplete ? 'incomplete' : 'completed',
    error: null,
    incomplete_details: incomplete
      ? { reason: response.finishReason === 'length' ? 'max_output_tokens' : 'content_filter' }
      : null,
    model: meta.model,
    output: responsesOutput(response, meta),
    usage: usageResponses(response.usage),
  };
}

export function formatResponse(protocol: IngressProtocol, response: CanonicalResponse, meta: ResponseMeta): unknown {
  if (protocol === 'anthropic_messages') {
    const content: Record<string, unknown>[] = [];
    const text = textOf(response.content);
    if (text) content.push({ type: 'text', text });
    for (const part of response.content) {
      if (part.type === 'tool_call') {
        content.push({
          type: 'tool_use',
          id: part.id,
          name: part.name,
          input: parseToolArguments(part.arguments),
        });
      }
    }
    return {
      id: `msg_${meta.id}`,
      type: 'message',
      role: 'assistant',
      model: meta.model,
      content,
      stop_reason: STOP_REASON_ANTHROPIC[response.finishReason],
      stop_sequence: null,
      usage: usageAnthropic(response.usage),
    };
  }
  if (protocol === 'openai_responses') {
    return responsesObject(response, meta);
  }
  // openai_chat (and embeddings never reach here)
  const text = textOf(response.content);
  const toolCalls = response.content.filter((part): part is Extract<ContentPart, { type: 'tool_call' }> => part.type === 'tool_call');
  return {
    id: `chatcmpl-${meta.id}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: meta.model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: text || null,
          ...(toolCalls.length
            ? {
                tool_calls: toolCalls.map((call) => ({
                  id: call.id,
                  type: 'function',
                  function: { name: call.name, arguments: call.arguments },
                })),
              }
            : {}),
        },
        logprobs: null,
        finish_reason: FINISH_OPENAI[response.finishReason],
      },
    ],
    usage: usageOpenAI(response.usage),
  };
}

class OpenAIChatStreamEncoder implements StreamEncoder {
  private readonly id: string;
  private readonly model: string;
  private readonly created = Math.floor(Date.now() / 1000);
  private includeUsage: boolean;
  private usage: CanonicalUsage | undefined;
  private finishReason: FinishReason = 'stop';
  private readonly toolIndex = new Map<string, number>();
  private nextToolIndex = 0;
  private started = false;

  constructor(meta: ResponseMeta, includeUsage: boolean) {
    this.id = `chatcmpl-${meta.id}`;
    this.model = meta.model;
    this.includeUsage = includeUsage;
  }

  private chunk(delta: Record<string, unknown>, finishReason: string | null = null): string {
    return sse({
      id: this.id,
      object: 'chat.completion.chunk',
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta, logprobs: null, finish_reason: finishReason }],
    });
  }

  start(): string {
    this.started = true;
    return this.chunk({ role: 'assistant', content: '' });
  }

  encode(event: CanonicalEvent): string {
    switch (event.type) {
      case 'message_start':
        return this.started ? '' : this.start();
      case 'text_delta':
        return this.chunk({ content: event.text });
      case 'tool_call_start': {
        const index = this.nextToolIndex++;
        this.toolIndex.set(event.id, index);
        return this.chunk({
          tool_calls: [{ index, id: event.id, type: 'function', function: { name: event.name, arguments: '' } }],
        });
      }
      case 'tool_call_delta': {
        const index = this.toolIndex.get(event.id);
        if (index === undefined) return '';
        return this.chunk({ tool_calls: [{ index, function: { arguments: event.argumentsDelta } }] });
      }
      case 'usage':
        this.usage = event.usage;
        return '';
      case 'finish':
        this.finishReason = event.finishReason;
        return '';
      case 'error':
        return sse({ error: { message: event.message, type: 'server_error', code: event.code } });
      default:
        return '';
    }
  }

  end(): string {
    let out = this.chunk({}, FINISH_OPENAI[this.finishReason]);
    if (this.includeUsage && this.usage) {
      out += sse({
        id: this.id,
        object: 'chat.completion.chunk',
        created: this.created,
        model: this.model,
        choices: [],
        usage: usageOpenAI(this.usage),
      });
    }
    return `${out}data: [DONE]\n\n`;
  }
}

class AnthropicStreamEncoder implements StreamEncoder {
  private readonly id: string;
  private readonly model: string;
  private usage: CanonicalUsage = { inputTokens: 0, outputTokens: 0 };
  private finishReason: FinishReason = 'stop';
  private nextIndex = 0;
  private currentBlock: { kind: 'text' | 'tool'; id?: string } | null = null;
  private errored = false;

  constructor(meta: ResponseMeta) {
    this.id = `msg_${meta.id}`;
    this.model = meta.model;
  }

  private closeCurrent(): string {
    if (!this.currentBlock) return '';
    const index = this.nextIndex - 1;
    this.currentBlock = null;
    return sse({ type: 'content_block_stop', index }, 'content_block_stop');
  }

  start(): string {
    return sse(
      {
        type: 'message_start',
        message: {
          id: this.id,
          type: 'message',
          role: 'assistant',
          model: this.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: usageAnthropic(this.usage),
        },
      },
      'message_start',
    );
  }

  encode(event: CanonicalEvent): string {
    switch (event.type) {
      case 'message_start':
        return '';
      case 'text_delta': {
        let out = '';
        if (this.currentBlock?.kind !== 'text') {
          out += this.closeCurrent();
          out += sse(
            { type: 'content_block_start', index: this.nextIndex, content_block: { type: 'text', text: '' } },
            'content_block_start',
          );
          this.currentBlock = { kind: 'text' };
          this.nextIndex += 1;
        }
        out += sse(
          { type: 'content_block_delta', index: this.nextIndex - 1, delta: { type: 'text_delta', text: event.text } },
          'content_block_delta',
        );
        return out;
      }
      case 'tool_call_start': {
        let out = this.closeCurrent();
        out += sse(
          {
            type: 'content_block_start',
            index: this.nextIndex,
            content_block: { type: 'tool_use', id: event.id, name: event.name, input: {} },
          },
          'content_block_start',
        );
        this.currentBlock = { kind: 'tool', id: event.id };
        this.nextIndex += 1;
        return out;
      }
      case 'tool_call_delta': {
        if (this.currentBlock?.kind !== 'tool' || this.currentBlock.id !== event.id) return '';
        return sse(
          {
            type: 'content_block_delta',
            index: this.nextIndex - 1,
            delta: { type: 'input_json_delta', partial_json: event.argumentsDelta },
          },
          'content_block_delta',
        );
      }
      case 'tool_call_end': {
        if (this.currentBlock?.kind === 'tool' && this.currentBlock.id === event.id) return this.closeCurrent();
        return '';
      }
      case 'usage':
        this.usage = {
          inputTokens: event.usage.inputTokens,
          outputTokens: event.usage.outputTokens,
          cachedTokens: event.usage.cachedTokens,
        };
        return '';
      case 'finish':
        this.finishReason = event.finishReason;
        return '';
      case 'error':
        this.errored = true;
        return sse(
          { type: 'error', error: { type: 'api_error', message: `${event.code}: ${event.message}` } },
          'error',
        );
      default:
        return '';
    }
  }

  end(): string {
    if (this.errored) return '';
    let out = this.closeCurrent();
    out += sse(
      {
        type: 'message_delta',
        delta: { stop_reason: STOP_REASON_ANTHROPIC[this.finishReason], stop_sequence: null },
        usage: usageAnthropic(this.usage),
      },
      'message_delta',
    );
    out += sse({ type: 'message_stop' }, 'message_stop');
    return out;
  }
}

class ResponsesStreamEncoder implements StreamEncoder {
  private readonly id: string;
  private readonly model: string;
  private seq = 0;
  private usage: CanonicalUsage = { inputTokens: 0, outputTokens: 0 };
  private finishReason: FinishReason = 'stop';
  private errored = false;
  private text = '';
  private textOutputIndex: number | null = null;
  private readonly tools: Array<{
    outputIndex: number;
    id: string;
    callId: string;
    name: string;
    arguments: string;
    closed: boolean;
  }> = [];
  private nextOutputIndex = 0;

  constructor(meta: ResponseMeta) {
    this.id = `resp_${meta.id}`;
    this.model = meta.model;
  }

  private event(payload: Record<string, unknown>, eventName?: string): string {
    const data = { ...payload, sequence_number: this.seq++ };
    return sse(data, eventName ?? String(payload.type));
  }

  start(): string {
    return this.event({
      type: 'response.created',
      response: {
        id: this.id,
        object: 'response',
        created_at: Math.floor(Date.now() / 1000),
        status: 'in_progress',
        error: null,
        incomplete_details: null,
        model: this.model,
        output: [],
      },
    });
  }

  encode(event: CanonicalEvent): string {
    switch (event.type) {
      case 'message_start':
        return '';
      case 'text_delta': {
        let out = '';
        if (this.textOutputIndex === null) {
          this.textOutputIndex = this.nextOutputIndex++;
          out += this.event({
            type: 'response.output_item.added',
            output_index: this.textOutputIndex,
            item: { id: `msg_${this.id}`, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
          });
          out += this.event({
            type: 'response.content_part.added',
            item_id: `msg_${this.id}`,
            output_index: this.textOutputIndex,
            content_index: 0,
            part: { type: 'output_text', text: '', annotations: [] },
          });
        }
        this.text += event.text;
        out += this.event({
          type: 'response.output_text.delta',
          item_id: `msg_${this.id}`,
          output_index: this.textOutputIndex,
          content_index: 0,
          delta: event.text,
        });
        return out;
      }
      case 'tool_call_start': {
        const outputIndex = this.nextOutputIndex++;
        const id = `fc_${this.id}_${outputIndex + 1}`;
        this.tools.push({ outputIndex, id, callId: event.id, name: event.name, arguments: '', closed: false });
        return this.event({
          type: 'response.output_item.added',
          output_index: outputIndex,
          item: { id, type: 'function_call', status: 'in_progress', call_id: event.id, name: event.name, arguments: '' },
        });
      }
      case 'tool_call_delta': {
        const tool = this.tools.find((item) => item.callId === event.id);
        if (!tool) return '';
        tool.arguments += event.argumentsDelta;
        return this.event({
          type: 'response.function_call_arguments.delta',
          item_id: tool.id,
          output_index: tool.outputIndex,
          delta: event.argumentsDelta,
        });
      }
      case 'tool_call_end': {
        const tool = this.tools.find((item) => item.callId === event.id);
        if (!tool || tool.closed) return '';
        tool.closed = true;
        return this.event({
          type: 'response.function_call_arguments.done',
          item_id: tool.id,
          output_index: tool.outputIndex,
          arguments: tool.arguments,
        });
      }
      case 'usage':
        this.usage = event.usage;
        return '';
      case 'finish':
        this.finishReason = event.finishReason;
        return '';
      case 'error':
        this.errored = true;
        return this.event({ type: 'error', code: event.code, message: event.message, param: null });
      default:
        return '';
    }
  }

  end(): string {
    if (this.errored) return '';
    let out = '';
    if (this.textOutputIndex !== null) {
      out += this.event({
        type: 'response.output_text.done',
        item_id: `msg_${this.id}`,
        output_index: this.textOutputIndex,
        content_index: 0,
        text: this.text,
      });
      out += this.event({
        type: 'response.content_part.done',
        item_id: `msg_${this.id}`,
        output_index: this.textOutputIndex,
        content_index: 0,
        part: { type: 'output_text', text: this.text, annotations: [] },
      });
      out += this.event({
        type: 'response.output_item.done',
        output_index: this.textOutputIndex,
        item: {
          id: `msg_${this.id}`,
          type: 'message',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: this.text, annotations: [] }],
        },
      });
    }
    for (const tool of this.tools) {
      if (!tool.closed) {
        tool.closed = true;
        out += this.event({
          type: 'response.function_call_arguments.done',
          item_id: tool.id,
          output_index: tool.outputIndex,
          arguments: tool.arguments,
        });
      }
      out += this.event({
        type: 'response.output_item.done',
        output_index: tool.outputIndex,
        item: {
          id: tool.id,
          type: 'function_call',
          status: 'completed',
          call_id: tool.callId,
          name: tool.name,
          arguments: tool.arguments,
        },
      });
    }
    const response = responsesObject(
      {
        id: this.id,
        content: [
          ...(this.text ? [{ type: 'text' as const, text: this.text }] : []),
          ...this.tools.map((tool) => ({
            type: 'tool_call' as const,
            id: tool.callId,
            name: tool.name,
            arguments: tool.arguments,
          })),
        ],
        finishReason: this.finishReason,
        usage: this.usage,
      },
      { id: this.id.replace(/^resp_/, ''), model: this.model },
    ) as Record<string, unknown>;
    response.id = this.id;
    const eventName = response.status === 'incomplete' ? 'response.incomplete' : 'response.completed';
    out += this.event({ type: eventName, response });
    return out;
  }
}

export function createStreamEncoder(
  protocol: IngressProtocol,
  meta: ResponseMeta,
  options: { includeUsage?: boolean } = {},
): StreamEncoder {
  if (protocol === 'anthropic_messages') return new AnthropicStreamEncoder(meta);
  if (protocol === 'openai_responses') return new ResponsesStreamEncoder(meta);
  return new OpenAIChatStreamEncoder(meta, options.includeUsage === true);
}

export function errorBody(protocol: IngressProtocol, error: AppError): Record<string, unknown> {
  if (protocol === 'anthropic_messages') {
    const type =
      error.status === 401
        ? 'authentication_error'
        : error.status === 403
          ? 'permission_error'
          : error.status === 404
            ? 'not_found_error'
            : error.status === 429
              ? 'rate_limit_error'
              : error.status >= 500
                ? 'api_error'
                : 'invalid_request_error';
    return { type: 'error', error: { type, message: error.message } };
  }
  return {
    error: {
      message: error.message,
      type: error.type,
      param: error.param ?? null,
      code: error.code,
    },
  };
}
