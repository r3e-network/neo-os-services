'use client';

import { memo, useRef, useState } from 'react';
import { Database, ExternalLink, RefreshCcw } from 'lucide-react';
import { DEFAULT_FEED_SYMBOLS } from '@/lib/feed-defaults';
import { monitorPairs } from '@/lib/feed-catalog-search';
import { SkeletonGrid } from '@/components/ui/Skeleton';
import type { DashboardFeed } from '@/lib/dashboard-feeds';
import type { NetworkKey } from '@/lib/networks';
import { getContractExplorerUrl } from './networkSelection';
import { OverviewNetwork } from './OverviewNetwork';
import { selectPair, useCatalogPair } from './useCatalogPair';
import styles from './feed-grid.module.css';

interface OverviewActivityProps {
  isInitialLoading: boolean;
  isRefreshing: boolean;
  feedAvailable: boolean;
  retry: boolean;
  feeds: ReadonlyMap<string, DashboardFeed>;
  onRefresh: () => void;
  networkKey: NetworkKey;
  datafeedContract: string;
  datafeedDomain: string;
}

const PairButton = memo(function PairButton({
  pair,
  label,
  record,
  selected,
}: {
  pair: string;
  label: string;
  record?: DashboardFeed;
  selected: boolean;
}) {
  const observed = record?.timestamp ? new Date(record.timestamp) : null;
  return (
    <button
      type="button"
      aria-pressed={selected}
      className={styles.pair}
      onClick={() => selectPair(pair)}
    >
      <span className={styles.line}>
        <strong>{label}</strong>
        <span className={styles.state} data-state={record?.state}>
          {record?.state ?? 'Unavailable'}
        </span>
      </span>
      <span className={styles.symbol}>{pair}</span>
      <span className={styles.line}>
        <span className={styles.price}>{record ? '$' + record.price : '—'}</span>
        {observed && (
          <time dateTime={record?.timestamp ?? undefined} title={observed.toLocaleString()}>
            {observed.toLocaleTimeString()}
          </time>
        )}
      </span>
    </button>
  );
});

export function OverviewActivity({
  isInitialLoading,
  isRefreshing,
  feedAvailable,
  retry,
  feeds,
  onRefresh,
  networkKey,
  datafeedContract,
  datafeedDomain,
}: OverviewActivityProps) {
  const [query, setQuery] = useState('');
  const [attention, setAttention] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const preferred = useCatalogPair();
  const { visible, selected } = monitorPairs(query, attention, feeds, preferred);
  const datafeedExplorerUrl = getContractExplorerUrl(networkKey, datafeedContract);

  return (
    <section className={styles.panel} aria-label="On-chain feed records">
      <div className={styles.header}>
        <h3>
          <Database size={17} aria-hidden="true" /> On-chain feed records
        </h3>
        <button type="button" onClick={onRefresh} disabled={isRefreshing}>
          {isRefreshing ? 'Refreshing…' : retry ? 'Retry' : 'Refresh'}
          <RefreshCcw size={14} className={isRefreshing ? 'spin' : ''} />
        </button>
      </div>
      {isInitialLoading ? (
        <SkeletonGrid count={6} />
      ) : feedAvailable ? (
        <>
          <div className={styles.toolbar}>
            <input
              ref={search}
              type="search"
              aria-label="Search feeds"
              placeholder="Find a pair or asset"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <div role="group" aria-label="Feed status">
              <button type="button" aria-pressed={!attention} onClick={() => setAttention(false)}>
                All feeds
              </button>
              <button type="button" aria-pressed={attention} onClick={() => setAttention(true)}>
                Needs attention
              </button>
            </div>
            <span role="status">
              {visible.length} / {DEFAULT_FEED_SYMBOLS.length}
            </span>
          </div>
          {selected ? (
            <>
              <OverviewNetwork
                key={selected.symbol}
                selectedPair={selected.symbol}
                selectedRecord={feeds.get(selected.symbol) ?? null}
                selectedDescriptor={selected.descriptor}
                liveQuoteLoading={isRefreshing}
                network={networkKey}
              />
              <div
                className={`feed-records-scroll ${styles.grid}`}
                role="group"
                aria-label="Choose a feed"
              >
                {visible.map(({ symbol, descriptor }) => (
                  <PairButton
                    key={symbol}
                    pair={symbol}
                    label={descriptor?.label ?? symbol}
                    record={feeds.get(symbol)}
                    selected={symbol === selected.symbol}
                  />
                ))}
              </div>
            </>
          ) : (
            <div className={styles.empty}>
              <strong>{attention && !query ? 'All feeds are fresh' : 'No matching feeds'}</strong>
              <button
                type="button"
                onClick={() => {
                  setQuery('');
                  setAttention(false);
                  search.current?.focus();
                }}
              >
                Reset feed filters
              </button>
            </div>
          )}
        </>
      ) : null}
      <nav className={styles.explorers} aria-label="Datafeed contract explorers">
        {/^0x[0-9a-f]{40}$/i.test(datafeedContract) && (
          <a
            href={`https://www.neo3scan.com/contract-info/${datafeedContract}?network=${networkKey}`}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Open datafeed on Neo3Scan"
          >
            Neo3Scan <ExternalLink size={14} aria-hidden="true" />
          </a>
        )}
        {datafeedExplorerUrl && (
          <a
            href={datafeedExplorerUrl}
            title={datafeedDomain || undefined}
            target="_blank"
            rel="noopener noreferrer"
          >
            NeoTube <ExternalLink size={14} aria-hidden="true" />
          </a>
        )}
      </nav>
    </section>
  );
}
