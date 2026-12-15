import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  fetchFeedState,
  fetchOnchainSnapshot,
  fetchOracleState,
  resetOnchainStateCache,
} from '@/lib/onchain-state';
import { getFeedsStatusBody, resetFeedsStatusCache } from '@/lib/feeds-status';

vi.mock('@/lib/networks', () => ({
  getSelectedNetworkKey: (network: string) => network,
  getSelectedNetwork: (network: string) => ({
    network,
    neo_n3: {
      rpc_urls: ['https://one.invalid', 'https://two.invalid'],
      rpc_url: 'https://one.invalid',
      contracts: { morpheus_oracle: network + '-oracle', morpheus_datafeed: network + '-feed' },
      domains: {},
    },
  }),
}));
const start = Date.UTC(2026, 7, 12, 12);
const iso = (ms: number) => new Date(start + ms).toISOString();
const calls: { node: string; method: string; signal: AbortSignal }[] = [];
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
let mode: 'ok' | 'fallback' | 'fail' | 'stall' | 'no-feeds';
let initialPrice: number, secondaryPrice: number;
let primaryOffline: boolean;
function projection(network = 'mainnet') {
  return Promise.all([fetchOracleState(network), fetchFeedState(network)]);
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
  initialPrice = 5;
  secondaryPrice = 9;
  primaryOffline = false;
  mode = 'ok';
  vi.stubGlobal('fetch', async (node: string, init: RequestInit) => {
    const method = JSON.parse(String(init.body)).params[1];
    calls.push({ node, method, signal: init.signal! });
    const primary = node.includes('one.');
    if (primary && primaryOffline) throw Error('primary offline');
    const price = primary ? initialPrice : secondaryPrice;
    if (method === 'updater' && mode === 'stall' && primary) return new Promise(() => {});
    const ms =
      method === 'updater'
        ? 2100
        : method === 'requestFee'
          ? 20
          : method === 'getAllFeedRecords'
            ? 120
            : 5;
    await new Promise((r) => setTimeout(r, ms));
    if (method === 'updater' && (mode === 'fail' || (mode === 'fallback' && primary)))
      throw Error('offline');
    const row = {
      type: 'Struct',
      value: [
        'TWELVEDATA:NEO-USD',
        '1',
        String(price * 1e6),
        String(start / 1000 - 1),
        '',
        '1',
      ].map((value) => ({ type: 'String', value })),
    };
    const item =
      method === 'getAllFeedRecords' && mode !== 'no-feeds'
        ? { type: 'Array', value: [row] }
        : { type: 'Integer', value: String(price) };
    return Response.json({ result: { state: 'HALT', stack: [item] } });
  });
});
afterEach(() => {
  resetOnchainStateCache();
  resetFeedsStatusCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  calls.length = 0;
});

it('serves late-arriving monitor readers before the unrelated updater, preserving actual observation times', async () => {
  const full = fetchOnchainSnapshot('mainnet');
  await tick(500);
  let arrived = 0;
  const burst = Promise.all(Array.from({ length: 30 }, () => projection())).then((rows) => {
    arrived = Date.now() - start;
    return rows;
  });
  await tick(150);
  const [fee, feed] = (await burst)[0];
  const earlier = await getFeedsStatusBody({ network: 'mainnet' });
  await tick(1450);
  const complete = await full;
  const [lateFee, lateFeed] = await projection();
  const current = await getFeedsStatusBody({ network: 'mainnet' });
  const timing = {
    rpc: calls.length,
    projectionWait: arrived - 500,
    first: [fee.generated_at, feed.generated_at],
    after: [lateFee.generated_at, lateFeed.generated_at],
    full: complete.generated_at,
  };
  console.info('slow-updater', JSON.stringify(timing));
  expect(earlier.body.configured[0].live).toEqual(current.body.configured[0].live);
  expect(complete.generated_at).toBe(iso(2100));
  expect(complete.neo_n3.oracle?.updater).toBe('5');
  expect(timing).toMatchObject({
    rpc: 7,
    projectionWait: 0,
    first: [iso(20), iso(120)],
    after: [iso(20), iso(120)],
  });
  expect(vi.getTimerCount()).toBe(0);
});

it('expires each smaller view from its own result, including a warm full snapshot without intermediate readers', async () => {
  const full = fetchOnchainSnapshot('mainnet');
  await tick(2100);
  await full;
  await tick(9919);
  await projection();
  expect(calls).toHaveLength(7);
  initialPrice = 8;
  await tick(1);
  const nextFee = fetchOracleState('mainnet');
  await tick(20);
  const fee = await nextFee;
  const oldFeed = await fetchFeedState('mainnet');
  await tick(80);
  const nextFeed = fetchFeedState('mainnet');
  await tick(120);
  const feed = await nextFeed;
  console.info('component-expiry', {
    reads: calls.length,
    fee: fee.neo_n3.oracle?.request_fee_raw,
    first: oldFeed.neo_n3.datafeed?.records[0].price_display,
    next: feed.neo_n3.datafeed?.records[0].price_display,
  });
  expect(calls.slice(7).map((c) => c.method)).toEqual(['requestFee', 'getAllFeedRecords']);
  expect(fee.neo_n3.oracle?.request_fee_raw).toBe('8');
  expect(oldFeed.neo_n3.datafeed?.records[0].price_display).toBe('5.000000');
  expect(feed.neo_n3.datafeed?.records[0].price_display).toBe('8.000000');
});

it('keeps completion and network boundaries distinct while the full view is pending', async () => {
  const full = fetchOnchainSnapshot('mainnet');
  await tick(50);
  const early = projection(),
    other = projection('testnet');
  await tick(120);
  const [fee, feed] = await early;
  const [testFee, testFeed] = await other;
  await tick(1930);
  await full;
  expect([fee.generated_at, feed.generated_at]).toEqual([iso(20), iso(120)]);
  expect([testFee.generated_at, testFeed.generated_at]).toEqual([iso(70), iso(170)]);
  expect(calls).toHaveLength(9);
});

it('keeps an accepted full response on one node and discards failed attempt observation times', async () => {
  mode = 'fallback';
  const full = fetchOnchainSnapshot('mainnet');
  await tick(4200);
  const complete = await full;
  const [fee, feed] = await projection();
  expect(complete.neo_n3.oracle?.updater).toBe('9');
  expect(fee.neo_n3.oracle?.request_fee_raw).toBe('9');
  expect(feed.neo_n3.datafeed?.records[0].price_display).toBe('9.000000');
  expect(calls).toHaveLength(14);
  expect([fee.generated_at, feed.generated_at]).toEqual([iso(2120), iso(2220)]);
});

it('does not convert failed full attempts into successful standalone snapshots', async () => {
  mode = 'fail';
  const full = fetchOnchainSnapshot('mainnet');
  await tick(4200);
  expect((await full).neo_n3.error).toBeTruthy();
  initialPrice = 8;
  const separate = projection();
  await tick(120);
  const [fee, feed] = await separate;
  expect(calls).toHaveLength(16);
  expect(fee.neo_n3.oracle?.request_fee_raw).toBe('8');
  expect(feed.neo_n3.datafeed?.records[0].price_display).toBe('8.000000');
});

it('separates old and new requests after reset, including on the same node', async () => {
  const full = fetchOnchainSnapshot('mainnet');
  await tick(500);
  resetOnchainStateCache();
  initialPrice = 8;
  const fresh = projection();
  await tick(120);
  const [fee, feed] = await fresh;
  expect(calls).toHaveLength(9);
  await tick(1480);
  await full;
  const current = await projection();
  expect(current).toEqual([fee, feed]);
  expect(fee.neo_n3.oracle?.request_fee_raw).toBe('8');
  expect(feed.neo_n3.datafeed?.records[0].price_display).toBe('8.000000');
});

it('expires a full view when its earliest displayed observation is no longer reusable', async () => {
  const first = fetchOnchainSnapshot('mainnet');
  await tick(2100);
  await first;
  await tick(9919);
  expect((await fetchOnchainSnapshot('mainnet')).neo_n3.oracle?.request_fee_raw).toBe('5');
  initialPrice = 8;
  await tick(1);
  const next = fetchOnchainSnapshot('mainnet');
  await tick(2100);
  const updated = await next;
  expect(updated.neo_n3.oracle?.request_fee_raw).toBe('8');
  expect(updated.neo_n3.datafeed?.records[0].price_display).toBe('8.000000');
  expect(calls).toHaveLength(14);
});

it('keeps a borrowed fee and feed usable after a full failure, without restarting their original TTL', async () => {
  mode = 'fail';
  const full = fetchOnchainSnapshot('mainnet');
  await tick(500);
  const early = projection();
  await tick(3700);
  expect((await full).neo_n3.error).toBeTruthy();
  const [oldFee, oldFeed] = await early;
  expect(oldFee.generated_at).toBe(iso(20));
  expect(oldFeed.generated_at).toBe(iso(120));
  expect(await projection()).toEqual([oldFee, oldFeed]);
  initialPrice = 8;
  await tick(7820);
  const fee = fetchOracleState('mainnet');
  await tick(20);
  expect((await fee).neo_n3.oracle?.request_fee_raw).toBe('8');
  expect((await fetchFeedState('mainnet')).generated_at).toBe(iso(120));
  await tick(80);
  const feed = fetchFeedState('mainnet');
  await tick(120);
  expect((await feed).neo_n3.datafeed?.records[0].price_display).toBe('8.000000');
  expect(calls).toHaveLength(16);
});

it('releases timed-out attempts before a fallback, even when the updater ignores abort', async () => {
  mode = 'stall';
  const full = fetchOnchainSnapshot('mainnet');
  await tick(4000);
  expect(calls.length).toBe(14);
  expect(calls.slice(0, 7).every((c) => c.signal.aborted)).toBe(true);
  await tick(2100);
  expect((await full).neo_n3.oracle?.request_fee_raw).toBe('9');
  const [fee, feed] = await projection();
  expect([fee.generated_at, feed.generated_at]).toEqual([iso(4020), iso(4120)]);
  expect(vi.getTimerCount()).toBe(0);
});

it('separates a previous generation that starts its fallback after reset from new callers', async () => {
  mode = 'stall';
  const older = fetchOnchainSnapshot('mainnet');
  await tick(500);
  resetOnchainStateCache();
  await tick(3501);
  // The old attempt just moved to node two. New reads also need node two.
  primaryOffline = true;
  secondaryPrice = 11;
  const current = projection();
  await tick(120);
  const [fee, feed] = await current;
  await tick(1979);
  const previous = await older;
  console.info('reset-fallback', {
    older: previous.neo_n3.oracle?.request_fee_raw,
    current: fee.neo_n3.oracle?.request_fee_raw,
    quote: feed.neo_n3.datafeed?.records[0].price_display,
  });
  expect(previous.neo_n3.oracle?.request_fee_raw).toBe('9');
  expect(fee.neo_n3.oracle?.request_fee_raw).toBe('11');
  expect(feed.neo_n3.datafeed?.records[0].price_display).toBe('11.000000');
  expect(await projection()).toEqual([fee, feed]);
});

it('discards malformed prices without cancelling the valid fee or pinning failures on recovery', async () => {
  mode = 'no-feeds';
  const full = fetchOnchainSnapshot('mainnet');
  await tick(240);
  expect((await full).neo_n3.error).toBeTruthy();
  const failure = projection();
  await tick(240);
  const [first, fault] = await failure;
  expect(first.neo_n3.oracle?.request_fee_raw).toBe('5');
  expect(fault.neo_n3.error).toBeTruthy();
  mode = 'ok';
  await tick(1999);
  expect(await projection()).toEqual([first, fault]);
  await tick(1);
  const recovery = projection();
  await tick(120);
  const [fee, feed] = await recovery;
  expect(fee).toBe(first);
  expect(feed.neo_n3.datafeed?.records[0].price_display).toBe('5.000000');
});

it('does not reuse settled work beyond the observation TTL when deadlines have not run yet', async () => {
  const full = fetchOnchainSnapshot('mainnet');
  await tick(500);
  // A suspended runtime can wake after the wall-clock budget, before its timers fire.
  vi.setSystemTime(start + 12500);
  initialPrice = 8;
  const fresh = projection();
  await tick(120);
  const [fee, feed] = await fresh;
  await tick(1480);
  await full;
  expect(fee.neo_n3.oracle?.request_fee_raw).toBe('8');
  expect(feed.neo_n3.datafeed?.records[0].price_display).toBe('8.000000');
  expect(calls).toHaveLength(9);
  expect(await projection()).toEqual([fee, feed]);
});

it('rechecks all views if the clock moves behind a cached observation', async () => {
  const full = fetchOnchainSnapshot('mainnet');
  await tick(2100);
  await full;
  const before = await getFeedsStatusBody({ network: 'mainnet' });
  expect(calls).toHaveLength(7);
  vi.setSystemTime(start - 60_000);
  initialPrice = 8;
  const status = getFeedsStatusBody({ network: 'mainnet' });
  const readers = Promise.all(Array.from({ length: 30 }, () => projection()));
  const snapshot = fetchOnchainSnapshot('mainnet');
  await tick(2100);
  const { body, cache } = await status;
  expect(cache).toBe('miss');
  expect(before.body.fresh_configured_pair_count).toBe(1);
  expect(body.generated_at).not.toBe(before.body.generated_at);
  const row = body.configured.find((item) => item.pair === 'TWELVEDATA:NEO-USD');
  expect(row).toMatchObject({ fresh: false, status: 'stale' });
  const [fee, feed] = (await readers)[0];
  expect(fee.neo_n3.oracle?.request_fee_raw).toBe('8');
  expect(feed.neo_n3.datafeed?.records[0].price_display).toBe('8.000000');
  expect((await snapshot).neo_n3.oracle?.updater).toBe('8');
  expect(await projection()).toEqual([fee, feed]);
  expect(calls).toHaveLength(14);
});

it('does not extend a previous failure cooldown when the clock moves back', async () => {
  mode = 'fail';
  const first = fetchOnchainSnapshot('mainnet');
  await tick(4200);
  expect((await first).neo_n3.error).toBeTruthy();
  mode = 'ok';
  vi.setSystemTime(start - 60_000);
  const retry = fetchOnchainSnapshot('mainnet');
  await tick(2100);
  expect((await retry).neo_n3.error).toBeNull();
  expect(calls).toHaveLength(21);
});

it('does not cache an observation that spans a backward clock adjustment', async () => {
  const original = fetchOnchainSnapshot('mainnet');
  await tick(500);
  vi.setSystemTime(start - 60_000);
  initialPrice = 8;
  await tick(1600);
  expect((await original).neo_n3.oracle?.updater).toBe('5');
  vi.setSystemTime(start + 2200);
  const next = fetchOnchainSnapshot('mainnet');
  await tick(2100);
  expect((await next).neo_n3.oracle?.updater).toBe('8');
  expect(calls).toHaveLength(14);
});
