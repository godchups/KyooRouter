import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import { api, cx } from '../api';
import { useAuth } from '../auth';

const NAV = [
  { to: '/', label: 'Overview', end: true, icon: '◫' },
  { to: '/providers', label: 'Upstreams', icon: '⇄' },
  { to: '/aliases', label: 'Models & Aliases', icon: '◇' },
  { to: '/keys', label: 'API Keys', icon: '⚿' },
  { to: '/users', label: 'Users', icon: '◎', adminOnly: true },
  { to: '/logs', label: 'Logs', icon: '≡' },
  { to: '/playground', label: 'Playground', icon: '▶' },
  { to: '/settings', label: 'Settings', icon: '⚙', adminOnly: true },
];

export function Layout() {
  const { user, setUser, refresh } = useAuth();
  const navigate = useNavigate();

  async function logout() {
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch {
      // Clear the client state even if the session was already gone.
    }
    setUser(null);
    await refresh();
    navigate('/login', { replace: true });
  }

  const visibleNav = NAV.filter((item) => !item.adminOnly || user?.role === 'admin');

  return (
    <div className="min-h-screen bg-slate-100 lg:flex">
      <aside className="flex w-full shrink-0 flex-col bg-slate-950 text-slate-300 lg:sticky lg:top-0 lg:h-screen lg:w-60">
        <div className="flex items-center gap-3 border-b border-slate-800 px-5 py-5">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-500 text-lg font-black text-white">K</span>
          <div>
            <div className="text-base font-bold tracking-tight text-white">KyooRouter</div>
            <div className="text-[11px] uppercase tracking-widest text-slate-500">AI Gateway</div>
          </div>
        </div>
        <nav className="flex gap-1 overflow-x-auto p-3 lg:flex-1 lg:flex-col lg:overflow-visible">
          {visibleNav.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }) =>
                cx(
                  'flex items-center gap-3 whitespace-nowrap rounded-lg px-3 py-2 text-sm font-medium transition',
                  isActive ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:bg-slate-900 hover:text-white',
                )
              }
            >
              <span className="w-4 text-center">{item.icon}</span>
              {item.label}
            </NavLink>
          ))}
        </nav>
        <div className="hidden border-t border-slate-800 p-4 lg:block">
          <div className="truncate text-sm font-medium text-white">{user?.email}</div>
          <div className="mt-1 flex items-center justify-between">
            <span className="badge bg-slate-800 text-slate-300">{user?.role}</span>
            <button className="text-xs font-medium text-slate-400 hover:text-white" onClick={logout}>
              Sign out
            </button>
          </div>
        </div>
      </aside>
      <div className="min-w-0 flex-1">
        <header className="sticky top-0 z-30 flex items-center justify-between border-b border-slate-200 bg-white/90 px-5 py-3 backdrop-blur lg:px-8">
          <div className="text-sm text-slate-500">Self-hosted LLM gateway · <span className="font-medium text-slate-700">{user?.email}</span></div>
          <button className="btn-ghost text-xs" onClick={logout}>
            Sign out
          </button>
        </header>
        <main className="mx-auto max-w-[1500px] px-4 py-6 lg:px-8">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

export function PageHeader({ title, description, actions }: { title: string; description?: string; actions?: React.ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">{title}</h1>
        {description && <p className="mt-1 max-w-3xl text-sm text-slate-500">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}
