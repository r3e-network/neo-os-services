import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GET } from '../app/api/onchain/aggregate/route';
import { fetchOracleState, resetOnchainStateCache } from '../lib/onchain-state';
import { dashboardFeeds } from '../lib/dashboard-feeds';
import { DEFAULT_FEED_SYMBOLS } from '../lib/feed-defaults';

vi.hoisted(() => {
  process.env.MORPHEUS_NETWORK = 'testnet';
  process.env.NEXT_PUBLIC_MORPHEUS_NETWORK = 'testnet';
});
const now = Date.UTC(2026, 7, 12, 12, 0, 0, 750);
const methods: string[] = [];
const [neo, gas] = DEFAULT_FEED_SYMBOLS;
let fail = '';
let probes = 0;
const read = (query = 'view=monitor', network = 'mainnet') =>
  GET(new Request('http://localhost/api/onchain/aggregate?network=' + network + '&' + query));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  vi.stubEnv('MORPHEUS_FEED_STALE_AFTER_SEC', '2700');
  methods.length = probes = 0;
  fail = '';
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (!init.body) {
      probes++;
      return Response.json({
        network: fail !== 'runtime' && url.includes('mainnet') ? 'mainnet' : 'testnet',
        ready: true,
        status: 'ok',
      });
    }
    const method = JSON.parse(String(init.body)).params[1];
    methods.push(method);
    if (fail === method || fail === 'both') throw new Error('Unavailable method');
    const feeds = DEFAULT_FEED_SYMBOLS.map((pair, i) => {
      const age = i === 0 ? 5000 : i * 2 + 40;
      const price = i === 0 ? '6435000' : i === 1 ? '2150000' : String(i * 1000001);
      return {
        type: 'Struct',
        value: [pair, '1', price, String(Math.floor(now / 1000) - age), '', '1'].map((value) => ({
          type: 'String',
          value,
        })),
      };
    });
    const item =
      method === 'getAllFeedRecords'
        ? { type: 'Array', value: feeds }
        : { type: 'Integer', value: '101' };
    return Response.json({ result: { state: 'HALT', stack: [item] } });
  });
});

afterEach(() => {
  resetOnchainStateCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each(['mainnet', 'testnet'])(
  'compares cold full and monitor responses on %s',
  async (network) => {
    for (const view of ['full', 'monitor']) {
      resetOnchainStateCache();
      methods.length = probes = 0;
      const res = await read(view === 'full' ? 'limit=50' : 'view=monitor', network);
      const raw = await res.text();
      const body = JSON.parse(raw);
      console.info(
        'monitor-cost',
        JSON.stringify({
          network,
          view,
          rpc: methods.length,
          probes,
          bytes: Buffer.byteLength(raw),
          gzip: gzipSync(raw).length,
        })
      );
      if (process.env.MONITOR_FIXTURES)
        writeFileSync(join(process.env.MONITOR_FIXTURES, network + '-' + view + '.json'), raw);
      expect(res.status).toBe(200);
      expect(body.onchainState.network).toBe(network);
      expect(body.runtimeStatus.runtime.status).toBe('operational');
      expect(probes).toBe(1);
      expect(body.quotes[neo].price).toBeNull();
      expect(body.quotes[gas].price).toBe(2.15);
      const { feeds } = dashboardFeeds(body.quotes, body.generated_at, now);
      expect(feeds.size).toBe(DEFAULT_FEED_SYMBOLS.length);
      expect(feeds.get(neo)?.state).toBe('Stale');
      expect(feeds.get(gas)?.state).toBe('Fresh');
      if (view === 'full') {
        expect(methods).toHaveLength(7);
        expect(body.providers.length).toBeGreaterThan(0);
        expect(body.onchainState.neo_n3.datafeed.records).toHaveLength(DEFAULT_FEED_SYMBOLS.length);
      } else {
        expect(methods.sort()).toEqual(['getAllFeedRecords', 'requestFee']);
        expect(body).not.toHaveProperty('providers');
        expect(body).not.toHaveProperty('networkConfig');
        expect(body.onchainState.neo_n3.datafeed).not.toHaveProperty('records');
        expect(body.quotes[gas]).not.toHaveProperty('price_units');
        expect(body.onchainState.neo_n3.oracle.request_fee_display).toBe('0.00000101 GAS');
      }
    }
  }
);

it('shares cold monitor reads and reuses the request fee when moving from Oracle', async () => {
  await Promise.all(Array.from({ length: 40 }, () => read()));
  expect(methods.sort()).toEqual(['getAllFeedRecords', 'requestFee']);
  expect(probes).toBe(1);
  resetOnchainStateCache();
  methods.length = 0;
  await fetchOracleState('mainnet');
  await read();
  expect(methods).toEqual(['requestFee', 'getAllFeedRecords']);
});

it('uses a completed full snapshot and keeps quote selection independent of limit', async () => {
  await read('limit=1');
  const res = await read('view=monitor&limit=1&pairs=GAS-USD');
  const body = await res.json();
  expect(methods).toHaveLength(7);
  expect(Object.keys(body.quotes)).toEqual([gas]);
  expect(res.headers.get('cache-control')).toBe('public, s-maxage=5, stale-while-revalidate=10');
  expect(body.onchainState.neo_n3.datafeed).not.toHaveProperty('records');
});

it.each(['requestFee', 'getAllFeedRecords'])(
  'keeps the other source available if %s fails',
  async (method) => {
    fail = method;
    const res = await read();
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(body.onchainState.neo_n3.oracle !== null).toBe(method !== 'requestFee');
    expect(body.onchainState.neo_n3.datafeed !== null).toBe(method !== 'getAllFeedRecords');
    expect(body.quotes[gas].price).toBe(method === 'requestFee' ? 2.15 : null);
    expect(body.onchainState.partial).toBe(true);
    vi.setSystemTime(now + 2001);
    fail = '';
    methods.length = 0;
    const recovered = await (await read()).json();
    expect(recovered.onchainState.partial).toBe(false);
    expect(methods).toEqual([method]);
  }
);

it('does not sample unrelated registry methods or share across networks', async () => {
  fail = 'updater';
  const [a, b] = await Promise.all([read(), read('view=monitor', 'testnet')]);
  expect((await a.json()).onchainState.network).toBe('mainnet');
  expect((await b.json()).onchainState.network).toBe('testnet');
  expect(methods).toHaveLength(4);
  expect(methods).not.toContain('updater');
});

it('keeps the independent observation times after an earlier fee check', async () => {
  await fetchOracleState('mainnet');
  vi.setSystemTime(now + 7000);
  const body = await (await read()).json();
  expect(body.onchainState.neo_n3.oracle.observed_at).toBe(new Date(now).toISOString());
  expect(body.onchainState.neo_n3.datafeed.observed_at).toBe(new Date(now + 7000).toISOString());
  vi.setSystemTime(now + 12001);
  methods.length = 0;
  const next = await (await read()).json();
  expect(methods).toEqual(['requestFee']);
  expect(next.onchainState.neo_n3.datafeed.observed_at).toBe(
    body.onchainState.neo_n3.datafeed.observed_at
  );
});

it('keeps stale prices out of the response cache and the usable price field', async () => {
  const res = await read('view=monitor&pairs=NEO-USD');
  expect(res.headers.get('cache-control')).toBe('no-store');
  const body = await res.json();
  expect(body.quotes[neo]).toMatchObject({
    status: 'stale',
    price: null,
    price_display: '6.435000',
  });
});

it('does not advertise the wrong runtime network as operational or cache that response', async () => {
  fail = 'runtime';
  const res = await read('view=monitor&pairs=GAS-USD');
  const body = await res.json();
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(body.runtimeStatus.runtime.status).not.toBe('operational');
  expect(body.quotes[gas].price).toBe(2.15);
});

it('marks a full outage without claiming any usable feeds or fee', async () => {
  fail = 'both';
  const res = await read();
  const body = await res.json();
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(body.onchainState.neo_n3).toEqual({
    oracle: null,
    datafeed: null,
    error: 'On-chain state unavailable',
  });
  expect(body.quotes[gas]).toEqual({ status: 'unavailable', price: null });
});

it('validates monitor requests before starting either source', async () => {
  expect((await read('view=monitor&limit=201')).status).toBe(400);
  expect((await read('view=monitor', 'unknown')).status).toBe(400);
  expect(methods).toHaveLength(0);
  expect(probes).toBe(0);
});

it('stops one shared probe when full and compact dashboards disconnect', async () => {
  const origin = 'http://localhost/api/onchain/aggregate?network=mainnet';
  const first = new AbortController();
  const second = new AbortController();
  const rpc = globalThis.fetch;
  let transport: AbortSignal | null = null;
  const cancelBody = vi.fn();
  let respond!: (response: Response) => void;
  const late = new Promise<Response>((resolve) => {
    respond = resolve;
  });
  const health = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
    transport = init?.signal ?? null;
    return late;
  });
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    init?.body ? rpc(input, init) : health(input, init)
  );
  const full = GET(new Request(origin, { signal: first.signal }));
  const compact = GET(new Request(origin + '&view=monitor', { signal: second.signal }));
  expect(health).toHaveBeenCalledTimes(1);
  first.abort();
  expect((await full).status).toBe(499);
  expect(transport).toHaveProperty('aborted', false);
  second.abort();
  expect((await compact).status).toBe(499);
  expect(transport).toHaveProperty('aborted', true);
  respond(new Response(new ReadableStream({ cancel: cancelBody })));
  await vi.waitFor(() => expect(cancelBody).toHaveBeenCalledOnce());
  const active = methods.length;
  for (const path of [origin, origin + '&view=monitor']) {
    const skipped = await GET(new Request(path, { signal: second.signal }));
    expect(skipped.status).toBe(499);
    expect(skipped.headers.get('cache-control')).toBe('no-store');
  }
  expect(health).toHaveBeenCalledTimes(1);
  expect(methods.length).toBe(active);
});
