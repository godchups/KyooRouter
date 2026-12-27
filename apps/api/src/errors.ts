export type ErrorType =
  | 'invalid_request_error'
  | 'authentication_error'
  | 'permission_error'
  | 'not_found_error'
  | 'rate_limit_error'
  | 'server_error';

export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly type: ErrorType;
  readonly param?: string | null;
  readonly retryAfterSeconds?: number;
  readonly details?: Record<string, unknown>;

  constructor(options: {
    status: number;
    code: string;
    message: string;
    type?: ErrorType;
    param?: string | null;
    retryAfterSeconds?: number;
    details?: Record<string, unknown>;
  }) {
    super(options.message);
    this.name = 'AppError';
    this.status = options.status;
    this.code = options.code;
    this.type = options.type ?? 'invalid_request_error';
    this.param = options.param ?? null;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.details = options.details;
  }
}

export function badRequest(message: string, code = 'invalid_request', param?: string): AppError {
  return new AppError({ status: 400, code, message, param });
}

export function unsupportedFeature(feature: string, protocol?: string): AppError {
  return new AppError({
    status: 400,
    code: 'unsupported_feature',
    message: `unsupported feature${protocol ? ` for ${protocol}` : ''}: ${feature}`,
    param: feature,
    details: { feature },
  });
}

export function unsupportedParameter(param: string): AppError {
  return new AppError({
    status: 400,
    code: 'unsupported_parameter',
    message: `unsupported parameter: ${param}`,
    param,
  });
}

export function unauthorized(message = 'invalid or missing API key'): AppError {
  return new AppError({ status: 401, code: 'invalid_api_key', message, type: 'authentication_error' });
}

export function forbidden(message: string, code = 'permission_denied'): AppError {
  return new AppError({ status: 403, code, message, type: 'permission_error' });
}

export function notFound(message: string, code = 'not_found'): AppError {
  return new AppError({ status: 404, code, message, type: 'not_found_error' });
}

export function rateLimited(
  message: string,
  code: string,
  retryAfterSeconds: number,
  details?: Record<string, unknown>,
): AppError {
  return new AppError({
    status: 429,
    code,
    message,
    type: 'rate_limit_error',
    retryAfterSeconds,
    details,
  });
}

export function upstreamError(
  message: string,
  code = 'upstream_error',
  status = 502,
  details?: Record<string, unknown>,
): AppError {
  return new AppError({ status, code, message, type: 'server_error', details });
}

export function toSafeMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.length > 500 ? `${raw.slice(0, 500)}…` : raw;
}
