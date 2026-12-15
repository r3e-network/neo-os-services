import { getServerSupabaseClient } from '@/lib/server-supabase';
import {
  buildVerifierInput,
  extractEnvelopesByAttestationHashes,
  normalizeHex,
} from '@/lib/attestation-lookup';
import { buildN3IndexFeedNotificationUrl } from '@/lib/n3index-feed';
import { recordOperationLog } from '@/lib/operation-logs';
import {
  getSelectedNetworkKey,
  networkRegistry,
  resolveSelectedNetworkKey,
  type NetworkKey,
} from '@/lib/networks';
import { publicApiHandler } from '@/lib/public-api-handler';
import { serveRuntimeRequest } from '@/lib/runtime-request';

const SOURCE_TIMEOUT_MS = 8000;

type OperationLogLookupRow = {
  route: string | null;
  category: string | null;
  created_at: string | null;
  http_status: number | null;
  request_id: string | null;
  target_chain: string | null;
  response_payload: unknown;
};

function decodeBytes(raw: unknown) {
  if (typeof raw !== 'string') return null;
  // Buffer.from alone also accepts invalid characters and trailing junk.
  const bytes = Buffer.from(raw, 'base64');
  return bytes.toString('base64') === raw ? bytes : null;
}

function feedInteger(raw: unknown) {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return String(raw);
  return typeof raw === 'string' && /^[0-9]+$/.test(raw) ? raw : null;
}

function incompleteFeedWindow(headers: Headers) {
  return (
    headers.has('X-Edge-Filtered-Fallback') ||
    headers.has('X-N3Index-Stale-Age-Seconds') ||
    /stale/i.test(headers.get('X-Upstream-Source') || '') ||
    /^(STALE|UPDATING)$/i.test(headers.get('X-Edge-Cache') || '') ||
    /^(STALE|UPDATING)$/i.test(headers.get('CF-Cache-Status') || '') ||
    /(?:^|,)\s*11[01]\s/.test(headers.get('Warning') || '')
  );
}

type Lookup = { attestationHash: string; networkKey: NetworkKey };

// Only overlap is shared. Each request can leave independently, including
// when two different hashes are waiting on the same network's source read.
function sharePending<T, R>(
  read: (input: Lookup, signal: AbortSignal) => Promise<T>,
  identify: (input: Lookup) => string,
  project: (value: T, targets: ReadonlySet<string>) => R
) {
  type Flight = { controller: AbortController; result: Promise<R>; readers: Set<Lookup> };
  const pending = new Map<string, Flight>();
  return async (input: Lookup, signal: AbortSignal): Promise<R> => {
    signal.throwIfAborted();
    const key = identify(input);
    let flight = pending.get(key);
    if (!flight) {
      const controller = new AbortController();
      const readers = new Set<Lookup>();
      const result = read(input, controller.signal)
        .finally(() => {
          // Close admission before indexing so a later reader always gets a fresh window.
          if (pending.get(key)?.controller === controller) pending.delete(key);
        })
        .then((value) => {
          controller.signal.throwIfAborted();
          return project(value, new Set(Array.from(readers, (reader) => reader.attestationHash)));
        });
      flight = { controller, result, readers };
      pending.set(key, flight);
    }
    const entry = flight;
    const reader = { ...input };
    entry.readers.add(reader);
    return new Promise<R>((resolve, reject) => {
      function leave() {
        entry.readers.delete(reader);
        if (!entry.readers.size) {
          // A retry in the same turn must not rejoin this cancelled read.
          if (pending.get(key) === entry) pending.delete(key);
          entry.controller.abort();
        }
        reject(signal.reason);
      }
      entry.result.then(resolve, reject).finally(() => signal.removeEventListener('abort', leave));
      if (signal.aborted) leave();
      else signal.addEventListener('abort', leave, { once: true });
    });
  };
}

// The two queries depend only on network. Release each window as soon as
// its own read settles, even if the other source is still unavailable.
const readOperationLogs = sharePending(
  async ({ networkKey }, signal) => {
    const supabase = getServerSupabaseClient();
    if (!supabase) throw new Error('Operation logs unavailable');

    const { data, error } = await supabase
      .from('morpheus_operation_logs')
      .select(
        'route, category, created_at, http_status, request_id, target_chain, response_payload'
      )
      .eq('network', networkKey)
      .order('created_at', { ascending: false })
      .limit(100)
      .abortSignal(AbortSignal.any([signal, AbortSignal.timeout(SOURCE_TIMEOUT_MS)]));

    if (error) throw error;

    if (!Array.isArray(data)) throw new Error('Invalid operation log response');
    return data as OperationLogLookupRow[];
  },
  ({ networkKey }) => networkKey,
  (rows, targets) => {
    type Match = { row: OperationLogLookupRow; envelope: Record<string, unknown> };
    const grouped = new Map<string, Match[]>();
    for (const row of rows) {
      const matches = extractEnvelopesByAttestationHashes(row.response_payload, targets);
      for (const [hash, envelope] of matches) {
        const group = grouped.get(hash) ?? [];
        group.push({ row, envelope });
        grouped.set(hash, group);
      }
    }
    return grouped;
  }
);

async function lookupOperationLogs(input: Lookup, signal: AbortSignal) {
  const grouped = await readOperationLogs(input, signal);
  signal.throwIfAborted();
  const { attestationHash } = input;
  return (grouped.get(attestationHash) ?? []).map(({ row, envelope }) => ({
    source: 'operation_log',
    route: row.route,
    category: row.category,
    created_at: row.created_at,
    http_status: row.http_status,
    request_id: row.request_id,
    target_chain: row.target_chain,
    verifier_input: buildVerifierInput(envelope, attestationHash),
  }));
}

function buildFeedLookupUrl(networkKey: NetworkKey) {
  const registry = networkRegistry[networkKey];
  const contractHash = String(registry.neo_n3?.contracts?.morpheus_datafeed || '').trim();
  if (!contractHash) return '';
  return buildN3IndexFeedNotificationUrl(networkKey, contractHash, 200);
}

const readNotifications = sharePending(
  async ({ networkKey }, signal) => {
    const lookupUrl = buildFeedLookupUrl(networkKey);
    if (!lookupUrl) throw new Error('Feed notifications unavailable');

    const response = await fetch(lookupUrl, {
      headers: { accept: 'application/json' },
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(SOURCE_TIMEOUT_MS)]),
    });
    if (!response.ok || incompleteFeedWindow(response.headers)) {
      void response.body?.cancel().catch(() => {});
      throw new Error('Feed notifications unavailable');
    }
    const body = await response.json();
    if (!Array.isArray(body)) throw new Error('Invalid feed notifications');
    return { body, networkKey };
  },
  ({ networkKey }) => networkKey,
  ({ body, networkKey }, targets) => {
    const registry = networkRegistry[networkKey];
    const contract = String(registry.neo_n3?.contracts?.morpheus_datafeed || '')
      .trim()
      .toLowerCase();
    type Match = { txid: unknown; blockIndex: unknown; state: Array<{ value?: unknown } | null> };
    const grouped = new Map<string, Match[]>();
    const uncertain = new Set<string>();
    let incomplete = false;
    for (const entry of body) {
      if (
        entry?.network !== networkKey ||
        entry.event_name !== 'FeedUpdated' ||
        typeof entry.contract_hash !== 'string' ||
        entry.contract_hash.toLowerCase() !== contract
      ) {
        incomplete = true;
        continue;
      }
      if (entry.vm_state === 'FAULT') continue;

      const state = entry.state_json?.value;
      const bytes = Array.isArray(state) && state.length >= 6 ? decodeBytes(state[4]?.value) : null;
      if (!bytes || bytes.length > 32) {
        incomplete = true;
        continue;
      }
      // MorpheusDataFeed permits unattested resets and hashes shorter than
      // 32 bytes. Neither can match a 32-byte attestation.
      if (bytes.length !== 32) continue;
      const actualHash = bytes.toString('hex');
      if (!targets.has(actualHash)) continue;
      if (entry.vm_state !== 'HALT') {
        uncertain.add(actualHash);
        continue;
      }
      const group = grouped.get(actualHash) ?? [];
      group.push({ txid: entry.txid, blockIndex: entry.block_index, state });
      grouped.set(actualHash, group);
    }
    return { grouped, incomplete, uncertain };
  }
);

// A valid notification proves existence even if another row is malformed.
// Only a complete window can establish a negative result for this hash.
async function lookupFeedNotifications(input: Lookup, signal: AbortSignal) {
  const { grouped, incomplete, uncertain } = await readNotifications(input, signal);
  signal.throwIfAborted();
  const { attestationHash } = input;
  let ambiguous = incomplete || uncertain.has(attestationHash);
  const matches = [];
  for (const { txid, blockIndex, state } of grouped.get(attestationHash) ?? []) {
    const pair = decodeBytes(state[0]?.value)?.toString('utf8');
    const round = feedInteger(state[1]?.value);
    const price = feedInteger(state[2]?.value);
    const timestamp = feedInteger(state[3]?.value);
    if (!pair || round === null || price === null || timestamp === null) {
      ambiguous = true;
      continue;
    }
    matches.push({
      source: 'neo_n3_feed',
      txid: txid || null,
      block_index: blockIndex ?? null,
      pair,
      round_id: round,
      price,
      timestamp,
      attestation_hash: `0x${attestationHash}`,
    });
  }
  if (!matches.length && ambiguous) throw new Error('Incomplete feed notifications');
  return matches;
}

async function readEvidence(input: Lookup, signal: AbortSignal) {
  const { attestationHash, networkKey } = input;
  const [logs, feed] = await Promise.allSettled([
    lookupOperationLogs(input, signal),
    lookupFeedNotifications(input, signal),
  ]);
  signal.throwIfAborted();
  const operationMatches = logs.status === 'fulfilled' ? logs.value : [];
  const feedMatches = feed.status === 'fulfilled' ? feed.value : [];
  const verifierInput = operationMatches[0]?.verifier_input ?? null;
  const unavailable: string[] = [];
  if (logs.status === 'rejected') unavailable.push('operation_log');
  if (feed.status === 'rejected') unavailable.push('neo_n3_feed');

  // A surviving source can prove a match. Only two successful reads can
  // establish a miss within the recent log and notification windows.
  return {
    ok: unavailable.length === 0,
    partial: unavailable.length === 1,
    unavailable_sources: unavailable,
    network: networkKey,
    attestation_hash: `0x${attestationHash}`,
    found: Boolean(verifierInput || feedMatches.length > 0),
    verifier_input: verifierInput,
    operation_log_matches: operationMatches,
    onchain_feed_matches: feedMatches,
    error: unavailable.length ? `Unavailable sources: ${unavailable.join(', ')}` : null,
  };
}

// Coalesce public evidence reads only. Rate limiting and operation logs
// still run per request, and retries always read the latest available data.
const lookupEvidence = sharePending(
  readEvidence,
  ({ networkKey, attestationHash }) => `${networkKey}:${attestationHash}`,
  (body) => body
);

async function handleLookup(request: Request) {
  const url = new URL(request.url);
  const attestationHash = normalizeHex(url.searchParams.get('attestation_hash'));
  let networkKey: NetworkKey;
  try {
    networkKey = resolveSelectedNetworkKey(
      url.searchParams.get('network') || getSelectedNetworkKey()
    );
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : 'invalid network override' },
      { status: 400 }
    );
  }
  if (!attestationHash) {
    return Response.json({ error: 'attestation_hash query param is required' }, { status: 400 });
  }

  const body = await lookupEvidence({ attestationHash, networkKey }, request.signal);
  request.signal.throwIfAborted();
  const status = body.ok || body.found ? 200 : 503;

  await recordOperationLog({
    route: '/api/attestation/lookup',
    method: 'GET',
    category: 'attestation',
    requestPayload: Object.fromEntries(url.searchParams.entries()),
    responsePayload: body,
    httpStatus: status,
    error: body.error,
  });

  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

const limitedLookup = publicApiHandler(handleLookup, {
  requireAuth: false,
  rateLimit: { scope: 'attestation-lookup', maxRequests: 30, windowMs: 60_000 },
});

export function GET(request: Request) {
  return serveRuntimeRequest(request, () => limitedLookup(request));
}
