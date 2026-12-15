'use client';

import type { DstackInfo, OracleState } from '@/lib/dashboard-types';
import { Activity, ExternalLink, Radio, ShieldCheck } from 'lucide-react';
import styles from './monitor.module.css';
import { DEFAULT_PAIRS } from '@/lib/onchain-data';

interface OverviewStatsProps {
  oracleState: OracleState | null;
  dstack: DstackInfo | null;
  configuredSyncedCount: number;
  freshCount: number;
  feedAvailable: boolean;
  feedObservedAt?: string;
  oracleDomain: string;
  datafeedDomain: string;
  oracleAttestationExplorerUrl: string;
  datafeedAttestationExplorerUrl: string;
}

function Observation({ value }: { value?: string }) {
  if (!value || !Number.isFinite(Date.parse(value))) return null;
  const observed = new Date(value);
  return (
    <dd className={styles.observed}>
      Checked{' '}
      <time dateTime={observed.toISOString()} title={observed.toLocaleString()}>
        {observed.toLocaleTimeString()}
      </time>
    </dd>
  );
}

export function OverviewStats({
  oracleState,
  dstack,
  configuredSyncedCount,
  freshCount,
  feedAvailable,
  feedObservedAt,
  oracleDomain,
  datafeedDomain,
  oracleAttestationExplorerUrl,
  datafeedAttestationExplorerUrl,
}: OverviewStatsProps) {
  return (
    <dl className={styles.stats}>
      <div>
        <dt>
          <Radio size={16} aria-hidden="true" /> Oracle fee
        </dt>
        <dd>{oracleState?.request_fee_display || 'Unavailable'}</dd>
        <Observation value={oracleState?.observed_at} />
        <dd>{oracleState?.domain || oracleDomain || 'NNS not configured'}</dd>
      </div>
      <div>
        <dt>
          <Activity size={16} aria-hidden="true" /> Fresh feeds
        </dt>
        <dd>{feedAvailable ? `${freshCount} / ${DEFAULT_PAIRS.length}` : 'Unavailable'}</dd>
        <Observation value={feedObservedAt} />
        <dd>
          {feedAvailable && <span>{configuredSyncedCount} synced · </span>}
          {datafeedDomain || 'NNS not configured'}
        </dd>
      </div>
      <div>
        <dt>
          <ShieldCheck size={16} aria-hidden="true" /> TEE identity
        </dt>
        <dd>{dstack?.app_id ? 'Configured' : 'Unavailable'}</dd>
        <dd>
          {dstack?.client_kind || 'dstack'}
          {dstack?.compose_hash && ` · ${String(dstack.compose_hash).slice(0, 12)}…`}
          {oracleAttestationExplorerUrl && (
            <a href={oracleAttestationExplorerUrl} target="_blank" rel="noreferrer">
              Oracle CVM <ExternalLink size={12} aria-hidden="true" />
            </a>
          )}
          {datafeedAttestationExplorerUrl && (
            <a href={datafeedAttestationExplorerUrl} target="_blank" rel="noreferrer">
              Datafeed CVM <ExternalLink size={12} aria-hidden="true" />
            </a>
          )}
        </dd>
      </div>
    </dl>
  );
}
