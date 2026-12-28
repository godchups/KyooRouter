import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from '../helpers/harness.js';

let h: Harness;
let memberACookie: string;
let memberBCookie: string;
let memberAId: string;
let memberBId: string;
let keyAId: string;
let keyBId: string;

async function inviteAndAccept(h: Harness, email: string): Promise<{ cookie: string; userId: string }> {
  const invitation = await h.api('POST', '/api/invitations', { email, role: 'member' }, h.adminCookie);
  if (invitation.status !== 200) throw new Error(`invite failed: ${invitation.text}`);
  const accepted = await h.api('POST', '/api/auth/accept-invite', {
    token: invitation.body.token,
    password: 'member-password-123',
  });
  if (accepted.status !== 200) throw new Error(`accept failed: ${accepted.text}`);
  return {
    cookie: (accepted.headers.get('set-cookie') ?? '').split(';')[0],
    userId: accepted.body.user.id,
  };
}

beforeAll(async () => {
  h = await createHarness();
  const a = await inviteAndAccept(h, 'member-a@example.com');
  const b = await inviteAndAccept(h, 'member-b@example.com');
  memberACookie = a.cookie;
  memberBCookie = b.cookie;
  memberAId = a.userId;
  memberBId = b.userId;
  const keyA = await h.api('POST', '/api/keys', { name: 'key-a' }, memberACookie);
  const keyB = await h.api('POST', '/api/keys', { name: 'key-b' }, memberBCookie);
  keyAId = keyA.body.key.id;
  keyBId = keyB.body.key.id;
});

afterAll(async () => {
  await h.close();
});

describe('release security audit regression tests', () => {
  it('allows exactly one administrator to be created by concurrent first-run setup calls', async () => {
    const fresh = await createHarness({}, { skipSetup: true });
    const call = (email: string) =>
      fresh.api('POST', '/api/auth/setup', { email, password: 'strong-password-123' });
    try {
      const responses = await Promise.all([call('first@example.com'), call('second@example.com')]);
      expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
      const users = await fresh.db.query<{ email: string }>('SELECT email FROM users');
      expect(users).toHaveLength(1);
    } finally {
      await fresh.close();
    }
  });

  it('isolates API keys, cache controls, and logs between members (IDOR checks)', async () => {
    for (const [method, route] of [
      ['PATCH', `/api/keys/${keyAId}`],
      ['POST', `/api/keys/${keyAId}/rotate`],
      ['POST', `/api/keys/${keyAId}/revoke`],
      ['GET', `/api/keys/${keyAId}/cache`],
      ['DELETE', `/api/keys/${keyAId}/cache`],
    ] as const) {
      const res = await h.api(method, route, method === 'GET' ? undefined : {}, memberBCookie);
      expect(res.status).toBe(403);
    }
    const bKeys = await h.api('GET', '/api/keys', undefined, memberBCookie);
    expect(bKeys.body.items.map((item: any) => item.id)).toEqual([keyBId]);
    const aKeys = await h.api('GET', '/api/keys', undefined, memberACookie);
    expect(aKeys.body.items.map((item: any) => item.id)).toEqual([keyAId]);

    const now = new Date().toISOString();
    await h.db.run(
      `INSERT INTO requests (id, started_at, user_id, ingress, requested_model, status, stream) VALUES (?, ?, ?, 'openai_chat', 'alias-a', 'success', 0)`,
      ['req_member_a', now, memberAId],
    );
    const forbiddenLog = await h.api('GET', '/api/logs/req_member_a', undefined, memberBCookie);
    expect(forbiddenLog.status).toBe(403);
    const ownLog = await h.api('GET', '/api/logs/req_member_a', undefined, memberACookie);
    expect(ownLog.status).toBe(200);
    const adminLog = await h.api('GET', '/api/logs/req_member_a', undefined, h.adminCookie);
    expect(adminLog.status).toBe(200);
    const bLogs = await h.api('GET', '/api/logs', undefined, memberBCookie);
    expect(bLogs.body.items.map((item: any) => item.id)).not.toContain('req_member_a');
    const aLogs = await h.api('GET', '/api/logs', undefined, memberACookie);
    expect(aLogs.body.items.map((item: any) => item.id)).toContain('req_member_a');
  });

  it('rejects cross-origin cookie-authenticated mutations and accepts same-origin ones', async () => {
    const crossOrigin = await h.api('POST', '/api/keys', { name: 'csrf-should-fail' }, memberBCookie, {
      origin: 'https://evil.example',
    });
    expect(crossOrigin.status).toBe(403);
    expect(crossOrigin.body.error.code).toBe('csrf_origin_mismatch');
    const unchanged = await h.api('GET', '/api/keys', undefined, memberBCookie);
    expect(unchanged.body.items).toHaveLength(1);

    const sameOrigin = await h.api('POST', '/api/keys', { name: 'same-origin-ok' }, memberBCookie, {
      origin: h.baseUrl,
    });
    expect(sameOrigin.status).toBe(200);
    expect(sameOrigin.body.secret).toMatch(/^kr_/);
  });

  it('keeps at least one active administrator', async () => {
    const me = await h.api('GET', '/api/auth/me', undefined, h.adminCookie);
    const res = await h.api('PATCH', `/api/users/${me.body.user.id}`, { role: 'member' }, h.adminCookie, {
      origin: h.baseUrl,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('last_admin_required');
    const still = await h.api('GET', '/api/auth/me', undefined, h.adminCookie);
    expect(still.body.user.role).toBe('admin');
  });

  it('stores invite tokens in the URL fragment and only stores their hash', async () => {
    const invitation = await h.api('POST', '/api/invitations', { email: 'fragment@example.com', role: 'member' }, h.adminCookie, {
      origin: h.baseUrl,
    });
    expect(invitation.status).toBe(200);
    expect(invitation.body.invitePath).toBe(`/invite#token=${encodeURIComponent(invitation.body.token)}`);
    expect(invitation.body.invitePath).not.toContain('?');
    const stored = await h.db.get<{ token_hash: string }>('SELECT token_hash FROM invitations WHERE id = ?', [invitation.body.invitation.id]);
    expect(stored!.token_hash).not.toBe(invitation.body.token);
    expect(stored!.token_hash).toHaveLength(64);
    expect(memberBId).not.toBe(memberAId);
  });
});
