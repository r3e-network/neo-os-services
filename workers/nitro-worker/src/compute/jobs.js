// Metadata only, for the lifetime of this worker. No result or request body is
// copied into the history. The original synchronous response remains authoritative.
import { createHash } from 'node:crypto';
import { env, json, normalizeMorpheusNetwork, resolvePayloadNetwork } from '../platform/core.js';

const RETENTION_MS = 900_000;
const PER_SCOPE = 32;
const TOTAL = 256;
const PRIVATE = { 'cache-control': 'no-store' };
const SCOPE_HEADER = 'x-morpheus-job-scope';
const VALID_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/;

// Called after worker authentication. Scope is required even when the runtime
// token is shared by many clients. Never accept a scope from the URL or body.
export function jobNamespace(request, payload) {
  const raw = request.headers.get(SCOPE_HEADER);
  if (!raw || !/^[a-fA-F0-9]{64}$/.test(raw))
    throw new Error('X-Morpheus-Job-Scope requires 64 hex digits');
  const url = new URL(request.url);
  const prefix = url.pathname.split('/')[1];
  const network = resolvePayloadNetwork(
    payload,
    normalizeMorpheusNetwork(env('MORPHEUS_NETWORK') || 'testnet')
  );
  const selectors = [
    request.headers.get('x-morpheus-network'),
    prefix === 'compute' ? null : prefix,
  ];
  for (const key of ['network', 'morpheus_network', 'runtime_network', 'environment']) {
    selectors.push(payload?.[key], ...url.searchParams.getAll(key));
  }
  if (selectors.some((value) => value != null && String(value).trim().toLowerCase() !== network))
    throw new Error('compute tracking network mismatch');
  const token = (request.headers.get('authorization') || request.headers.get('x-nitro-token') || '')
    .trim()
    .replace(/^Bearer /, '');
  return createHash('sha256')
    .update([network, token, raw.toLowerCase(), ''].join('\0'))
    .digest('hex');
}

export function trackingKey(request, payload) {
  if (!request.headers.has(SCOPE_HEADER)) return null;
  if (typeof payload?.request_id !== 'string' || !VALID_ID.test(payload.request_id))
    throw new Error('tracking requires a valid request_id');
  return jobNamespace(request, payload);
}

export class ComputeHistory {
  #jobs = [];
  #clock;
  constructor(clock = () => performance.now()) {
    this.#clock = clock;
  }

  #prune() {
    const now = this.#clock();
    this.#jobs = this.#jobs.filter((job) => job.end === null || now - job.end < RETENTION_MS);
  }

  async execute({ request, payload }, run) {
    const scope = trackingKey(request, payload);
    if (!scope) return run(payload);
    this.#prune();
    const id = payload.request_id;
    const local = this.#jobs.filter((job) => job.scope === scope);
    if (local.some((job) => job.row.id === id))
      return json(409, { error: 'compute request_id already tracked' }, PRIVATE);
    const full = local.length >= PER_SCOPE;
    if (full || this.#jobs.length >= TOTAL) {
      const oldest = this.#jobs.findIndex(
        (job) => (!full || job.scope === scope) && job.end !== null
      );
      if (oldest < 0) return json(503, { error: 'compute history busy' }, PRIVATE);
      this.#jobs.splice(oldest, 1);
    }
    const start = this.#clock();
    const row = { id, status: 'running', started_at_ms: Date.now(), finished_at_ms: null };
    const entry = { scope, row, end: null };
    this.#jobs.push(entry);
    let ok = false;
    try {
      const response = await run(payload);
      ok = response.ok;
      return response;
    } finally {
      entry.end = this.#clock();
      row.status = ok ? 'completed' : 'failed';
      row.finished_at_ms = row.started_at_ms + Math.floor(entry.end - start);
    }
  }

  read({ request, payload }, id = null) {
    const scope = jobNamespace(request, payload);
    this.#prune();
    if (id !== null) {
      const job = this.#jobs.find((job) => job.scope === scope && job.row.id === id);
      return job
        ? json(200, { ...job.row, mode: 'morpheus-compute', result: null }, PRIVATE)
        : json(404, { id, status: 'not_found', error: 'compute job not found' }, PRIVATE);
    }
    const jobs = this.#jobs
      .filter((job) => job.scope === scope)
      .map((job) => job.row)
      .reverse();
    return json(
      200,
      { jobs, mode: 'morpheus-compute', retention_seconds: RETENTION_MS / 1000, limit: PER_SCOPE },
      PRIVATE
    );
  }
}
