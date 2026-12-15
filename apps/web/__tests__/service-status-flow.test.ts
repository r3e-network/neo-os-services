import { gzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { checks, classify } from '@/lib/service-probes';
import { DEFAULT_FEED_SYMBOLS } from '@/lib/feed-defaults';
import { readFeedSnapshot } from '@/lib/feed-snapshot';

function sizes(value: unknown) {
  const json = JSON.stringify(value);
  return { bytes: Buffer.byteLength(json), gzip: gzipSync(json).length };
}

vi.mock('@/lib/operation-logs', () => ({ recordOperationLog: vi.fn() }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

it('checks all six route responses on the non-default network with one shared RPC fan-out', async () => {
  vi.stubEnv('NEXT_PUBLIC_MORPHEUS_NETWORK', 'testnet');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.UTC(2026, 11, 13, 6, 0));
  const network = 'mainnet';
  const now = Math.floor(Date.now() / 1000);
  const records = DEFAULT_FEED_SYMBOLS.map((pair) => ({
    type: 'Struct',
    value: [pair, '1', '5000000', String(now), '', '1'].map((value) => ({ type: 'String', value })),
  }));
  const methods: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      if (init.method === 'GET') return Response.json({ network, ready: true, status: 'ok' });
      const method = JSON.parse(String(init.body)).params[1];
      methods.push(method);
      const item =
        method === 'getAllFeedRecords'
          ? { type: 'Array', value: records }
          : { type: 'Integer', value: '1' };
      return Response.json({ result: { state: 'HALT', stack: [item] } });
    })
  );
  const routes = {
    web: (await import('../app/api/health/route')).GET,
    runtime: (await import('../app/api/runtime/status/route')).GET,
    chain: (await import('../app/api/onchain/state/route')).GET,
    feeds: (await import('../app/api/feeds/status/route')).GET,
    catalog: (await import('../app/api/feeds/catalog/route')).GET,
    providers: (await import('../app/api/providers/route')).GET,
  };
  const totals = { full: 0, compact: 0, fullGzip: 0, compactGzip: 0 };
  await Promise.all(
    checks.map(async ({ key, path }) => {
      const url = new URL(path, 'https://example.test');
      url.searchParams.set('network', network);
      const response = await routes[key](new Request(url));
      const body = await response.json();
      expect(classify(key, network, response.status, body), key).toMatchObject({
        status: 'operational',
      });
      if (key === 'feeds') expect(readFeedSnapshot(body, network)?.fresh).toBe(records.length);
      if (key === 'feeds' || key === 'catalog' || key === 'providers') {
        expect(url.searchParams.get('view')).toBe('status');
        url.searchParams.delete('view');
        const full = await (await routes[key](new Request(url))).json();
        expect(classify(key, network, 200, body)).toEqual(classify(key, network, 200, full));
        if (key === 'feeds') {
          url.searchParams.set('view', 'details');
          const page = await routes.feeds(new Request(url));
          const details = await page.json();
          const bytes = { full: sizes(full), details: sizes(details) };
          console.info('feed detail payload bytes', JSON.stringify(bytes));
          expect(page.headers.get('cache-control')).toBe('no-store');
          expect(page.headers.get('X-RateLimit-Limit')).toBe('30');
          expect(readFeedSnapshot(details, network)).toEqual(readFeedSnapshot(full, network));
          expect(details.configured[0].live).toBeUndefined();
          expect(details.configured[0].chain).toEqual({
            price_display: full.configured[0].chain.price_display,
          });
          expect(bytes.details.bytes).toBeLessThan(bytes.full.bytes / 2);
          expect(bytes.details.gzip).toBeLessThan(bytes.full.gzip);
          url.searchParams.delete('view');
          expect(await (await routes.feeds(new Request(url))).json()).toEqual(full);
          expect(full.configured[0].live).toBeDefined();
          expect(body.configured[0].live).toBeUndefined();
          expect(response.headers.get('cache-control')).toBe('no-store');
          body.configured[0].age_seconds = 999999;
          expect(classify(key, network, 200, body).status).toBe('degraded');
          body.configured[0].age_seconds = full.configured[0].age_seconds;
        }
        totals.full += Buffer.byteLength(JSON.stringify(full));
        totals.compact += Buffer.byteLength(JSON.stringify(body));
        totals.fullGzip += gzipSync(JSON.stringify(full)).length;
        totals.compactGzip += gzipSync(JSON.stringify(body)).length;
      }
      if (key === 'chain') expect(body.neo_n3.datafeed.records).toHaveLength(1);
    })
  );
  console.info('status payload bytes', JSON.stringify(totals));
  expect(totals.compactGzip).toBeLessThan(totals.fullGzip / 2);
  expect(methods).toHaveLength(7);
  expect(new Set(methods).size).toBe(7);
});

it('keeps missing and stale pairs, search fields and expiry consistent in the detail view', async () => {
  const network = 'testnet';
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.UTC(2026, 11, 13, 6, 0));
  const now = Math.floor(Date.now() / 1000);
  const records = DEFAULT_FEED_SYMBOLS.slice(0, 2).map((pair, index) => ({
    type: 'Struct',
    value: [pair, '1', '5000000', String(now - (index ? 1652577 : 1)), '', '1'].map((value) => ({
      type: 'String',
      value,
    })),
  }));
  const rpc = vi.fn(async () =>
    Response.json({ result: { state: 'HALT', stack: [{ type: 'Array', value: records }] } })
  );
  vi.stubGlobal('fetch', rpc);
  const { GET } = await import('../app/api/feeds/status/route');
  const load = async (view: string) => {
    const result = await GET(
      new Request('https://example.test/api/feeds/status?network=' + network + '&view=' + view)
    );
    return result.json();
  };
  const page = await load('details');
  const full = await load('full');
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(page.alerts).toEqual(full.alerts);
  const data = readFeedSnapshot(page, network);
  expect(data).toMatchObject({ fresh: 1, stale: 1, missing: DEFAULT_FEED_SYMBOLS.length - 2 });
  expect(data).toEqual(readFeedSnapshot(full, network));
  expect(data?.rows.find(({ pair }) => pair === 'TWELVEDATA:BRENT-USD')?.sourceSymbol).toBe(
    'XBR/USD'
  );
  expect(readFeedSnapshot(page, 'mainnet')).toBeNull();
  page.configured[0].chain = null;
  expect(readFeedSnapshot(page, network)).toBeNull();
});
