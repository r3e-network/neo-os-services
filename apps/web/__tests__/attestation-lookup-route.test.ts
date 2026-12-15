import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { networkRegistry, type NetworkKey } from '../lib/networks';
import { GET } from '../app/api/attestation/lookup/route';

const { db, log } = vi.hoisted(() => ({ db: vi.fn(), log: vi.fn() }));
vi.mock('../lib/public-api-handler', () => ({ publicApiHandler: (fn: unknown) => fn }));
vi.mock('../lib/server-supabase', () => ({ getServerSupabaseClient: db }));
vi.mock('../lib/operation-logs', () => ({ recordOperationLog: log }));

const hash = 'ab'.repeat(32);
const match = {
  response_payload: {
    verification: {
      output_hash: hash,
      attestation_hash: hash,
      signature: '12'.repeat(64),
      public_key: '03' + '45'.repeat(32),
    },
  },
};
const feed = vi.fn();
function notification(network: NetworkKey) {
  return {
    network,
    event_name: 'FeedUpdated',
    vm_state: 'HALT',
    contract_hash: networkRegistry[network].neo_n3.contracts.morpheus_datafeed,
    state_json: {
      value: [
        Buffer.from('NEO-USD').toString('base64'),
        '1',
        '12',
        '100',
        Buffer.from(hash, 'hex').toString('base64'),
        '0',
      ].map((value) => ({ value })),
    },
  };
}

function logs(data: unknown[] = [match], error: Error | null = null) {
  const result = Promise.resolve({ data, error });
  const query = Object.assign(result, {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    abortSignal: vi.fn().mockReturnThis(),
  });
  db.mockReturnValue({ from: () => query });
  return query;
}

async function lookup(network = 'mainnet', id = hash) {
  const response = await GET(
    new Request(
      'https://local.invalid/api/attestation/lookup?network=' + network + '&attestation_hash=' + id
    )
  );
  return { status: response.status, ...(await response.json()) };
}

describe('public attestation lookup', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    logs();
    vi.stubGlobal(
      'fetch',
      feed.mockImplementation(async () => Response.json([]))
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shares remote reads within a network, still matching and logging every request', async () => {
    const query = logs();
    const results = await Promise.all([
      lookup(),
      lookup('mainnet', '0x' + hash.toUpperCase()),
      lookup('testnet'),
      lookup('mainnet', '00'.repeat(32)),
    ]);
    expect(results.map((row) => row.found)).toEqual([true, true, true, false]);
    expect(log).toHaveBeenCalledTimes(4);
    expect([db.mock.calls.length, feed.mock.calls.length]).toEqual([2, 2]);
    expect(query.eq).toHaveBeenCalledWith('network', 'testnet');
    expect(query.abortSignal).toHaveBeenCalledWith(expect.any(AbortSignal));
    expect(
      feed.mock.calls.some(([url]) => new URL(url).searchParams.get('network') === 'eq.testnet')
    ).toBe(true);
    await lookup();
    expect([db.mock.calls.length, feed.mock.calls.length]).toEqual([3, 3]);
  });

  const read = (signal: AbortSignal, id = hash) =>
    GET(
      new Request(
        'https://local.invalid/api/attestation/lookup?network=mainnet&attestation_hash=' + id,
        { signal }
      )
    );

  it('does not start either source for an abandoned request', async () => {
    const response = await read(AbortSignal.abort());
    expect(response.status).toBe(499);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(db).not.toHaveBeenCalled();
    expect(feed).not.toHaveBeenCalled();
  });

  it('keeps results separate for different hashes and does not rerun same-hash projections', async () => {
    let scans = 0;
    const query = logs([
      {
        get response_payload() {
          scans++;
          return match.response_payload;
        },
      },
    ]);
    const other = '12'.repeat(32);
    const found = notification('mainnet');
    found.state_json.value[4].value = Buffer.from(other, 'hex').toString('base64');
    feed.mockResolvedValueOnce(Response.json([found]));
    const [a, b, duplicate] = await Promise.all([
      lookup(),
      lookup('mainnet', other),
      lookup('mainnet', '0x' + hash),
    ]);
    expect(a).toEqual(duplicate);
    expect(a).toMatchObject({
      found: true,
      onchain_feed_matches: [],
      verifier_input: { expected_attestation_hash: hash },
    });
    expect(b).toMatchObject({
      found: true,
      operation_log_matches: [],
      verifier_input: null,
      onchain_feed_matches: [{ attestation_hash: '0x' + other }],
    });
    expect(scans).toBe(1);
    expect(query.limit).toHaveBeenCalledExactlyOnceWith(100);
    expect(feed).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledTimes(3);
  });

  it('does not reuse a settled source while the other is slow, but still shares the same hash', async () => {
    let finish!: (value: Response) => void;
    feed.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        })
    );
    const first = lookup();
    await new Promise((resolve) => setImmediate(resolve));
    const duplicate = lookup();
    const second = lookup('mainnet', '00'.repeat(32));
    finish(Response.json([]));
    const [a, b, c] = await Promise.all([first, duplicate, second]);
    expect(a).toEqual(b);
    expect(c.found).toBe(false);
    expect(db).toHaveBeenCalledTimes(2);
    expect(feed).toHaveBeenCalledOnce();
  });

  it('lets the surviving hash finish even if the first reader disconnects', async () => {
    let finish!: (value: Response) => void;
    feed.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        })
    );
    const controller = new AbortController();
    const first = read(controller.signal, 'ff'.repeat(32));
    const second = lookup();
    controller.abort();
    const signal = feed.mock.calls[0][1].signal;
    finish(Response.json([notification('mainnet')]));
    expect((await first).status).toBe(499);
    expect(signal.aborted).toBe(false);
    expect(await second).toMatchObject({
      ok: true,
      found: true,
      attestation_hash: '0x' + hash,
      onchain_feed_matches: [{ attestation_hash: '0x' + hash }],
    });
    expect(log).toHaveBeenCalledOnce();
  });

  it('cancels both sources only after the last reader leaves and allows synchronous retry', async () => {
    const query = logs();
    let finishLogs!: (value: unknown) => void;
    let finishFeed!: (value: Response) => void;
    query.abortSignal.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishLogs = resolve;
        })
    );
    feed.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finishFeed = resolve;
        })
    );
    const a = new AbortController();
    const b = new AbortController();
    const c = new AbortController();
    const first = read(a.signal);
    const second = read(b.signal, '12'.repeat(32));
    const duplicate = read(c.signal);
    const dbSignal = query.abortSignal.mock.calls[0][0];
    const feedSignal = feed.mock.calls[0][1].signal;
    a.abort();
    b.abort();
    const prematureAbort = dbSignal.aborted || feedSignal.aborted;
    c.abort();
    const cancelledBoth = dbSignal.aborted && feedSignal.aborted;
    const retry = lookup();
    finishLogs({ data: [], error: new Error('late') });
    finishFeed(Response.json([]));
    expect(prematureAbort).toBe(false);
    expect(cancelledBoth).toBe(true);
    expect(db).toHaveBeenCalledTimes(2);
    expect(feed).toHaveBeenCalledTimes(2);
    expect((await Promise.all([first, second, duplicate])).map((r) => r.status)).toEqual([
      499, 499, 499,
    ]);
    expect(await retry).toMatchObject({ ok: true, found: true });
    expect(log).toHaveBeenCalledOnce();
  });

  it('retains operation evidence when feed fetch fails, then reads fresh data on retry', async () => {
    feed.mockRejectedValueOnce(new Error('offline'));
    expect(await lookup()).toMatchObject({
      status: 200,
      ok: false,
      found: true,
      partial: true,
      unavailable_sources: ['neo_n3_feed'],
      verifier_input: { expected_attestation_hash: hash },
    });
    expect(await lookup()).toMatchObject({
      status: 200,
      ok: true,
      found: true,
      partial: false,
      unavailable_sources: [],
      error: null,
    });
  });

  it('retains only matching on-chain records if log storage fails', async () => {
    logs([], new Error('unavailable'));
    feed.mockResolvedValueOnce(
      Response.json([
        notification('mainnet'),
        { ...notification('mainnet'), contract_hash: 'other' },
      ])
    );
    const body = await lookup();
    expect(body).toMatchObject({
      status: 200,
      ok: false,
      found: true,
      partial: true,
      unavailable_sources: ['operation_log'],
      verifier_input: null,
      onchain_feed_matches: [{ pair: 'NEO-USD' }],
    });
    expect(body.onchain_feed_matches).toHaveLength(1);
  });

  it.each([
    new Response('', { status: 502 }),
    Response.json({ message: 'failed' }),
    new Response('bad json'),
  ])('does not report a confirmed miss when feed data cannot be read', async (response) => {
    logs([]);
    feed.mockResolvedValueOnce(response);
    expect(await lookup()).toMatchObject({
      status: 503,
      ok: false,
      partial: true,
      found: false,
      unavailable_sources: ['neo_n3_feed'],
    });
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ httpStatus: 503 }));
    expect(await lookup()).toMatchObject({ status: 200, ok: true, partial: false, found: false });
  });

  it('finds a feed update behind 200 newer events published by another contract', async () => {
    logs([]);
    const target = notification('mainnet');
    const noise = { ...target, contract_hash: '0x' + 'ff'.repeat(20) };
    feed.mockImplementationOnce(async (url) => {
      const params = new URL(url).searchParams;
      const contract = params.get('contract_hash');
      return Response.json(
        [...Array(200).fill(noise), target]
          .filter((row) => !contract || contract === 'eq.' + row.contract_hash)
          .slice(0, Number(params.get('limit')))
      );
    });
    expect(await lookup()).toMatchObject({
      status: 200,
      ok: true,
      found: true,
      onchain_feed_matches: [{ pair: 'NEO-USD' }],
    });
    expect(feed).toHaveBeenCalledOnce();
  });

  it('skips reverted notifications and intentionally unattested updates', async () => {
    logs([]);
    const reset = notification('mainnet');
    reset.state_json.value[4].value = '';
    feed.mockResolvedValueOnce(
      Response.json([reset, { ...notification('mainnet'), vm_state: 'FAULT' }])
    );
    expect(await lookup()).toMatchObject({
      status: 200,
      ok: true,
      found: false,
      onchain_feed_matches: [],
    });
  });

  it.each([
    { network: 'testnet' },
    { event_name: 'OtherEvent' },
    { vm_state: '' },
    { vm_state: 'UNKNOWN' },
    { state_json: {} },
    { contract_hash: null },
  ])('does not certify a miss or a hit for an ambiguous feed row %o', async (override) => {
    logs([]);
    feed.mockResolvedValueOnce(Response.json([{ ...notification('mainnet'), ...override }]));
    expect(await lookup()).toMatchObject({
      status: 503,
      ok: false,
      found: false,
      partial: true,
      unavailable_sources: ['neo_n3_feed'],
    });
  });

  it('preserves large Neo integer strings and zero, isolating corrupt amounts by hash', async () => {
    logs([]);
    const bad = notification('mainnet');
    Object.assign(bad.state_json.value[2], { value: 2 ** 55 });
    const other = '34'.repeat(32);
    const good = notification('mainnet');
    good.state_json.value[4].value = Buffer.from(other, 'hex').toString('base64');
    good.state_json.value[2].value = '9007199254740993';
    Object.assign(good.state_json.value[1], { value: 0 });
    feed.mockResolvedValueOnce(Response.json([bad, { ...good, block_index: 0 }]));
    const [a, b] = await Promise.all([lookup(), lookup('mainnet', other)]);
    expect(a).toMatchObject({ status: 503, found: false, unavailable_sources: ['neo_n3_feed'] });
    expect(b).toMatchObject({
      status: 200,
      ok: true,
      onchain_feed_matches: [{ price: '9007199254740993', round_id: '0', block_index: 0 }],
    });
    expect(feed).toHaveBeenCalledOnce();
  });

  it('does not accept malformed base64 that permissive decoders silently trim', async () => {
    logs([]);
    const row = notification('mainnet');
    row.state_json.value[4].value += '!!!';
    feed.mockResolvedValueOnce(Response.json([row]));
    expect(await lookup()).toMatchObject({ status: 503, ok: false, found: false });
  });

  it.each([
    { 'X-Upstream-Source': 'stale-if-error' },
    { 'X-Edge-Filtered-Fallback': 'contract_notifications' },
    { 'X-Edge-Cache': 'STALE' },
  ])('labels stale or truncated windows as incomplete %o', async (headers) => {
    feed.mockResolvedValueOnce(
      Response.json([], { headers: new Headers(Object.entries(headers)) })
    );
    expect(await lookup()).toMatchObject({
      status: 200,
      found: true,
      partial: true,
      unavailable_sources: ['neo_n3_feed'],
    });
  });

  it('marks both sources unavailable when neither source can be read', async () => {
    db.mockReturnValue(null);
    feed.mockRejectedValueOnce(new Error('offline'));
    expect(await lookup()).toMatchObject({
      status: 503,
      ok: false,
      partial: false,
      found: false,
      unavailable_sources: ['operation_log', 'neo_n3_feed'],
    });
  });

  it('rejects invalid networks and hashes before either read', async () => {
    expect((await lookup('other')).status).toBe(400);
    expect((await lookup('mainnet', 'invalid')).status).toBe(400);
    expect(feed).not.toHaveBeenCalled();
    expect(db).not.toHaveBeenCalled();
  });
});
