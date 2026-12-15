import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as freshness from '@/lib/feed-freshness';
import { GET as quote } from '../app/api/feeds/[symbol]/route';
import { GET as aggregate } from '../app/api/onchain/aggregate/route';
import { buildFeedsStatusBody } from '../lib/feeds-status';
import { fetchOnchainState, fetchOracleState, resetOnchainStateCache } from '../lib/onchain-state';

vi.hoisted(() => {
  process.env.MORPHEUS_NETWORK = 'testnet';
  process.env.NEXT_PUBLIC_MORPHEUS_NETWORK = 'testnet';
});
const runtime = vi.hoisted(() => vi.fn(async () => ({ runtime: { status: 'operational' } })));
vi.mock('@/lib/runtime-status', () => ({ buildRuntimeStatusSnapshotForNetwork: runtime }));

const now = Date.UTC(2026, 7, 12, 12, 0, 0, 750);
const pair = 'TWELVEDATA:NEO-USD';
function row(symbol = pair, age = 10, price = '5000000') {
  return {
    type: 'Struct',
    value: [symbol, '1', price, String(Math.floor(now / 1000) - age), '', '1'].map((value) => ({
      type: 'String',
      value,
    })),
  };
}
const single = (network = 'mainnet') =>
  quote(new Request('http://localhost/api/feeds/NEO-USD?network=' + network), {
    params: Promise.resolve({ symbol: 'NEO-USD' }),
  });
const batch = () =>
  aggregate(
    new Request('http://localhost/api/onchain/aggregate?network=mainnet&limit=1&pairs=NEO-USD')
  );
const status = () => buildFeedsStatusBody({ network: 'mainnet' });
const methods: string[] = [];
let rows: ReturnType<typeof row>[];
let fail: string | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  vi.stubEnv('MORPHEUS_FEED_STALE_AFTER_SEC', '2700');
  methods.length = 0;
  rows = [row()];
  fail = undefined;
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const method = JSON.parse(String(init.body)).params[1];
    methods.push(method);
    if (method === fail) throw new Error('unavailable method');
    const item =
      method === 'getAllFeedRecords'
        ? { type: 'Array', value: rows }
        : { type: 'Integer', value: '1' };
    return Response.json({ result: { state: 'HALT', stack: [item] } });
  });
});

afterEach(() => {
  resetOnchainStateCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('serves concurrent quote and status reads with one RPC', async () => {
  const results = await Promise.all(
    Array.from({ length: 60 }, async (_, i) =>
      i % 2 ? (await (await single()).json()).price : (await status()).fresh_configured_pair_count
    )
  );
  console.info(
    'rpc-count',
    JSON.stringify({ case: 'quotes', requests: results.length, reads: methods.length })
  );
  expect(results).toEqual(Array.from({ length: 60 }, (_, i) => (i % 2 ? 5 : 1)));
  expect(methods).toEqual(['getAllFeedRecords']);
  await single('testnet');
  expect(methods).toHaveLength(2);
});

it('shares concurrent reads with the fee and full views', async () => {
  await Promise.all([
    status(),
    fetchOracleState('mainnet'),
    fetchOnchainState(1, 'mainnet'),
    single(),
  ]);
  console.info('rpc-count', JSON.stringify({ case: 'mixed', requests: 4, reads: methods.length }));
  expect(methods).toHaveLength(7);
  expect(new Set(methods).size).toBe(7);
});

it('keeps feed reads available if the Oracle fails', async () => {
  fail = 'updater';
  const [full, one, summary] = await Promise.all([
    fetchOnchainState(1, 'mainnet'),
    single(),
    status(),
  ]);
  expect(full.neo_n3.error).toBeTruthy();
  expect(await one.json()).toMatchObject({ status: 'ok', price: 5 });
  expect(summary.fresh_configured_pair_count).toBe(1);
});

it('pages only the returned records, never the lookup', async () => {
  rows = [...Array.from({ length: 205 }, (_, i) => row('PAIR-' + i, 1)), row()];
  const body = await (await batch()).json();
  expect(body.onchainState.neo_n3.datafeed.records).toHaveLength(1);
  expect(body.onchainState.neo_n3.datafeed.pair_count).toBe(206);
  expect(body.quotes[pair]).toMatchObject({ status: 'ok', price: 5 });
  expect(await (await single()).json()).toMatchObject({ status: 'ok', price: 5 });
  expect((await status()).fresh_configured_pair_count).toBe(1);
  expect(methods).toHaveLength(7);
});

it('uses the newest alias across all three views', async () => {
  rows = [row(), row('BINANCE-SPOT:NEO-USD', 1, '3000000')];
  expect(await (await single()).json()).toMatchObject({ price: 3 });
  expect((await (await batch()).json()).quotes[pair].price).toBe(3);
  expect((await status()).configured.find((x) => x.pair === pair)?.live).toMatchObject({
    price: 3,
  });
});

it.each(['bad', '0', '-1'])('does not report %s units as live', async (price) => {
  rows = [row(pair, 1, price)];
  expect(await (await single()).json()).toMatchObject({ status: 'unavailable' });
  expect((await status()).fresh_configured_pair_count).toBe(0);
});

it('isolates an unrepresentable timestamp to its own pair', async () => {
  rows = [row('TWELVEDATA:BTC-USD', -1e16), row()];
  expect(await (await single()).json()).toMatchObject({ price: 5 });
  expect((await status()).fresh_configured_pair_count).toBe(1);
});

it('does not cache degraded runtime evidence even when all quotes are fresh', async () => {
  rows = [row(pair, 10)];
  runtime.mockResolvedValueOnce({ runtime: { status: 'degraded' } });
  const response = await batch();
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
});

it('caps shared and browser cache windows at the first stale second', async () => {
  rows = [row(pair, 2693)];
  expect((await single()).headers.get('cache-control')).toBe('public, max-age=7');
  expect((await batch()).headers.get('cache-control')).toBe(
    'public, s-maxage=5, stale-while-revalidate=2'
  );
  vi.setSystemTime(now + 7000);
  for (const response of [await single(), await batch()])
    expect(response.headers.get('cache-control')).toBe('no-store');
  vi.setSystemTime(now + 7250);
  expect(await (await single()).json()).toMatchObject({ status: 'stale' });
  expect((await (await batch()).json()).quotes[pair].price).toBeNull();
  expect((await status()).configured.find((x) => x.pair === pair)?.live).toMatchObject({
    price: null,
    error: 'stale',
  });
});

it('releases a failed full view without aborting the remaining feed consumer', async () => {
  const rpc = globalThis.fetch;
  const signals: AbortSignal[] = [];
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  fail = 'updater';
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const method = JSON.parse(String(init.body)).params[1];
    if (method === 'getAllFeedRecords' && !signals.length) {
      signals.push(init.signal!);
      await gate;
      init.signal?.throwIfAborted();
    }
    return rpc(url, init);
  });
  const summary = status();
  const full = await fetchOnchainState(1, 'mainnet');
  expect(full.neo_n3.error).toBeTruthy();
  expect(signals[0].aborted).toBe(false);
  resume();
  expect((await summary).fresh_configured_pair_count).toBe(1);
  expect(signals[0].aborted).toBe(true);
});

it('never joins a previous generation after a reset or restores it on late completion', async () => {
  const rpc = globalThis.fetch;
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let count = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const result = rpc(url, init);
    if (++count === 1) await gate;
    return result;
  });
  const previous = status();
  resetOnchainStateCache();
  rows = [row(pair, 1, '8000000')];
  expect(await (await single()).json()).toMatchObject({ price: 8 });
  resume();
  expect((await previous).configured.find((x) => x.pair === pair)?.live).toMatchObject({
    price: 5,
  });
  expect(await (await single()).json()).toMatchObject({ price: 8 });
  expect(count).toBe(2);
});

it('stops caching at UTC midnight even with ample freshness left', async () => {
  vi.setSystemTime(Date.UTC(2026, 7, 12, 23, 59, 59, 750));
  rows = [row(pair, -43199)];
  for (const response of [await single(), await batch()]) {
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json();
    expect(body.quotes?.[pair]?.status ?? body.status).toBe('ok');
  }
});

it.each([' ', 'TWELVEDATA:', 'binance-spot:', 'COINBASE-SPOT:  '])(
  'rejects a missing symbol in "%s" before reading a default price',
  async (symbol) => {
    const response = await quote(
      new Request('http://localhost/api/feeds/' + encodeURIComponent(symbol)),
      {
        params: Promise.resolve({ symbol }),
      }
    );
    const body = await response.json();
    console.info('quote-empty', {
      symbol,
      status: response.status,
      price: body.price,
      rpc: methods.length,
    });
    expect(response.status).toBe(400);
    expect(body.error_code).toBe('INVALID_FEED_SYMBOL');
    expect(body.price).toBeUndefined();
    expect(methods).toHaveLength(0);
  }
);

it('never assigns the newest empty provider record to NEO in single, aggregate or status reads', async () => {
  rows = [row(), row('TWELVEDATA:', 1, '99000000')];
  const price = (await (await single()).json()).price;
  const batchPrice = (await (await batch()).json()).quotes[pair].price;
  const chain = (await status()).configured.find((x) => x.pair === pair)?.live;
  console.info('named-record', { price, batchPrice, chain });
  expect([price, batchPrice]).toEqual([5, 5]);
  expect(chain).toMatchObject({ price: 5 });
});

it('rejects incomplete provider names in aggregates before starting a snapshot', async () => {
  const response = await aggregate(
    new Request('http://localhost/api/onchain/aggregate?pairs=BTC-USD,TWELVEDATA:')
  );
  console.info('aggregate-empty', { status: response.status, rpc: methods.length });
  expect(response.status).toBe(400);
  expect(methods).toHaveLength(0);
});

it('classifies a repeated aggregate pair only once across aliases and casing', async () => {
  const classify = vi.spyOn(freshness, 'classifyFeedAge');
  try {
    const names = [
      'NEO-USD',
      'twelvedata:neo-usd',
      'COINBASE-SPOT:Neo-USD',
      'binance-spot:NEO-USD',
    ];
    const raw = Array.from({ length: 128 }, (_, i) => names[i % names.length]).join(',');
    const response = await aggregate(
      new Request('http://localhost/api/onchain/aggregate?pairs=' + encodeURIComponent(raw))
    );
    const { quotes } = await response.json();
    console.info('aggregate-duplicates', {
      pairs: 128,
      keys: Object.keys(quotes).length,
      classifications: classify.mock.calls.length,
    });
    expect(Object.keys(quotes)).toEqual([pair]);
    expect(quotes[pair]).toMatchObject({ status: 'ok', price: 5 });
    expect(classify).toHaveBeenCalledTimes(1);
  } finally {
    classify.mockRestore();
  }
});
