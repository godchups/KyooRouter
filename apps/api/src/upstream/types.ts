import type { CanonicalEmbeddingRequest, CanonicalEmbeddingResponse, CanonicalEvent, CanonicalRequest, CanonicalResponse } from '../canonical.js';
import type { Capabilities } from '../capabilities.js';
import type { Config } from '../config.js';
import type { ErrorType } from '../errors.js';

export interface ProviderRecord {
  id: string;
  name: string;
  kind: 'openai' | 'anthropic' | 'gemini' | 'openai_compatible';
  base_url: string | null;
  enabled: number;
  timeout_ms: number | null;
  config: string | null;
  created_at: string;
  updated_at: string;
}

export interface ModelRecord {
  id: string;
  provider_id: string;
  remote_id: string;
  display_name: string;
  context_window: number | null;
  max_output_tokens: number | null;
  input_price_microusd_per_mtok: number | null;
  output_price_microusd_per_mtok: number | null;
  cached_input_price_microusd_per_mtok: number | null;
  enabled: number;
  last_seen_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface UpstreamBaseContext {
  provider: ProviderRecord;
  apiKey: string;
  baseUrl: string;
  config: Config;
  signal: AbortSignal;
  timeoutMs: number;
}

export interface UpstreamCallContext extends UpstreamBaseContext {
  model: ModelRecord;
}

export interface UpstreamModelInfo {
  id: string;
  displayName?: string;
}

export class UpstreamHttpError extends Error {
  readonly status: number;
  readonly retryAfterSeconds?: number;
  readonly code: string;
  readonly upstreamRequestId?: string;
  readonly providerType: ErrorType;
  readonly bodyMessage?: string;

  constructor(options: {
    status: number;
    code: string;
    message: string;
    retryAfterSeconds?: number;
    upstreamRequestId?: string;
    providerType?: ErrorType;
    bodyMessage?: string;
  }) {
    super(options.message);
    this.name = 'UpstreamHttpError';
    this.status = options.status;
    this.code = options.code;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.upstreamRequestId = options.upstreamRequestId;
    this.providerType = options.providerType ?? 'server_error';
    this.bodyMessage = options.bodyMessage;
  }
}

export type ChatHandle =
  | { kind: 'json'; response: CanonicalResponse; upstreamRequestId?: string }
  | { kind: 'stream'; events: AsyncGenerator<CanonicalEvent>; upstreamRequestId?: string };

export interface UpstreamAdapter {
  readonly kind: ProviderRecord['kind'];
  readonly capabilities: Capabilities;
  readonly defaultBaseUrl: string;
  listModels(ctx: UpstreamBaseContext): Promise<UpstreamModelInfo[]>;
  chat(ctx: UpstreamCallContext, request: CanonicalRequest): Promise<ChatHandle>;
  embed?(ctx: UpstreamCallContext, request: CanonicalEmbeddingRequest): Promise<CanonicalEmbeddingResponse>;
}
