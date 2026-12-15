import {
  parseOracleKeyMeta,
  type OracleKeyMeta,
  type OnchainStateBody,
  type OracleState,
} from '@/lib/dashboard-types';
import type { NetworkKey } from '@/lib/networks';
import { getDashboardNetworkConfig } from './networkSelection';
import {
  ORACLE_KEY_LOADING_STATUS,
  ORACLE_STATE_LOADING_STATUS,
  evaluateOracleKeyStatus,
  evaluateOracleStateStatus,
  feeObservation,
  type RuntimeStatus,
} from './oracleReadiness';

type Result<T> = { value: T | null; status: RuntimeStatus; until?: number };
export type Observation<T> = Result<T> & { network: NetworkKey };
export type Check<T> = {
  loading: RuntimeStatus;
  unavailable: string;
  timeout: string;
  read: (network: NetworkKey, signal: AbortSignal, force: boolean) => Promise<Result<T>>;
};

// One instance per mounted workspace and resource, with independent retries.
// StrictMode can tear down the first subscription before the microtask runs.
export function createWorkspaceRead<T>(check: Check<T>, publish: (value: Observation<T>) => void) {
  let active: { network: NetworkKey; controller: AbortController } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let valid: { network: NetworkKey; until: number } | undefined;

  function stop() {
    clearTimeout(timer);
    active?.controller.abort();
    active = undefined;
  }

  async function start(network: NetworkKey, force = false) {
    if (active?.network === network) return;
    if (active) stop();
    if (!force && valid?.network === network && valid.until > Date.now()) return;
    valid = undefined;
    const controller = new AbortController();
    const request = { network, controller };
    active = request;
    await Promise.resolve();
    if (active !== request) return;
    timer = setTimeout(() => controller.abort(), 10_000);
    publish({ network, value: null, status: check.loading });
    try {
      const result = await check.read(network, controller.signal, force);
      if (active !== request) return;
      controller.signal.throwIfAborted();
      if (result.status.level === 'ready' && result.until) valid = { network, until: result.until };
      publish({ network, ...result });
    } catch (error) {
      if (active === request) {
        publish({
          network,
          value: null,
          status: {
            level: 'blocked',
            label: check.unavailable,
            detail: controller.signal.aborted
              ? check.timeout
              : error instanceof Error
                ? error.message
                : String(error),
          },
        });
      }
    } finally {
      if (active === request) {
        clearTimeout(timer);
        active = undefined;
      }
    }
  }
  return { start, stop };
}

export const feeCheck: Check<OracleState> = {
  loading: ORACLE_STATE_LOADING_STATUS,
  unavailable: 'On-chain state unavailable',
  timeout: 'The Oracle status check timed out.',
  async read(network, signal) {
    const config = getDashboardNetworkConfig(network);
    const response = await fetch(`/api/onchain/state?view=oracle&network=${network}`, {
      signal,
      cache: 'no-store',
    });
    const body: OnchainStateBody & { ok?: boolean; generated_at?: string } = await response.json();
    const status = evaluateOracleStateStatus({
      responseOk: response.ok && body?.ok === true,
      responseStatus: response.status,
      body,
      selectedNetworkName: config.name,
    });
    if (status.level !== 'ready') return { value: null, status };
    const oracle = body.neo_n3?.oracle;
    if (
      body.network !== network ||
      typeof oracle?.contract !== 'string' ||
      oracle.contract.toLowerCase() !== config.oracleContract.toLowerCase() ||
      typeof oracle.request_fee_display !== 'string' ||
      !oracle.request_fee_display.trim()
    ) {
      throw new Error(`Could not verify the Oracle contract and request fee for ${config.name}.`);
    }
    const observed = feeObservation(body.generated_at, response.headers);
    if (!observed)
      throw new Error('Request fee timestamp missing or out of date. Retry status to check again.');
    return {
      value: { ...oracle, observed_at: observed.observedAt },
      status,
      until: observed.until,
    };
  },
};

// Only the explicit public policy emitted by /api/oracle/public-key allows
// reuse. Charge both time spent in transit and Age against its remaining budget.
function keyExpiry(headers: Headers, started: number) {
  const match = /^public,\s*max-age=(\d{1,2})$/i.exec(headers.get('cache-control') || '');
  const age = headers.get('age') || '0';
  const issued = Date.parse(headers.get('date') || '');
  if (!match || !/^\d+$/.test(age) || !Number.isFinite(issued)) return;
  const lifetime = Number(match[1]);
  if (lifetime > 30 || Number(age) >= lifetime) return;
  return Math.min(issued + lifetime * 1000, started + (lifetime - Number(age)) * 1000);
}

export const metadataCheck: Check<OracleKeyMeta> = {
  loading: ORACLE_KEY_LOADING_STATUS,
  unavailable: 'Public key unavailable',
  timeout: 'The public key request timed out. Retry to check again.',
  async read(network, signal, force) {
    const config = getDashboardNetworkConfig(network);
    const started = Date.now();
    const response = await fetch(`/api/oracle/public-key?network=${network}`, {
      signal,
      cache: force ? 'no-store' : 'default',
    });
    const body = await response.json().catch(() => null);
    const source = body?.source;
    const matches =
      source?.network === network &&
      source?.chain === 'neo_n3' &&
      typeof source?.oracle_contract === 'string' &&
      source.oracle_contract.toLowerCase() === config.oracleContract.toLowerCase();
    const meta =
      response.ok && matches && body.available === true && body.degraded === false
        ? parseOracleKeyMeta(body)
        : null;
    if (!meta?.public_key.trim()) {
      const unpublished =
        response.ok && matches && body?.key_source === 'onchain-unset' && body?.available === false;
      return {
        value: null,
        status: {
          level: 'blocked',
          label: unpublished ? 'Public key not published' : 'Public key unavailable',
          detail: unpublished
            ? `Local encryption is unavailable on ${config.name}. You can still prepare a public quote.`
            : `Could not verify the public key for ${config.name}. Retry to enable local encryption.`,
        },
      };
    }
    return {
      value: meta,
      status: evaluateOracleKeyStatus({ responseOk: true, responseStatus: response.status, body }),
      until: keyExpiry(response.headers, started),
    };
  },
};
