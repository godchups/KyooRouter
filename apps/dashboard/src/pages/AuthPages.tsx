import { useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { api, ApiError } from '../api';
import { useAuth } from '../auth';
import { ErrorBanner } from '../components/ui';

function AuthShell({ title, subtitle, children }: { title: string; subtitle: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-slate-950 via-slate-900 to-indigo-950 p-4">
      <div className="w-full max-w-md">
        <div className="mb-6 text-center">
          <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-500 text-2xl font-black text-white shadow-lg shadow-indigo-900/40">
            K
          </div>
          <h1 className="text-2xl font-bold text-white">{title}</h1>
          <p className="mt-1 text-sm text-slate-400">{subtitle}</p>
        </div>
        <div className="rounded-2xl bg-white p-6 shadow-2xl">{children}</div>
      </div>
    </div>
  );
}

export function SetupPage() {
  const { refresh, setUser } = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    if (password !== confirm) {
      setError('Passwords do not match.');
      return;
    }
    setBusy(true);
    try {
      const result = await api('/api/auth/setup', { method: 'POST', body: { email, password } });
      setUser(result.user);
      await refresh();
      navigate('/', { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Setup failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthShell title="Welcome to KyooRouter" subtitle="Create the first administrator account.">
      <form onSubmit={submit} className="space-y-4">
        <ErrorBanner error={error} />
        <div>
          <label className="label" htmlFor="setup-email">Email</label>
          <input id="setup-email" className="input" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="setup-password">Password</label>
          <input id="setup-password" className="input" type="password" autoComplete="new-password" minLength={8} required value={password} onChange={(e) => setPassword(e.target.value)} />
          <p className="mt-1 text-xs text-slate-500">Minimum 8 characters. Hashed with argon2id.</p>
        </div>
        <div>
          <label className="label" htmlFor="setup-confirm">Confirm password</label>
          <input id="setup-confirm" className="input" type="password" autoComplete="new-password" minLength={8} required value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        </div>
        <button className="btn-primary w-full" type="submit" disabled={busy}>
          {busy ? 'Creating administrator…' : 'Create administrator'}
        </button>
      </form>
    </AuthShell>
  );
}

export function LoginPage() {
  const { refresh, setUser } = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const result = await api('/api/auth/login', { method: 'POST', body: { email, password } });
      setUser(result.user);
      await refresh();
      navigate('/', { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Login failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthShell title="Sign in to KyooRouter" subtitle="Manage upstreams, routing, keys, and usage.">
      <form onSubmit={submit} className="space-y-4">
        <ErrorBanner error={error} />
        <div>
          <label className="label" htmlFor="login-email">Email</label>
          <input id="login-email" className="input" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="login-password">Password</label>
          <input id="login-password" className="input" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        </div>
        <button className="btn-primary w-full" type="submit" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </AuthShell>
  );
}

export function AcceptInvitePage() {
  const location = useLocation();
  const token =
    new URLSearchParams(location.hash.replace(/^#/, '')).get('token') ??
    new URLSearchParams(location.search).get('token') ??
    '';
  const { refresh, setUser } = useAuth();
  const navigate = useNavigate();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    if (password !== confirm) {
      setError('Passwords do not match.');
      return;
    }
    setBusy(true);
    try {
      const result = await api('/api/auth/accept-invite', { method: 'POST', body: { token, password } });
      setUser(result.user);
      await refresh();
      navigate('/', { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not accept invitation.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthShell title="Accept your invitation" subtitle="Set a password to activate your KyooRouter account.">
      <form onSubmit={submit} className="space-y-4">
        <ErrorBanner error={error} />
        {!token && <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">This invitation link is missing its token.</div>}
        <div>
          <label className="label" htmlFor="invite-password">Password</label>
          <input id="invite-password" className="input" type="password" autoComplete="new-password" minLength={8} required value={password} onChange={(e) => setPassword(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="invite-confirm">Confirm password</label>
          <input id="invite-confirm" className="input" type="password" autoComplete="new-password" minLength={8} required value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        </div>
        <button className="btn-primary w-full" type="submit" disabled={busy || !token}>
          {busy ? 'Activating account…' : 'Activate account'}
        </button>
        <p className="text-center text-sm text-slate-500">
          <Link className="text-indigo-600 hover:underline" to="/login">Back to sign in</Link>
        </p>
      </form>
    </AuthShell>
  );
}
