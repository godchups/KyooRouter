import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, formatDate } from '../api';
import { PageHeader } from '../components/Layout';
import { ErrorBanner, Modal, Notice, Spinner, StatusBadge } from '../components/ui';

interface ProviderKey {
  id: string;
  label: string;
  last4: string;
  maskedKey: string;
  enabled: boolean;
  cooldownUntil: string | null;
  consecutiveFailures: number;
  lastUsedAt: string | null;
  lastErrorCode: string | null;
  createdAt: string;
}

interface Provider {
  id: string;
  name: string;
  kind: string;
  baseUrl: string;
  usesDefaultBaseUrl: boolean;
  enabled: boolean;
  timeoutMs: number | null;
  createdAt: string;
  keys: ProviderKey[];
  breaker: { state: string; consecutiveFailures: number; openUntil: string | null };
  modelCount: number;
}

const KINDS = [
  { value: 'openai', label: 'OpenAI' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'gemini', label: 'Google Gemini' },
  { value: 'openai_compatible', label: 'Custom OpenAI-compatible' },
];

export function ProvidersPage() {
  const [providers, setProviders] = useState<Provider[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [addName, setAddName] = useState('');
  const [addKind, setAddKind] = useState('openai');
  const [addBaseUrl, setAddBaseUrl] = useState('');
  const [addTimeout, setAddTimeout] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [keyForms, setKeyForms] = useState<Record<string, { label: string; apiKey: string }>>({});
  const [testResults, setTestResults] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    try {
      const res = await api<{ items: Provider[] }>('/api/providers');
      setProviders(res.items);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load providers.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(label: string, action: () => Promise<void>) {
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (err) {
      setError(err instanceof ApiError ? `${err.message}${err.code ? ` (${err.code})` : ''}` : err instanceof Error ? err.message : 'Request failed.');
    } finally {
      setBusy(null);
    }
  }

  async function addProvider(event: FormEvent) {
    event.preventDefault();
    await run('add-provider', async () => {
      const body: Record<string, unknown> = { name: addName, kind: addKind };
      if (addBaseUrl.trim()) body.baseUrl = addBaseUrl.trim();
      if (addTimeout.trim()) body.timeoutMs = Number(addTimeout);
      await api('/api/providers', { method: 'POST', body });
      setShowAdd(false);
      setAddName('');
      setAddBaseUrl('');
      setAddTimeout('');
      setNotice('Upstream provider created. Add at least one API key next.');
      await load();
    });
  }

  async function patchProvider(provider: Provider, patch: Record<string, unknown>, label: string) {
    await run(label, async () => {
      await api(`/api/providers/${provider.id}`, { method: 'PATCH', body: patch });
      await load();
    });
  }

  async function addKey(provider: Provider) {
    const form = keyForms[provider.id] ?? { label: '', apiKey: '' };
    await run(`add-key-${provider.id}`, async () => {
      await api(`/api/providers/${provider.id}/keys`, {
        method: 'POST',
        body: { label: form.label, apiKey: form.apiKey },
      });
      setKeyForms((prev) => ({ ...prev, [provider.id]: { label: '', apiKey: '' } }));
      setNotice(`API key saved for ${provider.name}. It is encrypted at rest and will never be shown again.`);
      await load();
    });
  }

  async function testProvider(provider: Provider) {
    await run(`test-${provider.id}`, async () => {
      const res = await api<{ ok: boolean; latencyMs: number; modelCount?: number; sampleModels?: Array<{ id: string }>; error?: { message: string } }>(
        `/api/providers/${provider.id}/test`,
        { method: 'POST', body: {} },
      );
      setTestResults((prev) => ({
        ...prev,
        [provider.id]: res.ok
          ? `✓ Connected in ${res.latencyMs} ms · ${res.modelCount} models returned${res.sampleModels?.length ? ` (e.g. ${res.sampleModels.map((m) => m.id).join(', ')})` : ''}`
          : `✗ ${res.error?.message ?? 'Connection failed'} (${res.latencyMs} ms)`,
      }));
    });
  }

  async function fetchModels(provider: Provider) {
    await run(`fetch-${provider.id}`, async () => {
      const res = await api<{ items: unknown[] }>(`/api/providers/${provider.id}/models/fetch`, { method: 'POST', body: {} });
      setTestResults((prev) => ({ ...prev, [provider.id]: `✓ Fetched ${res.items.length} models. Configure prices and enable them on Models & Aliases.` }));
      await load();
    });
  }

  return (
    <div>
      <PageHeader
        title="Upstreams"
        description="Configure OpenAI, Anthropic, Gemini, or any OpenAI-compatible upstream. Upstream API keys are encrypted with AES-256-GCM and are never returned after saving."
        actions={
          <>
            <button className="btn-secondary" onClick={() => void load()}>Refresh</button>
            <button className="btn-primary" onClick={() => setShowAdd(true)}>+ Add upstream</button>
          </>
        }
      />
      <ErrorBanner error={error} />
      {notice && <Notice>{notice}</Notice>}
      {loading ? (
        <Spinner />
      ) : providers.length === 0 ? (
        <div className="card p-10 text-center">
          <div className="text-lg font-semibold text-slate-800">No upstreams yet</div>
          <p className="mx-auto mt-2 max-w-md text-sm text-slate-500">
            Add a provider, store one or more API keys, fetch its models, and then create an alias that clients can call.
          </p>
          <button className="btn-primary mt-5" onClick={() => setShowAdd(true)}>+ Add your first upstream</button>
        </div>
      ) : (
        <div className="space-y-6">
          {providers.map((provider) => {
            const form = keyForms[provider.id] ?? { label: '', apiKey: '' };
            const activeKeys = provider.keys.filter((k) => k.enabled).length;
            return (
              <section key={provider.id} className="card overflow-hidden">
                <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-200 px-5 py-4">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-lg font-semibold text-slate-900">{provider.name}</h2>
                      <span className="badge bg-indigo-50 text-indigo-700">{provider.kind}</span>
                      <span className={`badge ${provider.enabled ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'}`}>
                        {provider.enabled ? 'enabled' : 'disabled'}
                      </span>
                      <StatusBadge status={provider.breaker.state} />
                      <span className="text-xs text-slate-500">circuit breaker · {provider.breaker.consecutiveFailures} failures</span>
                    </div>
                    <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-slate-500">
                      <span>Base URL: <code className="text-slate-700">{provider.baseUrl}{provider.usesDefaultBaseUrl ? ' (default)' : ''}</code></span>
                      <span>Timeout: {provider.timeoutMs ? `${provider.timeoutMs} ms` : 'server default'}</span>
                      <span>Models discovered: {provider.modelCount}</span>
                      <span>Keys: {activeKeys}/{provider.keys.length} active</span>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button className="btn-secondary" disabled={busy !== null || activeKeys === 0} onClick={() => void testProvider(provider)}>Test connection</button>
                    <button className="btn-secondary" disabled={busy !== null || activeKeys === 0} onClick={() => void fetchModels(provider)}>Fetch models</button>
                    <button
                      className="btn-secondary"
                      disabled={busy !== null}
                      onClick={() => void patchProvider(provider, { enabled: !provider.enabled }, `toggle-${provider.id}`)}
                    >
                      {provider.enabled ? 'Disable' : 'Enable'}
                    </button>
                  </div>
                </div>

                {testResults[provider.id] && (
                  <div className="border-b border-slate-200 bg-slate-50 px-5 py-3 text-sm text-slate-700">{testResults[provider.id]}</div>
                )}

                <div className="grid gap-6 p-5 xl:grid-cols-[1fr_360px]">
                  <div>
                    <h3 className="mb-3 text-sm font-semibold text-slate-800">API keys</h3>
                    {provider.keys.length === 0 ? (
                      <div className="rounded-lg border border-dashed border-slate-300 p-5 text-sm text-slate-500">No API keys yet. Add one on the right.</div>
                    ) : (
                      <div className="table-wrap rounded-lg border border-slate-200">
                        <table className="w-full">
                          <thead className="bg-slate-50">
                            <tr>
                              <th className="th">Label</th>
                              <th className="th">Key</th>
                              <th className="th">State</th>
                              <th className="th">Last used</th>
                              <th className="th">Actions</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {provider.keys.map((key) => (
                              <tr key={key.id}>
                                <td className="td font-medium text-slate-900">{key.label}</td>
                                <td className="td font-mono text-xs">{key.maskedKey}</td>
                                <td className="td">
                                  <div className="flex flex-wrap items-center gap-1">
                                    <span className={`badge ${key.enabled ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'}`}>{key.enabled ? 'enabled' : 'disabled'}</span>
                                    {key.cooldownUntil && new Date(key.cooldownUntil).getTime() > Date.now() && (
                                      <span className="badge bg-amber-100 text-amber-800">cooldown until {formatDate(key.cooldownUntil)}</span>
                                    )}
                                    {key.consecutiveFailures > 0 && <span className="badge bg-red-100 text-red-800">{key.consecutiveFailures} failures</span>}
                                  </div>
                                  {key.lastErrorCode && <div className="mt-1 text-xs text-slate-500">Last error: {key.lastErrorCode}</div>}
                                </td>
                                <td className="td text-xs">{formatDate(key.lastUsedAt)}</td>
                                <td className="td">
                                  <div className="flex flex-wrap gap-1">
                                    <button
                                      className="btn-ghost !px-2 !py-1 text-xs"
                                      disabled={busy !== null}
                                      onClick={async () => {
                                        await run(`toggle-key-${key.id}`, async () => {
                                          await api(`/api/providers/${provider.id}/keys/${key.id}`, { method: 'PATCH', body: { enabled: !key.enabled } });
                                          await load();
                                        });
                                      }}
                                    >
                                      {key.enabled ? 'Disable' : 'Enable'}
                                    </button>
                                    <button
                                      className="btn-ghost !px-2 !py-1 text-xs"
                                      disabled={busy !== null}
                                      onClick={async () => {
                                        await run(`reset-key-${key.id}`, async () => {
                                          await api(`/api/providers/${provider.id}/keys/${key.id}/reset`, { method: 'POST', body: {} });
                                          setNotice(`Cooldown cleared for ${key.label}.`);
                                          await load();
                                        });
                                      }}
                                    >
                                      Reset cooldown
                                    </button>
                                    <button
                                      className="btn-ghost !px-2 !py-1 text-xs !text-red-600"
                                      disabled={busy !== null}
                                      onClick={async () => {
                                        if (!window.confirm(`Delete provider key "${key.label}"? This cannot be undone.`)) return;
                                        await run(`delete-key-${key.id}`, async () => {
                                          await api(`/api/providers/${provider.id}/keys/${key.id}`, { method: 'DELETE' });
                                          await load();
                                        });
                                      }}
                                    >
                                      Delete
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>

                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
                    <h3 className="mb-3 text-sm font-semibold text-slate-800">Add an API key</h3>
                    <div className="space-y-3">
                      <div>
                        <label className="label">Label</label>
                        <input className="input" placeholder="e.g. production-key-1" value={form.label} onChange={(e) => setKeyForms((prev) => ({ ...prev, [provider.id]: { ...form, label: e.target.value } }))} />
                      </div>
                      <div>
                        <label className="label">API key</label>
                        <input className="input" type="password" autoComplete="off" placeholder="Paste upstream secret" value={form.apiKey} onChange={(e) => setKeyForms((prev) => ({ ...prev, [provider.id]: { ...form, apiKey: e.target.value } }))} />
                        <p className="mt-1 text-xs text-slate-500">Encrypted before saving. Only the last 4 characters are kept for display.</p>
                      </div>
                      <button
                        className="btn-primary w-full"
                        disabled={busy !== null || !form.label.trim() || !form.apiKey.trim()}
                        onClick={() => void addKey(provider)}
                      >
                        Save encrypted key
                      </button>
                    </div>
                  </div>
                </div>
              </section>
            );
          })}
        </div>
      )}

      {showAdd && (
        <Modal title="Add upstream provider" onClose={() => setShowAdd(false)}>
          <form onSubmit={addProvider} className="space-y-4">
            <div>
              <label className="label">Name</label>
              <input className="input" required maxLength={100} placeholder="e.g. openai-main" value={addName} onChange={(e) => setAddName(e.target.value)} />
            </div>
            <div>
              <label className="label">Provider kind</label>
              <select className="input" value={addKind} onChange={(e) => setAddKind(e.target.value)}>
                {KINDS.map((kind) => (
                  <option key={kind.value} value={kind.value}>{kind.label}</option>
                ))}
              </select>
              <p className="mt-1 text-xs text-slate-500">Official providers use their fixed HTTPS base URL. Choose “Custom OpenAI-compatible” to point at your own server.</p>
            </div>
            {addKind === 'openai_compatible' && (
              <div>
                <label className="label">Base URL</label>
                <input className="input" required placeholder="https://your-server.example/v1" value={addBaseUrl} onChange={(e) => setAddBaseUrl(e.target.value)} />
                <p className="mt-1 text-xs text-slate-500">Private, loopback, link-local and metadata addresses are blocked unless explicitly allowed by the server environment.</p>
              </div>
            )}
            <div>
              <label className="label">Timeout (ms, optional)</label>
              <input className="input" type="number" min={100} max={600000} placeholder="120000" value={addTimeout} onChange={(e) => setAddTimeout(e.target.value)} />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" className="btn-secondary" onClick={() => setShowAdd(false)}>Cancel</button>
              <button type="submit" className="btn-primary" disabled={busy !== null}>{busy === 'add-provider' ? 'Creating…' : 'Create upstream'}</button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
