import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, formatDate, formatUsd } from '../api';
import { PageHeader } from '../components/Layout';
import { ErrorBanner, Modal, Notice, Spinner } from '../components/ui';

interface Model {
  id: string;
  providerId: string;
  providerName?: string;
  providerKind?: string;
  remoteId: string;
  displayName: string;
  contextWindow: number | null;
  maxOutputTokens: number | null;
  inputPriceUsdPerMtok: number | null;
  outputPriceUsdPerMtok: number | null;
  cachedInputPriceUsdPerMtok: number | null;
  enabled: boolean;
  lastSeenAt: string | null;
  updatedAt?: string;
}

interface AliasTarget {
  id: string;
  providerModelId: string;
  providerName: string;
  providerKind: string;
  remoteId: string;
  displayName: string;
  priority: number;
  weight: number;
  enabled: boolean;
  maxOutputTokens: number | null;
  inputPriceUsdPerMtok: number | null;
  outputPriceUsdPerMtok: number | null;
}

interface Alias {
  id: string;
  name: string;
  strategy: string;
  enabled: boolean;
  cacheEnabled: boolean | null;
  cacheTtlSeconds: number | null;
  targets: AliasTarget[];
}

interface DraftTarget {
  providerModelId: string;
  weight: number;
}

const STRATEGIES = [
  { value: 'priority', label: 'Priority (ordered targets)' },
  { value: 'round_robin', label: 'Round-robin' },
  { value: 'weighted', label: 'Weighted (smooth weighted round-robin)' },
  { value: 'cheapest', label: 'Cheapest (estimated cost)' },
  { value: 'lowest_latency', label: 'Lowest latency (15 min average)' },
];

function ModelRow({ model, onSaved, onError }: { model: Model; onSaved: (message: string) => Promise<void>; onError: (message: string) => void }) {
  const [enabled, setEnabled] = useState(model.enabled);
  const [inputPrice, setInputPrice] = useState(model.inputPriceUsdPerMtok === null ? '' : String(model.inputPriceUsdPerMtok));
  const [outputPrice, setOutputPrice] = useState(model.outputPriceUsdPerMtok === null ? '' : String(model.outputPriceUsdPerMtok));
  const [cachedPrice, setCachedPrice] = useState(model.cachedInputPriceUsdPerMtok === null ? '' : String(model.cachedInputPriceUsdPerMtok));
  const [maxOutput, setMaxOutput] = useState(model.maxOutputTokens === null ? '' : String(model.maxOutputTokens));
  const [contextWindow, setContextWindow] = useState(model.contextWindow === null ? '' : String(model.contextWindow));
  const [busy, setBusy] = useState(false);

  const price = (value: string) => (value.trim() === '' ? null : Number(value));

  async function save() {
    setBusy(true);
    try {
      await api(`/api/models/${model.id}`, {
        method: 'PATCH',
        body: {
          enabled,
          inputPriceUsdPerMtok: price(inputPrice),
          outputPriceUsdPerMtok: price(outputPrice),
          cachedInputPriceUsdPerMtok: price(cachedPrice),
          maxOutputTokens: maxOutput.trim() === '' ? null : Number(maxOutput),
          contextWindow: contextWindow.trim() === '' ? null : Number(contextWindow),
        },
      });
      await onSaved(`Saved ${model.providerName}/${model.remoteId}.`);
    } catch (err) {
      onError(err instanceof ApiError ? err.message : 'Failed to save model.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <tr>
      <td className="td">
        <div className="font-medium text-slate-900">{model.remoteId}</div>
        <div className="text-xs text-slate-500">{model.providerName} · {model.providerKind}</div>
        <div className="text-[11px] text-slate-400">seen {formatDate(model.lastSeenAt)}</div>
      </td>
      <td className="td">
        <label className="flex items-center gap-2 text-xs">
          <input type="checkbox" className="h-4 w-4 rounded border-slate-300 text-indigo-600" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          {enabled ? 'enabled' : 'disabled'}
        </label>
      </td>
      <td className="td">
        <div className="flex items-center gap-1">
          <span className="text-xs text-slate-400">$</span>
          <input className="input !w-24 !px-2 !py-1 text-xs" type="number" step="0.000001" min="0" placeholder="unknown" value={inputPrice} onChange={(e) => setInputPrice(e.target.value)} />
        </div>
      </td>
      <td className="td">
        <div className="flex items-center gap-1">
          <span className="text-xs text-slate-400">$</span>
          <input className="input !w-24 !px-2 !py-1 text-xs" type="number" step="0.000001" min="0" placeholder="unknown" value={outputPrice} onChange={(e) => setOutputPrice(e.target.value)} />
        </div>
      </td>
      <td className="td">
        <div className="flex items-center gap-1">
          <span className="text-xs text-slate-400">$</span>
          <input className="input !w-24 !px-2 !py-1 text-xs" type="number" step="0.000001" min="0" placeholder="same as input" value={cachedPrice} onChange={(e) => setCachedPrice(e.target.value)} />
        </div>
      </td>
      <td className="td">
        <input className="input !w-24 !px-2 !py-1 text-xs" type="number" min="1" placeholder="max out" value={maxOutput} onChange={(e) => setMaxOutput(e.target.value)} />
        <input className="input mt-1 !w-24 !px-2 !py-1 text-xs" type="number" min="1" placeholder="context" value={contextWindow} onChange={(e) => setContextWindow(e.target.value)} />
      </td>
      <td className="td">
        <button className="btn-primary !px-3 !py-1.5 text-xs" disabled={busy} onClick={() => void save()}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </td>
    </tr>
  );
}

export function ModelsAliasesPage() {
  const [models, setModels] = useState<Model[]>([]);
  const [aliases, setAliases] = useState<Alias[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const [draftStrategy, setDraftStrategy] = useState('priority');
  const [draftEnabled, setDraftEnabled] = useState(true);
  const [draftCacheMode, setDraftCacheMode] = useState<'inherit' | 'on' | 'off'>('inherit');
  const [draftTtl, setDraftTtl] = useState('');
  const [draftTargets, setDraftTargets] = useState<DraftTarget[]>([]);
  const [draftTargetToAdd, setDraftTargetToAdd] = useState('');
  const [saving, setSaving] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [modelsRes, aliasesRes] = await Promise.all([
        api<{ items: Model[] }>('/api/models'),
        api<{ items: Alias[] }>('/api/aliases'),
      ]);
      setModels(modelsRes.items);
      setAliases(aliasesRes.items);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load models and aliases.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function openCreate() {
    setEditingId(null);
    setDraftName('');
    setDraftStrategy('priority');
    setDraftEnabled(true);
    setDraftCacheMode('inherit');
    setDraftTtl('');
    setDraftTargets([]);
    setDraftTargetToAdd('');
    setModalError(null);
    setModalOpen(true);
  }

  function openEdit(alias: Alias) {
    setEditingId(alias.id);
    setDraftName(alias.name);
    setDraftStrategy(alias.strategy);
    setDraftEnabled(alias.enabled);
    setDraftCacheMode(alias.cacheEnabled === null ? 'inherit' : alias.cacheEnabled ? 'on' : 'off');
    setDraftTtl(alias.cacheTtlSeconds === null ? '' : String(alias.cacheTtlSeconds));
    setDraftTargets(alias.targets.map((target) => ({ providerModelId: target.providerModelId, weight: target.weight })));
    setDraftTargetToAdd('');
    setModalError(null);
    setModalOpen(true);
  }

  function addTarget() {
    if (!draftTargetToAdd) return;
    if (draftTargets.some((target) => target.providerModelId === draftTargetToAdd)) return;
    setDraftTargets((prev) => [...prev, { providerModelId: draftTargetToAdd, weight: 1 }]);
    setDraftTargetToAdd('');
  }

  function moveTarget(index: number, direction: -1 | 1) {
    const next = [...draftTargets];
    const swap = index + direction;
    if (swap < 0 || swap >= next.length) return;
    [next[index], next[swap]] = [next[swap], next[index]];
    setDraftTargets(next);
  }

  function modelFor(id: string): Model | undefined {
    return models.find((model) => model.id === id);
  }

  async function saveAlias(event: FormEvent) {
    event.preventDefault();
    setModalError(null);
    if (draftTargets.length === 0) {
      setModalError('Add at least one target model.');
      return;
    }
    const body = {
      name: draftName.trim(),
      strategy: draftStrategy,
      enabled: draftEnabled,
      cacheEnabled: draftCacheMode === 'inherit' ? null : draftCacheMode === 'on',
      cacheTtlSeconds: draftTtl.trim() === '' ? null : Number(draftTtl),
      targets: draftTargets.map((target, index) => ({ providerModelId: target.providerModelId, priority: index, weight: target.weight })),
    };
    setSaving(true);
    try {
      if (editingId) await api(`/api/aliases/${editingId}`, { method: 'PATCH', body });
      else await api('/api/aliases', { method: 'POST', body });
      setModalOpen(false);
      setNotice(editingId ? `Alias "${draftName}" updated. Cache for this alias was cleared.` : `Alias "${draftName}" created.`);
      await load();
    } catch (err) {
      setModalError(err instanceof ApiError ? err.message : 'Failed to save alias.');
    } finally {
      setSaving(false);
    }
  }

  async function deleteAlias(alias: Alias) {
    if (!window.confirm(`Delete alias "${alias.name}"? Clients using it will receive model_not_found.`)) return;
    try {
      await api(`/api/aliases/${alias.id}`, { method: 'DELETE' });
      setNotice(`Alias "${alias.name}" deleted.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete alias.');
    }
  }

  const availableToAdd = models.filter((model) => !draftTargets.some((target) => target.providerModelId === model.id));

  return (
    <div>
      <PageHeader
        title="Models & Aliases"
        description="Models are discovered from upstreams. Aliases are the public model names clients call; each alias routes to an ordered list of targets using a strategy."
        actions={
          <>
            <button className="btn-secondary" onClick={() => void load()}>Refresh</button>
            <button className="btn-primary" onClick={openCreate}>+ New alias</button>
          </>
        }
      />
      <ErrorBanner error={error} />
      {notice && <Notice>{notice}</Notice>}
      {loading ? (
        <Spinner />
      ) : (
        <>
          <section className="mb-8">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-lg font-semibold text-slate-900">Aliases <span className="text-sm font-normal text-slate-500">({aliases.length})</span></h2>
            </div>
            {aliases.length === 0 ? (
              <div className="card p-8 text-center text-sm text-slate-500">
                No aliases yet. Create an alias after at least one upstream model is available.
              </div>
            ) : (
              <div className="grid gap-4 lg:grid-cols-2">
                {aliases.map((alias) => (
                  <article key={alias.id} className="card p-5">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="font-mono text-base font-semibold text-slate-900">{alias.name}</h3>
                          <span className="badge bg-indigo-50 text-indigo-700">{alias.strategy}</span>
                          <span className={`badge ${alias.enabled ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'}`}>{alias.enabled ? 'enabled' : 'disabled'}</span>
                          <span className={`badge ${alias.cacheEnabled === true ? 'bg-sky-100 text-sky-800' : alias.cacheEnabled === false ? 'bg-slate-200 text-slate-600' : 'bg-slate-100 text-slate-600'}`}>
                            cache: {alias.cacheEnabled === null ? 'global default' : alias.cacheEnabled ? `on${alias.cacheTtlSeconds ? ` (${alias.cacheTtlSeconds}s)` : ''}` : 'off'}
                          </span>
                        </div>
                        <p className="mt-1 text-xs text-slate-500">
                          Clients call this name in <code>model</code>. {alias.targets.length} target{alias.targets.length === 1 ? '' : 's'}.
                        </p>
                      </div>
                      <div className="flex shrink-0 gap-1">
                        <button className="btn-secondary !px-2.5 !py-1.5 text-xs" onClick={() => openEdit(alias)}>Edit</button>
                        <button className="btn-danger !px-2.5 !py-1.5 text-xs" onClick={() => void deleteAlias(alias)}>Delete</button>
                      </div>
                    </div>
                    <div className="mt-4 overflow-hidden rounded-lg border border-slate-200">
                      <table className="w-full">
                        <thead className="bg-slate-50">
                          <tr>
                            <th className="th !py-2">#</th>
                            <th className="th !py-2">Target</th>
                            <th className="th !py-2">Weight</th>
                            <th className="th !py-2">Price in / out</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {alias.targets.map((target, index) => (
                            <tr key={target.id}>
                              <td className="td !py-2 text-slate-500">{index + 1}</td>
                              <td className="td !py-2">
                                <span className="font-medium text-slate-900">{target.providerName}/{target.remoteId}</span>
                                <span className="ml-2 text-xs text-slate-500">{target.providerKind}</span>
                              </td>
                              <td className="td !py-2">{target.weight}</td>
                              <td className="td !py-2 text-xs">{target.inputPriceUsdPerMtok === null ? 'unknown' : `${formatUsd(target.inputPriceUsdPerMtok)} / ${formatUsd(target.outputPriceUsdPerMtok)}`} per 1M</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>

          <section>
            <h2 className="mb-3 text-lg font-semibold text-slate-900">Upstream models <span className="text-sm font-normal text-slate-500">({models.length})</span></h2>
            {models.length === 0 ? (
              <div className="card p-8 text-center text-sm text-slate-500">
                No models yet. Go to Upstreams, add a key, and click “Fetch models”.
              </div>
            ) : (
              <div className="card table-wrap">
                <table className="w-full min-w-[1100px]">
                  <thead className="bg-slate-50">
                    <tr>
                      <th className="th">Model</th>
                      <th className="th">Status</th>
                      <th className="th">Input $/1M</th>
                      <th className="th">Output $/1M</th>
                      <th className="th">Cached input $/1M</th>
                      <th className="th">Limits (tokens)</th>
                      <th className="th">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {models.map((model) => (
                      <ModelRow
                        key={`${model.id}-${model.updatedAt ?? ''}-${model.inputPriceUsdPerMtok}-${model.outputPriceUsdPerMtok}-${model.enabled}`}
                        model={model}
                        onSaved={async (message) => {
                          setError(null);
                          setNotice(message);
                          await load();
                        }}
                        onError={(message) => {
                          setNotice(null);
                          setError(message);
                        }}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="mt-2 text-xs text-slate-500">
              Prices are USD per 1 million tokens and are entered by an administrator. Empty means “unknown”, not free. Unknown prices are skipped by the cheapest strategy and rejected for keys with a cost quota.
            </p>
          </section>
        </>
      )}

      {modalOpen && (
        <Modal title={editingId ? 'Edit alias' : 'New alias'} onClose={() => setModalOpen(false)} wide>
          <form onSubmit={saveAlias} className="space-y-5">
            <ErrorBanner error={modalError} />
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className="label">Public model name</label>
                <input className="input font-mono" required maxLength={100} pattern="[A-Za-z0-9._:/-]+" placeholder="e.g. smart-default" value={draftName} onChange={(e) => setDraftName(e.target.value)} />
                <p className="mt-1 text-xs text-slate-500">Letters, digits, <code>._:/-</code>, max 100 characters.</p>
              </div>
              <div>
                <label className="label">Routing strategy</label>
                <select className="input" value={draftStrategy} onChange={(e) => setDraftStrategy(e.target.value)}>
                  {STRATEGIES.map((strategy) => (
                    <option key={strategy.value} value={strategy.value}>{strategy.label}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="label">Cache mode</label>
                <select className="input" value={draftCacheMode} onChange={(e) => setDraftCacheMode(e.target.value as 'inherit' | 'on' | 'off')}>
                  <option value="inherit">Use global setting</option>
                  <option value="on">Always on for this alias</option>
                  <option value="off">Off for this alias</option>
                </select>
              </div>
              <div>
                <label className="label">Cache TTL override (seconds)</label>
                <input className="input" type="number" min={0} placeholder="Use global TTL" value={draftTtl} onChange={(e) => setDraftTtl(e.target.value)} />
              </div>
            </div>
            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input type="checkbox" className="h-4 w-4 rounded border-slate-300 text-indigo-600" checked={draftEnabled} onChange={(e) => setDraftEnabled(e.target.checked)} />
              Alias enabled
            </label>

            <div>
              <div className="mb-2 flex items-end justify-between gap-3">
                <div>
                  <div className="label !mb-0">Targets in priority order</div>
                  <p className="text-xs text-slate-500">Used for priority order and as the fallback sequence for every strategy.</p>
                </div>
                <div className="flex items-end gap-2">
                  <select className="input !w-64" value={draftTargetToAdd} onChange={(e) => setDraftTargetToAdd(e.target.value)}>
                    <option value="">Select a model to add…</option>
                    {availableToAdd.map((model) => (
                      <option key={model.id} value={model.id}>{model.providerName}/{model.remoteId}</option>
                    ))}
                  </select>
                  <button type="button" className="btn-secondary" disabled={!draftTargetToAdd} onClick={addTarget}>Add target</button>
                </div>
              </div>
              {draftTargets.length === 0 ? (
                <div className="rounded-lg border border-dashed border-slate-300 p-5 text-center text-sm text-slate-500">No targets yet. Add at least one model.</div>
              ) : (
                <div className="space-y-2">
                  {draftTargets.map((target, index) => {
                    const model = modelFor(target.providerModelId);
                    return (
                      <div key={target.providerModelId} className="flex flex-wrap items-center gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
                        <span className="w-6 text-center text-xs font-semibold text-slate-500">{index + 1}</span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-medium text-slate-900">{model ? `${model.providerName}/${model.remoteId}` : target.providerModelId}</div>
                          <div className="text-xs text-slate-500">{model ? model.providerKind : ''}</div>
                        </div>
                        <label className="flex items-center gap-1 text-xs text-slate-500">
                          Weight
                          <input
                            className="input !w-20 !px-2 !py-1"
                            type="number"
                            min={1}
                            required
                            value={target.weight}
                            onChange={(e) => {
                              const weight = Math.max(1, Number(e.target.value) || 1);
                              setDraftTargets((prev) => prev.map((item) => (item.providerModelId === target.providerModelId ? { ...item, weight } : item)));
                            }}
                          />
                        </label>
                        <button type="button" className="btn-ghost !px-2 !py-1 text-xs" disabled={index === 0} onClick={() => moveTarget(index, -1)}>↑</button>
                        <button type="button" className="btn-ghost !px-2 !py-1 text-xs" disabled={index === draftTargets.length - 1} onClick={() => moveTarget(index, 1)}>↓</button>
                        <button type="button" className="btn-ghost !px-2 !py-1 text-xs !text-red-600" onClick={() => setDraftTargets((prev) => prev.filter((item) => item.providerModelId !== target.providerModelId))}>Remove</button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button type="button" className="btn-secondary" onClick={() => setModalOpen(false)}>Cancel</button>
              <button type="submit" className="btn-primary" disabled={saving}>{saving ? 'Saving…' : editingId ? 'Save alias' : 'Create alias'}</button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
