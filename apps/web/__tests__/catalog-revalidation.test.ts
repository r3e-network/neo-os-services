import { afterEach, expect, it, vi } from 'vitest';
import { GET as catalog } from '@/app/api/feeds/catalog/route';
import { GET as providers } from '@/app/api/providers/route';
import { checks } from '@/lib/service-probes';
import { createStatusChecks, type StatusReport } from '@/lib/status-checks';

const origin = 'https://local.invalid';
const cache = 'public, max-age=300, stale-while-revalidate=600';

function read(path: string, condition?: string, method = 'GET') {
  const request = new Request(origin + path, {
    method,
    headers: condition ? { 'If-None-Match': condition } : undefined,
  });
  return path.startsWith('/api/providers') ? providers(request) : catalog(request);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(['/api/providers', '/api/providers?view=status', '/api/feeds/catalog?view=status'])(
  'revalidates %s and isolates per-request responses',
  async (path) => {
    const response = await read(path);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe(cache);
    const tag = response.headers.get('etag')!;
    expect(tag).toMatch(/^W\/"[^"]+"$/);
    const bytes = await response.text();
    response.headers.set('cache-control', 'no-store');
    for (const condition of [tag, '"old", ' + tag.slice(2), '*']) {
      const match = await read(path, condition);
      expect(match.status).toBe(304);
      expect(match.body).toBeNull();
      expect(match.headers.get('etag')).toBe(tag);
      expect(match.headers.get('cache-control')).toBe(cache);
    }
    const changed = await read(path, '"old"');
    expect(changed.status).toBe(200);
    expect(await changed.text()).toBe(bytes);
    const head = await read(path, undefined, 'HEAD');
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect(head.headers.get('etag')).toBe(tag);
  }
);

it('validates network overrides before reusing a matching provider view', async () => {
  const compact = await read('/api/providers?network=mainnet&view=status');
  const tag = compact.headers.get('etag')!;
  const invalid = await read('/api/providers?network=unknown&view=status', tag);
  expect(invalid.status).toBe(400);
  expect(invalid.headers.has('etag')).toBe(false);
  expect((await read('/api/providers?network=testnet&view=status', tag)).status).toBe(304);
  const full = await read('/api/providers', tag);
  expect(full.status).toBe(200);
  expect((await full.json()).providers[0].description).toBeTruthy();
  expect((await read('/api/feeds/catalog?view=status', tag)).status).toBe(200);
});

it('keeps full feed descriptors and a live generation time outside the static status view', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const compact = await read('/api/feeds/catalog?view=status');
  const head = await read('/api/feeds/catalog', undefined, 'HEAD');
  expect(head.body).toBeNull();
  expect(head.headers.get('cache-control')).toBe(cache);
  expect(head.headers.get('content-type')).toBe('application/json');
  for (let i = 0; i < 2; i++) {
    vi.setSystemTime(Date.UTC(2026, 11, 1, 0, i));
    const full = await read('/api/feeds/catalog', compact.headers.get('etag')!);
    expect(full.status).toBe(200);
    expect(full.headers.get('cache-control')).toBe(cache);
    const body = await full.json();
    expect(body.generated_at).toBe(new Date().toISOString());
    expect(body.descriptors).toHaveLength(body.pairs.length);
    expect(body.descriptors[0].descriptor.pair).toBe(body.pairs[0]);
    expect(body.source).toBe('static-config');
  }
});

it.each(['catalog', 'providers'])(
  'reloads only the failed %s cache entry, then resumes normal browser caching',
  async (key) => {
    vi.stubGlobal('window', { location: { origin } });
    const target = checks.findIndex((check) => check.key === key);
    const calls: string[] = [];
    const liveCaches = new Set<RequestCache | undefined>();
    let invalid = true;
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      const path = url.pathname + url.search;
      const check = checks.find((item) => item.path === path);
      if (check?.key !== 'catalog' && check?.key !== 'providers') {
        liveCaches.add(init.cache);
        return Response.json({});
      }
      calls.push(check.key + '/' + init.cache);
      if (check.key === key && invalid) {
        if (init.cache !== 'reload') return Response.json({});
        invalid = false;
      }
      return read(path);
    });

    const reports: StatusReport[] = [];
    const run = createStatusChecks('mainnet', (report) => reports.push(report));
    const signal = new AbortController().signal;
    await run(signal, 'full');
    expect(reports.at(-1)!.results[target].status).toBe('degraded');
    expect(calls).toEqual(['catalog/default', 'providers/default']);
    calls.length = 0;
    await run(signal, 'retry');
    expect(calls).toEqual([key + '/reload']);
    expect(reports.at(-1)!.results[target].status).toBe('operational');
    calls.length = 0;
    await run(signal, 'full');
    expect(calls).toEqual(['catalog/default', 'providers/default']);
    expect([...liveCaches]).toEqual(['no-store']);
  }
);

it('keeps the reload pending when the browser interrupts a failed catalog retry', async () => {
  vi.stubGlobal('window', { location: { origin } });
  const interrupted = new AbortController();
  const caches: Array<RequestCache | undefined> = [];
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    if (url.pathname !== '/api/providers') return Response.json({});
    caches.push(init.cache);
    if (caches.length === 1) return Response.json({});
    if (caches.length === 2) interrupted.abort();
    return providers(new Request(url));
  });
  const reports: StatusReport[] = [];
  const run = createStatusChecks('mainnet', (report) => reports.push(report));
  const signal = new AbortController().signal;
  await run(signal, 'full');
  await run(interrupted.signal, 'retry');
  expect(interrupted.signal.aborted).toBe(true);
  await run(signal, 'retry');
  expect(caches).toEqual(['default', 'reload', 'reload']);
  const i = checks.findIndex((check) => check.key === 'providers');
  expect(reports.at(-1)!.results[i].status).toBe('operational');
});
