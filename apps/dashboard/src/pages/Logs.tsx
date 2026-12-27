import { useCallback, useEffect, useState } from 'react';
import { api, formatDate, formatDuration, formatNumber, formatUsdMicros } from '../api';
import { PageHeader } from '../components/Layout';
import { ErrorBanner, Modal, Spinner, StatusBadge } from '../components/ui';

interface LogItem {
  id: string;
  startedAt: string;
  completedAt: string | null;
  userEmail: string | null;
  apiKeyName: string | null;
  ingress: string;
  requestedModel: string;
  resolvedModel: string | null;
  providerName: string | null;
  stream: boolean;
  status: string;
  httpStatus: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  finishReason: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cachedTokens: number | null;
  totalTokens: number | null;
  costMicrousd: number | null;
  priceKnown: boolean;
  latencyMs: number | null;
  ttftMs: number | null;
  cacheHit: boolean;
  committed: boolean;
  fallbackCount: number;
  usageSource: string | null;
  attemptCount: number;
}

interface Attempt {
  seq: number;
  providerName: string | null;
  remoteModelId: string | null;
  providerKeyLabel: string | null;
  startedAt: string;
  finishedAt: string | null;
  outcome: string;
  httpStatus: number | null;
  errorCode: string | null;
  retryAfterMs: number | null;
  backoffMs: number | null;
  committed: boolean;
  upstreamRequestId: string | null;
}

function outcomeClass(outcome: string): string {
  if (outcome === 'success') return 'bg-emerald-100 text-emerald-800';
  if (outcome.startsWith('skipped')) return 'bg-slate-200 text-slate-700';
  if (outcome === 'rate_limited') return 'bg-amber-100 text-amber-800';
  return 'bg-red-100 text-red-800';
}

function LogDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const [data, setData] = useState<{ request: LogItem; attempts: Attempt[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<{ request: LogItem; attempts: Attempt[] }>(`/api/logs/${id}`)
      .then(setData)
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load log.'));
  }, [id]);
  return (
    <Modal title={`Request ${id}`} onClose={onClose} wide>
      <ErrorBanner error={error} />
      {!data ? (
        <Spinner />
      ) : (
        <div className="space-y-5">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {[
              ['Status', <StatusBadge key="s" status={data.request.status} />],
              ['HTTP status', data.request.httpStatus ?? '—'],
              ['Ingress', data.request.ingress],
              ['Requested model', data.request.requestedModel],
              ['Resolved upstream', data.request.resolvedModel ?? '—'],
              ['Provider', data.request.providerName ?? '—'],
              ['Stream', data.request.stream ? 'yes' : 'no'],
              ['Committed', data.request.committed ? 'yes' : 'no'],
              ['Cache hit', data.request.cacheHit ? 'yes' : 'no'],
              ['Fallback count', data.request.fallbackCount],
              ['Latency', formatDuration(data.request.latencyMs)],
              ['TTFT', formatDuration(data.request.ttftMs)],
              ['Prompt tokens', formatNumber(data.request.promptTokens ?? undefined)],
              ['Completion tokens', formatNumber(data.request.completionTokens ?? undefined)],
              ['Total tokens', formatNumber(data.request.totalTokens ?? undefined)],
              ['Cached tokens', formatNumber(data.request.cachedTokens ?? undefined)],
              ['Cost', data.request.priceKnown ? formatUsdMicros(data.request.costMicrousd) : 'price unknown'],
              ['Usage source', data.request.usageSource ?? '—'],
              ['Finish reason', data.request.finishReason ?? '—'],
              ['API key', data.request.apiKeyName ?? '—'],
              ['User', data.request.userEmail ?? '—'],
              ['Started', formatDate(data.request.startedAt)],
            ].map(([label, value], index) => (
              <div key={index} className="rounded-lg bg-slate-50 px-3 py-2">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">{label as string}</div>
                <div className="mt-0.5 break-words text-sm text-slate-800">{value as React.ReactNode}</div>
              </div>
            ))}
          </div>
          {data.request.errorCode && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
              <span className="font-semibold">{data.request.errorCode}:</span> {data.request.errorMessage}
            </div>
          )}
          <div>
            <h3 className="mb-2 text-sm font-semibold text-slate-900">Fallback trace ({data.attempts.length} attempts)</h3>
            {data.attempts.length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-300 p-4 text-sm text-slate-500">No upstream attempts were made (cache hit or rejected before routing).</div>
            ) : (
              <div className="table-wrap rounded-lg border border-slate-200">
                <table className="w-full">
                  <thead className="bg-slate-50">
                    <tr>
                      <th className="th !py-2">#</th>
                      <th className="th !py-2">Provider / model</th>
                      <th className="th !py-2">Key</th>
                      <th className="th !py-2">Outcome</th>
                      <th className="th !py-2">HTTP</th>
                      <th className="th !py-2">Retry-After</th>
                      <th className="th !py-2">Backoff</th>
                      <th className="th !py-2">Error</th>
                      <th className="th !py-2">Committed</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.attempts.map((attempt) => (
                      <tr key={attempt.seq}>
                        <td className="td !py-2 text-slate-500">{attempt.seq}</td>
                        <td className="td !py-2">{attempt.providerName ?? '—'} / {attempt.remoteModelId ?? '—'}</td>
                        <td className="td !py-2">{attempt.providerKeyLabel ?? '—'}</td>
                        <td className="td !py-2"><span className={`badge ${outcomeClass(attempt.outcome)}`}>{attempt.outcome}</span></td>
                        <td className="td !py-2">{attempt.httpStatus ?? '—'}</td>
                        <td className="td !py-2">{attempt.retryAfterMs ? `${attempt.retryAfterMs} ms` : '—'}</td>
                        <td className="td !py-2">{attempt.backoffMs ? `${attempt.backoffMs} ms` : '—'}</td>
                        <td className="td !py-2 text-xs">{attempt.errorCode ?? '—'}</td>
                        <td className="td !py-2">{attempt.committed ? 'yes' : 'no'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
          <p className="text-xs text-slate-500">Prompt and response content are not stored in request logs. Cache entries, when enabled, are encrypted and managed on the API Keys page.</p>
        </div>
      )}
    </Modal>
  );
}

export function LogsPage() {
  const [items, setItems] = useState<LogItem[]>([]);
  const [total, setTotal] = useState(0);
  const [limit, setLimit] = useState(50);
  const [offset, setOffset] = useState(0);
  const [status, setStatus] = useState('');
  const [model, setModel] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(false);

  const load = useCallback(async () => {
    try {
      const params = new URLSearchParams();
      params.set('limit', String(limit));
      params.set('offset', String(offset));
      if (status) params.set('status', status);
      if (model.trim()) params.set('model', model.trim());
      const res = await api<{ items: LogItem[]; total: number }>(`/api/logs?${params.toString()}`);
      setItems(res.items);
      setTotal(res.total);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load logs.');
    } finally {
      setLoading(false);
    }
  }, [limit, offset, status, model]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [autoRefresh, load]);

  return (
    <div>
      <PageHeader
        title="Request Logs"
        description="Per-request metadata: model, upstream, tokens, cost, latency, TTFT, status, and fallback trace. Prompt and response content are not stored by default."
        actions={<button className="btn-secondary" onClick={() => void load()}>Refresh</button>}
      />
      <ErrorBanner error={error} />
      <div className="card mb-4 flex flex-wrap items-end gap-3 p-4">
        <div>
          <label className="label">Status</label>
          <select className="input w-44" value={status} onChange={(e) => { setStatus(e.target.value); setOffset(0); }}>
            <option value="">All statuses</option>
            <option value="success">success</option>
            <option value="error">error</option>
            <option value="stream_interrupted">stream_interrupted</option>
            <option value="cancelled">cancelled</option>
          </select>
        </div>
        <div>
          <label className="label">Model alias</label>
          <input className="input w-52" placeholder="e.g. smart-default" value={model} onChange={(e) => { setModel(e.target.value); setOffset(0); }} />
        </div>
        <div>
          <label className="label">Page size</label>
          <select className="input w-28" value={limit} onChange={(e) => { setLimit(Number(e.target.value)); setOffset(0); }}>
            <option value={25}>25</option>
            <option value={50}>50</option>
            <option value={100}>100</option>
            <option value={200}>200</option>
          </select>
        </div>
        <label className="flex items-center gap-2 pb-2 text-sm text-slate-600">
          <input type="checkbox" className="h-4 w-4 rounded border-slate-300 text-indigo-600" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} />
          Auto-refresh (5s)
        </label>
      </div>
      {loading ? (
        <Spinner />
      ) : (
        <div className="card">
          <div className="table-wrap">
            <table className="w-full min-w-[1200px]">
              <thead className="bg-slate-50">
                <tr>
                  <th className="th">Started</th>
                  <th className="th">Status</th>
                  <th className="th">Model</th>
                  <th className="th">Upstream</th>
                  <th className="th">API key</th>
                  <th className="th">Tokens</th>
                  <th className="th">Cost</th>
                  <th className="th">Latency</th>
                  <th className="th">TTFT</th>
                  <th className="th">Fallback</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {items.length === 0 && (
                  <tr><td className="td text-slate-400" colSpan={10}>No matching requests.</td></tr>
                )}
                {items.map((item) => (
                  <tr key={item.id} className="cursor-pointer hover:bg-indigo-50/40" onClick={() => setSelected(item.id)}>
                    <td className="td text-xs">{formatDate(item.startedAt)}</td>
                    <td className="td">
                      <StatusBadge status={item.status} />
                      {item.cacheHit && <span className="badge ml-1 bg-sky-100 text-sky-800">cache</span>}
                    </td>
                    <td className="td">
                      <div className="font-medium text-slate-900">{item.requestedModel}</div>
                      <div className="text-xs text-slate-500">{item.ingress}{item.stream ? ' · stream' : ''}</div>
                    </td>
                    <td className="td text-xs">{item.resolvedModel ?? '—'}</td>
                    <td className="td text-xs">{item.apiKeyName ?? '—'}</td>
                    <td className="td">{formatNumber(item.totalTokens ?? undefined)}<span className="ml-1 text-xs text-slate-400">({item.promptTokens ?? 0}+{item.completionTokens ?? 0})</span></td>
                    <td className="td">{item.priceKnown ? formatUsdMicros(item.costMicrousd) : 'unknown'}</td>
                    <td className="td">{formatDuration(item.latencyMs)}</td>
                    <td className="td">{formatDuration(item.ttftMs)}</td>
                    <td className="td">{item.fallbackCount > 0 ? <span className="badge bg-amber-100 text-amber-800">{item.fallbackCount} fallback</span> : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex items-center justify-between border-t border-slate-200 px-4 py-3 text-sm text-slate-600">
            <span>{total === 0 ? '0 requests' : `${offset + 1}–${Math.min(offset + limit, total)} of ${total}`}</span>
            <div className="flex gap-2">
              <button className="btn-secondary !px-3 !py-1 text-xs" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - limit))}>Previous</button>
              <button className="btn-secondary !px-3 !py-1 text-xs" disabled={offset + limit >= total} onClick={() => setOffset(offset + limit)}>Next</button>
            </div>
          </div>
        </div>
      )}
      {selected && <LogDetail id={selected} onClose={() => setSelected(null)} />}
    </div>
  );
}
