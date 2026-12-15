import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as health } from '../app/api/runtime/health/route';
import { GET as status } from '../app/api/runtime/status/route';
import { GET as info } from '../app/api/runtime/info/route';
import { buildRuntimeStatusSnapshotForNetwork } from '../lib/runtime-status';
import { getPublicWorkflowCatalog } from '../lib/workflow-runtime';

const routes = { health, status, info };

function request(route: keyof typeof routes, query = '', header?: string, signal?: AbortSignal) {
  return new Request('https://frontend.test/api/runtime/' + route + query, {
    signal,
    headers: header ? { 'x-morpheus-network': header } : {},
  });
}

const fetcher = vi.fn(async (url: string) =>
  Response.json({ network: new URL(url).pathname.slice(1), status: 'ok', ready: true })
);

beforeEach(() => {
  vi.stubEnv('MORPHEUS_BOX_HEALTH_URL_MAINNET', 'https://box.test/mainnet');
  vi.stubEnv('MORPHEUS_BOX_HEALTH_URL_TESTNET', 'https://box.test/testnet');
  vi.stubEnv('NEXT_PUBLIC_MORPHEUS_NETWORK', 'testnet');
  vi.stubEnv('MORPHEUS_NETWORK', 'mainnet');
  vi.stubGlobal('fetch', fetcher);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fetcher.mockClear();
});

describe.each(['health', 'status', 'info'] as const)('GET /api/runtime/%s', (route) => {
  const read = routes[route];

  it.each([
    ['?network=staging', 'mainnet'],
    ['?network=testnet&network=mainnet', undefined],
    ['?network=MAINNET&network=unknown', 'testnet'],
    ['', 'unknown'],
    ['', 'testnet, mainnet'],
  ])('rejects invalid or ambiguous selection (%s, %s) before probing', async (query, header) => {
    const response = await read(request(route, query, header));
    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ error_code: 'UNSUPPORTED_NETWORK' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ['?network=%20MAINNET%20', 'testnet', 'mainnet'],
    ['?network=mainnet&network=MAINNET', 'unused', 'mainnet'],
    ['?network=', 'MAINNET', 'mainnet'],
    ['', undefined, 'testnet'],
  ])(
    'uses query, forwarded header, then deployment default (%s, %s)',
    async (query, header, network) => {
      const response = await read(request(route, query, header));
      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.runtime?.health?.network ?? data.runtime?.network ?? data.network).toBe(network);
      if (route === 'info') expect(fetcher).not.toHaveBeenCalled();
      else expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['https://box.test/' + network]);
    }
  );

  it('honors a disconnect before network selection', async () => {
    const response = await read(
      request(route, '?network=unsupported', undefined, AbortSignal.abort())
    );
    expect(response.status).toBe(499);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('does not report an invalid deployment default as a caller error', async () => {
    vi.stubEnv('NEXT_PUBLIC_MORPHEUS_NETWORK', 'invalid');
    await expect(read(request(route))).rejects.toThrow(/Invalid MORPHEUS_NETWORK/);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

it('separates cacheable runtime info by network even if the first request had no header', async () => {
  for (const header of [undefined, 'testnet', 'mainnet']) {
    const response = await info(request('info', '', header));
    expect(response.headers.get('cache-control')).toBe('public, max-age=60');
    expect(response.headers.get('vary')?.toLowerCase().split(/,\s*/)).toContain(
      'x-morpheus-network'
    );
    expect(await response.json()).toMatchObject({
      source: 'config',
      runtime: { network: header ?? 'testnet' },
    });
  }
});

it('returns independent summaries without copying the entire workflow catalog for every reader', async () => {
  const baseline = getPublicWorkflowCatalog();
  const copy = vi.spyOn(globalThis, 'structuredClone');
  const [first, second, response] = await Promise.all([
    buildRuntimeStatusSnapshotForNetwork('testnet'),
    buildRuntimeStatusSnapshotForNetwork('testnet'),
    info(request('info', '?network=testnet')),
  ]);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect((await response.json()).version).toBe(baseline.envelope.version);
  expect(first.runtime.info.version).toBe(baseline.envelope.version);
  expect(first.catalog.workflows.ids).toEqual(baseline.workflows.map(({ id }) => id));
  expect(
    copy.mock.calls.some(
      ([source]) =>
        source && typeof source === 'object' && 'workflows' in source && 'networks' in source
    )
  ).toBe(false);
  first.catalog.topology.executionPlane = 'changed';
  first.catalog.workflows.ids.pop();
  (first.catalog.automation.triggerKinds as string[]).push('other');
  expect(second.catalog.topology).toEqual(baseline.topology);
  expect(second.catalog.workflows.ids).toHaveLength(baseline.workflows.length);
  expect(second.catalog.automation).toEqual(baseline.automation);
  expect(getPublicWorkflowCatalog()).toEqual(baseline);
});
