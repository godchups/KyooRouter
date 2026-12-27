import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { authenticateApiKey } from '../auth.js';
import { AppError } from '../errors.js';
import type { GenerationIO } from '../gateway.js';
import { newRequestId } from '../telemetry.js';
import type { AppServices } from './helpers.js';

function extractApiKey(request: FastifyRequest): string | undefined {
  const auth = request.headers.authorization;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match) return match[1].trim();
  }
  const xApiKey = request.headers['x-api-key'];
  if (typeof xApiKey === 'string' && xApiKey.trim()) return xApiKey.trim();
  return undefined;
}

function bodyIsStream(body: unknown): boolean {
  return Boolean(body && typeof body === 'object' && (body as { stream?: unknown }).stream === true);
}

async function runStream(
  request: FastifyRequest,
  reply: FastifyReply,
  requestId: string,
  run: (signal: AbortSignal, io: GenerationIO) => Promise<void>,
): Promise<void> {
  const controller = new AbortController();
  const onClose = () => {
    if (!reply.raw.writableEnded) controller.abort();
  };
  reply.raw.on('close', onClose);
  request.raw.on('aborted', onClose);
  const io: GenerationIO = {
    signal: controller.signal,
    writeHead: () => {
      reply.hijack();
      reply.raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-request-id': requestId,
      });
    },
    write: (chunk: string) => {
      reply.raw.write(chunk);
    },
    end: () => {
      reply.raw.end();
    },
  };
  try {
    await run(controller.signal, io);
  } finally {
    reply.raw.off('close', onClose);
    request.raw.off('aborted', onClose);
  }
}

async function runNonStream<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  requestId: string,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<unknown> {
  const controller = new AbortController();
  const onAborted = () => {
    if (!reply.raw.writableEnded) controller.abort();
  };
  request.raw.on('aborted', onAborted);
  reply.raw.on('close', onAborted);
  reply.header('x-request-id', requestId);
  try {
    const result = await run(controller.signal);
    return reply.send(result);
  } finally {
    request.raw.off('aborted', onAborted);
    reply.raw.off('close', onAborted);
  }
}

export function registerV1Routes(app: FastifyInstance, services: AppServices): void {
  const { db, gateway, config } = services;

  app.post('/v1/chat/completions', async (request, reply) => {
    const apiKey = await authenticateApiKey(db, extractApiKey(request), config);
    const requestId = newRequestId();
    if (bodyIsStream(request.body)) {
      await runStream(request, reply, requestId, async (signal, io) => {
        await gateway.handleGeneration({
          protocol: 'openai_chat',
          rawBody: request.body,
          requestId,
          apiKey,
          userId: apiKey.user_id,
          signal,
          io,
        });
      });
      return;
    }
    return runNonStream(request, reply, requestId, async (signal) => {
      const output = await gateway.handleGeneration({
        protocol: 'openai_chat',
        rawBody: request.body,
        requestId,
        apiKey,
        userId: apiKey.user_id,
        signal,
      });
      return output.kind === 'json' ? output.body : null;
    });
  });

  app.post('/v1/responses', async (request, reply) => {
    const apiKey = await authenticateApiKey(db, extractApiKey(request), config);
    const requestId = newRequestId();
    if (bodyIsStream(request.body)) {
      await runStream(request, reply, requestId, async (signal, io) => {
        await gateway.handleGeneration({
          protocol: 'openai_responses',
          rawBody: request.body,
          requestId,
          apiKey,
          userId: apiKey.user_id,
          signal,
          io,
        });
      });
      return;
    }
    return runNonStream(request, reply, requestId, async (signal) => {
      const output = await gateway.handleGeneration({
        protocol: 'openai_responses',
        rawBody: request.body,
        requestId,
        apiKey,
        userId: apiKey.user_id,
        signal,
      });
      return output.kind === 'json' ? output.body : null;
    });
  });

  app.post('/v1/messages', async (request, reply) => {
    const apiKey = await authenticateApiKey(db, extractApiKey(request), config);
    const requestId = newRequestId();
    if (bodyIsStream(request.body)) {
      await runStream(request, reply, requestId, async (signal, io) => {
        await gateway.handleGeneration({
          protocol: 'anthropic_messages',
          rawBody: request.body,
          requestId,
          apiKey,
          userId: apiKey.user_id,
          signal,
          io,
        });
      });
      return;
    }
    return runNonStream(request, reply, requestId, async (signal) => {
      const output = await gateway.handleGeneration({
        protocol: 'anthropic_messages',
        rawBody: request.body,
        requestId,
        apiKey,
        userId: apiKey.user_id,
        signal,
      });
      return output.kind === 'json' ? output.body : null;
    });
  });

  app.post('/v1/embeddings', async (request, reply) => {
    const apiKey = await authenticateApiKey(db, extractApiKey(request), config);
    const requestId = newRequestId();
    return runNonStream(request, reply, requestId, async (signal) => {
      const output = await gateway.handleEmbeddings({
        rawBody: request.body,
        requestId,
        apiKey,
        userId: apiKey.user_id,
        signal,
      });
      if (output.kind !== 'json') throw new AppError({ status: 500, code: 'internal_error', message: 'unexpected stream response' });
      return output.body;
    });
  });

  app.get('/v1/models', async (request, reply) => {
    await authenticateApiKey(db, extractApiKey(request), config);
    const rows = await db.query<{ name: string; created_at: string }>(
      'SELECT name, created_at FROM model_aliases WHERE enabled = 1 ORDER BY name ASC',
    );
    return reply.send({
      object: 'list',
      data: rows.map((row) => ({
        id: row.name,
        object: 'model',
        created: Math.floor(Date.parse(row.created_at) / 1000) || 0,
        owned_by: 'kyoorouter',
      })),
    });
  });
}
