import { badRequest } from './api-helpers';
import { recordOperationLog } from './operation-logs';
import { logRelayerUnauthorized, requireRelayerAdmin } from './relayer-auth';
import { resolveRequestNetwork } from './request-network';
import {
  getServerSupabaseClient,
  type MorpheusNetwork,
  type ServerSupabaseClient,
} from './server-supabase';

const defaultLimits = { jobs: 50, metrics: 10, 'dead-letters': 20 };
type Page = keyof typeof defaultLimits;

function pageQuery(
  db: ServerSupabaseClient,
  page: Page,
  network: MorpheusNetwork,
  params: URLSearchParams
) {
  const fallback = defaultLimits[page];
  const raw = Number(params.get('limit') || fallback);
  const limit = Number.isFinite(raw) ? Math.min(Math.max(Math.trunc(raw), 1), 200) : fallback;
  if (page === 'metrics') {
    return db
      .from('morpheus_relayer_runs')
      .select(
        'id, network, status, started_at, completed_at, duration_ms, metrics, checkpoints, runtime, created_at'
      )
      .eq('network', network)
      .order('created_at', { ascending: false })
      .limit(limit);
  }
  if (page === 'dead-letters') {
    return db
      .from('morpheus_relayer_jobs')
      .select(
        'id, event_key, chain, request_id, request_type, tx_hash, block_number, route, status, attempts, last_error, worker_status, updated_at, completed_at, created_at'
      )
      .eq('network', network)
      .eq('status', 'exhausted')
      .order('updated_at', { ascending: false })
      .limit(limit);
  }
  const status = params.get('status')?.trim();
  const chain = params.get('chain')?.trim();
  let query = db
    .from('morpheus_relayer_jobs')
    .select(
      'id, event_key, chain, request_id, request_type, tx_hash, block_number, route, status, attempts, last_error, next_retry_at, worker_status, fulfill_tx, updated_at, completed_at, created_at'
    )
    .eq('network', network)
    .order('updated_at', { ascending: false })
    .limit(limit);
  if (status) query = query.eq('status', status);
  if (chain) query = query.eq('chain', chain);
  return query;
}

export async function readRelayerPage(request: Request, page: Page) {
  const route = '/api/relayer/' + page;
  const params = new URL(request.url).searchParams;
  const requestPayload = Object.fromEntries(params);
  const unauthorized = requireRelayerAdmin(request);
  if (unauthorized) {
    await logRelayerUnauthorized(route, 'GET', requestPayload);
    return unauthorized;
  }

  const db = getServerSupabaseClient();
  if (!db) return badRequest('Supabase server configuration missing', 500);
  const selected = resolveRequestNetwork(params.get('network'));
  if (!selected.ok) return selected.response;
  const network = selected.network;

  const reply = async (httpStatus: number, body: unknown, error?: string) => {
    await recordOperationLog({
      route,
      method: 'GET',
      category: 'relayer',
      requestPayload,
      responsePayload: body,
      httpStatus,
      error,
    });
    const headers = { 'cache-control': 'private, no-store' };
    return httpStatus === 499
      ? new Response(null, { status: httpStatus, headers })
      : Response.json(body, { status: httpStatus, headers });
  };
  const failed = (status: number, message: string) => reply(status, { error: message }, message);
  const closed = () => failed(499, 'Client disconnected');
  if (request.signal.aborted) return closed();

  // A disconnect may surface as a PostgREST error, a rejected promise or
  // a late successful result. In all cases discard the abandoned data.
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]);
  try {
    const { data, error } = await pageQuery(db, page, network, params).abortSignal(signal);
    signal.throwIfAborted();
    if (error) return failed(500, error.message);
    if (page === 'metrics')
      return reply(200, { network, runs: data || [], latest: data?.[0] || null });
    if (page === 'dead-letters') return reply(200, { network, dead_letters: data || [] });
    return reply(200, { network, jobs: data || [] });
  } catch (error) {
    if (request.signal.aborted) return closed();
    if (signal.aborted) return failed(504, 'Relayer read timed out');
    throw error;
  }
}
