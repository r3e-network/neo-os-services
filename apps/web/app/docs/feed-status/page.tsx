'use client';

import { RefreshCw, Search, X } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { memo, Suspense, useCallback, useMemo, useRef, useState } from 'react';
import { FeedPairActions } from '@/components/ui/FeedPairActions';
import {
  buildFeedSearchIndex,
  filterFeedList,
  readFeedDetails,
  type PairRow,
  type FeedDetails,
} from '@/lib/feed-list';
import type { FeedSnapshot } from '@/lib/feed-snapshot';
import { getSelectedNetworkKey, type NetworkKey } from '@/lib/networks';
import { cancelled, useSnapshotExpired, useVisibleRefresh } from '@/lib/use-visible-refresh';
import styles from './feeds.module.css';

function duration(seconds: number | null) {
  if (seconds === null) return '—';
  if (seconds < 90) return seconds + 's';
  if (seconds < 5400)
    return Math.floor(seconds / 60) + 'm' + (seconds % 60 ? ' ' + (seconds % 60) + 's' : '');
  if (seconds < 172800) return Math.round(seconds / 3600) + 'h';
  return (seconds / 86400).toFixed(1) + 'd';
}

const labels = { all: 'All pairs', fresh: 'Fresh', stale: 'Stale', not_synced: 'Not synced' };
type Filter = keyof typeof labels;

function PairDetails({ row, network }: { row: PairRow; network: NetworkKey }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary aria-label={`Pair details for ${row.pair}`}>Pair details</summary>
      {open && (
        <div className={styles.detailBody}>
          {row.meaning && <div>{row.meaning}</div>}
          {row.sourceSymbol && (
            <div>
              TwelveData symbol <code>{row.sourceSymbol}</code>
            </div>
          )}
          <div>
            Independent quote difference{' '}
            {row.delta === null ? 'unavailable' : row.delta.toFixed(2) + '%'}
          </div>
          {row.age !== null && (
            <div>
              Age {row.age} seconds · Limit {row.budget ?? 'unknown'} seconds
            </div>
          )}
          <FeedPairActions pair={row.pair} network={network} />
        </div>
      )}
    </details>
  );
}

const FeedRow = memo(function FeedRow({
  row,
  network,
  historical,
}: {
  row: PairRow;
  network: NetworkKey;
  historical: boolean;
}) {
  return (
    <article className={styles.row} data-status={row.status} data-historical={historical}>
      <div className={styles.asset}>
        <strong>{row.label || row.pair}</strong>
        {row.label && <small>{row.pair}</small>}
      </div>
      <div className={styles.price}>
        <strong>
          {row.price
            ? (row.pair.endsWith('-USD') ? '$' : '') + row.price.replace(/\B(?=(\d{3})+\.)/g, ',')
            : '—'}
        </strong>
        <small>{row.unit || 'On-chain price'}</small>
      </div>
      <div className={styles.age}>
        <strong>
          {duration(row.age)} / {duration(row.budget)}
        </strong>
        {row.age !== null && row.budget !== null && row.budget > 0 && (
          <span aria-hidden="true" className={styles.meter}>
            <span style={{ width: Math.min(100, (100 * row.age) / row.budget) + '%' }} />
          </span>
        )}
        <small title="Age at last check / freshness limit">
          Age / limit{row.closed ? ' · Closed' : ''}
        </small>
      </div>
      <span className={styles.badge} data-expired={historical}>
        {historical && row.status === 'fresh' ? 'Was fresh' : labels[row.status]}
      </span>
      <PairDetails row={row} network={network} />
    </article>
  );
});

// Keep only the text filter when changing network. Each network's snapshot,
// timers, requests, and per-pair actions belong to its own keyed view.
function FeedSelection() {
  const params = useSearchParams();
  const network = getSelectedNetworkKey(params.get('network'));
  const [query, setQuery] = useState('');
  const selected = params.get('pair')?.trim() || '';
  function search(value: string, reset = false) {
    setQuery(value);
    if (!selected && !reset) return;
    const url = new URL(window.location.href);
    url.searchParams.delete('pair');
    if (reset) url.searchParams.delete('filter');
    window.history.replaceState(null, '', url);
  }
  return (
    <Feeds
      key={network}
      network={network}
      query={selected || query}
      exact={Boolean(selected)}
      search={search}
    />
  );
}

function Feeds({
  network,
  query,
  exact,
  search,
}: {
  network: NetworkKey;
  query: string;
  exact: boolean;
  search: (value: string, reset?: boolean) => void;
}) {
  const previous = useRef<FeedDetails | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const [data, setData] = useState<FeedSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const params = useSearchParams();
  const preset = params.get('filter');
  const filter: Filter =
    preset === 'fresh' || preset === 'stale' || preset === 'not_synced' ? preset : 'all';
  function setFilter(next: Filter) {
    if (next === filter) return;
    const url = new URL(window.location.href);
    if (next === 'all') url.searchParams.delete('filter');
    else url.searchParams.set('filter', next);
    window.history.replaceState(null, '', url);
  }

  const load = useCallback(
    async (signal: AbortSignal) => {
      setLoading(true);
      try {
        const result = await readFeedDetails(network, signal, previous.current);
        signal.throwIfAborted();
        previous.current = result;
        const { snapshot } = result;
        setData(snapshot);
        setError('');
        if (snapshot.fresh === snapshot.rows.length) return { validUntil: snapshot.validUntil };
      } catch (cause) {
        if (cancelled(signal)) return;
        // FeedSelection remounts this view whenever the selected network changes.
        setError(
          signal.aborted
            ? 'Feed request timed out.'
            : cause instanceof Error
              ? cause.message
              : 'Unable to load feeds.'
        );
      } finally {
        if (!cancelled(signal)) setLoading(false);
      }
    },
    [network]
  );
  const refresh = useVisibleRefresh(load, 30000);
  const expired = useSnapshotExpired(data?.validUntil);
  const historical = expired || Boolean(error);
  const index = useMemo(() => buildFeedSearchIndex(data?.rows ?? []), [data]);
  const { counts, groups } = useMemo(
    () => filterFeedList(index, query, exact, filter),
    [index, query, exact, filter]
  );
  function clear(reset = false) {
    search('', reset);
    input.current?.focus();
  }

  return (
    <div className={styles.page}>
      <div className={styles.toolbar}>
        <span role="status">
          {network === 'mainnet' ? 'Mainnet' : 'Testnet'} ·{' '}
          {loading
            ? 'Checking feeds…'
            : data
              ? (historical ? 'Last verified ' : 'Snapshot ') +
                new Date(data.generatedAt).toLocaleString()
              : 'No verified snapshot'}
        </span>
        <button type="button" onClick={refresh} disabled={loading}>
          <RefreshCw size={15} />
          {error ? 'Retry' : 'Refresh'}
        </button>
      </div>
      {error && (
        <p className={styles.expired} role="alert">
          {error}
          {data &&
            ' Prices and filters reflect the last verified snapshot. Retry to check current prices.'}
        </p>
      )}
      {expired && !error && (
        <p role="status" className={styles.expired}>
          Snapshot expired. Filters and prices reflect the last check. Refresh to verify freshness.
        </p>
      )}
      {data && (
        <>
          <div className={styles.search}>
            <Search size={17} aria-hidden />
            <input
              ref={input}
              type="search"
              value={query}
              onChange={(e) => search(e.target.value)}
              aria-label="Search price pairs"
              placeholder="Pair, symbol or category"
            />
            {query && (
              <button
                type="button"
                aria-label="Clear search"
                title="Clear search"
                onClick={() => clear()}
              >
                <X size={17} aria-hidden />
              </button>
            )}
          </div>
          <div className={styles.filters} role="group" aria-label="Filter by freshness">
            {(['all', 'fresh', 'stale', 'not_synced'] as const).map((key) => (
              <button
                key={key}
                data-filter={key}
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
              >
                <span>
                  {historical && key === 'fresh'
                    ? 'Was fresh'
                    : key === 'all' && query
                      ? 'Matches'
                      : labels[key]}
                </span>
                <strong>{counts[key]}</strong>
              </button>
            ))}
          </div>
          {groups.size > 0 && (
            <div role="status" className={styles.summary}>
              Showing {counts[filter]} of {data.rows.length} pairs
            </div>
          )}
          {!groups.size && (
            <div className={styles.empty} role="status">
              <strong>No matching pairs.</strong>
              <span>
                {counts.all
                  ? 'Choose another freshness status or clear all filters.'
                  : 'Try a pair, symbol or category.'}
              </span>
              <button type="button" onClick={() => clear(true)}>
                Clear filters
              </button>
            </div>
          )}
          {Array.from(groups, ([category, rows]) => (
            <section key={category}>
              <h2>
                {category} <small>{rows.length}</small>
              </h2>
              <div className={styles.list}>
                {rows.map((row) => (
                  <FeedRow key={row.pair} row={row} network={network} historical={historical} />
                ))}
              </div>
            </section>
          ))}
        </>
      )}
    </div>
  );
}

export default function FeedStatusPage() {
  return (
    <>
      <h1>Feed status</h1>
      <p>
        Check each on-chain price against its update limit. Stale prices are for reference. Feeds
        refresh every 30 seconds.
      </p>
      <Suspense fallback={<p role="status">Loading network…</p>}>
        <FeedSelection />
      </Suspense>
    </>
  );
}
