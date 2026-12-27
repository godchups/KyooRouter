import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, copyText, formatDate } from '../api';
import { useAuth } from '../auth';
import { PageHeader } from '../components/Layout';
import { ErrorBanner, Modal, Notice, Spinner, StatusBadge } from '../components/ui';

interface UserItem {
  id: string;
  email: string;
  role: 'admin' | 'member';
  disabledAt: string | null;
  createdAt: string;
}

interface InvitationItem {
  id: string;
  email: string;
  role: string;
  expiresAt: string;
  acceptedAt: string | null;
  createdAt: string;
}

export function UsersPage() {
  const { user: me } = useAuth();
  const [users, setUsers] = useState<UserItem[]>([]);
  const [invitations, setInvitations] = useState<InvitationItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'member' | 'admin'>('member');
  const [inviteLink, setInviteLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      const [usersRes, invitesRes] = await Promise.all([
        api<{ items: UserItem[] }>('/api/users'),
        api<{ items: InvitationItem[] }>('/api/invitations'),
      ]);
      setUsers(usersRes.items);
      setInvitations(invitesRes.items);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load users.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function createInvite(event: FormEvent) {
    event.preventDefault();
    setBusy('invite');
    setError(null);
    setNotice(null);
    try {
      const res = await api<{ invitePath: string; invitation: InvitationItem }>('/api/invitations', {
        method: 'POST',
        body: { email, role },
      });
      setInviteLink(`${window.location.origin}${res.invitePath}`);
      setNotice(`Invitation created for ${res.invitation.email}.`);
      setEmail('');
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to create invitation.');
    } finally {
      setBusy(null);
    }
  }

  async function patchUser(user: UserItem, patch: Record<string, unknown>) {
    setBusy(user.id);
    setError(null);
    setNotice(null);
    try {
      await api(`/api/users/${user.id}`, { method: 'PATCH', body: patch });
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to update user.');
    } finally {
      setBusy(null);
    }
  }

  async function deleteInvite(invitation: InvitationItem) {
    setBusy(invitation.id);
    try {
      await api(`/api/invitations/${invitation.id}`, { method: 'DELETE' });
      setNotice(`Invitation for ${invitation.email} deleted.`);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to delete invitation.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div>
      <PageHeader
        title="Users"
        description="Administrators manage upstreams, users, settings and all keys. Members can only manage their own API keys, logs, and playground."
        actions={<button className="btn-secondary" onClick={() => void load()}>Refresh</button>}
      />
      <ErrorBanner error={error} />
      {notice && <Notice>{notice}</Notice>}
      {loading ? (
        <Spinner />
      ) : (
        <div className="space-y-6">
          <section className="card p-5">
            <h2 className="text-base font-semibold text-slate-900">Invite a user</h2>
            <p className="mt-1 text-sm text-slate-500">There is no email sender; the invite link is shown once after creation and can be shared manually. Invitations expire after 7 days and are single-use.</p>
            <form onSubmit={createInvite} className="mt-4 flex flex-wrap items-end gap-3">
              <div className="min-w-[240px] flex-1">
                <label className="label">Email</label>
                <input className="input" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="person@example.com" />
              </div>
              <div>
                <label className="label">Role</label>
                <select className="input w-36" value={role} onChange={(e) => setRole(e.target.value as 'member' | 'admin')}>
                  <option value="member">Member</option>
                  <option value="admin">Admin</option>
                </select>
              </div>
              <button className="btn-primary" type="submit" disabled={busy !== null}>{busy === 'invite' ? 'Creating…' : 'Create invitation'}</button>
            </form>
          </section>

          <section className="card">
            <div className="border-b border-slate-200 px-5 py-4"><h2 className="text-base font-semibold text-slate-900">Users <span className="text-sm font-normal text-slate-500">({users.length})</span></h2></div>
            <div className="table-wrap">
              <table className="w-full">
                <thead className="bg-slate-50">
                  <tr>
                    <th className="th">Email</th>
                    <th className="th">Role</th>
                    <th className="th">Status</th>
                    <th className="th">Created</th>
                    <th className="th">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {users.map((user) => (
                    <tr key={user.id}>
                      <td className="td font-medium text-slate-900">{user.email}{user.id === me?.id && <span className="ml-2 text-xs font-normal text-slate-400">(you)</span>}</td>
                      <td className="td">
                        <select
                          className="input !w-32 !py-1 text-xs"
                          value={user.role}
                          disabled={busy !== null || user.id === me?.id}
                          onChange={(e) => void patchUser(user, { role: e.target.value })}
                        >
                          <option value="member">member</option>
                          <option value="admin">admin</option>
                        </select>
                      </td>
                      <td className="td"><StatusBadge status={user.disabledAt ? 'disabled' : 'active'} /></td>
                      <td className="td text-xs">{formatDate(user.createdAt)}</td>
                      <td className="td">
                        {user.id !== me?.id && (
                          <button
                            className={user.disabledAt ? 'btn-secondary !px-2 !py-1 text-xs' : 'btn-danger !px-2 !py-1 text-xs'}
                            disabled={busy !== null}
                            onClick={() => void patchUser(user, { disabled: !user.disabledAt })}
                          >
                            {user.disabledAt ? 'Enable' : 'Disable'}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="card">
            <div className="border-b border-slate-200 px-5 py-4"><h2 className="text-base font-semibold text-slate-900">Invitations <span className="text-sm font-normal text-slate-500">({invitations.length})</span></h2></div>
            <div className="table-wrap">
              <table className="w-full">
                <thead className="bg-slate-50">
                  <tr>
                    <th className="th">Email</th>
                    <th className="th">Role</th>
                    <th className="th">Status</th>
                    <th className="th">Expires</th>
                    <th className="th">Created</th>
                    <th className="th">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {invitations.length === 0 && <tr><td className="td text-slate-400" colSpan={6}>No invitations yet.</td></tr>}
                  {invitations.map((invitation) => (
                    <tr key={invitation.id}>
                      <td className="td font-medium text-slate-900">{invitation.email}</td>
                      <td className="td">{invitation.role}</td>
                      <td className="td"><StatusBadge status={invitation.acceptedAt ? 'accepted' : new Date(invitation.expiresAt).getTime() < Date.now() ? 'expired' : 'pending'} /></td>
                      <td className="td text-xs">{formatDate(invitation.expiresAt)}</td>
                      <td className="td text-xs">{formatDate(invitation.createdAt)}</td>
                      <td className="td">
                        {!invitation.acceptedAt && (
                          <button className="btn-danger !px-2 !py-1 text-xs" disabled={busy !== null} onClick={() => void deleteInvite(invitation)}>Delete</button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {inviteLink && (
        <Modal title="Invitation link (shown once)" onClose={() => setInviteLink(null)}>
          <div className="space-y-4">
            <p className="text-sm text-amber-800">Copy this link and send it to the invitee. The token cannot be retrieved again.</p>
            <div className="break-all rounded-lg bg-slate-950 px-4 py-3 font-mono text-sm text-emerald-300">{inviteLink}</div>
            <div className="flex justify-end gap-2">
              <button
                className="btn-secondary"
                onClick={async () => {
                  setCopied(await copyText(inviteLink));
                  setTimeout(() => setCopied(false), 2000);
                }}
              >
                {copied ? 'Copied!' : 'Copy link'}
              </button>
              <button className="btn-primary" onClick={() => setInviteLink(null)}>Done</button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
