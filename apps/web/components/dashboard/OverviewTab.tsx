'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { NetworkKey } from '@/lib/networks';
import { cancelled, useVisibleRefresh } from '@/lib/use-visible-refresh';
import type { DstackInfo, LiveQuote, OnchainStateBody } from '@/lib/dashboard-types';
import { ErrorArt } from '@/components/illustrations';
import {
  dashboardFeeds,
  monitorResumeWindow,
  MONITOR_INTERVAL_MS,
  type DashboardFeed,
} from '@/lib/dashboard-feeds';
import styles from './monitor.module.css';
import { Card } from '@/components/ui/Card';
import { SkeletonStats } from '@/components/ui/Skeleton';
import type { PublicRuntimeStatusSnapshot } from '@r3e-network/neo-os-services-shared/public-runtime';

import { OverviewStats } from './OverviewStats';
import { OverviewActivity } from './OverviewActivity';
import { getDashboardNetworkConfig } from './networkSelection';

interface AggregateDashboardBody {
  generated_at: string;
  onchainState: OnchainStateBody & { partial?: boolean };
  runtimeStatus: PublicRuntimeStatusSnapshot;
  quotes: Record<string, LiveQuote>;
}

function getOverviewNetworkConfig(network: NetworkKey, onchainState: OnchainStateBody | null) {
  // Link the selected deployment even during SSR, loading and failed reads.
  const networkConfig = getDashboardNetworkConfig(network);
  return {
    ...networkConfig,
    oracleDomain: onchainState?.neo_n3?.oracle?.domain || networkConfig.oracleDomain,
    datafeedDomain: onchainState?.neo_n3?.datafeed?.domain || networkConfig.datafeedDomain,
    datafeedContract: onchainState?.neo_n3?.datafeed?.contract || networkConfig.datafeedContract,
  };
}

const noFeeds = new Map<string, DashboardFeed>();

function snapshotAt(quotes: Record<string, LiveQuote>, generatedAt: string, now: number) {
  return { quotes, generatedAt, ...dashboardFeeds(quotes, generatedAt, now) };
}

interface OverviewTabProps {
  network: NetworkKey;
  setOutput: (value: string) => void;
}

export function OverviewTab({ network, setOutput }: OverviewTabProps) {
  const [onchainState, setOnchainState] = useState<OnchainStateBody | null>(null);
  const [runtimeStatus, setRuntimeStatus] = useState<PublicRuntimeStatusSnapshot | null>(null);
  const [snapshot, setSnapshot] = useState<ReturnType<typeof snapshotAt> | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const loadState = useCallback(
    async (signal: AbortSignal) => {
      setIsRefreshing(true);
      try {
        const response = await fetch('/api/onchain/aggregate?view=monitor&network=' + network, {
          signal,
        });
        const body = (await response.json().catch(() => ({}))) as
          | AggregateDashboardBody
          | { error: unknown };

        signal.throwIfAborted();

        if (!body || typeof body !== 'object') throw new Error('Invalid dashboard response');
        if (!response.ok || 'error' in body) {
          const errorMessage =
            'error' in body && body.error ? String(body.error) : `HTTP ${response.status}`;
          throw new Error(errorMessage);
        }

        const chain = body.onchainState?.neo_n3;
        const config = getDashboardNetworkConfig(network);
        const oracle = chain?.oracle;
        const feed = chain?.datafeed;
        if (
          body.onchainState?.network !== network ||
          !chain ||
          chain.error ||
          (!oracle && !feed) ||
          ((!oracle || !feed) && body.onchainState.partial !== true) ||
          (oracle &&
            (oracle.contract?.toLowerCase() !== config.oracleContract.toLowerCase() ||
              !oracle.request_fee_display?.trim())) ||
          (feed &&
            (feed.contract?.toLowerCase() !== config.datafeedContract.toLowerCase() ||
              !Number.isSafeInteger(feed.pair_count) ||
              Number(feed.pair_count) < 0 ||
              !body.quotes ||
              typeof body.quotes !== 'object' ||
              Array.isArray(body.quotes))) ||
          !Number.isFinite(Date.parse(body.generated_at))
        ) {
          throw new Error('Unable to verify the selected network and on-chain records');
        }
        const runtime = body.runtimeStatus?.runtime;
        const runtimeBody =
          runtime?.status === 'operational' &&
          (runtime.health?.network !== network ||
            runtime.health?.ok !== true ||
            runtime.health?.ready !== true)
            ? null
            : body.runtimeStatus;
        setError(null);
        setOnchainState(body.onchainState);
        setRuntimeStatus(runtimeBody);
        const now = Date.now();
        const current = feed ? snapshotAt(body.quotes, body.generated_at, now) : null;
        setSnapshot(current);

        const stateBody = body.onchainState;
        const recordCount = feed?.pair_count ?? 'Unavailable';
        const requestFee = stateBody?.neo_n3?.oracle?.request_fee_display || 'Unavailable';
        const networkConfig = getOverviewNetworkConfig(network, stateBody);
        const appId = runtimeBody?.runtime?.info?.appId || 'unavailable';
        const runtimeState = runtimeBody?.runtime?.status || 'unknown';
        const executionPlane = runtimeBody?.catalog?.topology?.executionPlane || 'unknown';
        const riskPlane = runtimeBody?.catalog?.topology?.riskPlane || 'unknown';
        const triggerKinds = Array.isArray(runtimeBody?.catalog?.automation?.triggerKinds)
          ? runtimeBody.catalog.automation.triggerKinds.join(', ')
          : 'unknown';
        setOutput(
          [
            oracle && feed
              ? '>> Loaded Neo N3 on-chain state.'
              : '>> Partial Neo N3 on-chain state.',
            `>> Oracle fee: ${requestFee}`,
            `>> Feed pairs tracked: ${recordCount}`,
            `>> Runtime status: ${runtimeState}`,
            `>> Runtime execution plane: ${executionPlane}`,
            `>> Runtime risk plane: ${riskPlane}`,
            `>> Automation triggers: ${triggerKinds}`,
            `>> Enclave app id: ${appId}`,
            `>> Oracle attestation: ${networkConfig.oracleAttestationExplorerUrl || 'unpublished'}`,
            `>> Datafeed attestation: ${
              networkConfig.datafeedAttestationExplorerUrl || 'unpublished'
            }`,
          ].join('\n')
        );
        if (
          current &&
          oracle &&
          feed &&
          body.onchainState.partial === false &&
          runtimeBody?.runtime?.status === 'operational' &&
          runtimeBody.runtime.health.state === 'ok'
        ) {
          return monitorResumeWindow(
            current,
            {
              generatedAt: body.generated_at,
              oracleAt: oracle.observed_at,
              feedsAt: feed.observed_at,
              runtimeAt: runtimeBody.checkedAt,
            },
            now
          );
        }
      } catch (error) {
        if (cancelled(signal)) return;
        setOnchainState(null);
        setRuntimeStatus(null);
        setSnapshot(null);
        const errorMsg = signal.aborted
          ? 'Request timed out'
          : error instanceof Error
            ? error.message
            : String(error);
        setError(errorMsg);
        setOutput(`!! Failed to load on-chain state: ${errorMsg}`);
      } finally {
        if (!cancelled(signal)) {
          setIsRefreshing(false);
          setIsInitialLoading(false);
        }
      }
    },
    [network, setOutput]
  );

  const refresh = useVisibleRefresh(loadState, MONITOR_INTERVAL_MS, 15000);
  // The quote map is stable while typing, focusing the window or refreshing.
  // Reclassify only at an expiry boundary, including a backgrounded timer.
  useEffect(() => {
    if (!snapshot || !Number.isFinite(snapshot.nextCheck)) return;
    const check = () => {
      const now = Date.now();
      if (now < snapshot.nextCheck) return;
      setSnapshot((latest) =>
        latest === snapshot ? snapshotAt(snapshot.quotes, snapshot.generatedAt, now) : latest
      );
    };
    const timer = setTimeout(check, Math.max(0, snapshot.nextCheck - Date.now()));
    document.addEventListener('visibilitychange', check);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, [snapshot]);

  const oracleState = onchainState?.neo_n3?.oracle || null;
  const dstack: DstackInfo | null = runtimeStatus?.runtime?.info
    ? {
        app_id: runtimeStatus.runtime.info.appId ?? undefined,
        compose_hash: runtimeStatus.runtime.info.composeHash ?? undefined,
        client_kind: runtimeStatus.runtime.info.clientKind ?? undefined,
      }
    : null;
  const feedAvailable = Boolean(onchainState?.neo_n3?.datafeed);
  const partial = !oracleState || !feedAvailable;
  const feeds = snapshot?.feeds ?? noFeeds;
  const freshCount = snapshot?.freshCount ?? 0;
  const configuredSyncedCount = feeds.size;
  const networkConfig = useMemo(
    () => getOverviewNetworkConfig(network, onchainState),
    [network, onchainState]
  );
  return (
    <div className="fade-up" style={{ display: 'flex', flexDirection: 'column', gap: '1.15rem' }}>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-end',
          flexWrap: 'wrap',
          gap: '1rem',
          borderBottom: '1px solid var(--border-dim)',
          paddingBottom: '1rem',
        }}
      >
        <div>
          <h2
            style={{
              fontSize: 'clamp(1.5rem, 6vw, 2rem)',
              lineHeight: 1.2,
              fontWeight: 900,
              letterSpacing: 0,
              marginBottom: '0.5rem',
            }}
          >
            Network Monitor
          </h2>
          <p style={{ color: 'var(--text-secondary)', fontSize: '0.95rem' }}>
            Oracle fee, on-chain prices and runtime status.
          </p>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '.5rem' }}>
          {isInitialLoading ? (
            <div
              className="badge-outline"
              style={{ color: 'var(--text-muted)', borderColor: 'var(--border-dim)' }}
            >
              Loading...
            </div>
          ) : (
            <>
              <div
                className="badge-outline"
                style={{
                  color: error ? '#ab233a' : partial ? '#895000' : '#05684a',
                  borderColor: 'currentColor',
                }}
              >
                Neo N3: {error ? 'Unavailable' : partial ? 'Partial' : 'Live'}
              </div>
              <div className="badge-outline" style={{ color: 'var(--text-muted)' }}>
                Runtime: {runtimeStatus?.runtime?.status || 'unknown'}
              </div>
            </>
          )}
        </div>
      </div>

      {!isInitialLoading && !error && partial && (
        <div
          role="status"
          style={{
            color: '#865100',
            background: '#fff5dc',
            padding: '12px 16px',
            borderRadius: 12,
          }}
        >
          <strong>{oracleState ? 'Feed data unavailable' : 'Oracle fee unavailable'}</strong>
          <span>
            {' '}
            ·{' '}
            {oracleState
              ? 'The Oracle fee is still available.'
              : 'Feed records are still available.'}
          </span>
        </div>
      )}
      {isInitialLoading ? (
        <SkeletonStats />
      ) : error ? (
        <Card variant="error" padding="none">
          <div className={styles.failure} role="alert">
            <span style={{ flexShrink: 0, lineHeight: 0 }}>
              <ErrorArt size={72} title="Failed to load network data" />
            </span>
            <div>
              <strong>Failed to load network data</strong>
              <p>{error}</p>
            </div>
          </div>
        </Card>
      ) : (
        <OverviewStats
          oracleState={oracleState}
          dstack={dstack}
          freshCount={freshCount}
          feedAvailable={feedAvailable}
          feedObservedAt={onchainState?.neo_n3?.datafeed?.observed_at}
          configuredSyncedCount={configuredSyncedCount}
          oracleDomain={networkConfig.oracleDomain}
          datafeedDomain={networkConfig.datafeedDomain}
          oracleAttestationExplorerUrl={networkConfig.oracleAttestationExplorerUrl}
          datafeedAttestationExplorerUrl={networkConfig.datafeedAttestationExplorerUrl}
        />
      )}

      <OverviewActivity
        isInitialLoading={isInitialLoading}
        isRefreshing={isRefreshing}
        feedAvailable={feedAvailable}
        retry={!!error || partial}
        feeds={feeds}
        onRefresh={refresh}
        networkKey={network}
        datafeedContract={networkConfig.datafeedContract}
        datafeedDomain={networkConfig.datafeedDomain}
      />
    </div>
  );
}
