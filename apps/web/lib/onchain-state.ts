import { networkSnapshot } from './network-snapshot';
import { KNOWN_FEED_PROVIDER_PREFIXES } from './feed-defaults';
import { getSelectedNetwork, getSelectedNetworkKey, type NetworkKey } from './networks';
import { trimString } from './strings';

export type OnchainFeedRecord = {
  pair: string;
  round_id: string;
  price_units: string;
  price_display: string;
  price_scale: string;
  price_scale_decimals: number;
  timestamp: string;
  timestamp_iso: string | null;
  attestation_hash: string;
  source_set_id: string;
};

type OnchainOracleStatus = {
  contract: string;
  domain: string | null;
  request_fee_raw: string;
  request_fee_display: string;
  updater: string | null;
  verifier: string | null;
  encryption_algorithm: string | null;
  encryption_key_version: string;
  accrued_fees_raw: string;
};

type OnchainDatafeedStatus = {
  contract: string;
  domain: string | null;
  pair_count: number;
  records: OnchainFeedRecord[];
};

type ChainState = {
  oracle: OnchainOracleStatus | null;
  datafeed: OnchainDatafeedStatus | null;
  error: string | null;
};

const NEON3_GAS_DECIMALS = 8;
const PRICE_SCALE = 1_000_000;
const PRICE_DECIMALS = 6;

// The seven RPC calls always return the same data regardless of the page
// size. Store just one sorted snapshot per network and slice at the boundary.
const ONCHAIN_STATE_CACHE_TTL_MS = 12_000;

type OnchainStateBody = {
  network: string;
  generated_at: string;
  neo_n3: ChainState;
};

const onchainStateCache = networkSnapshot(
  ONCHAIN_STATE_CACHE_TTL_MS,
  buildOnchainState,
  (body) => Boolean(body.neo_n3.error),
  (body) =>
    body.neo_n3.error
      ? Infinity
      : Math.min(
          projectionDeadline(body, 'requestFee'),
          projectionDeadline(body, 'getAllFeedRecords')
        )
);

function isPrintableAscii(value: string) {
  return /^[\x09\x0a\x0d\x20-\x7e]*$/.test(value);
}

const reversedFeedPrefixes = KNOWN_FEED_PROVIDER_PREFIXES.map((prefix) =>
  [...prefix].reverse().join('')
);

function decodeNeoByteString(bytes: Buffer) {
  const text = bytes.toString('utf8');
  // Reversal cannot turn non-ASCII bytes into ASCII. Only legacy keys
  // ending in a reversed provider prefix need the second buffer.
  if (!isPrintableAscii(text)) return `0x${bytes.toString('hex')}`;
  if (reversedFeedPrefixes.some((prefix) => text.endsWith(prefix))) {
    return Buffer.from(bytes).reverse().toString('utf8');
  }
  return text;
}

function formatFixedPoint(rawValue: string | bigint, decimals: number) {
  const raw = String(rawValue ?? '0');
  const negative = raw.startsWith('-');
  const digits = raw.replace(/^[+-]/, '') || '0';
  const padded = digits.padStart(decimals + 1, '0');
  const whole = padded.slice(0, -decimals) || '0';
  const fraction = padded.slice(-decimals);
  return `${negative ? '-' : ''}${whole}.${fraction}`;
}

function toIsoTimestamp(value: string | number | bigint) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return new Date(numeric * 1000).toJSON();
}

function normalizeHashText(value: unknown) {
  const raw = trimString(value);
  if (!raw) return '';
  return raw.startsWith('0x') ? raw : `0x${raw}`;
}

type FeedField = { type?: unknown; value?: unknown };

// Check the N3 type before the generic decoder erases it. Never let a
// one-element Array, a float or notation such as "1e2" become a price.
function feedInteger(field?: FeedField) {
  const type = trimString(field?.type).toLowerCase();
  if (type !== 'integer' && type !== 'string') return '';
  const value = field?.value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  return typeof value === 'string' && /^\d+$/.test(value) ? value : '';
}

// Neo RPC encodes byte strings as base64. Buffer.from silently discards
// junk, so check the round trip while permitting omitted padding.
function stackBytes(value: string) {
  const bytes = Buffer.from(value, 'base64');
  const encoded = bytes.toString('base64');
  return encoded === value || encoded.replace(/=+$/, '') === value ? bytes : null;
}

// The feed ABI declares an opaque ByteString. Even if the bytes happen to
// be printable or 20 bytes long, this field is neither text nor a Hash160.
function feedAttestation(field?: FeedField) {
  const type = trimString(field?.type).toLowerCase();
  if (type === 'any' && field?.value == null) return '';
  if (typeof field?.value !== 'string') return null;
  if (type === 'string' || type === 'hash256') return field.value;
  if (type !== 'bytestring' && type !== 'bytearray') return null;
  const bytes = stackBytes(field.value);
  if (!bytes || bytes.length > 32) return null;
  return bytes.length ? `0x${bytes.toString('hex')}` : '';
}

function decodeFeedRecord(entry: FeedField | null) {
  const type = trimString(entry?.type).toLowerCase();
  const fields = entry?.value;
  if ((type !== 'array' && type !== 'struct') || !Array.isArray(fields)) return null;
  const key = fields[0];
  const keyType = trimString(key?.type).toLowerCase();
  if (typeof key?.value !== 'string') return null;
  let pair: string;
  if (keyType === 'string') pair = key.value.trim();
  else if (keyType === 'bytestring' || keyType === 'bytearray') {
    const bytes = stackBytes(key.value);
    if (!bytes) return null;
    pair = decodeNeoByteString(bytes).trim();
  } else return null;
  if (!pair) return null;

  // Keep a named but unusable observation in the index. Dropping it would
  // silently resurrect an older alias. Other pairs remain independently usable.
  const round = feedInteger(fields[1]);
  const price = feedInteger(fields[2]);
  const timestamp = feedInteger(fields[3]);
  const attestation = feedAttestation(fields[4]);
  const source = feedInteger(fields[5]);
  const usable = fields.length === 6 && round && timestamp && source && attestation !== null;
  return [pair, round, usable ? price : '', timestamp, attestation ?? '', source];
}

function normalizeFeedRecord(entry: unknown[]): OnchainFeedRecord {
  const [pair, roundId, priceUnits, timestamp, attestationHash, sourceSetId] = entry;
  const units = trimString(priceUnits);
  const time = trimString(timestamp);
  return {
    pair: trimString(pair),
    round_id: trimString(roundId),
    price_units: units,
    price_display: units ? formatFixedPoint(units, PRICE_DECIMALS) : '',
    price_scale: String(PRICE_SCALE),
    price_scale_decimals: PRICE_DECIMALS,
    timestamp: time,
    timestamp_iso: toIsoTimestamp(time),
    attestation_hash: normalizeHashText(attestationHash),
    source_set_id: trimString(sourceSetId),
  };
}

export function parseNeoStackItem(item: any): unknown {
  if (!item || typeof item !== 'object') return null;
  const type = trimString(item.type).toLowerCase();

  switch (type) {
    case 'array':
    case 'struct':
      return Array.isArray(item.value)
        ? item.value.map((entry: unknown) => parseNeoStackItem(entry))
        : [];
    case 'string':
    case 'hash160':
    case 'hash256':
      return String(item.value ?? '');
    case 'integer':
      return String(item.value ?? '0');
    case 'boolean':
      return Boolean(item.value);
    case 'bytestring':
    case 'bytearray': {
      const raw = trimString(item.value);
      if (!raw) return '';
      const bytes = Buffer.from(raw, 'base64');
      const decoded = decodeNeoByteString(bytes);
      if (bytes.length === 20 && typeof decoded === 'string' && decoded.startsWith('0x')) {
        return `0x${Buffer.from(bytes).reverse().toString('hex')}`;
      }
      return decoded;
    }
    default:
      return item.value ?? null;
  }
}

async function fetchJsonRpc(
  url: string,
  body: Record<string, unknown>,
  signal = AbortSignal.timeout(10000)
) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
    signal,
  });
  // A gateway can flush failure headers and leave its error body open.
  // Preserve the retry budget even when the transport ignores abort.
  if (signal.aborted || !response.ok || response.status === 206) {
    void response.body?.cancel().catch(() => {});
    signal.throwIfAborted();
    throw new Error(`rpc request failed with status ${response.status}`);
  }
  const payload = await response.json().catch(() => null);
  signal.throwIfAborted();
  if (payload?.error != null) {
    throw new Error(trimString(payload.error.message) || 'RPC returned an error');
  }
  // Adapters may omit the envelope fields, but an explicit mismatch
  // cannot describe our invocation.
  if (
    payload?.success === false ||
    (payload?.jsonrpc !== undefined && payload.jsonrpc !== body.jsonrpc) ||
    (payload?.id !== undefined && payload.id !== body.id)
  ) {
    throw new Error('Invalid RPC response envelope');
  }
  return payload?.result;
}

// The kernel stores this key as text. Do not run its bytes through feed
// prefix reversal, Hash160 decoding or permissive String(value) coercion.
function oracleKeyText(item: { type: string; value?: unknown }) {
  const type = item.type.toLowerCase();
  if (type === 'any' && item.value == null) return null;
  if (typeof item.value === 'string') {
    if (type === 'string' && isPrintableAscii(item.value)) return item.value;
    if (type === 'bytestring' || type === 'bytearray') {
      const text = stackBytes(item.value)?.toString('utf8');
      if (text !== undefined && isPrintableAscii(text)) return text;
    }
  }
  throw new Error('Invalid Oracle public key response');
}

export async function invokeNeoN3Read(
  rpcUrl: string,
  contractHash: string,
  method: string,
  params: unknown[] = [],
  signal?: AbortSignal
) {
  const result = await fetchJsonRpc(
    rpcUrl,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'invokefunction',
      params: [contractHash, method, params],
    },
    signal
  );
  const state = typeof result?.state === 'string' ? result.state.toUpperCase() : '';
  if (state === 'FAULT') {
    throw new Error(trimString(result?.exception) || `${method} faulted`);
  }
  const item = result?.stack?.[0];
  if (
    state !== 'HALT' ||
    (result.exception != null && result.exception !== '') ||
    result.error != null ||
    result.success === false ||
    !Array.isArray(result.stack) ||
    result.stack.length !== 1 ||
    typeof item?.type !== 'string' ||
    !item.type.trim()
  ) {
    throw new Error(`Invalid RPC result for ${method}`);
  }
  if (method === 'getAllFeedRecords') {
    if (item.type.toLowerCase() !== 'array' || !Array.isArray(item.value)) {
      throw new Error('Invalid feed records');
    }
    return item.value.map(decodeFeedRecord);
  }
  if (method === 'oracleEncryptionPublicKey') return oracleKeyText(item);
  const version = method === 'oracleEncryptionKeyVersion';
  // Some nodes return Any for all unpublished metadata fields. A missing
  // version is only usable alongside a missing public key (checked below).
  if (version && item.type.toLowerCase() === 'any' && item.value == null) return null;
  if (method === 'requestFee' || version) {
    if (
      item.type.toLowerCase() !== 'integer' ||
      typeof item.value !== 'string' ||
      !/^\d+$/.test(item.value)
    ) {
      throw new Error(version ? 'Invalid Oracle key version' : 'Invalid Oracle request fee');
    }
    return item.value;
  }
  return parseNeoStackItem(item);
}

// The configured Neo N3 RPC candidates for a network, primary first, de-duped.
// config/networks/*.json carries an rpc_urls[] fallback list that the single-URL
// readers historically ignored — a public read path must iterate it because the
// primary (api.n3index.dev) is intermittently down (HTTP 521).
export function resolveNeoN3Rpcs(networkOverride?: string | null): string[] {
  const selected = getSelectedNetwork(networkOverride);
  const list = Array.isArray(selected.neo_n3?.rpc_urls) ? selected.neo_n3.rpc_urls : [];
  return [
    ...new Set([...list, selected.neo_n3?.rpc_url].map((u) => trimString(u)).filter(Boolean)),
  ];
}

// Read-only contract call over the RPC candidate list: a NETWORK error on one node
// fails over to the next; a contract HALT (incl. a HALT returning a null/Any value)
// or a deterministic FAULT returns/propagates from the first node that answered.
export async function readNeoN3Contract(
  networkOverride: string | null | undefined,
  contractHash: string,
  method: string,
  params: unknown[] = []
): Promise<unknown> {
  const rpcs = resolveNeoN3Rpcs(networkOverride);
  if (!rpcs.length) throw new Error('no Neo N3 RPC configured for the selected network');
  let lastError: unknown = null;
  for (const rpc of rpcs) {
    try {
      return await invokeNeoN3Read(rpc, contractHash, method, params);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'rpc read failed'));
}

type SelectedNetwork = ReturnType<typeof getSelectedNetwork>;
type ReadMethod = (contract: string, method: string) => Promise<unknown>;

function oracleFee(selected: SelectedNetwork, fee: unknown) {
  return {
    contract: trimString(selected.neo_n3.contracts.morpheus_oracle),
    domain: trimString(selected.neo_n3.domains?.morpheus_oracle) || null,
    request_fee_raw: String(fee),
    request_fee_display: `${formatFixedPoint(String(fee), NEON3_GAS_DECIMALS)} GAS`,
  };
}

// A full state read may be waiting on registry metadata long after its
// fee and price reads are done. Share those two results until the last
// reader leaves that node attempt. Never retain failures or mix nodes.
type Projection = 'requestFee' | 'getAllFeedRecords';
type Observations = Partial<Record<Projection, number>>;
const completedObservations = new WeakMap<object, Observations>();
type PendingRead = {
  controller: AbortController;
  result: Promise<unknown>;
  retryDeadline?: Promise<never>;
  observed?: number;
  users: number;
};
let pendingReads = new Map<string, PendingRead>();

function snapshotReader(
  reads: Map<string, PendingRead>,
  network: string,
  rpc: string,
  signal: AbortSignal,
  observations: Observations,
  retryDeadline?: Promise<never>
): ReadMethod {
  return (contract, method) => {
    const key = JSON.stringify([network, rpc, contract, method]);
    const projected = method === 'requestFee' || method === 'getAllFeedRecords';
    let entry = reads.get(key);
    // Wall time can advance while a suspended worker's cleanup timer is
    // paused. A delayed owner must not keep a settled observation alive.
    if (entry?.observed !== undefined) {
      const age = Date.now() - entry.observed;
      if (age < 0 || age >= ONCHAIN_STATE_CACHE_TTL_MS) entry = undefined;
    }
    if (!entry) {
      const controller = new AbortController();
      const remove = () => {
        if (reads.get(key)?.controller === controller) reads.delete(key);
      };
      const created: PendingRead = {
        controller,
        retryDeadline,
        users: 0,
        result: invokeNeoN3Read(rpc, contract, method, [], controller.signal).then(
          (value) => {
            if (projected) created.observed = Date.now();
            else remove();
            return value;
          },
          (error) => {
            remove();
            throw error;
          }
        ),
      };
      reads.set(key, created);
      entry = created;
    }
    const shared = entry;
    shared.users++;
    signal.addEventListener(
      'abort',
      () => {
        if (--shared.users) return;
        if (reads.get(key) === shared) reads.delete(key);
        shared.controller.abort();
      },
      { once: true }
    );
    // A reader arriving late must not restart the wait for a stalled RPC.
    // Only race the shared method, not unrelated reads on the same node.
    // A final node has no retry, so each reader keeps its own time budget.
    const result =
      retryDeadline && shared.retryDeadline && shared.retryDeadline !== retryDeadline
        ? Promise.race([shared.result, shared.retryDeadline])
        : shared.result;
    if (!projected) return result;
    return result.then((value) => {
      observations[method] = shared.observed;
      return value;
    });
  };
}

// Keep a node's reads together. Reserve part of the 8 s budget for failover,
// cancelling all remaining work on the current node before moving on.
async function readSnapshot<T>(
  network: string | null | undefined,
  signal: AbortSignal,
  load: (selected: SelectedNetwork, read: ReadMethod) => Promise<T>
) {
  const selected = getSelectedNetwork(network);
  const rpcs = resolveNeoN3Rpcs(network);
  const candidates = rpcs.length ? rpcs : [trimString(selected.neo_n3.rpc_url)];
  // Pin the set of in-flight reads across retries. A request that began
  // before reset must not publish its fallback into a later generation.
  const reads = pendingReads;
  const deadline = Date.now() + 8000;
  let failure = 'Neo N3 read timed out';
  for (const [i, rpc] of candidates.entries()) {
    signal.throwIfAborted();
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const canRetry = i < candidates.length - 1;
    const timeoutMs = canRetry ? Math.ceil(remaining / 2) : remaining;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel: (() => void) | undefined;
    try {
      const observations: Observations = {};
      // Keep disconnects private. Only the physical attempt's timeout
      // advances other readers to the fallback while it is still active.
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Neo N3 read timed out')), timeoutMs);
      });
      const result = await Promise.race([
        load(
          selected,
          snapshotReader(
            reads,
            selected.network,
            rpc,
            controller.signal,
            observations,
            canRetry ? timeout : undefined
          )
        ),
        timeout,
        new Promise<never>((_, reject) => {
          // Leave this attempt immediately, even when a sibling projection
          // still owns the underlying transport, or fetch ignores abort.
          cancel = () => {
            controller.abort();
            reject(signal.reason);
          };
          if (signal.aborted) cancel();
          else signal.addEventListener('abort', cancel, { once: true });
        }),
      ]);
      const { requestFee, getAllFeedRecords } = observations;
      const full = requestFee !== undefined && getAllFeedRecords !== undefined;
      // Whole snapshots carry their assembly time. An independent view
      // reports the actual source time, including when it joined late.
      const generated = full ? Date.now() : (requestFee ?? getAllFeedRecords ?? Date.now());
      const body = {
        network: selected.network,
        generated_at: new Date(generated).toISOString(),
        neo_n3: result,
      };
      if (full) completedObservations.set(body, observations);
      return body;
    } catch (error) {
      signal.throwIfAborted();
      failure = (error instanceof Error ? error.message : String(error)) || 'Neo N3 read failed';
    } finally {
      clearTimeout(timer);
      if (cancel) signal.removeEventListener('abort', cancel);
      controller.abort();
    }
  }
  return {
    network: selected.network,
    generated_at: new Date().toISOString(),
    neo_n3: { oracle: null, datafeed: null, error: failure },
  };
}

// These four fields describe one Oracle deployment. Retry the group on
// another node so a failed version lookup cannot label another node's key.
function buildOraclePublicInfo(network: string, signal: AbortSignal) {
  return readSnapshot(network, signal, async (selected, read) => {
    const contract = trimString(selected.neo_n3.contracts.morpheus_oracle);
    if (!contract) throw new Error('morpheus_oracle contract is not configured for this network');
    const [publicKey, algorithm, keyVersion, verifier] = await Promise.all([
      read(contract, 'oracleEncryptionPublicKey'),
      read(contract, 'oracleEncryptionAlgorithm'),
      read(contract, 'oracleEncryptionKeyVersion'),
      read(contract, 'oracleVerificationPublicKey'),
    ]);
    const key = trimString(publicKey);
    if (key && keyVersion == null) throw new Error('Missing Oracle key version');
    return { contract, publicKey: key, algorithm, keyVersion, verifier };
  });
}

const oraclePublicInfoCache = networkSnapshot(
  ONCHAIN_STATE_CACHE_TTL_MS,
  buildOraclePublicInfo,
  ({ neo_n3 }) => 'error' in neo_n3 || !neo_n3.publicKey
);

export async function fetchOraclePublicInfo(networkOverride?: string | null, signal?: AbortSignal) {
  const network = getSelectedNetworkKey(networkOverride);
  const { body } = await oraclePublicInfoCache.read(network, signal);
  if ('error' in body.neo_n3) throw new Error(body.neo_n3.error);
  return { network, generated_at: body.generated_at, ...body.neo_n3 };
}

function buildOracleState(network: string, signal: AbortSignal) {
  return readSnapshot(network, signal, async (selected, read) => {
    const fee = await read(trimString(selected.neo_n3.contracts.morpheus_oracle), 'requestFee');
    return { oracle: oracleFee(selected, fee), datafeed: null, error: null };
  });
}

function observationDeadline(body: { generated_at: string }) {
  return Date.parse(body.generated_at) + ONCHAIN_STATE_CACHE_TTL_MS;
}

function projectionDeadline(body: OnchainStateBody, method: Projection) {
  const observed = completedObservations.get(body)?.[method];
  return observed === undefined ? 0 : observed + ONCHAIN_STATE_CACHE_TTL_MS;
}

function completedProjection(key: NetworkKey, method: Projection) {
  const full = onchainStateCache.completed(key, (body) => projectionDeadline(body, method));
  if (!full) return;
  const observed = completedObservations.get(full)?.[method];
  if (observed === undefined) return;
  return {
    network: full.network,
    generated_at: new Date(observed).toISOString(),
    neo_n3: full.neo_n3,
  };
}

const oracleCache = networkSnapshot(
  ONCHAIN_STATE_CACHE_TTL_MS,
  buildOracleState,
  (body) => Boolean(body.neo_n3.error),
  observationDeadline
);

export async function fetchOracleState(networkOverride?: string | null, signal?: AbortSignal) {
  const key = getSelectedNetworkKey(networkOverride);
  signal?.throwIfAborted();
  const full = completedProjection(key, 'requestFee');
  const oracle = full?.neo_n3.oracle;
  if (full && oracle && !full.neo_n3.error) {
    const { contract, domain, request_fee_raw, request_fee_display } = oracle;
    return {
      ...full,
      neo_n3: {
        oracle: { contract, domain, request_fee_raw, request_fee_display },
        datafeed: null,
        error: null,
      },
    };
  }
  return (await oracleCache.read(key, signal)).body;
}

// Both projections receive the same decoded array on a shared RPC.
const normalizedFeeds = new WeakMap<unknown[], OnchainDatafeedStatus>();
function feedData(selected: SelectedNetwork, rawRecords: unknown): OnchainDatafeedStatus {
  if (!Array.isArray(rawRecords)) throw new Error('Invalid feed records');
  const existing = normalizedFeeds.get(rawRecords);
  if (existing) return existing;
  const records: OnchainFeedRecord[] = [];
  for (const entry of rawRecords) {
    if (Array.isArray(entry)) records.push(normalizeFeedRecord(entry));
  }

  records.sort((left, right) => {
    const timestampDiff = Number(right.timestamp) - Number(left.timestamp);
    if (timestampDiff !== 0) return timestampDiff;
    return left.pair.localeCompare(right.pair);
  });

  const datafeed = {
    contract: trimString(selected.neo_n3.contracts.morpheus_datafeed),
    domain: trimString(selected.neo_n3.domains?.morpheus_datafeed) || null,
    pair_count: records.length,
    records,
  };
  normalizedFeeds.set(rawRecords, datafeed);
  return datafeed;
}

function buildFeedState(network: string, signal: AbortSignal) {
  return readSnapshot(network, signal, async (selected, read) => {
    const raw = await read(
      trimString(selected.neo_n3.contracts.morpheus_datafeed),
      'getAllFeedRecords'
    );
    return { oracle: null, datafeed: feedData(selected, raw), error: null };
  });
}

const feedCache = networkSnapshot(
  ONCHAIN_STATE_CACHE_TTL_MS,
  buildFeedState,
  (body) => Boolean(body.neo_n3.error),
  observationDeadline
);

// A status projection must join a replacement feed read immediately. Full
// snapshots only become a feed source on success: a slow or failed Oracle
// registry method must not block or discard an independent price check.
export function feedSourceVersion(network: NetworkKey) {
  return onchainStateCache.successfulVersion(network) + ':' + feedCache.version(network);
}

export async function fetchFeedState(networkOverride?: string | null, signal?: AbortSignal) {
  const key = getSelectedNetworkKey(networkOverride);
  signal?.throwIfAborted();
  const full = completedProjection(key, 'getAllFeedRecords');
  if (full?.neo_n3.datafeed && !full.neo_n3.error) {
    return { ...full, neo_n3: { oracle: null, datafeed: full.neo_n3.datafeed, error: null } };
  }
  return (await feedCache.read(key, signal)).body;
}

function buildOnchainState(
  networkOverride: NetworkKey,
  signal: AbortSignal
): Promise<OnchainStateBody> {
  return readSnapshot(networkOverride, signal, async (selected, read) => {
    const oracleHash = trimString(selected.neo_n3.contracts.morpheus_oracle);
    const datafeedHash = trimString(selected.neo_n3.contracts.morpheus_datafeed);
    const [
      requestFee,
      updater,
      verifier,
      encryptionAlgorithm,
      encryptionKeyVersion,
      accruedFees,
      rawRecords,
    ] = await Promise.all([
      read(oracleHash, 'requestFee'),
      read(oracleHash, 'updater'),
      read(oracleHash, 'oracleVerificationPublicKey'),
      read(oracleHash, 'oracleEncryptionAlgorithm'),
      read(oracleHash, 'oracleEncryptionKeyVersion'),
      read(oracleHash, 'accruedRequestFees'),
      read(datafeedHash, 'getAllFeedRecords'),
    ]);
    return {
      oracle: {
        ...oracleFee(selected, requestFee),
        updater: trimString(updater) || null,
        verifier: trimString(verifier) || null,
        encryption_algorithm: trimString(encryptionAlgorithm) || null,
        encryption_key_version: String(encryptionKeyVersion ?? '0'),
        accrued_fees_raw: String(accruedFees ?? '0'),
      },
      datafeed: feedData(selected, rawRecords),
      error: null,
    };
  });
}

// Internal unpaged view. API responses must apply pageOnchainState after lookup.
export async function fetchOnchainSnapshot(networkOverride?: string | null, signal?: AbortSignal) {
  return (await onchainStateCache.read(getSelectedNetworkKey(networkOverride), signal)).body;
}

export async function fetchOnchainState(
  limit = 12,
  networkOverride?: string | null,
  signal?: AbortSignal
) {
  return pageOnchainState(await fetchOnchainSnapshot(networkOverride, signal), limit);
}

export function pageOnchainState(body: OnchainStateBody, limit: number) {
  const boundedLimit = Number.isFinite(limit) ? Math.min(Math.max(Math.floor(limit), 1), 200) : 12;
  const { datafeed } = body.neo_n3;
  if (!datafeed || datafeed.records.length <= boundedLimit) return body;
  return {
    ...body,
    neo_n3: {
      ...body.neo_n3,
      datafeed: { ...datafeed, records: datafeed.records.slice(0, boundedLimit) },
    },
  };
}

export function resetOnchainStateCache() {
  onchainStateCache.reset();
  oracleCache.reset();
  oraclePublicInfoCache.reset();
  feedCache.reset();
  pendingReads = new Map();
}
