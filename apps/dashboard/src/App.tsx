import { useCallback, useContext, useEffect, useState } from 'react';
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { api } from './api';
import { AuthContext, type AuthContextValue, type AuthUser } from './auth';
import { Layout } from './components/Layout';
import { Toaster } from './components/ui/sonner';
import { ApiKeysPage } from './pages/ApiKeys';
import { AcceptInvitePage, LoginPage, SetupPage } from './pages/AuthPages';
import { LogsPage } from './pages/Logs';
import { ModelsAliasesPage } from './pages/ModelsAliases';
import { OverviewPage } from './pages/Overview';
import { PlaygroundPage } from './pages/Playground';
import { ProvidersPage } from './pages/Providers';
import { SettingsPage } from './pages/Settings';
import { UsersPage } from './pages/Users';

function RequireAuth() {
  const { user, needsSetup, loading } = useAuthState();
  const location = useLocation();
  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-950 text-sm text-slate-300">
        <span className="mr-3 h-4 w-4 animate-spin rounded-full border-2 border-slate-600 border-t-indigo-400" />
        Loading KyooRouter…
      </div>
    );
  }
  if (needsSetup) return <Navigate to="/setup" replace state={{ from: location.pathname }} />;
  if (!user) return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  return <Outlet />;
}

function useAuthState(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error('Auth context missing');
  return context;
}

function AdminOnly() {
  const { user } = useAuthState();
  if (user?.role !== 'admin') {
    return (
      <div className="card p-10 text-center">
        <h2 className="text-lg font-semibold text-slate-900">Administrator access required</h2>
        <p className="mt-2 text-sm text-slate-500">This page is only available to users with the admin role.</p>
      </div>
    );
  }
  return <Outlet />;
}

export default function App() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const status = await api<{ needsSetup: boolean; user: AuthUser | null }>('/api/auth/status');
      setUser(status.user);
      setNeedsSetup(status.needsSetup);
    } catch {
      setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <AuthContext.Provider value={{ user, needsSetup, loading, refresh, setUser }}>
      <Toaster />
      <BrowserRouter>
        <Routes>
          <Route path="/setup" element={<SetupPage />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/invite" element={<AcceptInvitePage />} />
          <Route element={<RequireAuth />}>
            <Route element={<Layout />}>
              <Route index element={<OverviewPage />} />
              <Route path="providers" element={<ProvidersPage />} />
              <Route path="aliases" element={<ModelsAliasesPage />} />
              <Route path="keys" element={<ApiKeysPage />} />
              <Route path="logs" element={<LogsPage />} />
              <Route path="playground" element={<PlaygroundPage />} />
              <Route element={<AdminOnly />}>
                <Route path="users" element={<UsersPage />} />
                <Route path="settings" element={<SettingsPage />} />
              </Route>
            </Route>
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </BrowserRouter>
    </AuthContext.Provider>
  );
}
