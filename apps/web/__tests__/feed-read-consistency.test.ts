import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GET as price } from '../app/api/feeds/[symbol]/route';
import { GET as summary } from '../app/api/feeds/status/route';
import { GET as aggregate } from '../app/api/onchain/aggregate/route';
import { DEFAULT_FEED_SYMBOLS } from '../lib/feed-defaults';
import * as freshness from '../lib/feed-freshness';
import { readFeedSnapshot } from '../lib/feed-snapshot';
import { getFeedsStatusBody, resetFeedsStatusCache } from '../lib/feeds-status';
import { fetchOnchainSnapshot, resetOnchainStateCache } from '../lib/onchain-state';
import { resetRateLimitMap } from '../lib/rate-limit';
import { recordOperationLog } from '../lib/operation-logs';

// The route modules read the default network at import time, before
// beforeEach can install the per-test environment.
vi.hoisted(() => {
  vi.stubEnv('NEXT_PUBLIC_MORPHEUS_NETWORK', 'testnet');
});

vi.mock('@/lib/operation-logs', () => ({ recordOperationLog: vi.fn() }));

const now = Date.UTC(2026, 7, 12, 12, 0, 0, 750);
const symbol = DEFAULT_FEED_SYMBOLS[0];
const request = (path: string) => new Request('http://localhost/api/' + path);
const quote = () =>
  price(request('feeds/NEO-USD?network=mainnet'), {
    params: Promise.resolve({ symbol: 'NEO-USD' }),
  });
const monitor = () => aggregate(request('onchain/aggregate?network=mainnet&view=monitor'));
const status = (view = 'status', network = 'mainnet') =>
  summary(request('feeds/status?network=' + network + '&view=' + view));
const load = () => getFeedsStatusBody({ network: 'mainnet' });

let value: number, age: number, fail: boolean;
const methods: string[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  vi.stubEnv('MORPHEUS_FEED_STALE_AFTER_SEC', '2700');
  vi.stubEnv('NEXT_PUBLIC_MORPHEUS_NETWORK', 'testnet');
  value = 5;
  age = 30;
  fail = false;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (!init.body)
      return Response.json({
        network: url.includes('mainnet') ? 'mainnet' : 'testnet',
        ready: true,
        status: 'ok',
      });
    const method = JSON.parse(String(init.body)).params[1];
    methods.push(method);
    if (fail) throw new Error('unavailable');
    const records = DEFAULT_FEED_SYMBOLS.map((pair) => ({
      type: 'Struct',
      value: [
        pair,
        '1',
        String(value * 1000000),
        String(Math.floor(now / 1000) - age),
        '',
        '1',
      ].map((value) => ({ type: 'String', value })),
    }));
    const item =
      method === 'getAllFeedRecords'
        ? { type: 'Array', value: records }
        : { type: 'Integer', value: '1' };
    return Response.json({ result: { state: 'HALT', stack: [item] } });
  });
});
afterEach(() => {
  resetOnchainStateCache();
  resetFeedsStatusCache();
  resetRateLimitMap();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  methods.length = 0;
});

it('switches all status views to a newer full snapshot, even within the same millisecond', async () => {
  age = 3000;
  const prior = await (await status('details')).json();
  value = 8;
  age = 1;
  await fetchOnchainSnapshot('mainnet');
  const latest = await (await quote()).json();
  const pages = await Promise.all(
    ['full', 'status', 'details'].map(async (view) => (await status(view)).json())
  );
  const rows = pages.map((page) => readFeedSnapshot(page, 'mainnet')?.rows[0]);
  console.info('feed-update', {
    previous: prior.status,
    latest: latest.price,
    status: rows.map((row) => [row?.price, row?.status]),
    rpc: methods.length,
  });
  expect(prior.status).toBe('degraded');
  expect(latest.price).toBe(8);
  expect(rows.map((row) => [row?.price, row?.status])).toEqual(
    Array(3).fill(['8.000000', 'fresh'])
  );
  expect(methods).toHaveLength(8);
});

it('tracks a newer round, failure, and recovery already observed by a quote', async () => {
  const next = async (time: number) => {
    vi.setSystemTime(now + time);
    const last = await (await quote()).json();
    const page = await (await status('details')).json();
    return [last.price ?? null, readFeedSnapshot(page, 'mainnet')?.rows[0]?.price ?? null];
  };
  const result = [await next(0)];
  value = 7;
  result.push(await next(12000));
  fail = true;
  result.push(await next(24000));
  fail = false;
  value = 9;
  result.push(await next(26000));
  console.info('feed-recovery', JSON.stringify(result));
  expect(result).toEqual([
    [5, '5.000000'],
    [7, '7.000000'],
    [null, null],
    [9, '9.000000'],
  ]);
});

it('never joins an older status calculation after the chain cache is reset', async () => {
  const older = load();
  resetOnchainStateCache();
  value = 9;
  const current = await load();
  const previous = await older;
  expect(previous.body.configured[0].live).toMatchObject({ price: 5 });
  expect(current.body.configured[0].live).toMatchObject({ price: 9 });
  expect((await load()).body).toBe(current.body);
  expect(methods).toHaveLength(2);
});

it('reuses the same age evidence during a burst, keeping expiry and per-request HTTP budgets distinct', async () => {
  age = 2699;
  const classify = vi.spyOn(freshness, 'classifyFeedAge');
  const responses = await Promise.all(
    Array.from({ length: 20 }, () => [quote(), monitor(), status('details')]).flat()
  );
  const count = classify.mock.calls.length;
  const payloads = new Set(
    vi.mocked(recordOperationLog).mock.calls.map(([input]) => input.responsePayload)
  );
  console.info('feed-burst', {
    requests: responses.length,
    reads: methods.length,
    ageClassifications: count,
    projections: payloads.size,
  });
  expect(methods.sort()).toEqual(['getAllFeedRecords', 'requestFee']);
  expect(responses[0].headers.get('cache-control')).toBe('public, max-age=1');
  expect(responses[2].headers.get('X-RateLimit-Remaining')).toBe('29');
  expect(responses[59].headers.get('X-RateLimit-Remaining')).toBe('10');
  expect(vi.mocked(recordOperationLog)).toHaveBeenCalledTimes(20);
  expect(await responses[2].json()).toEqual(await responses[59].json());
  vi.setSystemTime(now + 249);
  expect((await quote()).headers.get('cache-control')).toBe('public, max-age=1');
  vi.setSystemTime(now + 250);
  expect((await quote()).headers.get('cache-control')).toBe('public, max-age=1');
  vi.setSystemTime(now + 251);
  expect((await quote()).headers.get('cache-control')).toBe('no-store');
  vi.setSystemTime(now + 1250);
  expect((await (await quote()).json()).status).toBe('stale');
  expect((await (await monitor()).json()).quotes[symbol].price).toBeNull();
  expect((await (await status('details')).json()).fresh_configured_pair_count).toBe(0);
  expect(count).toBe(DEFAULT_FEED_SYMBOLS.length);
  expect(payloads.size).toBe(1);
});

it('preserves the 30 s status-only budget, including after reads on another network', async () => {
  const initial = await load();
  value = 9;
  const other = await (await status('status', 'testnet')).json();
  expect(other.configured[0].chain.price_display).toBe('9.000000');
  vi.setSystemTime(now + 29999);
  expect((await load()).body).toBe(initial.body);
  expect(methods).toEqual(['getAllFeedRecords', 'getAllFeedRecords']);
  vi.setSystemTime(now + 30000);
  expect((await load()).body.configured[0].live).toMatchObject({ price: 9 });
  expect(methods).toHaveLength(3);
});

it('lets a failed full snapshot leave an independent feed projection alone', async () => {
  const initial = await load();
  fail = true;
  expect((await fetchOnchainSnapshot('mainnet')).neo_n3.error).toBeTruthy();
  expect((await load()).body).toBe(initial.body);
  fail = false;
  vi.setSystemTime(now + 2500);
  value = 8;
  expect((await load()).body).toBe(initial.body);
  await fetchOnchainSnapshot('mainnet');
  expect((await load()).body.configured[0].live).toMatchObject({ price: 8 });
});

it('does not restore or invalidate an active projection when a superseded full read settles', async () => {
  const rpc = globalThis.fetch;
  let release!: () => void;
  const delayed = new Promise<void>((r) => {
    release = r;
  });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const result = rpc(url, init);
    if (JSON.parse(String(init.body)).params[1] === 'updater') await delayed;
    return result;
  });
  const old = fetchOnchainSnapshot('mainnet');
  resetOnchainStateCache();
  value = 9;
  const current = await load();
  release();
  expect((await old).neo_n3.datafeed?.records[0].price_display).toBe('5.000000');
  expect((await load()).body).toBe(current.body);
  expect(current.body.configured[0].live).toMatchObject({ price: 9 });
  expect(methods).toHaveLength(8);
});

it('rechecks future-dated rows only once the clock reaches their first usable second', async () => {
  age = -1;
  const earlier = await load();
  expect(earlier.body.fresh_configured_pair_count).toBe(0);
  vi.setSystemTime(now + 249);
  expect((await load()).body).toBe(earlier.body);
  vi.setSystemTime(now + 250);
  const single = (await (await quote()).json()).status;
  const updated = await load();
  console.info('clock-recovery', {
    single,
    fresh: updated.body.fresh_configured_pair_count,
    reads: methods.length,
  });
  expect(single).toBe('ok');
  expect(updated.body.fresh_configured_pair_count).toBe(32);
  expect(methods).toHaveLength(1);
});

it('keeps the encoded variants distinct and returns a new response stream to every caller', async () => {
  const views = ['status', 'details', 'full', 'unrecognized', 'status', 'details'];
  const responses = await Promise.all(views.map((view) => status(view)));
  const pages = await Promise.all(responses.map((r) => r.json()));
  const projections = vi
    .mocked(recordOperationLog)
    .mock.calls.map(([input]) => input.responsePayload);
  expect(new Set(projections).size).toBe(3);
  expect(pages[0].configured[0]).not.toHaveProperty('descriptor');
  expect(pages[1].configured[0].descriptor.sourceSymbol).toBe('NEO/USD');
  expect(pages[1].configured[0]).not.toHaveProperty('live');
  expect(pages[2].configured[0].live.price).toBe(5);
  expect(pages[3]).toEqual(pages[2]);
  expect(pages[4]).toEqual(pages[0]);
  expect(pages[5]).toEqual(pages[1]);
  expect(methods).toHaveLength(1);
  responses.forEach((r, i) => {
    expect(r.headers.get('content-type')).toBe('application/json');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('X-RateLimit-Remaining')).toBe(String(29 - i));
  });
});

it('joins a replacement feed request and avoids the stale status body while it is pending', async () => {
  await load();
  value = 11;
  vi.setSystemTime(now + 12000);
  const rpc = globalThis.fetch;
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    await gate;
    return rpc(url, init);
  });
  const replacement = monitor();
  const pages = Promise.all(Array.from({ length: 20 }, () => load()));
  release();
  expect((await (await replacement).json()).quotes[symbol].price).toBe(11);
  const results = await pages;
  expect(results.filter((x) => x.cache === 'miss')).toHaveLength(1);
  expect(results.every((x) => x.body === results[0].body)).toBe(true);
  expect(results[0].body.configured[0].live).toMatchObject({ price: 11 });
  expect(methods.filter((x) => x === 'getAllFeedRecords')).toHaveLength(2);
});
