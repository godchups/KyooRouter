import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Clock3,
  Coins,
  Cpu,
  RefreshCw,
  TriangleAlert,
  Zap,
} from 'lucide-react';
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { api, formatDate, formatDuration, formatNumber, formatUsdMicros } from '@/api';
import { useAuth } from '@/auth';
import { PageHeader } from '@/components/Layout';
import { useTheme } from '@/components/theme-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { CardsSkeleton, ErrorState, SkeletonChart } from '@/components/ui/states';
import { StatusBadge } from '@/components/ui/status-badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { cn } from '@/lib/utils';

interface Stats {
  hours: number;
  totals: {
    requests: number;
    success: number;
    errors: number;
    cancelled: number;
    cacheHits: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    costMicrousd: number;
    avgLatencyMs: number | null;
    avgTtftMs: number | null;
    p50LatencyMs: number | null;
    p95LatencyMs: number | null;
    successRate: number;
  };
  series: Array<{
    bucket: string;
    requests: number;
    success: number;
    errors: number;
    totalTokens: number;
    costMicrousd: number;
    avgLatencyMs: number | null;
  }>;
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

interface HealthProvider {
  id: string;
  name: string;
  kind: string;
  enabled: boolean;
  breakerState: string;
  openUntil: string | null;
  activeKeys: number;
  coolingKeys: number;
}

interface Health {
  status: string;
  db: { ok: boolean; dialect: string };
  uptimeSeconds: number;
  activeRequests: number;
  cache: { entries: number; bytes: number };
  providers: HealthProvider[];
}

const RANGE_OPTIONS = [
  { hours: 1, label: '1 jam' },
  { hours: 6, label: '6 jam' },
  { hours: 24, label: '24 jam' },
  { hours: 168, label: '7 hari' },
  { hours: 720, label: '30 hari' },
];

const CHART_COLORS = {
  light: {
    primary: '#2563eb',
    error: '#dc2626',
    success: '#16a34a',
    warning: '#d97706',
    grid: '#e4e4e7',
    axis: '#71717a',
    tooltipBg: '#ffffff',
    tooltipBorder: '#e4e4e7',
    text: '#09090b',
  },
  dark: {
    primary: '#60a5fa',
    error: '#f87171',
    success: '#34d399',
    warning: '#fbbf24',
    grid: '#27272a',
    axis: '#a1a1aa',
    tooltipBg: '#09090b',
    tooltipBorder: '#27272a',
    text: '#fafafa',
  },
};

function effectiveBreakerState(provider: HealthProvider): string {
  if (provider.breakerState === 'open' && provider.openUntil && Date.parse(provider.openUntil) <= Date.now()) {
    return 'half_open';
  }
  return provider.breakerState;
}

function problemRank(provider: HealthProvider): number {
  if (!provider.enabled) return -1;
  const breaker = effectiveBreakerState(provider);
  if (breaker === 'open') return 0;
  if (breaker === 'half_open') return 1;
  if (provider.coolingKeys > 0) return 2;
  if (provider.activeKeys === 0) return 3;
  return -1;
}

function problemReasons(provider: HealthProvider): string[] {
  const reasons: string[] = [];
  const breaker = effectiveBreakerState(provider);
  if (breaker === 'open') reasons.push('circuit breaker terbuka');
  if (breaker === 'half_open') reasons.push('circuit breaker half-open (siap probe)');
  if (provider.coolingKeys > 0) reasons.push(`${provider.coolingKeys} key cooldown`);
  if (provider.activeKeys === 0 && provider.coolingKeys === 0) reasons.push('tidak ada key aktif');
  return reasons;
}

function ChartTooltipStyle(resolvedTheme: 'light' | 'dark') {
  const c = CHART_COLORS[resolvedTheme];
  return {
    contentStyle: {
      backgroundColor: c.tooltipBg,
      borderColor: c.tooltipBorder,
      borderRadius: 6,
      fontSize: 12,
      color: c.text,
      boxShadow: '0 4px 12px rgb(0 0 0 / 0.12)',
    },
    labelStyle: { color: c.text, fontWeight: 600 },
    itemStyle: { color: c.text },
  };
}

function KpiCell({
  label,
  value,
  hint,
  tone = 'default',
}: {
  label: string;
  value: string;
  hint?: React.ReactNode;
  tone?: 'default' | 'success' | 'warning' | 'destructive';
}) {
  const valueTone =
    tone === 'success'
      ? 'text-success'
      : tone === 'warning'
        ? 'text-warning'
        : tone === 'destructive'
          ? 'text-destructive'
          : 'text-foreground';
  return (
    <div className="min-w-0 rounded-lg border border-border bg-card px-3.5 py-3">
      <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className={cn('tabular mt-1 truncate text-[22px] font-semibold leading-tight tracking-tight', valueTone)}>{value}</div>
      <div className="tabular mt-1 min-h-[16px] text-[11px] leading-snug text-muted-foreground">{hint}</div>
    </div>
  );
}

function UpstreamAttention({ providers }: { providers: HealthProvider[] }) {
  if (!providers.length) return null;
  return (
    <section aria-label="Upstream yang perlu perhatian" className="mb-4 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-destructive">
          <TriangleAlert className="h-4 w-4" aria-hidden="true" />
          Upstream perlu perhatian
          <Badge variant="destructive" className="tabular">{providers.length}</Badge>
        </div>
        <Button asChild variant="outline" size="sm" className="h-7 gap-1 px-2 text-xs">
          <Link to="/providers">
            Buka Upstreams
            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Link>
        </Button>
      </div>
      <div className="mt-2 grid gap-2 md:grid-cols-2 xl:grid-cols-3">
        {providers.map((provider) => (
          <div key={provider.id} className="flex items-start gap-2.5 rounded-md border border-destructive/20 bg-background/80 px-3 py-2">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" aria-hidden="true" />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="truncate font-mono text-xs font-semibold text-foreground">{provider.name}</span>
                <span className="text-[11px] text-muted-foreground">{provider.kind}</span>
              </div>
              <div className="mt-1 flex flex-wrap gap-1">
                {problemReasons(provider).map((reason) => (
                  <span key={reason} className="badge border-destructive/20 bg-destructive/10 text-destructive">{reason}</span>
                ))}
              </div>
              {provider.openUntil && new Date(provider.openUntil).getTime() > Date.now() && (
                <div className="mt-1 text-[11px] text-muted-foreground">Breaker sampai {formatDate(provider.openUntil)}</div>
              )}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function OnboardingPanel({ isAdmin }: { isAdmin: boolean }) {
  const steps = [
    { title: 'Tambah upstream', description: 'Daftarkan provider dan minimal satu API key.', to: '/providers', adminOnly: true },
    { title: 'Buat API key', description: 'Buat key klien untuk memanggil /v1.', to: '/keys', adminOnly: false },
    { title: 'Kirim request percobaan', description: 'Coba alias lewat Playground atau SDK.', to: '/playground', adminOnly: false },
  ];
  return (
    <section aria-label="Panduan memulai" className="mb-4 rounded-lg border border-primary/25 bg-primary/5 px-4 py-3.5">
      <div className="text-sm font-semibold text-foreground">Mulai dari sini</div>
      <p className="mt-0.5 text-xs text-muted-foreground">Tiga langkah untuk request pertama melewati router.</p>
      <ol className="mt-3 grid gap-2 md:grid-cols-3">
        {steps.map((step, index) => {
          const disabled = step.adminOnly && !isAdmin;
          return (
            <li key={step.title} className="flex min-w-0 items-start gap-2.5 rounded-md border border-border bg-background px-3 py-2.5">
              <span className="tabular flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary text-[11px] font-semibold text-primary-foreground">{index + 1}</span>
              <div className="min-w-0">
                <div className="text-xs font-semibold text-foreground">{step.title}</div>
                <div className="mt-0.5 text-[11px] text-muted-foreground">{step.description}</div>
                {!disabled ? (
                  <Link to={step.to} className="mt-1 inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline">
                    Buka halaman <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                  </Link>
                ) : (
                  <div className="mt-1 text-[11px] text-muted-foreground">Minta admin menambahkannya.</div>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function OverviewSkeleton() {
  return (
    <div className="space-y-4" aria-label="Memuat overview" role="status">
      <CardsSkeleton count={5} />
      <div className="grid gap-4 xl:grid-cols-3">
        <div className="rounded-lg border bg-card p-4 xl:col-span-2"><SkeletonChart /></div>
        <div className="rounded-lg border bg-card p-4"><SkeletonChart /></div>
      </div>
      <div className="grid gap-4 xl:grid-cols-3">
        <div className="rounded-lg border bg-card p-4"><SkeletonChart /></div>
        <div className="rounded-lg border bg-card p-4 xl:col-span-2">
          {Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="mb-2 h-7 w-full" />)}
        </div>
      </div>
    </div>
  );
}

export function OverviewPage() {
  const { user } = useAuth();
  const { resolvedTheme } = useTheme();
  const colors = CHART_COLORS[resolvedTheme];
  const isAdmin = user?.role === 'admin';
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedHours = Number(searchParams.get('hours') || '24');
  const hours = RANGE_OPTIONS.some((option) => option.hours === requestedHours) ? requestedHours : 24;
  const chartMode: 'requests' | 'tokens' = searchParams.get('chart') === 'tokens' ? 'tokens' : 'requests';

  const [stats, setStats] = useState<Stats | null>(null);
  const [active, setActive] = useState<ActiveRequest[]>([]);
  const [health, setHealth] = useState<Health | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  const load = useCallback(async (silent = false) => {
    if (silent) setRefreshing(true);
    else setLoading(true);
    try {
      const [statsRes, activeRes] = await Promise.all([
        api<Stats>(`/api/stats/overview?hours=${hours}`),
        api<{ items: ActiveRequest[] }>('/api/active'),
      ]);
      setStats(statsRes);
      setActive(activeRes.items);
      if (isAdmin) {
        try {
          setHealth(await api<Health>('/api/health'));
        } catch {
          setHealth(null);
        }
      }
      setError(null);
      setLastUpdated(new Date());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat overview.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [hours, isAdmin]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const timer = window.setInterval(() => void load(true), 15000);
    return () => window.clearInterval(timer);
  }, [load]);

  function changeRange(nextHours: number) {
    const next = new URLSearchParams(searchParams);
    next.set('hours', String(nextHours));
    setSearchParams(next);
  }

  function changeChartMode(mode: 'requests' | 'tokens') {
    const next = new URLSearchParams(searchParams);
    if (mode === 'requests') next.delete('chart');
    else next.set('chart', mode);
    setSearchParams(next);
  }

  const series = useMemo(
    () =>
      (stats?.series ?? []).map((item) => ({
        ...item,
        time: new Date(item.bucket).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }),
        fullTime: new Date(item.bucket).toLocaleString('id-ID', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }),
        avgLatencyMs: item.avgLatencyMs === null ? null : Math.round(item.avgLatencyMs),
        costUsd: item.costMicrousd / 1_000_000,
      })),
    [stats],
  );

  const problems = useMemo(
    () =>
      (health?.providers ?? [])
        .map((provider) => ({ provider, rank: problemRank(provider) }))
        .filter((entry) => entry.rank >= 0)
        .sort((a, b) => a.rank - b.rank || a.provider.name.localeCompare(b.provider.name))
        .map((entry) => entry.provider),
    [health],
  );

  const totals = stats?.totals;
  const errorRate = totals && totals.requests > 0 ? totals.errors / totals.requests : 0;
  const errorTone = errorRate > 0.05 ? 'destructive' : errorRate > 0.01 ? 'warning' : totals && totals.requests > 0 ? 'success' : 'default';
  const rangeLabel = RANGE_OPTIONS.find((option) => option.hours === hours)?.label ?? `${hours} jam`;
  const hasNoData = stats !== null && stats.totals.requests === 0;
  const showOnboarding = stats !== null && stats.totals.requests === 0 && (health === null || health.providers.length === 0 || stats.totals.requests === 0);

  return (
    <div>
      <PageHeader
        eyebrow="Pantau"
        title="Overview"
        description="Kondisi router sekilas: request, error, latensi p50/p95, token, biaya, dan upstream yang bermasalah. Isi prompt dan respons tidak disimpan di log."
        actions={
          <>
            <div className="flex items-center rounded-md border border-input bg-background p-0.5" role="group" aria-label="Rentang waktu">
              {RANGE_OPTIONS.map((option) => (
                <button
                  key={option.hours}
                  type="button"
                  onClick={() => changeRange(option.hours)}
                  aria-pressed={hours === option.hours}
                  className={cn(
                    'h-7 whitespace-nowrap rounded-sm px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    hours === option.hours ? 'bg-primary text-primary-foreground shadow-xs' : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <Button variant="outline" size="sm" onClick={() => void load(true)} disabled={loading || refreshing} aria-label="Muat ulang overview">
              <RefreshCw className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')} aria-hidden="true" />
              Muat ulang
            </Button>
          </>
        }
      />

      {loading && !stats ? (
        <OverviewSkeleton />
      ) : error && !stats ? (
        <ErrorState title="Overview tidak dapat dimuat" message={`${error}. Periksa koneksi ke server lalu coba lagi.`} onRetry={() => void load()} />
      ) : stats && totals ? (
        <>
          {error && (
            <div role="alert" className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              <span className="flex items-center gap-2"><AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />Gagal memperbarui data: {error}. Data di bawah mungkin sudah lama.</span>
              <button className="font-semibold underline underline-offset-2" onClick={() => void load(true)}>Coba lagi</button>
            </div>
          )}

          {isAdmin && health && <UpstreamAttention providers={problems} />}

          {showOnboarding && <OnboardingPanel isAdmin={isAdmin} />}

          <section aria-label="Metrik utama" className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-5">
            <KpiCell
              label="Requests"
              value={formatNumber(totals.requests)}
              hint={`${formatNumber(totals.success)} sukses · ${formatNumber(totals.errors)} gagal · ${formatNumber(totals.cancelled)} batal`}
            />
            <KpiCell
              label="Error rate"
              value={`${(errorRate * 100).toFixed(1)}%`}
              hint={totals.requests ? `${formatNumber(totals.errors)} dari ${formatNumber(totals.requests)} request · ${(totals.successRate * 100).toFixed(1)}% sukses` : 'Belum ada request'}
              tone={errorTone}
            />
            <KpiCell
              label="Latensi p50"
              value={formatDuration(totals.p50LatencyMs)}
              hint={`p95 ${formatDuration(totals.p95LatencyMs)} · avg ${formatDuration(totals.avgLatencyMs)}`}
            />
            <KpiCell
              label="Token"
              value={formatNumber(totals.totalTokens)}
              hint={`${formatNumber(totals.promptTokens)} prompt · ${formatNumber(totals.completionTokens)} completion`}
            />
            <KpiCell
              label="Biaya"
              value={formatUsdMicros(totals.costMicrousd)}
              hint={`${formatNumber(totals.cacheHits)} cache hit · TTFT avg ${formatDuration(totals.avgTtftMs)}`}
            />
          </section>

          <div className="mt-4 grid gap-4 xl:grid-cols-3">
            <Card className="min-w-0 xl:col-span-2">
              <CardHeader className="flex-row flex-wrap items-start justify-between gap-2 space-y-0">
                <div>
                  <CardTitle className="flex items-center gap-2"><Activity className="h-3.5 w-3.5 text-primary" aria-hidden="true" />{chartMode === 'requests' ? 'Requests & error' : 'Token & biaya'}</CardTitle>
                  <div className="mt-1 text-[11px] text-muted-foreground">Rentang {rangeLabel} · bucket per jam</div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex items-center rounded-md border border-input bg-background p-0.5" role="group" aria-label="Metrik grafik">
                    <button type="button" onClick={() => changeChartMode('requests')} aria-pressed={chartMode === 'requests'} className={cn('h-6 rounded-sm px-2 text-[11px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring', chartMode === 'requests' ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground')}>Requests</button>
                    <button type="button" onClick={() => changeChartMode('tokens')} aria-pressed={chartMode === 'tokens'} className={cn('h-6 rounded-sm px-2 text-[11px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring', chartMode === 'tokens' ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground')}>Token &amp; biaya</button>
                  </div>
                  <div className="tabular hidden items-center gap-3 text-[11px] text-muted-foreground sm:flex" aria-live="polite">
                    <span>Diperbarui {lastUpdated ? lastUpdated.toLocaleTimeString('id-ID') : '—'}</span>
                  </div>
                </div>
              </CardHeader>
              <CardContent>
                {series.length === 0 ? (
                  <div className="flex h-[230px] flex-col items-center justify-center rounded-md border border-dashed text-center text-sm text-muted-foreground">
                    <div className="font-medium text-foreground">Belum ada request pada rentang ini</div>
                    <div className="mt-1 max-w-sm text-xs">Kirim request lewat Playground atau endpoint /v1, lalu data akan muncul di sini.</div>
                    <Button asChild variant="outline" size="sm" className="mt-3">
                      <Link to="/playground">Buka Playground</Link>
                    </Button>
                  </div>
                ) : (
                  <figure>
                    <figcaption className="sr-only">
                      {chartMode === 'requests'
                        ? `Grafik jumlah request dan error per jam untuk rentang ${rangeLabel}.`
                        : `Grafik total token dan biaya per jam untuk rentang ${rangeLabel}.`}
                    </figcaption>
                    <div className="h-[230px] w-full" role="img" aria-label={chartMode === 'requests' ? `Grafik request dan error, ${rangeLabel}` : `Grafik token dan biaya, ${rangeLabel}`}>
                      <ResponsiveContainer width="100%" height="100%">
                        {chartMode === 'requests' ? (
                          <LineChart data={series} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                            <CartesianGrid strokeDasharray="2 4" stroke={colors.grid} vertical={false} />
                            <XAxis dataKey="time" tick={{ fontSize: 10, fill: colors.axis }} tickLine={false} axisLine={{ stroke: colors.grid }} minTickGap={16} />
                            <YAxis allowDecimals={false} tick={{ fontSize: 10, fill: colors.axis }} tickLine={false} axisLine={false} width={40} />
                            <Tooltip {...ChartTooltipStyle(resolvedTheme)} labelFormatter={(_, payload) => payload?.[0]?.payload?.fullTime ?? ''} />
                            <Legend wrapperStyle={{ fontSize: 11, paddingTop: 4 }} iconType="plainline" />
                            <Line type="monotone" dataKey="requests" name="Requests" stroke={colors.primary} strokeWidth={2} dot={false} activeDot={{ r: 3 }} isAnimationActive={false} />
                            <Line type="monotone" dataKey="errors" name="Errors" stroke={colors.error} strokeWidth={2} dot={false} activeDot={{ r: 3 }} isAnimationActive={false} />
                          </LineChart>
                        ) : (
                          <LineChart data={series} margin={{ top: 4, right: 0, left: 0, bottom: 0 }}>
                            <CartesianGrid strokeDasharray="2 4" stroke={colors.grid} vertical={false} />
                            <XAxis dataKey="time" tick={{ fontSize: 10, fill: colors.axis }} tickLine={false} axisLine={{ stroke: colors.grid }} minTickGap={16} />
                            <YAxis yAxisId="tokens" tick={{ fontSize: 10, fill: colors.axis }} tickLine={false} axisLine={false} width={46} />
                            <YAxis yAxisId="cost" orientation="right" tick={{ fontSize: 10, fill: colors.axis }} tickLine={false} axisLine={false} width={48} tickFormatter={(value) => `$${Number(value).toFixed(3)}`} />
                            <Tooltip {...ChartTooltipStyle(resolvedTheme)} labelFormatter={(_, payload) => payload?.[0]?.payload?.fullTime ?? ''} />
                            <Legend wrapperStyle={{ fontSize: 11, paddingTop: 4 }} iconType="plainline" />
                            <Line yAxisId="tokens" type="monotone" dataKey="totalTokens" name="Tokens" stroke={colors.primary} strokeWidth={2} dot={false} activeDot={{ r: 3 }} isAnimationActive={false} />
                            <Line yAxisId="cost" type="monotone" dataKey="costUsd" name="Biaya (USD)" stroke={colors.axis} strokeWidth={2} dot={false} activeDot={{ r: 3 }} isAnimationActive={false} />
                          </LineChart>
                        )}
                      </ResponsiveContainer>
                    </div>
                  </figure>
                )}
              </CardContent>
            </Card>

            <Card className="min-w-0">
              <CardHeader>
                <CardTitle className="flex items-center gap-2"><Cpu className="h-3.5 w-3.5 text-primary" aria-hidden="true" />Model teratas</CardTitle>
                <div className="text-[11px] text-muted-foreground">Berdasarkan request pada {rangeLabel} terakhir</div>
              </CardHeader>
              <CardContent>
                {stats.topModels.length === 0 ? (
                  <div className="flex h-[230px] items-center justify-center rounded-md border border-dashed text-center text-xs text-muted-foreground">
                    Belum ada pemakaian model.
                  </div>
                ) : (
                  <div className="max-h-[230px] overflow-y-auto rounded-md border border-border scrollbar-thin">
                    <Table className="text-xs">
                      <TableHeader>
                        <TableRow className="hover:bg-transparent">
                          <TableHead className="h-8 px-1.5">Model</TableHead>
                          <TableHead className="h-8 px-1.5 text-right">Req</TableHead>
                          <TableHead className="h-8 px-1.5 text-right">Token</TableHead>
                          <TableHead className="h-8 px-1.5 text-right">Biaya</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {stats.topModels.map((item) => (
                          <TableRow key={item.model}>
                            <TableCell className="max-w-[118px] truncate px-1.5 py-1.5 font-mono text-[11px] sm:max-w-[170px]" title={item.model}>{item.model}</TableCell>
                            <TableCell className="tabular px-1.5 py-1.5 text-right">{formatNumber(item.requests)}</TableCell>
                            <TableCell className="tabular px-1.5 py-1.5 text-right">{formatNumber(item.totalTokens)}</TableCell>
                            <TableCell className="tabular px-1.5 py-1.5 text-right">{formatUsdMicros(item.costMicrousd)}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </CardContent>
            </Card>
          </div>

          <div className="mt-4 grid gap-4 xl:grid-cols-3">
            <Card className="min-w-0">
              <CardHeader>
                <CardTitle className="flex items-center gap-2"><Clock3 className="h-3.5 w-3.5 text-primary" aria-hidden="true" />Latensi rata-rata</CardTitle>
                <div className="text-[11px] text-muted-foreground">Milidetik per bucket · {rangeLabel}</div>
              </CardHeader>
              <CardContent>
                {series.length === 0 ? (
                  <div className="flex h-[230px] items-center justify-center rounded-md border border-dashed text-center text-xs text-muted-foreground">Belum ada sampel latensi.</div>
                ) : (
                  <figure>
                    <figcaption className="sr-only">Grafik latensi rata-rata per jam untuk rentang {rangeLabel}.</figcaption>
                    <div className="h-[230px] w-full" role="img" aria-label={`Grafik latensi rata-rata, ${rangeLabel}`}>
                      <ResponsiveContainer width="100%" height="100%">
                        <LineChart data={series} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                          <CartesianGrid strokeDasharray="2 4" stroke={colors.grid} vertical={false} />
                          <XAxis dataKey="time" tick={{ fontSize: 10, fill: colors.axis }} tickLine={false} axisLine={{ stroke: colors.grid }} minTickGap={18} />
                          <YAxis tick={{ fontSize: 10, fill: colors.axis }} tickLine={false} axisLine={false} width={42} />
                          <Tooltip {...ChartTooltipStyle(resolvedTheme)} labelFormatter={(_, payload) => payload?.[0]?.payload?.fullTime ?? ''} formatter={(value) => [`${value} ms`, 'Avg latency']} />
                          <Line type="monotone" dataKey="avgLatencyMs" name="Avg latency (ms)" stroke={colors.warning} strokeWidth={2} dot={false} activeDot={{ r: 3 }} isAnimationActive={false} />
                        </LineChart>
                      </ResponsiveContainer>
                    </div>
                  </figure>
                )}
              </CardContent>
            </Card>

            <Card className="min-w-0 xl:col-span-2">
              <CardHeader className="flex-row items-center justify-between gap-2 space-y-0">
                <div>
                  <CardTitle className="flex items-center gap-2"><Zap className="h-3.5 w-3.5 text-primary" aria-hidden="true" />Active requests</CardTitle>
                  <div className="mt-1 text-[11px] text-muted-foreground">Request yang sedang berjalan di instance ini</div>
                </div>
                <Badge variant={active.length ? 'info' : 'secondary'} className="tabular">{active.length} aktif</Badge>
              </CardHeader>
              <CardContent>
                {active.length === 0 ? (
                  <div className="flex h-[230px] flex-col items-center justify-center rounded-md border border-dashed text-center text-xs text-muted-foreground">
                    <div className="text-sm font-medium text-foreground">Tidak ada request aktif</div>
                    <div className="mt-1">Request yang sedang menunggu upstream atau streaming akan muncul di sini secara otomatis.</div>
                  </div>
                ) : (
                  <div className="max-h-[230px] overflow-auto rounded-md border border-border scrollbar-thin">
                    <Table className="text-xs">
                      <TableHeader>
                        <TableRow className="hover:bg-transparent">
                          <TableHead className="h-8">Mulai</TableHead>
                          <TableHead className="h-8">Model</TableHead>
                          <TableHead className="h-8">Upstream</TableHead>
                          <TableHead className="h-8">Tipe</TableHead>
                          <TableHead className="h-8">Status</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {active.map((item) => (
                          <TableRow key={item.requestId}>
                            <TableCell className="tabular py-1.5 text-[11px]">{formatDate(item.startedAt)}</TableCell>
                            <TableCell className="py-1.5 font-mono text-[11px]">{item.model}</TableCell>
                            <TableCell className="py-1.5 font-mono text-[11px]">{item.provider ? `${item.provider}/${item.providerModel ?? ''}` : '—'}</TableCell>
                            <TableCell className="py-1.5">{item.stream ? 'stream' : 'json'}</TableCell>
                            <TableCell className="py-1.5"><StatusBadge status={item.status} /></TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </CardContent>
            </Card>
          </div>

          {health && health.providers.length > 0 && (
            <Card className="mt-4">
              <CardHeader className="flex-row items-center justify-between gap-2 space-y-0">
                <div>
                  <CardTitle>Kesehatan upstream</CardTitle>
                  <div className="mt-1 text-[11px] text-muted-foreground">Upstream bermasalah diurutkan paling atas, lalu nama upstream.</div>
                </div>
                <Button asChild variant="outline" size="sm" className="h-7 px-2 text-xs">
                  <Link to="/providers">Kelola upstream</Link>
                </Button>
              </CardHeader>
              <CardContent>
                <div className="overflow-hidden rounded-md border border-border">
                  <Table className="text-xs">
                    <TableHeader>
                      <TableRow className="hover:bg-transparent">
                        <TableHead className="h-8">Provider</TableHead>
                        <TableHead className="hidden h-8 sm:table-cell">Kind</TableHead>
                        <TableHead className="hidden h-8 sm:table-cell">Enabled</TableHead>
                        <TableHead className="h-8">Circuit breaker</TableHead>
                        <TableHead className="hidden h-8 text-right sm:table-cell">Key aktif</TableHead>
                        <TableHead className="hidden h-8 text-right sm:table-cell">Key cooldown</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {[...health.providers]
                        .sort((a, b) => {
                          const ra = problemRank(a);
                          const rb = problemRank(b);
                          return (ra < 0 ? 99 : ra) - (rb < 0 ? 99 : rb) || a.name.localeCompare(b.name);
                        })
                        .map((provider) => (
                          <TableRow key={provider.id}>
                            <TableCell className="whitespace-nowrap py-1.5 font-mono text-[11px] font-medium">{provider.name}</TableCell>
                            <TableCell className="hidden py-1.5 text-muted-foreground sm:table-cell">{provider.kind}</TableCell>
                            <TableCell className="hidden py-1.5 sm:table-cell">{provider.enabled ? 'Ya' : 'Tidak'}</TableCell>
                            <TableCell className="py-1.5">
                              <StatusBadge status={effectiveBreakerState(provider)} />
                              {effectiveBreakerState(provider) === 'open' && provider.openUntil && (
                                <span className="ml-2 text-[11px] text-muted-foreground">sampai {formatDate(provider.openUntil)}</span>
                              )}
                            </TableCell>
                            <TableCell className="tabular hidden py-1.5 text-right sm:table-cell">{provider.activeKeys}</TableCell>
                            <TableCell className={cn('tabular hidden py-1.5 text-right sm:table-cell', provider.coolingKeys > 0 && 'font-semibold text-warning')}>{provider.coolingKeys}</TableCell>
                          </TableRow>
                        ))}
                    </TableBody>
                  </Table>
                </div>
              </CardContent>
            </Card>
          )}

          {health && (
            <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-1 rounded-md border border-border bg-card px-3 py-2 text-[11px] text-muted-foreground">
              <span className="flex items-center gap-1.5"><span className={cn('h-1.5 w-1.5 rounded-full', health.db.ok ? 'bg-success' : 'bg-destructive')} aria-hidden="true" />Database {health.db.ok ? `OK (${health.db.dialect})` : 'tidak tersedia'}</span>
              <span>Uptime {formatDuration(health.uptimeSeconds * 1000)}</span>
              <span>Cache {formatNumber(health.cache.entries)} entri · {(health.cache.bytes / 1024).toFixed(1)} KB</span>
              <span>{formatNumber(health.providers.length)} upstream terdaftar</span>
            </div>
          )}

          {hasNoData && isAdmin && health && health.providers.length > 0 && (
            <div className="mt-3 text-xs text-muted-foreground">
              Panduan langkah berikutnya: pastikan alias memiliki target aktif di <Link className="font-medium text-primary hover:underline" to="/aliases">Models &amp; Aliases</Link>, lalu buat API key di <Link className="font-medium text-primary hover:underline" to="/keys">API Keys</Link>.
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}
