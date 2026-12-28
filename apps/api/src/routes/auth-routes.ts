import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { publicUser, type UserRow } from '../auth.js';
import { hashPassword, randomToken, sha256, verifyPassword } from '../crypto.js';
import { AppError, badRequest, rateLimited, unauthorized } from '../errors.js';
import {
  assertSameOrigin,
  asRecord,
  clearSessionCookie,
  cookieUser,
  requireAdmin,
  requireUser,
  SESSION_TTL_SECONDS,
  sessionCookie,
  type AppServices,
} from './helpers.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const loginFailures = new Map<string, { count: number; resetAt: number }>();
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_FAILURES = 10;
// Verified for unknown accounts too, so response timing does not reveal whether an email exists.
const dummyPasswordHash = hashPassword(randomToken(16));

function normalizeEmail(value: unknown): string {
  if (typeof value !== 'string') throw badRequest('email is required', 'invalid_request', 'email');
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) throw badRequest('email is invalid', 'invalid_request', 'email');
  return email;
}

function validatePassword(value: unknown): string {
  if (typeof value !== 'string' || value.length < 8) {
    throw badRequest('password must be at least 8 characters', 'invalid_request', 'password');
  }
  if (value.length > 200) throw badRequest('password is too long', 'invalid_request', 'password');
  return value;
}

async function createSession(services: AppServices, userId: string): Promise<{ token: string; expiresAt: string }> {
  const token = randomToken(32);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000).toISOString();
  await services.db.run(
    'INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
    [randomUUID(), userId, sha256(token), expiresAt, now.toISOString(), now.toISOString()],
  );
  return { token, expiresAt };
}

export function registerAuthRoutes(app: FastifyInstance, services: AppServices): void {
  app.get('/api/auth/status', async (request) => {
    const count = await services.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM users');
    const needsSetup = Number(count?.count ?? 0) === 0;
    const user = await cookieUser(services.db, request, services.config);
    return { needsSetup, user: user ? publicUser(user) : null };
  });

  app.post('/api/auth/setup', async (request, reply) => {
    assertSameOrigin(request);
    const body = asRecord(request.body);
    const email = normalizeEmail(body.email);
    const password = validatePassword(body.password);
    const passwordHash = await hashPassword(password);
    const now = new Date().toISOString();
    const id = randomUUID();
    try {
      await services.db.tx(async (tx) => {
        if (tx.dialect === 'postgres') await tx.query('SELECT pg_advisory_xact_lock(727274002)');
        const existing = await tx.get<{ count: number }>('SELECT COUNT(*) AS count FROM users');
        if (Number(existing?.count ?? 0) > 0) {
          throw new AppError({ status: 409, code: 'setup_already_completed', message: 'initial setup has already been completed' });
        }
        await tx.run(
          'INSERT INTO users (id, email, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          [id, email, passwordHash, 'admin', now, now],
        );
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError({ status: 409, code: 'setup_already_completed', message: 'initial setup has already been completed' });
    }
    const session = await createSession(services, id);
    reply.header('set-cookie', sessionCookie(session.token, services.config));
    const user = await services.db.get<UserRow>('SELECT * FROM users WHERE id = ?', [id]);
    return { user: publicUser(user!) };
  });

  app.post('/api/auth/login', async (request, reply) => {
    assertSameOrigin(request);
    const body = asRecord(request.body);
    if (typeof body.email !== 'string' || typeof body.password !== 'string') {
      throw badRequest('email and password are required', 'invalid_request');
    }
    const now = Date.now();
    if (loginFailures.size > 5000) {
      for (const [key, entry] of loginFailures) {
        if (entry.resetAt <= now) loginFailures.delete(key);
      }
    }
    const limitKey = request.ip || 'unknown';
    const current = loginFailures.get(limitKey);
    if (current && current.resetAt > now && current.count >= LOGIN_MAX_FAILURES) {
      throw rateLimited('too many login attempts', 'rate_limit_exceeded', Math.max(1, Math.ceil((current.resetAt - now) / 1000)));
    }
    const email = body.email.trim().toLowerCase();
    const user = await services.db.get<UserRow>('SELECT * FROM users WHERE email = ?', [email]);
    const passwordHash = user?.password_hash ?? (await dummyPasswordHash);
    const valid = await verifyPassword(passwordHash, body.password);
    if (!user || !valid) {
      const next = !current || current.resetAt <= now ? { count: 1, resetAt: now + LOGIN_WINDOW_MS } : { count: current.count + 1, resetAt: current.resetAt };
      loginFailures.set(limitKey, next);
      throw unauthorized('invalid email or password');
    }
    loginFailures.delete(limitKey);
    if (user.disabled_at) throw unauthorized('account is disabled');
    const session = await createSession(services, user.id);
    reply.header('set-cookie', sessionCookie(session.token, services.config));
    return { user: publicUser(user) };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    assertSameOrigin(request);
    const token = (request.headers.cookie ?? '')
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith('kyoo_session='))
      ?.slice('kyoo_session='.length);
    if (token) {
      try {
        await services.db.run('UPDATE sessions SET revoked_at = ? WHERE token_hash = ?', [
          new Date().toISOString(),
          sha256(decodeURIComponent(token)),
        ]);
      } catch {
        // ignore malformed cookie
      }
    }
    reply.header('set-cookie', clearSessionCookie(services.config));
    return { ok: true };
  });

  app.get('/api/auth/me', async (request) => {
    const user = await requireUser(services, request);
    return { user: publicUser(user) };
  });

  app.post('/api/auth/accept-invite', async (request, reply) => {
    assertSameOrigin(request);
    const body = asRecord(request.body);
    const token = typeof body.token === 'string' ? body.token : '';
    if (!token) throw badRequest('token is required', 'invalid_request', 'token');
    const password = validatePassword(body.password);
    const tokenHash = sha256(token);
    const now = new Date().toISOString();
    const userId = randomUUID();
    const passwordHash = await hashPassword(password);
    await services.db.tx(async (tx) => {
      const invitation = await tx.get<{ id: string; email: string; role: string; expires_at: string; accepted_at: string | null }>(
        'SELECT id, email, role, expires_at, accepted_at FROM invitations WHERE token_hash = ?',
        [tokenHash],
      );
      if (!invitation || invitation.accepted_at || invitation.expires_at <= now) {
        throw badRequest('invitation is invalid or has expired', 'invalid_invitation', 'token');
      }
      const existingUser = await tx.get('SELECT id FROM users WHERE email = ?', [invitation.email]);
      if (existingUser) throw badRequest('an account with this email already exists', 'invalid_invitation', 'token');
      await tx.run(
        'INSERT INTO users (id, email, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        [userId, invitation.email, passwordHash, invitation.role, now, now],
      );
      const updated = await tx.run(
        'UPDATE invitations SET accepted_at = ?, accepted_by = ? WHERE id = ? AND accepted_at IS NULL',
        [now, userId, invitation.id],
      );
      if (updated.changes !== 1) throw badRequest('invitation has already been used', 'invalid_invitation', 'token');
    });
    const session = await createSession(services, userId);
    reply.header('set-cookie', sessionCookie(session.token, services.config));
    const user = await services.db.get<UserRow>('SELECT * FROM users WHERE id = ?', [userId]);
    return { user: publicUser(user!) };
  });

  app.get('/api/invitations', async (request) => {
    await requireAdmin(services, request);
    const rows = await services.db.query<{
      id: string;
      email: string;
      role: string;
      expires_at: string;
      accepted_at: string | null;
      created_at: string;
    }>('SELECT id, email, role, expires_at, accepted_at, created_at FROM invitations ORDER BY created_at DESC LIMIT 200');
    return {
      items: rows.map((row) => ({
        id: row.id,
        email: row.email,
        role: row.role,
        expiresAt: row.expires_at,
        acceptedAt: row.accepted_at,
        createdAt: row.created_at,
      })),
    };
  });

  app.post('/api/invitations', async (request) => {
    const admin = await requireAdmin(services, request);
    assertSameOrigin(request);
    const body = asRecord(request.body);
    const email = normalizeEmail(body.email);
    const role = body.role === 'admin' ? 'admin' : body.role === 'member' || body.role === undefined ? 'member' : null;
    if (!role) throw badRequest('role must be admin or member', 'invalid_request', 'role');
    const token = randomToken(32);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 7 * 24 * 3600 * 1000).toISOString();
    const id = randomUUID();
    await services.db.run(
      'INSERT INTO invitations (id, email, role, token_hash, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, email, role, sha256(token), expiresAt, admin.id, now.toISOString()],
    );
    return {
      invitation: { id, email, role, expiresAt, createdAt: now.toISOString() },
      token,
      // The token lives in the URL fragment so browsers never send it in an HTTP request line or referrer.
      invitePath: `/invite#token=${encodeURIComponent(token)}`,
    };
  });

  app.delete('/api/invitations/:id', async (request) => {
    await requireAdmin(services, request);
    assertSameOrigin(request);
    const params = request.params as { id: string };
    await services.db.run('DELETE FROM invitations WHERE id = ? AND accepted_at IS NULL', [params.id]);
    return { ok: true };
  });

  app.get('/api/users', async (request) => {
    await requireAdmin(services, request);
    const rows = await services.db.query<UserRow>('SELECT * FROM users ORDER BY created_at ASC');
    return { items: rows.map(publicUser) };
  });

  app.patch('/api/users/:id', async (request) => {
    const admin = await requireAdmin(services, request);
    assertSameOrigin(request);
    const params = request.params as { id: string };
    const body = asRecord(request.body);
    const target = await services.db.get<UserRow>('SELECT * FROM users WHERE id = ?', [params.id]);
    if (!target) throw new AppError({ status: 404, code: 'user_not_found', message: 'user not found', type: 'not_found_error' });
    if (params.id === admin.id && body.disabled === true) throw badRequest('you cannot disable your own account', 'invalid_request', 'disabled');
    const role = body.role === undefined ? target.role : body.role;
    if (role !== 'admin' && role !== 'member') throw badRequest('role must be admin or member', 'invalid_request', 'role');
    if (body.disabled !== undefined && typeof body.disabled !== 'boolean') throw badRequest('disabled must be boolean', 'invalid_request', 'disabled');
    const disabledAt = body.disabled === undefined ? target.disabled_at : body.disabled ? new Date().toISOString() : null;
    const remainsActiveAdmin = role === 'admin' && disabledAt === null;
    if (target.role === 'admin' && target.disabled_at === null && !remainsActiveAdmin) {
      const otherAdmins = await services.db.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND disabled_at IS NULL AND id <> ?",
        [target.id],
      );
      if (Number(otherAdmins?.count ?? 0) === 0) {
        throw badRequest('at least one active administrator is required', 'last_admin_required', 'role');
      }
    }
    await services.db.run('UPDATE users SET role = ?, disabled_at = ?, updated_at = ? WHERE id = ?', [
      role,
      disabledAt,
      new Date().toISOString(),
      params.id,
    ]);
    const updated = await services.db.get<UserRow>('SELECT * FROM users WHERE id = ?', [params.id]);
    return { user: publicUser(updated!) };
  });
}
