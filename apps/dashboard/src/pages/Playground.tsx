import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, formatDuration } from '../api';
import { PageHeader } from '../components/Layout';
import { ErrorBanner, Spinner } from '../components/ui';

interface PlaygroundResult {
  requestId: string;
  response: {
    choices?: Array<{ message?: { content?: string | null; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> }; finish_reason?: string }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  };
}

export function PlaygroundPage() {
  const [aliases, setAliases] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [model, setModel] = useState('');
  const [system, setSystem] = useState('');
  const [prompt, setPrompt] = useState('');
  const [maxTokens, setMaxTokens] = useState('512');
  const [temperature, setTemperature] = useState('0.7');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<PlaygroundResult | null>(null);
  const [elapsed, setElapsed] = useState<number | null>(null);

  useEffect(() => {
    api<{ aliases: string[] }>('/api/catalog')
      .then((res) => {
        setAliases(res.aliases);
        setModel((current) => current || res.aliases[0] || '');
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load models.'))
      .finally(() => setLoading(false));
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setRunning(true);
    setError(null);
    setResult(null);
    const started = performance.now();
    try {
      const res = await api<PlaygroundResult>('/api/playground', {
        method: 'POST',
        body: {
          model,
          prompt,
          system: system || undefined,
          maxTokens: maxTokens.trim() === '' ? undefined : Number(maxTokens),
          temperature: temperature.trim() === '' ? undefined : Number(temperature),
        },
      });
      setResult(res);
      setElapsed(performance.now() - started);
    } catch (err) {
      setError(err instanceof ApiError ? `${err.message}${err.code ? ` (${err.code})` : ''}` : err instanceof Error ? err.message : 'Playground request failed.');
    } finally {
      setRunning(false);
    }
  }

  const choice = result?.response.choices?.[0];
  const text = choice?.message?.content ?? '';
  const toolCalls = choice?.message?.tool_calls ?? [];

  return (
    <div>
      <PageHeader
        title="Playground"
        description="Send a chat request through the real router. Playground calls are logged against your user (without an API key quota) and never expose upstream credentials."
      />
      <ErrorBanner error={error} />
      {loading ? (
        <Spinner />
      ) : (
        <div className="grid gap-6 xl:grid-cols-2">
          <form onSubmit={submit} className="card p-5">
            <div className="space-y-4">
              <div>
                <label className="label" htmlFor="pg-model">Model alias</label>
                {aliases.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-slate-300 p-3 text-sm text-slate-500">No enabled aliases yet. Create one on Models &amp; Aliases.</div>
                ) : (
                  <select id="pg-model" className="input" value={model} onChange={(e) => setModel(e.target.value)} required>
                    {aliases.map((alias) => (
                      <option key={alias} value={alias}>{alias}</option>
                    ))}
                  </select>
                )}
              </div>
              <div>
                <label className="label" htmlFor="pg-system">System instruction (optional)</label>
                <textarea id="pg-system" className="input min-h-[70px]" placeholder="You are a helpful assistant…" value={system} onChange={(e) => setSystem(e.target.value)} />
              </div>
              <div>
                <label className="label" htmlFor="pg-prompt">Prompt</label>
                <textarea id="pg-prompt" className="input min-h-[160px]" required placeholder="Ask something…" value={prompt} onChange={(e) => setPrompt(e.target.value)} />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="label" htmlFor="pg-max">Max output tokens</label>
                  <input id="pg-max" className="input" type="number" min={1} value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} />
                </div>
                <div>
                  <label className="label" htmlFor="pg-temp">Temperature</label>
                  <input id="pg-temp" className="input" type="number" min={0} max={2} step={0.1} value={temperature} onChange={(e) => setTemperature(e.target.value)} />
                </div>
              </div>
              <button className="btn-primary w-full" type="submit" disabled={running || !model || !prompt.trim()}>
                {running ? 'Waiting for upstream…' : '▶ Send request'}
              </button>
            </div>
          </form>

          <div className="card flex min-h-[420px] flex-col p-5">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-base font-semibold text-slate-900">Response</h2>
              {result && (
                <span className="text-xs text-slate-500">
                  {formatDuration(elapsed)} · {result.response.usage ? `${result.response.usage.total_tokens ?? 0} tokens` : 'no usage'}
                </span>
              )}
            </div>
            {!result ? (
              <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-slate-300 p-8 text-center text-sm text-slate-500">
                Output will appear here.
              </div>
            ) : (
              <div className="space-y-4">
                {text ? (
                  <pre className="whitespace-pre-wrap break-words rounded-lg bg-slate-950 p-4 font-mono text-sm leading-relaxed text-slate-100">{text}</pre>
                ) : (
                  <div className="rounded-lg bg-slate-100 p-4 text-sm text-slate-600">The model returned no text content.</div>
                )}
                {toolCalls.length > 0 && (
                  <div>
                    <div className="label">Tool calls</div>
                    <div className="space-y-2">
                      {toolCalls.map((call) => (
                        <pre key={call.id} className="overflow-x-auto rounded-lg bg-indigo-950 p-3 font-mono text-xs text-indigo-100">{call.function.name}({call.function.arguments})</pre>
                      ))}
                    </div>
                  </div>
                )}
                <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-slate-500">
                  <span>Finish reason: <span className="font-medium text-slate-700">{choice?.finish_reason ?? '—'}</span></span>
                  <span>Prompt tokens: <span className="font-medium text-slate-700">{result.response.usage?.prompt_tokens ?? '—'}</span></span>
                  <span>Completion tokens: <span className="font-medium text-slate-700">{result.response.usage?.completion_tokens ?? '—'}</span></span>
                  <span>Request: <code>{result.requestId}</code></span>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
