import { describe, expect, it, vi, afterEach, beforeEach } from 'vitest';
import { networkRegistry } from '@/lib/networks';
import { GET } from '@/app/api/attestation/lookup/route';

const { db, log } = vi.hoisted(() => ({ db: vi.fn(), log: vi.fn() }));
vi.mock('@/lib/public-api-handler', () => ({ publicApiHandler: (fn: unknown) => fn }));
vi.mock('@/lib/server-supabase', () => ({ getServerSupabaseClient: db }));
vi.mock('@/lib/operation-logs', () => ({ recordOperationLog: log }));

const feed = vi.fn();
let scans: number, decodes: number;
const id = (i: number) => i.toString(16).padStart(64, '0');
const signed = (index: number) => ({
  output_hash: id(index),
  attestation_hash: id(index),
  public_key: '02' + 'ab'.repeat(32),
  signature: '56'.repeat(64),
});
function notification(index: number) {
  return {
    network: 'mainnet',
    event_name: 'FeedUpdated',
    vm_state: 'HALT',
    contract_hash: networkRegistry.mainnet.neo_n3.contracts.morpheus_datafeed,
    txid: 'transaction-' + index,
    state_json: {
      value: [
        { value: Buffer.from('NEO-USD').toString('base64') },
        { value: '1' },
        { value: '12' },
        { value: '100' },
        {
          get value() {
            decodes++;
            return Buffer.from(id(index), 'hex').toString('base64');
          },
        },
        { value: '0' },
      ],
    },
  };
}

function storage(payloads: unknown[]) {
  const data = payloads.map((item, index) => ({
    request_id: String(index),
    get response_payload() {
      scans++;
      return item;
    },
  }));
  const query = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    abortSignal: vi.fn(async () => ({ data, error: null })),
  };
  db.mockReturnValue({ from: () => query });
  return query;
}

const request = async (index: number, signal?: AbortSignal) => {
  const response = await GET(
    new Request(
      'https://example.invalid/api/attestation/lookup?network=mainnet&attestation_hash=' +
        id(index),
      { signal }
    )
  );
  return { status: response.status, body: response.body ? await response.json() : null };
};

beforeEach(() => {
  vi.resetAllMocks();
  scans = decodes = 0;
  vi.stubGlobal(
    'fetch',
    feed.mockImplementation(async () => Response.json([]))
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('shared attestation windows', () => {
  it('scans the 100 logs and 200 notifications once for 24 overlapping, distinct requests', async () => {
    storage(
      Array.from({ length: 100 }, (_, i) => ({
        envelope: { verification: signed(i) },
        result: Array.from({ length: 32 }, (_, j) => ({ k: j, v: 'value' })),
      }))
    );
    const rows = Array.from({ length: 200 }, (_, i) => notification(i));
    feed.mockImplementation(async () => ({
      ok: true,
      headers: new Headers(),
      json: async () => rows,
    }));
    const start = performance.now();
    const results = await Promise.all(Array.from({ length: 24 }, (_, i) => request(i * 9)));
    console.info(
      'window',
      JSON.stringify({
        requests: results.length,
        logs: db.mock.calls.length,
        feed: feed.mock.calls.length,
        scans,
        decodes,
        ms: Math.round(performance.now() - start),
      })
    );
    results.forEach(({ status, body }, i) => {
      const index = i * 9;
      expect(status).toBe(200);
      expect(body.found).toBe(index < 200);
      expect(body.verifier_input?.expected_output_hash ?? null).toBe(
        index < 100 ? id(index) : null
      );
      expect(body.operation_log_matches.map((r: { request_id: string }) => r.request_id)).toEqual(
        index < 100 ? [String(index)] : []
      );
      expect(body.onchain_feed_matches.map((r: { txid: string }) => r.txid)).toEqual(
        index < 200 ? ['transaction-' + index] : []
      );
    });
    expect(log).toHaveBeenCalledTimes(24);
    expect([db.mock.calls.length, feed.mock.calls.length]).toEqual([1, 1]);
    expect([scans, decodes]).toEqual([100, 200]);
    await request(1);
    expect([scans, decodes]).toEqual([200, 400]);
  });

  it('keeps the first nested verification per hash per row, in source order', async () => {
    const evidence = (i: number, app_id: string) => ({
      verification: { ...signed(i), tee_attestation: { app_id } },
    });
    storage([
      [signed(1), evidence(2, 'two'), { nested: evidence(1, 'one') }, evidence(1, 'later')],
      [evidence(1, 'next-row'), signed(2)],
    ]);
    const [first, second] = await Promise.all([request(1), request(2)]);
    expect(first.body.verifier_input.expected_app_id).toBe('one');
    expect(second.body.verifier_input.expected_app_id).toBe('two');
    expect(first.body.operation_log_matches).toMatchObject([
      { request_id: '0', verifier_input: { expected_app_id: 'one' } },
      { request_id: '1', verifier_input: { expected_app_id: 'next-row' } },
    ]);
    expect(second.body.operation_log_matches).toMatchObject([
      { request_id: '0', verifier_input: { expected_app_id: 'two' } },
      { request_id: '1', verifier_input: { expected_output_hash: id(2) } },
    ]);
    expect(scans).toBe(2);
  });

  it('does not project abandoned hashes while an unrelated reader is still waiting', async () => {
    let projected = 0;
    storage([{ verification: signed(1) }]);
    const row = notification(1);
    Object.defineProperty(row.state_json.value[0], 'value', {
      get() {
        projected++;
        return '';
      },
    });
    feed.mockImplementation(async () => ({
      ok: true,
      headers: new Headers(),
      json: async () => [row],
    }));
    const controller = new AbortController();
    const a = request(1, controller.signal);
    const b = request(2);
    controller.abort();
    expect((await a).status).toBe(499);
    expect((await b).body.found).toBe(false);
    expect(projected).toBe(0);
    expect(scans).toBe(1);
    expect(log).toHaveBeenCalledOnce();
  });

  it('isolates an unreadable feed projection from other hashes in the same window', async () => {
    storage([]);
    const bad = notification(1);
    Object.assign(bad.state_json.value[1], { value: { toString: null } });
    feed.mockImplementation(async () => Response.json([bad, notification(2)]));
    const [failed, ok] = await Promise.all([request(1), request(2)]);
    expect(failed.status).toBe(503);
    expect(failed.body.unavailable_sources).toEqual(['neo_n3_feed']);
    expect(ok.status).toBe(200);
    expect(ok.body.onchain_feed_matches).toMatchObject([{ txid: 'transaction-2' }]);
    expect(feed).toHaveBeenCalledOnce();
  });

  it('respects depth 12 and the original 5000-node search limit for each log', async () => {
    const nested = (depth: number, hash: number) => {
      let result: unknown = { verification: signed(hash) };
      for (let n = 0; n < depth; n++) result = [result];
      return result;
    };
    storage([
      nested(12, 1),
      nested(13, 2),
      [...Array(4998).fill(null), { verification: signed(2) }, { verification: signed(1) }],
    ]);
    const [a, b] = await Promise.all([request(1), request(2)]);
    expect(a.body.operation_log_matches).toMatchObject([{ request_id: '0' }]);
    expect(b.body.operation_log_matches).toMatchObject([{ request_id: '2' }]);
    expect(scans).toBe(3);
  });
});
