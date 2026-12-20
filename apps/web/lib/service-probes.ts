import {
  getPublicRuntimeStatusNotes,
  type PublicRuntimeStatusSnapshot,
} from '@r3e-network/neo-os-services-shared/public-runtime';
import type { NetworkKey } from './networks';
import { isRecord, readFeedSnapshot } from './feed-snapshot';
import { getServiceProblemDetail } from './service-health';

export const checks = [
  {
    key: 'web',
    name: 'Web Application',
    description: 'Frontend and API gateway',
    path: '/api/health',
  },
  {
    key: 'runtime',
    name: 'Oracle CVM Runtime',
    description: 'Enclave readiness and execution environment',
    path: '/api/runtime/status',
  },
  {
    key: 'chain',
    name: 'On-Chain State',
    description: 'Neo N3 oracle and datafeed contracts',
    path: '/api/onchain/state?limit=1',
  },
  {
    key: 'feeds',
    name: 'Feed Freshness',
    description: 'Price updates within their freshness window',
    path: '/api/feeds/status?view=status',
  },
  {
    key: 'catalog',
    name: 'Feed Catalog',
    description: 'Configured price pairs',
    path: '/api/feeds/catalog?view=status',
  },
  {
    key: 'providers',
    name: 'Provider Registry',
    description: 'Built-in data providers',
    path: '/api/providers?view=status',
  },
] as const;
type Check = (typeof checks)[number];
export type Result = {
  status: 'operational' | 'degraded' | 'down' | 'checking';
  detail?: string;
  notes?: string[];
  feeds?: { fresh: number; stale: number; missing: number };
  latency?: number;
  validUntil?: number;
};

function validText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
function runtimeSnapshot(
  body: Record<string, unknown>
): body is Record<string, unknown> & PublicRuntimeStatusSnapshot {
  const { runtime, catalog } = body;
  return (
    isRecord(runtime) &&
    typeof runtime.status === 'string' &&
    ['operational', 'degraded', 'down'].includes(runtime.status) &&
    isRecord(runtime.health) &&
    isRecord(runtime.info) &&
    isRecord(catalog) &&
    isRecord(catalog.topology) &&
    isRecord(catalog.automation) &&
    validText(catalog.topology.executionPlane) &&
    validText(catalog.topology.riskPlane) &&
    Array.isArray(catalog.automation.triggerKinds) &&
    catalog.automation.triggerKinds.every(validText) &&
    (runtime.info.appId == null || validText(runtime.info.appId))
  );
}

export function classify(
  key: Check['key'],
  network: NetworkKey,
  http: number,
  body: unknown
): Result {
  const failed = http !== 200;
  const problem = getServiceProblemDetail(body);
  const invalid: Result = {
    status: 'degraded',
    detail: problem || (failed ? 'HTTP ' + http : 'Invalid service response'),
  };
  if (!isRecord(body)) return invalid;
  if (key === 'runtime' && runtimeSnapshot(body)) {
    const { health, info, status } = body.runtime;
    const notes = getPublicRuntimeStatusNotes(body);
    if (status === 'down' || status === 'degraded') {
      const reason = [health.detail, info.detail, problem].find(validText);
      return {
        status,
        detail: reason || (failed ? 'HTTP ' + http : 'Runtime is not ready'),
        notes,
      };
    }
    if (
      failed ||
      problem ||
      health.ok !== true ||
      health.state !== 'ok' ||
      health.ready !== true ||
      health.network !== network ||
      health.statusCode !== 200 ||
      (info.ok !== true && info.statusCode !== 401 && info.statusCode !== 403)
    )
      return invalid;
    return { status: 'operational', notes };
  }
  if (failed) return invalid;
  if (key === 'feeds') {
    const snapshot = readFeedSnapshot(body, network);
    if (!snapshot)
      return {
        ...invalid,
        detail: validText(body.chain_error) ? body.chain_error : invalid.detail,
      };
    const { rows, fresh, stale, missing } = snapshot;
    return {
      feeds: { fresh, stale, missing },
      validUntil: snapshot.validUntil,
      status: fresh === rows.length ? 'operational' : 'degraded',
      detail:
        `${fresh} of ${rows.length} fresh` +
        (stale ? ' · ' + stale + ' stale' : '') +
        (missing ? ' · ' + missing + ' missing' : ''),
    };
  }
  if (problem) return invalid;
  const ok: Result = { status: 'operational' };
  switch (key) {
    case 'web':
      return body.status === 'ok' && body.service === 'morpheus-web' ? ok : invalid;
    case 'chain': {
      const chain = body.neo_n3;
      if (
        body.ok !== true ||
        body.network !== network ||
        !isRecord(chain) ||
        !isRecord(chain.oracle) ||
        !validText(chain.oracle.contract) ||
        !isRecord(chain.datafeed) ||
        !validText(chain.datafeed.contract) ||
        !Array.isArray(chain.datafeed.records)
      )
        return invalid;
      return ok;
    }
    case 'catalog':
      return Array.isArray(body.pairs) && body.pairs.length && body.pairs.every(validText)
        ? ok
        : invalid;
    case 'providers':
      return Array.isArray(body.providers) &&
        body.providers.length &&
        body.providers.every((p) => isRecord(p) && validText(p.id))
        ? ok
        : invalid;
    default:
      return invalid;
  }
}

export async function probe(
  check: Check,
  network: NetworkKey,
  signal: AbortSignal,
  catalogCache: 'default' | 'reload' = 'default'
): Promise<Result> {
  const start = performance.now();
  const latency = () => Math.round(performance.now() - start);
  const url = new URL(check.path, window.location.origin);
  if (['chain', 'runtime', 'feeds'].includes(check.key)) url.searchParams.set('network', network);
  try {
    const response = await fetch(url, {
      signal,
      cache: check.key === 'providers' || check.key === 'catalog' ? catalogCache : 'no-store',
    });
    const body = await response.json().catch(() => null);
    signal.throwIfAborted();
    return { ...classify(check.key, network, response.status, body), latency: latency() };
  } catch {
    return {
      status: 'down',
      detail: signal.aborted ? 'Check timed out' : 'Connection failed',
      latency: latency(),
    };
  }
}
