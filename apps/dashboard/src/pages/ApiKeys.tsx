import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, copyText, formatDate, formatNumber, formatUsdMicros } from '../api';
import { useAuth } from '../auth';
import { PageHeader } from '../components/Layout';
import { ErrorBanner, Modal, Notice, Spinner, StatusBadge } from '../components/ui';

interface KeyItem {
  id: string;
  userId: string;
  name: string;
  prefix: string;
  last4: string;
  maskedKey: string;
  status: string;
  expiresAt: string | null;
  allowedModels: string[] | null;
  rpmLimit: number | null;
  tpmLimit: number | null;
  tokenQuota: number | null;
  costQuotaMicrousd: number | null;
  usedTokens: number;
  usedCostMicrousd: number;
  reservedTokens: number;
  reservedCostMicrousd: number;
  createdAt: string;
  lastUsedAt: string | null;
  rotatedAt: string | null;
  revokedAt: string | null;
  ownerEmail?: string;
}

interface FormState {
  name: string;
  expiresAt: string;
  allowedModels: string[];
  rpmLimit: string;
  tpmLimit: string;
  tokenQuota: string;
  costQuotaUsd: string;
}

const emptyForm: FormState = { name: '', expiresAt: '', allowedModels: [], rpmLimit: '', tpmLimit: '', tokenQuota: '', costQuotaUsd: '' };

function toLocalInput(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 16);
}

function optionalNumber(value: string): number | null {
  if (value.trim() === '') return null;
  return Number(value);
}

export function ApiKeysPage() {
  const { user } = useAuth();
  const [keys, setKeys] = useState<KeyItem[]>([]);
  const [catalog, setCatalog] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(emptyForm);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [secret, setSecret] = useState<{ title: string; value: string } | null>(null);
  const [secretCopied, setSecretCopied] = useState(false);
  const [cacheInfo, setCacheInfo] = useState<{ key: KeyItem; entries: number; bytes: number; hits: number } | null>(null);

  const load = useCallback(async () => {
    try {
      const [keysRes, catalogRes] = await Promise.all([
        api<{ items: KeyItem[] }>('/api/keys'),
        api<{ aliases: string[] }>('/api/catalog'),
      ]);
      setKeys(keysRes.items);
      setCatalog(catalogRes.aliases);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load API keys.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function openCreate() {
    setEditingId(null);
    setForm(emptyForm);
    setFormError(null);
    setFormOpen(true);
  }

  function openEdit(key: KeyItem) {
    setEditingId(key.id);
    setForm({
      name: key.name,
      expiresAt: toLocalInput(key.expiresAt),
      allowedModels: key.allowedModels ?? [],
      rpmLimit: key.rpmLimit === null ? '' : String(key.rpmLimit),
      tpmLimit: key.tpmLimit === null ? '' : String(key.tpmLimit),
      tokenQuota: key.tokenQuota === null ? '' : String(key.tokenQuota),
      costQuotaUsd: key.costQuotaMicrousd === null ? '' : String(key.costQuotaMicrousd / 1_000_000),
    });
    setFormError(null);
    setFormOpen(true);
  }

  async function saveKey(event: FormEvent) {
    event.preventDefault();
    setFormError(null);
    setSaving(true);
    try {
      const body = {
        name: form.name,
        expiresAt: form.expiresAt ? new Date(form.expiresAt).toISOString() : null,
        allowedModels: form.allowedModels.length ? form.allowedModels : null,
        rpmLimit: optionalNumber(form.rpmLimit),
        tpmLimit: optionalNumber(form.tpmLimit),
        tokenQuota: optionalNumber(form.tokenQuota),
        costQuotaUsd: optionalNumber(form.costQuotaUsd),
      };
      if (editingId) {
        await api(`/api/keys/${editingId}`, { method: 'PATCH', body });
        setNotice(`API key "${form.name}" updated.`);
      } else {
        const res = await api<{ key: KeyItem; secret: string }>('/api/keys', { method: 'POST', body });
        setSecret({ title: `New API key: ${res.key.name}`, value: res.secret });
        setNotice(`API key "${res.key.name}" created.`);
      }
      setFormOpen(false);
      await load();
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : 'Failed to save API key.');
    } finally {
      setSaving(false);
    }
  }

  async function doAction(label: string, action: () => Promise<void>) {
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

  async function rotate(key: KeyItem) {
    if (!window.confirm(`Rotate "${key.name}"? The old secret stops working immediately.`)) return;
    await doAction(`rotate-${key.id}`, async () => {
      const res = await api<{ key: KeyItem; secret: string }>(`/api/keys/${key.id}/rotate`, { method: 'POST', body: {} });
      setSecret({ title: `Rotated API key: ${res.key.name}`, value: res.secret });
      setNotice(`API key "${key.name}" rotated. The previous secret is now invalid.`);
      await load();
    });
  }

  async function revoke(key: KeyItem) {
    if (!window.confirm(`Revoke "${key.name}"? Clients using it will get 401 immediately.`)) return;
    await doAction(`revoke-${key.id}`, async () => {
      await api(`/api/keys/${key.id}/revoke`, { method: 'POST', body: {} });
      setNotice(`API key "${key.name}" revoked.`);
      await load();
    });
  }

  async function openCache(key: KeyItem) {
    await doAction(`cache-${key.id}`, async () => {
      const info = await api<{ entries: number; bytes: number; hits: number }>(`/api/keys/${key.id}/cache`);
      setCacheInfo({ key, ...info });
    });
  }

  async function purgeCache(key: KeyItem) {
    await doAction(`purge-${key.id}`, async () => {
      const res = await api<{ deleted: number }>(`/api/keys/${key.id}/cache`, { method: 'DELETE' });
      setCacheInfo((prev) => (prev && prev.key.id === key.id ? { ...prev, entries: 0, bytes: 0, hits: 0 } : prev));
      setNotice(`Deleted ${res.deleted} cache entr${res.deleted === 1 ? 'y' : 'ies'} for "${key.name}".`);
    });
  }

  return (
    <div>
      <PageHeader
        title="API Keys"
        description="Client keys authenticate requests to /v1. Secrets are shown once only; only a hash and the last four characters are stored. Limits and quotas are enforced per key."
        actions={
          <>
            <button className="btn-secondary" onClick={() => void load()}>Refresh</button>
            <button className="btn-primary" onClick={openCreate}>+ Create API key</button>
          </>
        }
      />
      <ErrorBanner error={error} />
      {notice && <Notice>{notice}</Notice>}
      {loading ? (
        <Spinner />
      ) : keys.length === 0 ? (
        <div className="card p-10 text-center">
          <div className="text-lg font-semibold text-slate-800">No API keys yet</div>
          <p className="mt-2 text-sm text-slate-500">Create a client key to call the router with the OpenAI or Anthropic SDK.</p>
          <button className="btn-primary mt-5" onClick={openCreate}>+ Create your first API key</button>
        </div>
      ) : (
        <div className="card table-wrap">
          <table className="w-full min-w-[1200px]">
            <thead className="bg-slate-50">
              <tr>
                <th className="th">Name</th>
                <th className="th">Key</th>
                {user?.role === 'admin' && <th className="th">Owner</th>}
                <th className="th">Status</th>
                <th className="th">Usage</th>
                <th className="th">Limits</th>
                <th className="th">Expires</th>
                <th className="th">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {keys.map((key) => (
                <tr key={key.id}>
                  <td className="td">
                    <div className="font-medium text-slate-900">{key.name}</div>
                    <div className="text-xs text-slate-500">Created {formatDate(key.createdAt)}</div>
                    {key.rotatedAt && <div className="text-xs text-slate-400">Rotated {formatDate(key.rotatedAt)}</div>}
                  </td>
                  <td className="td font-mono text-xs">{key.maskedKey}</td>
                  {user?.role === 'admin' && <td className="td text-xs">{key.ownerEmail}</td>}
                  <td className="td"><StatusBadge status={key.status} /></td>
                  <td className="td text-xs">
                    <div className="font-medium text-slate-800">
                      {formatNumber(key.usedTokens)} / {key.tokenQuota === null ? '∞' : formatNumber(key.tokenQuota)} tokens
                    </div>
                    <div className="text-slate-500">
                      {formatUsdMicros(key.usedCostMicrousd)} / {key.costQuotaMicrousd === null ? '∞' : formatUsdMicros(key.costQuotaMicrousd)}
                    </div>
                    {key.reservedTokens > 0 && <div className="text-amber-600">{formatNumber(key.reservedTokens)} tokens in flight</div>}
                  </td>
                  <td className="td text-xs text-slate-600">
                    <div>RPM: {key.rpmLimit === null ? '∞' : formatNumber(key.rpmLimit)} · TPM: {key.tpmLimit === null ? '∞' : formatNumber(key.tpmLimit)}</div>
                    <div className="mt-1">
                      Models: {key.allowedModels === null ? 'all' : key.allowedModels.length ? key.allowedModels.join(', ') : 'none'}
                    </div>
                  </td>
                  <td className="td text-xs">{key.expiresAt ? formatDate(key.expiresAt) : 'never'}</td>
                  <td className="td">
                    <div className="flex flex-wrap gap-1">
                      <button className="btn-secondary !px-2 !py-1 text-xs" disabled={busy !== null} onClick={() => openEdit(key)}>Edit</button>
                      <button className="btn-secondary !px-2 !py-1 text-xs" disabled={busy !== null || key.status !== 'active'} onClick={() => void rotate(key)}>Rotate</button>
                      <button className="btn-secondary !px-2 !py-1 text-xs" disabled={busy !== null} onClick={() => void openCache(key)}>Cache</button>
                      <button className="btn-danger !px-2 !py-1 text-xs" disabled={busy !== null || key.status !== 'active'} onClick={() => void revoke(key)}>Revoke</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {formOpen && (
        <Modal title={editingId ? 'Edit API key' : 'Create API key'} onClose={() => setFormOpen(false)} wide>
          <form onSubmit={saveKey} className="space-y-5">
            <ErrorBanner error={formError} />
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className="label">Name</label>
                <input className="input" required maxLength={100} placeholder="e.g. backend-production" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </div>
              <div>
                <label className="label">Expires at (optional)</label>
                <input className="input" type="datetime-local" value={form.expiresAt} onChange={(e) => setForm({ ...form, expiresAt: e.target.value })} />
              </div>
              <div>
                <label className="label">Requests per minute (RPM)</label>
                <input className="input" type="number" min={1} placeholder="Unlimited" value={form.rpmLimit} onChange={(e) => setForm({ ...form, rpmLimit: e.target.value })} />
              </div>
              <div>
                <label className="label">Tokens per minute (TPM)</label>
                <input className="input" type="number" min={1} placeholder="Unlimited" value={form.tpmLimit} onChange={(e) => setForm({ ...form, tpmLimit: e.target.value })} />
              </div>
              <div>
                <label className="label">Token quota (lifetime)</label>
                <input className="input" type="number" min={1} placeholder="Unlimited" value={form.tokenQuota} onChange={(e) => setForm({ ...form, tokenQuota: e.target.value })} />
              </div>
              <div>
                <label className="label">Cost quota (USD, lifetime)</label>
                <input className="input" type="number" min={0} step="0.000001" placeholder="Unlimited" value={form.costQuotaUsd} onChange={(e) => setForm({ ...form, costQuotaUsd: e.target.value })} />
              </div>
            </div>
            <div>
              <div className="label">Allowed models</div>
              <p className="mb-2 text-xs text-slate-500">Leave all unchecked to allow every alias. Otherwise only the selected aliases may be used (an exact list; <code>*</code> wildcard can be set through the API).</p>
              {catalog.length === 0 ? (
                <div className="rounded-lg border border-dashed border-slate-300 p-3 text-sm text-slate-500">No enabled aliases are configured yet.</div>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {catalog.map((name) => {
                    const checked = form.allowedModels.includes(name);
                    return (
                      <label key={name} className={`flex cursor-pointer items-center gap-2 rounded-full border px-3 py-1 text-xs font-medium ${checked ? 'border-indigo-300 bg-indigo-50 text-indigo-800' : 'border-slate-300 bg-white text-slate-600'}`}>
                        <input
                          type="checkbox"
                          className="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600"
                          checked={checked}
                          onChange={(e) =>
                            setForm({
                              ...form,
                              allowedModels: e.target.checked
                                ? [...form.allowedModels, name]
                                : form.allowedModels.filter((item) => item !== name),
                            })
                          }
                        />
                        {name}
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" className="btn-secondary" onClick={() => setFormOpen(false)}>Cancel</button>
              <button type="submit" className="btn-primary" disabled={saving}>{saving ? 'Saving…' : editingId ? 'Save changes' : 'Create key'}</button>
            </div>
          </form>
        </Modal>
      )}

      {secret && (
        <Modal title={secret.title} onClose={() => setSecret(null)}>
          <div className="space-y-4">
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
              <strong>Copy this secret now.</strong> It is shown only once and cannot be recovered. Only its hash is stored on the server.
            </div>
            <div className="break-all rounded-lg bg-slate-950 px-4 py-3 font-mono text-sm text-emerald-300">{secret.value}</div>
            <div className="flex justify-end gap-2">
              <button
                className="btn-secondary"
                onClick={async () => {
                  setSecretCopied(await copyText(secret.value));
                  setTimeout(() => setSecretCopied(false), 2000);
                }}
              >
                {secretCopied ? 'Copied!' : 'Copy secret'}
              </button>
              <button className="btn-primary" onClick={() => setSecret(null)}>Done</button>
            </div>
          </div>
        </Modal>
      )}

      {cacheInfo && (
        <Modal title={`Cache · ${cacheInfo.key.name}`} onClose={() => setCacheInfo(null)}>
          <div className="space-y-4 text-sm text-slate-700">
            <div className="grid grid-cols-3 gap-3">
              <div className="rounded-lg bg-slate-100 p-3"><div className="text-xs text-slate-500">Entries</div><div className="text-xl font-bold">{cacheInfo.entries}</div></div>
              <div className="rounded-lg bg-slate-100 p-3"><div className="text-xs text-slate-500">Size</div><div className="text-xl font-bold">{(cacheInfo.bytes / 1024).toFixed(1)} KB</div></div>
              <div className="rounded-lg bg-slate-100 p-3"><div className="text-xs text-slate-500">Hits</div><div className="text-xl font-bold">{cacheInfo.hits}</div></div>
            </div>
            <p className="text-slate-500">Cached responses are encrypted at rest, isolated to this API key, and never shared with other keys. Cache entries are created only for aliases whose caching is enabled.</p>
            <div className="flex justify-end gap-2">
              <button className="btn-secondary" onClick={() => setCacheInfo(null)}>Close</button>
              <button className="btn-danger" disabled={busy !== null} onClick={() => void purgeCache(cacheInfo.key)}>Delete all cache for this key</button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
