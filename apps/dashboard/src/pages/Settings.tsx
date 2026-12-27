import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError } from '../api';
import { PageHeader } from '../components/Layout';
import { ErrorBanner, Notice, Spinner } from '../components/ui';

interface AppSettings {
  cacheEnabled: boolean;
  cacheTtlSeconds: number;
  defaultMaxOutputTokens: number;
  maxAttempts: number;
  maxAttemptsPerTarget: number;
  retryBaseMs: number;
  retryMaxMs: number;
  breakerFailureThreshold: number;
  breakerCooldownMs: number;
  keyDefaultCooldownMs: number;
  maxRetryAfterWaitMs: number;
}

const FIELDS: Array<{ key: keyof AppSettings; label: string; help: string; step?: number }> = [
  { key: 'cacheTtlSeconds', label: 'Cache TTL (seconds)', help: 'Default TTL for exact-match cache entries. Overridable per alias.' },
  { key: 'defaultMaxOutputTokens', label: 'Default max output tokens', help: 'Used when a client omits max_tokens; lowered further if a quota requires it.' },
  { key: 'maxAttempts', label: 'Max upstream attempts per request', help: 'Total attempts across all targets.' },
  { key: 'maxAttemptsPerTarget', label: 'Max attempts per target', help: 'Attempts allowed against one alias target before falling back.' },
  { key: 'retryBaseMs', label: 'Retry base delay (ms)', help: 'Exponential backoff starts here: base × 2^(attempt-1), capped by max delay.' },
  { key: 'retryMaxMs', label: 'Retry max delay (ms)', help: 'Upper bound for exponential backoff.' },
  { key: 'breakerFailureThreshold', label: 'Circuit breaker failure threshold', help: 'Consecutive provider failures before the breaker opens.' },
  { key: 'breakerCooldownMs', label: 'Circuit breaker cooldown (ms)', help: 'How long an open breaker skips the provider before a half-open probe.' },
  { key: 'keyDefaultCooldownMs', label: 'Default key cooldown (ms)', help: 'Used for a 429 response without Retry-After.' },
  { key: 'maxRetryAfterWaitMs', label: 'Max Retry-After wait (ms)', help: 'If Retry-After exceeds this, the router falls back instead of waiting.' },
];

export function SettingsPage() {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api<{ settings: AppSettings }>('/api/settings')
      .then((res) => setSettings(res.settings))
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load settings.'))
      .finally(() => setLoading(false));
  }, []);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!settings) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api<{ settings: AppSettings }>('/api/settings', { method: 'PATCH', body: settings });
      setSettings(res.settings);
      setNotice('Settings saved. New requests use them immediately.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to save settings.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div>
      <PageHeader title="Settings" description="Router-wide defaults. Per-alias cache overrides and per-key limits are configured on their own pages." />
      <ErrorBanner error={error} />
      {notice && <Notice>{notice}</Notice>}
      {loading || !settings ? (
        <Spinner />
      ) : (
        <form onSubmit={save} className="card max-w-3xl p-6">
          <div className="mb-6 rounded-xl border border-slate-200 bg-slate-50 p-4">
            <label className="flex cursor-pointer items-start gap-3">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                checked={settings.cacheEnabled}
                onChange={(e) => setSettings({ ...settings, cacheEnabled: e.target.checked })}
              />
              <span>
                <span className="block text-sm font-semibold text-slate-900">Exact-match response cache (global default)</span>
                <span className="mt-0.5 block text-sm text-slate-500">
                  Off by default. When on, successful responses are cached per API key, encrypted at rest, and served without consuming token/cost quota. Existing cache entries are not deleted when this is turned off; purge them from the API Keys page.
                </span>
              </span>
            </label>
          </div>

          <div className="grid gap-5 sm:grid-cols-2">
            {FIELDS.map((field) => (
              <div key={field.key}>
                <label className="label" htmlFor={`setting-${field.key}`}>{field.label}</label>
                <input
                  id={`setting-${field.key}`}
                  className="input"
                  type="number"
                  min={0}
                  step={field.step ?? 1}
                  value={String(settings[field.key])}
                  onChange={(e) => setSettings({ ...settings, [field.key]: Number(e.target.value) })}
                />
                <p className="mt-1 text-xs text-slate-500">{field.help}</p>
              </div>
            ))}
          </div>
          <div className="mt-8 flex justify-end">
            <button className="btn-primary" type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save settings'}</button>
          </div>
        </form>
      )}
    </div>
  );
}
