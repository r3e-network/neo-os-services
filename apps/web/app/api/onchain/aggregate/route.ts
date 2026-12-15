import { feedCacheSeconds } from '@/lib/feed-freshness';
import { z } from 'zod';

import { isKnownNetworkKey } from '@/lib/networks';
import {
  fetchFeedState,
  fetchOracleState,
  fetchOnchainSnapshot,
  pageOnchainState,
  type OnchainFeedRecord,
} from '@/lib/onchain-state';
import { serveRuntimeRequest } from '@/lib/runtime-request';
import { buildRuntimeStatusSnapshotForNetwork } from '@/lib/runtime-status';
import { toCanonicalFeedSymbol } from '@/lib/feed-defaults';
import { DEFAULT_PAIRS } from '@/lib/onchain-data';
import { BUILTIN_PROVIDER_CATALOG } from '@/lib/provider-catalog';
import { getDashboardNetworkConfig } from '@/components/dashboard/networkSelection';
import { feedIndex, feedRecordAge, validQuote } from '@/lib/feed-records';

/**
 * Input validation schema for the dashboard aggregate endpoint.
 *
 * - network: optional mainnet/testnet selector
 * - view=monitor: independently available fee and feed snapshots, without the record list
 * - pairs: optional comma-separated list of feed symbols
 * - limit: optional on-chain record limit (1-200, default 50)
 */
const aggregateQuerySchema = z.object({
  network: z
    .string()
    .transform((value) => value.trim())
    .optional(),
  pairs: z
    .string()
    .transform((value) =>
      value
        .split(',')
        .map((symbol) => symbol.trim())
        .filter(Boolean)
        .map(toCanonicalFeedSymbol)
    )
    .refine((pairs) => pairs.every(Boolean), 'Expected a symbol after the provider prefix')
    .transform((pairs) => [...new Set(pairs)])
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

function buildQuoteMap(records: OnchainFeedRecord[], requestedPairs: string[], monitor = false) {
  const recordByPair = feedIndex(records);
  let cacheSeconds = 15;
  const quotes: Record<string, unknown> = {};
  const nowMs = Date.now();
  // Both the configured list and explicit pairs are canonical and unique.
  for (const key of requestedPairs) {
    const record = recordByPair.get(key);
    if (validQuote(record)) {
      const age = feedRecordAge(record, key, nowMs);
      cacheSeconds = Math.min(cacheSeconds, feedCacheSeconds(age, nowMs));
      quotes[key] = {
        pair: monitor ? undefined : key,
        status: age.stale ? 'stale' : 'ok',
        age_seconds: age.age_seconds,
        stale_after_seconds: age.stale_after_seconds,
        market_closed: age.market_closed,
        source: monitor ? undefined : 'onchain',
        chain: monitor ? undefined : 'neo_n3',
        price: age.stale ? null : Number(record.price_display),
        price_units: monitor ? undefined : record.price_units,
        price_display: record.price_display,
        timestamp: monitor ? undefined : Number(record.timestamp),
        timestamp_iso: record.timestamp_iso,
      };
    } else {
      quotes[key] = {
        pair: monitor ? undefined : key,
        status: 'unavailable',
        source: monitor ? undefined : 'onchain',
        price: null,
      };
    }
  }
  const ttl = Math.min(5, cacheSeconds);
  const extra = cacheSeconds - ttl;
  const cacheControl = !ttl
    ? 'no-store'
    : `public, s-maxage=${ttl}` + (extra ? `, stale-while-revalidate=${extra}` : '');
  return { quotes, cacheControl, generated_at: new Date(nowMs).toISOString() };
}

// Fee and feed records can come from different snapshots. Keep their
// observation times and availability separate; neither needs the other
// five registry reads performed by the full endpoint.
async function monitorResponse(
  network: string | undefined,
  pairs: string[],
  requestId: string,
  signal: AbortSignal
) {
  const [fees, feeds, status] = await Promise.all([
    fetchOracleState(network, signal),
    fetchFeedState(network, signal),
    buildRuntimeStatusSnapshotForNetwork(network, signal),
  ]);
  if (fees.network !== feeds.network) throw new Error('Inconsistent monitor networks');
  const oracle = fees.neo_n3.oracle;
  const datafeed = feeds.neo_n3.datafeed;
  const partial = !oracle || !datafeed;
  const { quotes, cacheControl, generated_at } = buildQuoteMap(
    datafeed?.records ?? [],
    pairs,
    true
  );
  const { runtime, catalog, checkedAt } = status;
  const body = {
    generated_at,
    onchainState: {
      network: feeds.network,
      partial,
      neo_n3: {
        oracle: oracle && { ...oracle, observed_at: fees.generated_at },
        datafeed: datafeed && {
          contract: datafeed.contract,
          domain: datafeed.domain,
          pair_count: datafeed.pair_count,
          observed_at: feeds.generated_at,
        },
        error: !oracle && !datafeed ? 'On-chain state unavailable' : null,
      },
    },
    runtimeStatus: {
      checkedAt,
      runtime,
      catalog: {
        topology: {
          executionPlane: catalog.topology.executionPlane,
          riskPlane: catalog.topology.riskPlane,
        },
        automation: { triggerKinds: catalog.automation.triggerKinds },
      },
    },
    quotes,
  };
  return Response.json(body, {
    headers: {
      'cache-control': partial || runtime.status !== 'operational' ? 'no-store' : cacheControl,
      'x-request-id': requestId,
    },
  });
}

function generateRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Aggregate dashboard data into a single read-only response.
 *
 * Combines on-chain state, runtime status, batched on-chain quotes, the static
 * provider catalog, and the selected network configuration. Short-lived cache
 * headers let Vercel/Next.js collapse concurrent dashboard polls while keeping
 * data fresh enough for monitoring.
 */
export function GET(request: Request) {
  return serveRuntimeRequest(request, () => aggregate(request));
}

async function aggregate(request: Request) {
  const requestId = generateRequestId();
  const url = new URL(request.url);

  const parseResult = aggregateQuerySchema.safeParse({
    network: url.searchParams.get('network') ?? undefined,
    pairs: url.searchParams.get('pairs') ?? undefined,
    limit: url.searchParams.get('limit') ?? undefined,
  });

  if (!parseResult.success) {
    const issues = parseResult.error.issues.map((issue) => ({
      path: issue.path,
      message: issue.message,
    }));
    return Response.json(
      { error: 'Invalid query parameters', issues },
      {
        status: 400,
        headers: {
          'x-request-id': requestId,
          'cache-control': 'no-store',
        },
      }
    );
  }

  const { network, pairs, limit } = parseResult.data;

  if (network && !isKnownNetworkKey(network)) {
    return Response.json(
      { error: `unknown network "${network}"; expected "mainnet" or "testnet"` },
      {
        status: 400,
        headers: {
          'x-request-id': requestId,
          'cache-control': 'no-store',
        },
      }
    );
  }

  const requestedPairs = pairs && pairs.length > 0 ? pairs : DEFAULT_PAIRS;

  try {
    if (url.searchParams.get('view') === 'monitor') {
      return await monitorResponse(network, requestedPairs, requestId, request.signal);
    }
    const [onchainState, runtimeStatus] = await Promise.all([
      fetchOnchainSnapshot(network, request.signal),
      buildRuntimeStatusSnapshotForNetwork(network, request.signal),
    ]);
    const { quotes, cacheControl, generated_at } = buildQuoteMap(
      onchainState.neo_n3.datafeed?.records ?? [],
      requestedPairs
    );

    const body = {
      onchainState: pageOnchainState(onchainState, limit),
      runtimeStatus,
      quotes,
      providers: BUILTIN_PROVIDER_CATALOG,
      networkConfig: getDashboardNetworkConfig(network),
      generated_at,
    };

    return Response.json(body, {
      status: 200,
      headers: {
        'cache-control':
          onchainState.neo_n3.error || runtimeStatus?.runtime?.status !== 'operational'
            ? 'no-store'
            : cacheControl,
        'x-request-id': requestId,
      },
    });
  } catch {
    return Response.json(
      { error: 'Failed to aggregate dashboard data' },
      {
        status: 500,
        headers: {
          'x-request-id': requestId,
          'cache-control': 'no-store',
        },
      }
    );
  }
}
