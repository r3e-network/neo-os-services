'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

type ProviderDescriptor = {
  id: string;
  description?: string;
};

type ProviderConfigRecord = {
  provider_id: string;
  enabled: boolean;
  config: Record<string, unknown>;
  created_at?: string;
  updated_at?: string;
};

const DEFAULT_PROVIDER_CONFIGS: Record<string, string> = {
  twelvedata: JSON.stringify(
    { symbol: 'TWELVEDATA:NEO-USD', endpoint: 'price', interval: '1min' },
    null,
    2
  ),
  'binance-spot': JSON.stringify({ symbol: 'BINANCE-SPOT:NEO-USD' }, null, 2),
  'coinbase-spot': JSON.stringify({ symbol: 'COINBASE-SPOT:NEO-USD' }, null, 2),
};

const STORAGE_KEY = 'morpheus.providerConfigApiKey';
const ADMIN_KEY_REQUIRED_MESSAGE = JSON.stringify(
  { status: 'Admin API key required to load or manage provider configs.' },
  null,
  2
);
const DEFAULT_PROJECT_SLUG = String(process.env.NEXT_PUBLIC_MORPHEUS_PROJECT_SLUG || '').trim();

async function callJSON(
  path: string,
  options: {
    method?: RequestInit['method'];
    body?: unknown;
    signal?: AbortSignal;
    adminApiKey?: string;
  } = {}
) {
  const headers = new Headers();
  if (options.body !== undefined) headers.set('content-type', 'application/json');
  if (options.adminApiKey) headers.set('x-admin-api-key', options.adminApiKey);

  const response = await fetch(path, {
    method: options.method || 'GET',
    cache: 'no-store',
    signal: options.signal,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || typeof body !== 'object' || Array.isArray(body) || body.error) {
    throw new Error(`Provider request failed (HTTP ${response.status}). Check access and retry.`);
  }
  return body;
}

export async function readProviderConfigs(slug: string, key: string, signal: AbortSignal) {
  if (!slug.trim() || !key.trim()) return;
  signal.throwIfAborted();
  const body = await callJSON(
    `/api/provider-configs?project_slug=${encodeURIComponent(slug.trim())}`,
    {
      adminApiKey: key.trim(),
      signal,
    }
  );
  // A transport can deliver a late response even after cancellation.
  signal.throwIfAborted();
  if (
    body.project_slug !== slug.trim() ||
    !Array.isArray(body.configs) ||
    !body.configs.every(
      (entry: ProviderConfigRecord) =>
        typeof entry?.provider_id === 'string' &&
        typeof entry.enabled === 'boolean' &&
        entry.config &&
        typeof entry.config === 'object' &&
        !Array.isArray(entry.config)
    )
  ) {
    throw new Error('Unexpected provider configuration response. Please refresh.');
  }
  return body.configs as ProviderConfigRecord[];
}

export function ProviderConfigPanel() {
  const [projectSlug, setProjectSlug] = useState(DEFAULT_PROJECT_SLUG);
  const [providerId, setProviderId] = useState('twelvedata');
  const [configJson, setConfigJson] = useState(DEFAULT_PROVIDER_CONFIGS.twelvedata);
  const [configs, setConfigs] = useState<ProviderConfigRecord[] | null>(null);
  const [providers, setProviders] = useState<ProviderDescriptor[]>([]);
  const [adminApiKey, setAdminApiKey] = useState('');
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const exampleConfig = useMemo(
    () =>
      DEFAULT_PROVIDER_CONFIGS[providerId] ||
      JSON.stringify({ symbol: 'TWELVEDATA:NEO-USD' }, null, 2),
    [providerId]
  );

  const pending = useRef<AbortController | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const slug = projectSlug.trim();
  const key = adminApiKey.trim();
  const canRead = Boolean(key && slug);
  const canWrite = canRead && Boolean(providerId.trim()) && !loading;

  const invalidate = useCallback(() => {
    window.clearTimeout(timer.current);
    pending.current?.abort();
    pending.current = null;
  }, []);

  function resetScope() {
    invalidate();
    setConfigs(null);
    setMessage('');
    setLoading(false);
    setConfirmDelete(false);
  }

  function changeKey(value: string) {
    resetScope();
    setAdminApiKey(value);
    try {
      if (value.trim()) window.sessionStorage.setItem(STORAGE_KEY, value.trim());
      else window.sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      // Browsers can disable session storage. In-memory access still works.
    }
  }

  const refresh = useCallback(
    async (write?: () => Promise<unknown>) => {
      if (!projectSlug.trim() || !adminApiKey.trim() || pending.current) return;
      window.clearTimeout(timer.current);
      const controller = new AbortController();
      pending.current = controller;
      setLoading(true);
      setConfirmDelete(false);
      setMessage('');
      setConfigs(null);
      let saved = false;
      try {
        // Writes already sent may persist. Only cancel reads and discard results
        // for an obsolete project or key, including any follow-up refresh.
        if (write) {
          const result = await write();
          if (controller.signal.aborted) return;
          if (!result || typeof result !== 'object' || !('ok' in result) || result.ok !== true) {
            throw new Error('Unexpected update response. Refresh to verify.');
          }
          saved = true;
        }
        const rows = await readProviderConfigs(projectSlug, adminApiKey, controller.signal);
        if (!controller.signal.aborted && rows) {
          setConfigs(rows);
          if (saved) setMessage('Provider configuration updated.');
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          const detail = error instanceof Error ? error.message : 'Connection failed.';
          setMessage((saved ? 'Update succeeded. Refresh failed. ' : '') + detail);
        }
      } finally {
        if (pending.current === controller) {
          pending.current = null;
          setLoading(false);
        }
      }
    },
    [adminApiKey, projectSlug]
  );

  useEffect(() => {
    try {
      setAdminApiKey(window.sessionStorage.getItem(STORAGE_KEY) || '');
    } catch {
      // Storage is optional.
    }
    const controller = new AbortController();
    void callJSON('/api/providers', { signal: controller.signal })
      .then((body) => {
        if (!controller.signal.aborted && Array.isArray(body.providers))
          setProviders(body.providers);
      })
      .catch(() => {
        // Keep the built-in suggestions when discovery is unavailable.
      });
    return () => controller.abort();
  }, []);

  // Initial session restore and edits share one timer. A manual refresh or
  // write consumes that timer so a second GET cannot race the first.
  useEffect(() => {
    if (canRead) timer.current = window.setTimeout(() => void refresh(), 200);
    return invalidate;
  }, [canRead, invalidate, refresh]);

  function statusText() {
    if (!key) return ADMIN_KEY_REQUIRED_MESSAGE;
    if (!slug) return 'Enter a project slug to load provider configs.';
    if (loading) return 'Loading configs...';
    if (!configs) return message || 'Waiting to load configs...';
    return [message, JSON.stringify(configs, null, 2)].filter(Boolean).join('\n');
  }

  return (
    <div className="card">
      <h3 className="card-title">Provider Configs</h3>
      <p className="card-description">
        Persist project-level built-in provider settings in Supabase. Set{' '}
        <code>MORPHEUS_PROVIDER_CONFIG_API_KEY</code>
        or <code>ADMIN_CONSOLE_API_KEY</code> in production to manage configs. The key is kept only
        for the current browser session.
      </p>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
        <div className="grid grid-2">
          <div className="form-group">
            <label className="form-label" htmlFor="provider-config-project-slug">
              Project Slug
            </label>
            <input
              id="provider-config-project-slug"
              className="neo-input"
              value={projectSlug}
              onChange={(event) => {
                resetScope();
                setProjectSlug(event.target.value);
              }}
              placeholder="production-project-slug"
            />
          </div>
          <div className="form-group">
            <label className="form-label" htmlFor="provider-config-admin-key">
              Admin API Key
            </label>
            <input
              id="provider-config-admin-key"
              className="neo-input"
              type="password"
              value={adminApiKey}
              onChange={(event) => changeKey(event.target.value)}
              placeholder="••••••••••••••••"
            />
            <p className="text-muted" style={{ marginTop: '0.5rem', fontSize: '0.8rem' }}>
              Required for loading, saving, or deleting provider configs.
            </p>
          </div>
        </div>

        <div className="grid grid-2">
          <div className="form-group">
            <label className="form-label" htmlFor="provider-config-provider-id">
              Provider ID
            </label>
            <input
              id="provider-config-provider-id"
              className="neo-input"
              value={providerId}
              list="builtin-provider-ids"
              onChange={(event) => {
                setConfirmDelete(false);
                setProviderId(event.target.value);
              }}
              placeholder="e.g. binance-spot"
            />
          </div>
          <div className="form-group" style={{ justifyContent: 'flex-end', display: 'flex' }}>
            <button className="btn btn-outline btn-sm" onClick={() => setConfigJson(exampleConfig)}>
              Reset Example Config
            </button>
          </div>
        </div>

        <datalist id="builtin-provider-ids">
          {(providers.length
            ? providers
            : [{ id: 'twelvedata' }, { id: 'binance-spot' }, { id: 'coinbase-spot' }]
          ).map((provider) => (
            <option key={provider.id} value={provider.id}>
              {provider.description || provider.id}
            </option>
          ))}
        </datalist>

        <div className="form-group">
          <label className="form-label" htmlFor="provider-config-json">
            Configuration JSON
          </label>
          <textarea
            id="provider-config-json"
            className="code-editor"
            value={configJson}
            onChange={(event) => setConfigJson(event.target.value)}
            placeholder={exampleConfig}
            style={{ minHeight: '120px' }}
          />
        </div>

        <div className="grid grid-3" style={{ marginTop: '0.5rem' }}>
          <button
            className="btn btn-primary"
            disabled={!canWrite}
            onClick={async () => {
              let parsedConfig: Record<string, unknown>;
              try {
                const parsed = JSON.parse(configJson);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                  throw new Error('config must be a JSON object');
                }
                parsedConfig = parsed as Record<string, unknown>;
              } catch (error) {
                setMessage(
                  JSON.stringify(
                    { error: error instanceof Error ? error.message : String(error) },
                    null,
                    2
                  )
                );
                return;
              }

              await refresh(() =>
                callJSON('/api/provider-configs', {
                  method: 'POST',
                  adminApiKey: key,
                  body: {
                    project_slug: slug,
                    provider_id: providerId.trim(),
                    enabled: true,
                    config: parsedConfig,
                  },
                })
              );
            }}
          >
            Save Config
          </button>
          <button
            className="btn btn-outline"
            disabled={!canRead || loading}
            onClick={() => void refresh()}
          >
            Refresh
          </button>
          {confirmDelete ? (
            <div style={{ display: 'flex', gap: '0.5rem', gridColumn: 'span 1' }}>
              <button
                className="btn btn-ghost"
                disabled={!canWrite}
                style={{
                  color: 'var(--error)',
                  flex: 1,
                  border: '1px solid rgba(239, 68, 68, 0.3)',
                }}
                onClick={async () => {
                  await refresh(() =>
                    callJSON(
                      `/api/provider-configs?project_slug=${encodeURIComponent(slug)}&provider_id=${encodeURIComponent(providerId.trim())}`,
                      {
                        method: 'DELETE',
                        adminApiKey: key,
                      }
                    )
                  );
                }}
              >
                Confirm Delete
              </button>
              <button
                className="btn btn-ghost"
                style={{ color: 'var(--text-secondary)' }}
                onClick={() => setConfirmDelete(false)}
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              className="btn btn-ghost"
              disabled={!canWrite}
              style={{ color: 'var(--error)' }}
              onClick={() => setConfirmDelete(true)}
            >
              Delete
            </button>
          )}
        </div>

        <div className="terminal-panel" style={{ marginTop: '1rem' }}>
          <div className="terminal-header">
            <div className="terminal-title">System Message</div>
          </div>
          <div className="terminal-body" style={{ maxHeight: '200px' }}>
            <pre className="terminal-pre" aria-live="polite">
              {statusText()}
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
}
