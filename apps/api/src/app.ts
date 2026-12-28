import fs from 'node:fs';
import path from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify, { LogController, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { AppError, toSafeMessage } from './errors.js';
import { Gateway } from './gateway.js';
import { errorBody } from './protocol/egress.js';
import { registerAdminRoutes } from './routes/admin-routes.js';
import { registerAuthRoutes } from './routes/auth-routes.js';
import type { AppServices } from './routes/helpers.js';
import { registerV1Routes } from './routes/v1-routes.js';
import { ActiveRegistry } from './telemetry.js';

export interface BuiltApp {
  app: FastifyInstance;
  services: AppServices;
}

/** Strip query strings before URLs reach any access log (invite tokens and filters stay private). */
export function safeLogUrl(raw: string | undefined): string {
  return String(raw ?? '').split('?')[0];
}

class KyooLogController extends LogController {
  routeNotFound(request: FastifyRequest, reply: FastifyReply): void {
    if (this.isLogDisabled(request)) return;
    const method = request.raw?.method ?? request.method;
    const url = safeLogUrl(request.raw?.url ?? request.url);
    request.log.info(`Route ${method}:${url} not found`);
  }
}

export async function buildApp(config: Config, db: Db): Promise<BuiltApp> {
  const active = new ActiveRegistry();
  const gateway = new Gateway(db, config, active);
  const services: AppServices = { db, config, active, gateway };

  const app = Fastify({
    logger:
      config.logLevel === 'silent'
        ? false
        : {
            level: config.logLevel,
            redact: [
              'req.headers.authorization',
              'req.headers["x-api-key"]',
              'req.headers.cookie',
              'res.headers["set-cookie"]',
            ],
            serializers: {
              req(request: { method?: string; url?: string }) {
                return { method: request.method, url: safeLogUrl(request.url) };
              },
            },
          },
    logController: new KyooLogController({ disableRequestLogging: config.nodeEnv === 'test' }),
    bodyLimit: 25 * 1024 * 1024,
    trustProxy: false,
  });

  app.addHook('onSend', async (request, reply, payload) => {
    if (request.url.startsWith('/api/') || request.url.startsWith('/v1/')) {
      // Dashboard API responses can contain one-time secrets (client keys, invite links),
      // and /v1 responses may contain sensitive model output.
      reply.header('cache-control', 'no-store');
    }
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('permissions-policy', 'camera=(), microphone=(), geolocation=()');
    reply.header(
      'content-security-policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; font-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    if (config.cookieSecure) {
      reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
    }
    return payload;
  });

  const hasDashboard = fs.existsSync(path.join(config.staticDir, 'index.html'));

  // Error and not-found handlers must be installed before routes are registered so
  // every route context inherits them (Fastify captures handlers at route creation).
  app.setErrorHandler((error, request, reply) => {
    const statusCode =
      error instanceof AppError
        ? error.status
        : typeof (error as { statusCode?: unknown }).statusCode === 'number' &&
            (error as { statusCode: number }).statusCode >= 400 &&
            (error as { statusCode: number }).statusCode < 500
          ? (error as { statusCode: number }).statusCode
          : 500;
    const appError =
      error instanceof AppError
        ? error
        : new AppError({
            status: statusCode,
            code: statusCode === 400 ? 'invalid_request' : 'internal_error',
            message: statusCode === 400 ? toSafeMessage(error) : 'internal server error',
            type: statusCode === 400 ? 'invalid_request_error' : 'server_error',
          });
    if (appError.status >= 500) {
      request.log.error({ code: appError.code, status: appError.status }, appError.message);
    }
    if (appError.retryAfterSeconds !== undefined) {
      reply.header('retry-after', String(appError.retryAfterSeconds));
    }
    if (request.url.startsWith('/v1/messages')) {
      return reply.code(appError.status).send(errorBody('anthropic_messages', appError));
    }
    if (request.url.startsWith('/v1/')) {
      return reply.code(appError.status).send(errorBody('openai_chat', appError));
    }
    return reply.code(appError.status).send({
      error: {
        message: appError.message,
        code: appError.code,
        type: appError.type,
        param: appError.param ?? null,
        ...(appError.details ? { details: appError.details } : {}),
      },
    });
  });

  app.setNotFoundHandler((request, reply) => {
    const isApi = request.url.startsWith('/api/') || request.url.startsWith('/v1/');
    if (!isApi && request.method === 'GET' && config.dashboardEnabled && hasDashboard) {
      const acceptsHtml = String(request.headers.accept ?? '').includes('text/html');
      if (acceptsHtml) return reply.sendFile('index.html');
    }
    if (isApi) {
      const appError = new AppError({ status: 404, code: 'not_found', message: 'route not found', type: 'not_found_error' });
      if (request.url.startsWith('/v1/messages')) {
        return reply.code(404).send(errorBody('anthropic_messages', appError));
      }
      if (request.url.startsWith('/v1/')) {
        return reply.code(404).send(errorBody('openai_chat', appError));
      }
      return reply.code(404).send({ error: { message: appError.message, code: appError.code, type: appError.type, param: null } });
    }
    return reply.code(404).send({ error: { message: 'not found', code: 'not_found', type: 'not_found_error' } });
  });

  app.addHook('onRequest', async (request) => {
    if (
      request.url.startsWith('/api/') &&
      !['GET', 'HEAD', 'OPTIONS'].includes(request.method) &&
      !request.url.startsWith('/api/auth/login') &&
      !request.url.startsWith('/api/auth/setup') &&
      !request.url.startsWith('/api/auth/accept-invite')
    ) {
      // Origin checks only reject when an Origin header is present; SameSite=Strict protects the rest.
      const origin = request.headers.origin;
      if (origin) {
        try {
          const originHost = new URL(origin).host;
          if (originHost !== request.headers.host) {
            throw new AppError({ status: 403, code: 'csrf_origin_mismatch', message: 'cross-origin request rejected', type: 'permission_error' });
          }
        } catch (error) {
          if (error instanceof AppError) throw error;
          throw new AppError({ status: 403, code: 'csrf_origin_mismatch', message: 'invalid Origin header', type: 'permission_error' });
        }
      }
    }
  });

  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/readyz', async () => {
    await db.get('SELECT 1 AS ok');
    return { status: 'ready', db: db.dialect };
  });

  registerAuthRoutes(app, services);
  registerAdminRoutes(app, services);
  registerV1Routes(app, services);

  if (config.dashboardEnabled && hasDashboard) {
    await app.register(fastifyStatic, {
      root: config.staticDir,
      prefix: '/',
      wildcard: false,
      index: ['index.html'],
    });
  }

  return { app, services };
}
