'use client';

import { useCallback, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  Activity,
  ArrowUpRight,
  Blocks,
  BookOpen,
  Boxes,
  Cpu,
  Globe,
  RefreshCw,
} from 'lucide-react';
import { NetworkView } from '@/components/ui/NetworkView';
import type { NetworkKey } from '@/lib/networks';
import { checks, type Result } from '@/lib/service-probes';
import { createStatusChecks, initialStatus, STATUS_INTERVAL } from '@/lib/status-checks';
import { useSnapshotExpired, useVisibleRefreshControls } from '@/lib/use-visible-refresh';
import styles from './status.module.css';

const icons = {
  web: Globe,
  runtime: Cpu,
  chain: Blocks,
  feeds: Activity,
  catalog: BookOpen,
  providers: Boxes,
};
const labels = {
  checking: 'Checking',
  operational: 'Operational',
  degraded: 'Degraded',
  down: 'Down',
};
const messages = {
  checking: 'Checking services…',
  operational: 'All systems operational',
  degraded: 'Some services need attention',
  down: 'Service disruption detected',
};

function StatusMonitor({ network }: { network: NetworkKey }) {
  const [{ results: observations, lastFullCheck, retrying }, setReport] = useState(initialStatus);
  const monitor = useMemo(() => createStatusChecks(network, setReport), [network]);
  const { refresh, retry } = useVisibleRefreshControls(monitor, STATUS_INTERVAL);
  const lastCheck = lastFullCheck == null ? null : new Date(lastFullCheck);
  const expired = useSnapshotExpired(observations.find((item) => item.feeds)?.validUntil);
  const results: Result[] = expired
    ? observations.map((item) =>
        item.feeds
          ? {
              status: 'degraded',
              latency: item.latency,
              detail: 'Snapshot expired. Refresh to verify prices.',
            }
          : item
      )
    : observations;
  const count = (status: Result['status']) =>
    results.filter((result) => result.status === status).length;
  const pending = count('checking');
  const overall = count('down')
    ? 'down'
    : count('degraded')
      ? 'degraded'
      : pending
        ? 'checking'
        : 'operational';
  const healthy = count('operational');
  // Keep the rows in their normal order, even when a background check completes.
  const priority =
    overall === 'down' || overall === 'degraded'
      ? checks[results.findIndex((result) => result.status === overall)]
      : undefined;
  const affected = retrying || (pending ? 0 : results.length - healthy);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const retryButton = useRef<HTMLButtonElement | null>(null);
  // The retry action disappears after recovery. Only move focus if the
  // keyboard user is still on that button, never away from a details link.
  const trackRetry = useCallback((element: HTMLButtonElement | null) => {
    if (!element && document.activeElement === retryButton.current) {
      refreshButton.current?.focus({ preventScroll: true });
    }
    retryButton.current = element;
  }, []);

  return (
    <>
      <div className={styles.summary}>
        <div className={styles.gauge} aria-hidden="true">
          <svg viewBox="0 0 80 80">
            {results.map(({ status }, i) => (
              <circle
                key={checks[i].key}
                cx="40"
                cy="40"
                r="35"
                pathLength={results.length * 100}
                transform={`rotate(${(360 * i) / results.length - 86} 40 40)`}
                strokeDasharray={`86 ${results.length * 100 - 86}`}
                className={styles[status]}
              />
            ))}
          </svg>
          <strong>
            {healthy}
            <small>/{results.length}</small>
          </strong>
        </div>
        <div role="status" aria-live="polite">
          <h2>{retrying && pending ? 'Rechecking affected services…' : messages[overall]}</h2>
          <p>
            {network === 'mainnet' ? 'Mainnet' : 'Testnet'} ·{' '}
            {pending
              ? `${results.length - pending} of ${results.length} checked`
              : `${healthy} of ${results.length} operational`}
            {lastCheck && (
              <span className={styles.timestamp}>
                Last full check{' '}
                <time dateTime={lastCheck.toISOString()}>{lastCheck.toLocaleTimeString()}</time>
              </span>
            )}
          </p>
          {priority && (
            <a className={styles.inspect} href={`#service-${priority.key}`}>
              Check {priority.name} <span aria-hidden="true">↓</span>
            </a>
          )}
        </div>
        <div className={styles.actions}>
          {affected > 0 && affected < results.length && (
            <button
              ref={trackRetry}
              type="button"
              className={styles.retry}
              onClick={pending ? undefined : retry}
              aria-disabled={!!pending}
              aria-label={'Retry affected services (' + affected + ')'}
            >
              {retrying ? 'Retrying' : 'Retry affected'} ({affected})
            </button>
          )}
          <button
            ref={refreshButton}
            type="button"
            className={styles.refresh}
            onClick={pending ? undefined : refresh}
            aria-disabled={!!pending}
            aria-label="Refresh service status"
          >
            <RefreshCw size={16} /> Refresh all
          </button>
        </div>
      </div>

      <section className={styles.panel} aria-label="Service checks">
        <div className={styles.head}>
          <span>Service</span>
          <span>Response time</span>
          <span>Status</span>
        </div>
        {checks.map(({ key, name, description }, i) => {
          const Icon = icons[key];
          const { status, notes, detail, latency, feeds } = results[i];
          return (
            <article
              key={key}
              id={`service-${key}`}
              tabIndex={-1}
              aria-labelledby={`service-name-${key}`}
              className={styles.row}
              data-service={key}
              data-status={status}
            >
              <span className={styles.icon}>
                <Icon size={20} aria-hidden="true" />
              </span>
              <div className={styles.text}>
                <h3 id={`service-name-${key}`}>{name}</h3>
                {feeds || (key === 'feeds' && status === 'checking') ? (
                  <div
                    className={styles.breakdown}
                    aria-label={detail ?? 'Checking feed freshness'}
                    role="group"
                  >
                    {(
                      [
                        ['fresh', 'Fresh', feeds?.fresh, styles.operational],
                        ['stale', 'Stale', feeds?.stale, styles.degraded],
                        ['not_synced', 'Missing', feeds?.missing, styles.down],
                      ] as const
                    ).map(([filter, label, count, color]) => (
                      <Link
                        key={filter}
                        className={feeds ? color : styles.checking}
                        prefetch={false}
                        href={`/docs/feed-status?network=${network}&filter=${filter}`}
                      >
                        <strong>{count ?? '—'}</strong> {label}
                      </Link>
                    ))}
                  </div>
                ) : (
                  <>
                    <p>{description}</p>
                    {detail && <p className={styles[status]}>{detail}</p>}
                  </>
                )}
                {key === 'feeds' && (
                  <Link prefetch={false} href={`/docs/feed-status?network=${network}`}>
                    View price pairs <ArrowUpRight size={13} />
                  </Link>
                )}
                {key === 'runtime' && (
                  <details>
                    <summary>Runtime details</summary>
                    {notes?.map((note) => <p key={note}>{note}</p>) ?? (
                      <p>{status === 'checking' ? 'Checking…' : 'Runtime metadata unavailable'}</p>
                    )}
                  </details>
                )}
              </div>
              <span className={styles.latency}>
                <span className={styles.latencyLabel}>Response time </span>
                {latency !== undefined ? latency + ' ms' : '—'}
              </span>
              <span className={styles.badge + ' ' + styles[status]}>{labels[status]}</span>
            </article>
          );
        })}
      </section>
      <div className={styles.links}>
        <Link prefetch={false} href={`/explorer?network=${network}`}>
          Open workbench <ArrowUpRight size={15} />
        </Link>
        <a
          href="https://github.com/r3e-network/neo-os-services/issues"
          target="_blank"
          rel="noopener noreferrer"
        >
          Report an issue <ArrowUpRight size={15} />
        </a>
      </div>
    </>
  );
}

export default function StatusPage() {
  return (
    <div className={'container ' + styles.page}>
      <header className={styles.header}>
        <h1>System status</h1>
        <span>
          <Activity size={16} /> Auto-refresh every {STATUS_INTERVAL / 1000} seconds
        </span>
      </header>
      <NetworkView view={StatusMonitor} />
    </div>
  );
}
