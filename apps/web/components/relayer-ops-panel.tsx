'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

type RelayerRun = {
  id: string;
  network: string;
  status: string;
  started_at?: string | null;
  completed_at?: string | null;
  duration_ms?: number | null;
  metrics?: Record<string, unknown> | null;
  checkpoints?: Record<string, unknown> | null;
  runtime?: Record<string, unknown> | null;
  created_at?: string | null;
};

type RelayerJob = {
  id: string;
  event_key: string;
  chain: string;
  request_id: string;
  request_type: string;
  status: string;
  attempts: number;
  last_error?: string | null;
  updated_at?: string | null;
  next_retry_at?: string | null;
};

const STORAGE_KEY = 'morpheus.relayerAdminApiKey';

async function callJSON(path: string, adminApiKey: string, options: RequestInit = {}) {
  const headers = new Headers({ 'x-admin-api-key': adminApiKey });
  if (options.body !== undefined) headers.set('content-type', 'application/json');
  const response = await fetch(path, { ...options, headers, cache: 'no-store' });
  const body = await response.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body) || (!response.ok && !body.error)) {
    return { error: `Unexpected relayer response (HTTP ${response.status}).` };
  }
  return body;
}

const emptyHints = {
  snapshot: 'Snapshot not loaded.',
  jobs: 'Jobs not loaded.',
  queue: 'Queue not loaded.',
};

export async function readRelayerState(adminApiKey: string, signal: AbortSignal) {
  const key = adminApiKey.trim();
  if (!key) return;
  signal.throwIfAborted();
  const read = (path: string) =>
    callJSON(path, key, { signal }).catch(() => ({ error: 'Connection failed.' }));
  const [metrics, jobs, letters] = await Promise.all([
    read('/api/relayer/metrics?limit=1'),
    read('/api/relayer/jobs?limit=10'),
    read('/api/relayer/dead-letters?limit=10'),
  ]);
  // Some fetch implementations still deliver the response after a disconnect.
  signal.throwIfAborted();
  const hints = {
    snapshot: metrics.error || !('latest' in metrics) ? 'Snapshot unavailable.' : '',
    jobs: jobs.error || !Array.isArray(jobs.jobs) ? 'Jobs unavailable.' : '',
    queue: letters.error || !Array.isArray(letters.dead_letters) ? 'Queue unavailable.' : '',
  };
  const error = metrics.error || jobs.error || letters.error;
  return {
    latestRun: hints.snapshot ? null : metrics.latest,
    recentJobs: hints.jobs ? [] : jobs.jobs,
    deadLetters: hints.queue ? [] : letters.dead_letters,
    hints,
    message: error ? String(error) : '',
  };
}

export function RelayerOpsPanel() {
  const [adminApiKey, setAdminApiKey] = useState('');
  const [latestRun, setLatestRun] = useState<RelayerRun | null>(null);
  const [recentJobs, setRecentJobs] = useState<RelayerJob[]>([]);
  const [deadLetters, setDeadLetters] = useState<RelayerJob[]>([]);
  const [selectedEventKey, setSelectedEventKey] = useState('');
  const [message, setMessage] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const hasAdminKey = adminApiKey.trim().length > 0;
  const hasSelectedEventKey = selectedEventKey.trim().length > 0;

  const pendingRead = useRef<AbortController | null>(null);
  const generation = useRef(0);
  const [hints, setHints] = useState(emptyHints);

  const invalidate = useCallback(() => {
    generation.current++;
    pendingRead.current?.abort();
    pendingRead.current = null;
  }, []);

  function changeKey(key: string) {
    invalidate();
    setAdminApiKey(key);
    setLatestRun(null);
    setRecentJobs([]);
    setDeadLetters([]);
    setSelectedEventKey('');
    setMessage('');
    setHints(emptyHints);
    setIsLoading(false);
    try {
      if (key.trim()) window.sessionStorage.setItem(STORAGE_KEY, key.trim());
      else window.sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      // Storage can be disabled. The panel still works for this tab.
    }
  }

  const refresh = useCallback(async (currentKey: string) => {
    const key = currentKey.trim();
    if (!key) return;
    pendingRead.current?.abort();
    const current = new AbortController();
    pendingRead.current = current;
    setIsLoading(true);
    try {
      const state = await readRelayerState(key, current.signal);
      if (!state || current.signal.aborted) return;
      setLatestRun(state.latestRun);
      setRecentJobs(state.recentJobs);
      setDeadLetters(state.deadLetters);
      setHints(state.hints);
      if (state.message) setMessage(state.message);
    } catch {
      if (!current.signal.aborted) setMessage('Relayer refresh failed.');
    } finally {
      if (pendingRead.current === current) {
        pendingRead.current = null;
        setIsLoading(false);
      }
    }
  }, []);

  async function runAction(path: string, eventKey: string) {
    const normalizedEventKey = eventKey.trim();
    if (!adminApiKey.trim()) {
      setMessage(
        JSON.stringify(
          { error: 'Relayer admin key is required before running an action.' },
          null,
          2
        )
      );
      return;
    }
    if (!normalizedEventKey) {
      setMessage(
        JSON.stringify({ error: 'Select or enter an event key before running an action.' }, null, 2)
      );
      return;
    }
    // Do not cancel a submitted operator action. Its later response must
    // never trigger a refresh with credentials that have since changed.
    const owner = generation.current;
    try {
      const body = await callJSON(path, adminApiKey.trim(), {
        method: 'POST',
        body: JSON.stringify({ event_key: normalizedEventKey }),
      });
      if (owner !== generation.current) return;
      setMessage(JSON.stringify(body, null, 2));
      if (!body.error) {
        setSelectedEventKey(normalizedEventKey);
        await refresh(adminApiKey);
      }
    } catch {
      if (owner === generation.current) setMessage('Action status unknown. Sync before retrying.');
    }
  }

  useEffect(() => {
    let savedKey = '';
    try {
      savedKey = window.sessionStorage.getItem(STORAGE_KEY)?.trim() || '';
    } catch {
      // No saved key is available.
    }
    if (savedKey) {
      setAdminApiKey(savedKey);
      const owner = generation.current;
      queueMicrotask(() => {
        if (generation.current === owner) void refresh(savedKey);
      });
    }
    return invalidate;
  }, [refresh, invalidate]);

  return (
    <div className="card">
      <h3 className="card-title">Relayer Operations</h3>
      <p className="card-description">
        Monitor relayer health, inspect recent execution jobs, and manage dead-letter queues.
      </p>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
        <div className="grid grid-2">
          <div className="form-group">
            <label className="form-label" htmlFor="relayer-admin-key">
              Relayer Admin Key
            </label>
            <input
              id="relayer-admin-key"
              className="neo-input"
              type="password"
              value={adminApiKey}
              onChange={(event) => changeKey(event.target.value)}
              placeholder="••••••••••••••••"
              aria-describedby="relayer-admin-key-help"
            />
            <p
              id="relayer-admin-key-help"
              className="text-xs text-dim"
              style={{ marginTop: '0.5rem' }}
            >
              Required to view jobs, retry or replay. Stored for this tab.
            </p>
          </div>
          <div className="form-group" style={{ justifyContent: 'flex-end', display: 'flex' }}>
            <button
              className="btn btn-primary btn-sm"
              disabled={!hasAdminKey || isLoading}
              onClick={() => {
                setMessage('');
                void refresh(adminApiKey);
              }}
            >
              {isLoading ? 'Refreshing...' : 'Sync Relayer State'}
            </button>
          </div>
        </div>

        <div className="grid grid-3" style={{ alignItems: 'stretch' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <h4 className="text-sm font-bold uppercase text-muted">Latest Snapshot</h4>
            <div className="terminal-panel" style={{ height: '100%', margin: 0 }}>
              <div className="terminal-body" style={{ maxHeight: '300px' }}>
                <pre className="terminal-pre" style={{ fontSize: '0.75rem' }}>
                  {latestRun
                    ? JSON.stringify(latestRun, null, 2)
                    : hints.snapshot || 'No run snapshot yet.'}
                </pre>
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <h4 className="text-sm font-bold uppercase text-muted">Recent Jobs</h4>
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '0.75rem',
                maxHeight: '400px',
                overflowY: 'auto',
              }}
            >
              {recentJobs.length === 0 && (
                <p className="text-xs text-dim">{hints.jobs || 'No recent jobs found.'}</p>
              )}
              {recentJobs.map((job) => (
                <div
                  key={job.id}
                  className="card"
                  style={{ padding: '1rem', background: 'var(--bg-surface)' }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      marginBottom: '0.5rem',
                    }}
                  >
                    <span className="badge badge-success text-xs">{job.status}</span>
                    <span className="text-xs text-muted">{job.chain}</span>
                  </div>
                  <div
                    className="text-xs font-mono"
                    style={{ marginBottom: '0.5rem', wordBreak: 'break-all' }}
                  >
                    {job.event_key}
                  </div>
                  <div style={{ display: 'flex', gap: '0.5rem' }}>
                    <button
                      className="btn btn-outline btn-xs"
                      style={{ padding: '2px 8px', fontSize: '0.7rem' }}
                      disabled={!hasAdminKey || isLoading}
                      onClick={() => runAction('/api/relayer/jobs/retry', job.event_key)}
                    >
                      Retry
                    </button>
                    <button
                      className="btn btn-ghost btn-xs"
                      style={{ padding: '2px 8px', fontSize: '0.7rem' }}
                      onClick={() => {
                        setSelectedEventKey(job.event_key);
                        setMessage(JSON.stringify(job, null, 2));
                      }}
                    >
                      Details
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <h4 className="text-sm font-bold uppercase text-muted">Dead Letters</h4>
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '0.75rem',
                maxHeight: '400px',
                overflowY: 'auto',
              }}
            >
              {deadLetters.length === 0 && (
                <p className="text-xs text-dim">{hints.queue || 'Queue is empty.'}</p>
              )}
              {deadLetters.map((job) => (
                <div
                  key={job.id}
                  className="card"
                  style={{
                    padding: '1rem',
                    background: 'rgba(239, 68, 68, 0.05)',
                    borderColor: 'rgba(239, 68, 68, 0.2)',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      marginBottom: '0.5rem',
                    }}
                  >
                    <span className="badge badge-error text-xs">FAILED</span>
                    <span className="text-xs text-muted">{job.chain}</span>
                  </div>
                  <div
                    className="text-xs font-mono"
                    style={{ marginBottom: '0.5rem', wordBreak: 'break-all' }}
                  >
                    {job.event_key}
                  </div>
                  <div style={{ display: 'flex', gap: '0.5rem' }}>
                    <button
                      className="btn btn-primary btn-xs"
                      style={{ padding: '2px 8px', fontSize: '0.7rem' }}
                      disabled={!hasAdminKey || isLoading}
                      onClick={() => runAction('/api/relayer/jobs/replay', job.event_key)}
                    >
                      Replay
                    </button>
                    <button
                      className="btn btn-ghost btn-xs"
                      style={{ padding: '2px 8px', fontSize: '0.7rem' }}
                      onClick={() => {
                        setSelectedEventKey(job.event_key);
                        setMessage(JSON.stringify(job, null, 2));
                      }}
                    >
                      Details
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="terminal-panel">
          <div className="terminal-header">
            <div className="terminal-title">Relayer Command Output</div>
          </div>
          <div className="terminal-body">
            <pre className="terminal-pre" role="status">
              {message || 'Awaiting action...'}
            </pre>
          </div>
        </div>

        <div className="card" style={{ background: 'var(--bg-surface)', padding: '1.5rem' }}>
          <h4 className="text-sm font-bold uppercase mb-4">Manual Control</h4>
          <div className="grid grid-3" style={{ alignItems: 'flex-end', gap: '1rem' }}>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label className="form-label" htmlFor="relayer-event-key">
                Event Key
              </label>
              <input
                id="relayer-event-key"
                className="neo-input"
                value={selectedEventKey}
                onChange={(event) => setSelectedEventKey(event.target.value)}
                placeholder="0x..."
                aria-describedby="relayer-event-key-help"
              />
              <p
                id="relayer-event-key-help"
                className="text-xs text-dim"
                style={{ marginTop: '0.5rem' }}
              >
                Pick a job above or paste the exact event key.
              </p>
            </div>
            <button
              className="btn btn-outline"
              disabled={!hasAdminKey || !hasSelectedEventKey || isLoading}
              onClick={() => runAction('/api/relayer/jobs/retry', selectedEventKey)}
            >
              Retry Job
            </button>
            <button
              className="btn btn-outline"
              disabled={!hasAdminKey || !hasSelectedEventKey || isLoading}
              onClick={() => runAction('/api/relayer/jobs/replay', selectedEventKey)}
            >
              Replay DL
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
