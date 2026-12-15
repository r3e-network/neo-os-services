'use client';

import { memo, useState } from 'react';
import type { NetworkKey } from '@/lib/networks';
import { FeedPairActions } from '@/components/ui/FeedPairActions';
import styles from './monitor.module.css';
import type { DashboardFeed } from '@/lib/dashboard-feeds';
import type { FeedDescriptor } from '@/lib/feed-defaults';

interface OverviewNetworkProps {
  selectedPair: string;
  selectedRecord: DashboardFeed | null;
  selectedDescriptor: FeedDescriptor | null;
  network: NetworkKey;
  liveQuoteLoading: boolean;
}

export const OverviewNetwork = memo(function OverviewNetwork({
  network,
  selectedPair,
  selectedRecord,
  selectedDescriptor,
  liveQuoteLoading,
}: OverviewNetworkProps) {
  const [open, setOpen] = useState(false);
  const record = selectedRecord;
  const descriptor = selectedDescriptor;
  const observed = record?.timestamp ? new Date(record.timestamp) : null;
  const state = record?.state ?? 'Unavailable';
  return (
    <section
      className={styles.detail}
      aria-label="Selected feed detail"
      aria-busy={liveQuoteLoading}
    >
      <div className={styles.title}>
        <div>
          <span>
            {descriptor?.category || 'Feed'} · {descriptor?.sourceSymbol || selectedPair}
          </span>
          <h3>{descriptor?.label || selectedPair}</h3>
        </div>
        <div>
          <span className={styles.state} data-state={state}>
            {state}
          </span>
          <strong>{record ? '$' + record.price : 'No verified price'}</strong>
        </div>
      </div>
      <p>{descriptor?.meaning || 'No description available'}</p>
      {(state === 'Stale' || state === 'Expired') && (
        <p className={styles.caution}>Last recorded price · for reference only</p>
      )}
      <dl className={styles.timing}>
        <div>
          <dt>Age at check / limit</dt>
          <dd>
            {typeof record?.age === 'number' && typeof record.limit === 'number'
              ? record.age + 's / ' + record.limit + 's' + (record.closed ? ' · Closed' : '')
              : 'Unavailable'}
          </dd>
        </div>
        <div>
          <dt>Last on-chain update</dt>
          <dd>
            {observed ? (
              <time dateTime={observed.toISOString()}>{observed.toLocaleString()}</time>
            ) : (
              'Unavailable'
            )}
          </dd>
        </div>
      </dl>
      <details onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary>Feed details</summary>
        <dl className={styles.metadata}>
          <div>
            <dt>Pair</dt>
            <dd>{selectedPair}</dd>
          </div>
          <div>
            <dt>Twelve Data symbol</dt>
            <dd>{descriptor?.sourceSymbol || '—'}</dd>
          </div>
          <div>
            <dt>Unit</dt>
            <dd>{descriptor?.unit || '—'}</dd>
          </div>
        </dl>
        {descriptor?.note && <p>{descriptor.note}</p>}
        {open && <FeedPairActions pair={selectedPair} network={network} />}
      </details>
    </section>
  );
});
