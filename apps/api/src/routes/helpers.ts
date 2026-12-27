import type { FastifyReply, FastifyRequest } from 'fastify';
import { getSessionUser, type UserRow } from '../auth.js';
import type { Config } from '../config.js';
import type { Db } from '../db.js';
import { AppError, forbidden, unauthorized } from '../errors.js';
import type { Gateway } from '../gateway.js';
import type { ActiveRegistry } from '../telemetry.js';

export const SESSION_COOKIE = 'kyoo_session';
export const SESSION_TTL_SECONDS = 30 * 24 * 3600;

export interface AppServices {
  db: Db;
  config: Config;
  active: ActiveRegistry;
  gateway: Gateway;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!name) continue;
    try {
      result[name] = decodeURIComponent(value);
    } catch {
      result[name] = value;
    }
  }
  return result;
}

export function sessionCookie(token: string, config: Config, maxAge = SESSION_TTL_SECONDS): string {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAge}`,
  ];
  if (config.cookieSecure) parts.push('Secure');
  return parts.join('; ');
}

export function clearSessionCookie(config: Config): string {
  const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
  if (config.cookieSecure) parts.push('Secure');
  return parts.join('; ');
}

export function cookieUser(db: Db, request: FastifyRequest, config: Config): Promise<UserRow | undefined> {
  void config;
  const token = parseCookies(request.headers.cookie)[SESSION_COOKIE];
  return getSessionUser(db, token);
}

export async function requireUser(services: AppServices, request: FastifyRequest): Promise<UserRow> {
  const user = await cookieUser(services.db, request, services.config);
  if (!user) throw unauthorized('authentication required');
  return user;
}

export async function requireAdmin(services: AppServices, request: FastifyRequest): Promise<UserRow> {
  const user = await requireUser(services, request);
  if (user.role !== 'admin') throw forbidden('admin role required');
  return user;
}

/** Origin check for cookie-authenticated mutating dashboard requests (CSRF defense in depth). */
export function assertSameOrigin(request: FastifyRequest): void {
  const origin = request.headers.origin;
  if (!origin) return;
  try {
    const originHost = new URL(origin).host;
    if (originHost !== request.headers.host) throw forbidden('cross-origin request rejected', 'csrf_origin_mismatch');
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw forbidden('invalid Origin header', 'csrf_origin_mismatch');
  }
}

export function asRecord(value: unknown, label = 'body'): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError({ status: 400, code: 'invalid_request', message: `${label} must be an object`, param: label });
  }
  return value as Record<string, any>;
}

export function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new AppError({ status: 400, code: 'invalid_request', message: `${label} must be a string` });
  return value;
}

export function optionalInteger(value: unknown, label: string, min = 0): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new AppError({ status: 400, code: 'invalid_request', message: `${label} must be an integer >= ${min} or null` });
  }
  return value;
}

export function requireBodyString(body: Record<string, any>, key: string, max = 500): string {
  const value = body[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new AppError({ status: 400, code: 'invalid_request', message: `${key} is required`, param: key });
  }
  if (value.length > max) {
    throw new AppError({ status: 400, code: 'invalid_request', message: `${key} is too long`, param: key });
  }
  return value.trim();
}

export function toBooleanInt(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new AppError({ status: 400, code: 'invalid_request', message: 'boolean expected' });
  return value ? 1 : 0;
}

export function sendError(
  reply: FastifyReply,
  error: AppError,
): FastifyReply {
  if (error.retryAfterSeconds !== undefined) reply.header('retry-after', String(error.retryAfterSeconds));
  return reply.code(error.status).send({
    error: {
      message: error.message,
      code: error.code,
      type: error.type,
      param: error.param ?? null,
      ...(error.details ? { details: error.details } : {}),
    },
  });
}
