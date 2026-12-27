import { useCallback, useEffect, useState } from 'react';
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { api, formatDate, formatDuration, formatNumber, formatUsdMicros } from '../api';
import { useAuth } from '../auth';
import { PageHeader } from '../components/Layout';
import { ErrorBanner, Spinner, StatusBadge } from '../components/ui';

interface Stats {
  hours: number;
  totals: {
    requests: number;
    success: number;
    errors: number;
    cancelled: number;
    cacheHits: number;
    totalTokens: number;
    costMicrousd: number;
    avgLatencyMs: number | null;
    avgTtftMs: number | null;
    successRate: number;
  };
  series: Array<{ bucket: string; requests: number; success: number; errors: number; totalTokens: number; costMicrousd: number }>;
  topModels: Array<{ model: string; requests: number; totalTokens: number; costMicrousd: number }>;
}

interface ActiveRequest {
  requestId: string;
  startedAt: string;
  model: string;
  provider: string | null;
  providerModel: string | null;
  stream: boolean;
  status: string;
  keyPrefix: string | null;
}

interface Health {
  status: string;
  db: { ok: boolean; dialect: string };
  uptimeSeconds: number;
  activeRequests: number;
  cache: { entries: number; bytes: number };
  providers: Array<{ id: string; name: string; kind: string; enabled: boolean; breakerState: string; openUntil: string | null; activeKeys: number; coolingKeys: number }>;
}

function StatCard({ label, value, hint, tone = 'default' }: { label: string; value: string; hint?: string; tone?: 'default' | 'good' | 'warn' }) {
  const toneClass = tone === 'good' ? 'text-emerald-600' : tone === 'warn' ? 'text-amber-600' : 'text-slate-900';
  return (
    <div className="card p-5">
      <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">{label}</div>
      <div className={`mt-2 text-2xl font-bold tracking-tight ${toneClass}`}>{value}</div>
      {hint && <div className="mt-1 text-xs text-slate-500">{hint}</div>}
    </div>
  );
}

export function OverviewPage() {
  const { user } = useAuth();
  const [stats, setStats] = useState<Stats | null>(null);
  const [active, setActive] = useState<ActiveRequest[]>([]);
  const [health, setHealth] = useState<Health | null>(null);
  const [hours, setHours] = useState(24);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    try {
      const [statsRes, activeRes] = await Promise.all([
        api<Stats>(`/api/stats/overview?hours=${hours}`),
        api<{ items: ActiveRequest[] }>('/api/active'),
      ]);
      setStats(statsRes);
      setActive(activeRes.items);
      if (user?.role === 'admin') {
        try {
          setHealth(await api<Health>('/api/health'));
        } catch {
          setHealth(null);
        }
      }
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load overview.');
    } finally {
      setLoading(false);
    }
  }, [hours, user?.role]);

  useEffect(() => {
    setLoading(true);
    void load();
    const timer = setInterval(() => void load(), 15000);
    return () => clearInterval(timer);
  }, [load]);

  const series = (stats?.series ?? []).map((item) => ({
    ...item,
    time: new Date(item.bucket).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    costUsd: item.costMicrousd / 1_000_000,
  }));

  return (
    <div>
      <PageHeader
        title="Overview"
        description="Usage, latency, cost, active requests, and upstream health. Prompt and response content is never stored in these logs."
        actions={
          <>
            <select className="input w-36" value={hours} onChange={(e) => setHours(Number(e.target.value))} aria-label="Time range">
              <option value={1}>Last 1 hour</option>
              <option value={6}>Last 6 hours</option>
              <option value={24}>Last 24 hours</option>
              <option value={168}>Last 7 days</option>
            </select>
            <button className="btn-secondary" onClick={() => void load()}>Refresh</button>
          </>
        }
      />
      <ErrorBanner error={error} />
      {loading && !stats ? (
        <Spinner />
      ) : stats ? (
        <>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <StatCard label="Requests" value={formatNumber(stats.totals.requests)} hint={`${stats.totals.success} success · ${stats.totals.errors} errors · ${stats.totals.cancelled} cancelled`} />
            <StatCard label="Success rate" value={`${(stats.totals.successRate * 100).toFixed(1)}%`} hint={`${stats.totals.cacheHits} cache hits`} tone={stats.totals.successRate >= 0.95 ? 'good' : 'warn'} />
            <StatCard label="Total tokens" value={formatNumber(stats.totals.totalTokens)} hint="Prompt + completion" />
            <StatCard label="Cost" value={formatUsdMicros(stats.totals.costMicrousd)} hint="From configured model prices" />
            <StatCard label="Avg. latency" value={formatDuration(stats.totals.avgLatencyMs)} />
            <StatCard label="Avg. TTFT" value={formatDuration(stats.totals.avgTtftMs)} hint="Time to first output token" />
            <StatCard label="Active requests" value={formatNumber(active.length)} hint="In flight on this instance" />
            <StatCard label="Database" value={health ? (health.db.ok ? `OK · ${health.db.dialect}` : 'Unavailable') : '—'} hint={health ? `Uptime ${formatDuration(health.uptimeSeconds * 1000)}` : 'Admin health check hidden'} />
          </div>

          <div className="mt-6 grid gap-6 xl:grid-cols-2">
            <div className="card p-5">
              <h2 className="mb-4 text-base font-semibold text-slate-900">Requests over time</h2>
              <div className="h-64">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={series} margin={{ top: 5, right: 10, left: -20, bottom: 0 }}>
                    <defs>
                      <linearGradient id="reqFill" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#4f46e5" stopOpacity={0.35} />
                        <stop offset="95%" stopColor="#4f46e5" stopOpacity={0.02} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                    <XAxis dataKey="time" tick={{ fontSize: 11 }} />
                    <YAxis allowDecimals={false} tick={{ fontSize: 11 }} />
                    <Tooltip />
                    <Legend />
                    <Area type="monotone" dataKey="requests" name="Requests" stroke="#4f46e5" fill="url(#reqFill)" strokeWidth={2} />
                    <Area type="monotone" dataKey="errors" name="Errors" stroke="#dc2626" fill="transparent" strokeWidth={2} />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </div>
            <div className="card p-5">
              <h2 className="mb-4 text-base font-semibold text-slate-900">Tokens & cost per bucket</h2>
              <div className="h-64">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={series} margin={{ top: 5, right: 10, left: -20, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                    <XAxis dataKey="time" tick={{ fontSize: 11 }} />
                    <YAxis tick={{ fontSize: 11 }} />
                    <Tooltip />
                    <Legend />
                    <Bar dataKey="totalTokens" name="Tokens" fill="#0ea5e9" radius={[4, 4, 0, 0]} />
                    <Bar dataKey="costUsd" name="Cost (USD)" fill="#f59e0b" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          </div>

          <div className="mt-6 grid gap-6 xl:grid-cols-2">
            <div className="card">
              <div className="border-b border-slate-200 px-5 py-4">
                <h2 className="text-base font-semibold text-slate-900">Top models</h2>
              </div>
              <div className="table-wrap">
                <table className="w-full">
                  <thead className="bg-slate-50">
                    <tr>
                      <th className="th">Model</th>
                      <th className="th">Requests</th>
                      <th className="th">Tokens</th>
                      <th className="th">Cost</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {stats.topModels.length === 0 && (
                      <tr><td className="td text-slate-400" colSpan={4}>No requests in this period yet.</td></tr>
                    )}
                    {stats.topModels.map((item) => (
                      <tr key={item.model}>
                        <td className="td font-medium text-slate-900">{item.model}</td>
                        <td className="td">{formatNumber(item.requests)}</td>
                        <td className="td">{formatNumber(item.totalTokens)}</td>
                        <td className="td">{formatUsdMicros(item.costMicrousd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="card">
              <div className="border-b border-slate-200 px-5 py-4">
                <h2 className="text-base font-semibold text-slate-900">Active requests</h2>
              </div>
              <div className="table-wrap">
                <table className="w-full">
                  <thead className="bg-slate-50">
                    <tr>
                      <th className="th">Started</th>
                      <th className="th">Model</th>
                      <th className="th">Upstream</th>
                      <th className="th">Type</th>
                      <th className="th">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {active.length === 0 && (
                      <tr><td className="td text-slate-400" colSpan={5}>No active requests right now.</td></tr>
                    )}
                    {active.map((item) => (
                      <tr key={item.requestId}>
                        <td className="td">{formatDate(item.startedAt)}</td>
                        <td className="td font-medium text-slate-900">{item.model}</td>
                        <td className="td">{item.provider ? `${item.provider}/${item.providerModel ?? ''}` : '—'}</td>
                        <td className="td">{item.stream ? 'stream' : 'json'}</td>
                        <td className="td"><StatusBadge status={item.status} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          {health && (
            <div className="card mt-6">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-4">
                <h2 className="text-base font-semibold text-slate-900">Upstream health</h2>
                <div className="text-xs text-slate-500">
                  Cache: {health.cache.entries} entries · {(health.cache.bytes / 1024).toFixed(1)} KB · {health.activeRequests} active
                </div>
              </div>
              <div className="table-wrap">
                <table className="w-full">
                  <thead className="bg-slate-50">
                    <tr>
                      <th className="th">Provider</th>
                      <th className="th">Kind</th>
                      <th className="th">Enabled</th>
                      <th className="th">Circuit breaker</th>
                      <th className="th">Active keys</th>
                      <th className="th">Cooling keys</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {health.providers.length === 0 && (
                      <tr><td className="td text-slate-400" colSpan={6}>No providers configured yet.</td></tr>
                    )}
                    {health.providers.map((provider) => (
                      <tr key={provider.id}>
                        <td className="td font-medium text-slate-900">{provider.name}</td>
                        <td className="td">{provider.kind}</td>
                        <td className="td">{provider.enabled ? 'Yes' : 'No'}</td>
                        <td className="td">
                          <StatusBadge status={provider.breakerState} />
                          {provider.openUntil && <span className="ml-2 text-xs text-slate-500">until {formatDate(provider.openUntil)}</span>}
                        </td>
                        <td className="td">{provider.activeKeys}</td>
                        <td className="td">{provider.coolingKeys}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}
