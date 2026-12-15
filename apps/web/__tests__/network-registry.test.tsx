import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from '../app/api/networks/route';
import DocsNetworks from '../app/docs/networks/page';
import { registrySize, registryValue, searchRegistry } from '../lib/network-registry';
import { networkRegistry } from '../lib/networks';
import { resetRateLimitMap } from '../lib/rate-limit';

const { log, route } = vi.hoisted(() => ({ log: vi.fn(), route: { query: '' } }));
vi.mock('@/lib/operation-logs', () => ({ recordOperationLog: log }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(route.query) }));

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_MORPHEUS_NETWORK', 'testnet');
  route.query = '';
  resetRateLimitMap();
  log.mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function request(tag?: string, query = '') {
  return GET(
    new Request('http://localhost/api/networks' + query, {
      headers: tag ? { 'If-None-Match': tag } : {},
    })
  );
}

describe('Published network configuration', () => {
  it('serializes a deployment once and creates fresh headers and streams on every call', async () => {
    vi.resetModules();
    const { GET: coldStart } = await import('../app/api/networks/route');
    const stringify = vi.spyOn(JSON, 'stringify');
    const responses = await Promise.all(
      Array.from({ length: 3 }, () => coldStart(new Request('http://localhost/api/networks')))
    );
    const original = log.mock.calls[0]![0].responsePayload;
    expect(stringify.mock.calls.filter(([value]) => value === original)).toHaveLength(1);
    expect(log).toHaveBeenCalledTimes(3);
    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/json');
      expect(response.headers.get('cache-control')).toBe('private, no-cache');
      expect(await response.json()).toEqual({
        selected: networkRegistry.testnet,
        available: networkRegistry,
      });
    }
    expect(new Set(responses.map((res) => res.headers.get('x-ratelimit-remaining'))).size).toBe(3);
  });
  it('revalidates identical bodies while retaining quota, logging and strict input checks', async () => {
    const initial = await request();
    const tag = initial.headers.get('etag')!;
    expect(tag).toMatch(/^W\/"[^"]+"$/);
    const match = await request(tag);
    expect(match.status).toBe(304);
    expect(match.headers.get('etag')).toBe(tag);
    expect(match.headers.get('cache-control')).toBe('private, no-cache');
    expect(match.headers.get('x-ratelimit-remaining')).toBe('58');
    expect(await match.text()).toBe('');
    expect(log).toHaveBeenLastCalledWith(
      expect.objectContaining({ httpStatus: 304, responsePayload: undefined })
    );
    expect((await request('"other", ' + tag.slice(2))).status).toBe(304);
    expect((await request('*')).status).toBe(304);
    expect((await request('"old"')).status).toBe(200);
    expect((await request('*', '?network=mainnet')).status).toBe(400);
    expect(log).toHaveBeenCalledTimes(5);
  });
  it('charges revalidation to the same request quota', async () => {
    for (let i = 0; i < 60; i++) expect((await request('*')).status).toBe(304);
    const blocked = await request('*');
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(log).toHaveBeenCalledTimes(60);
  });
  it('cannot reuse a testnet validator after a deployment changes its selection', async () => {
    const testnet = await request();
    const tag = testnet.headers.get('etag')!;
    vi.stubEnv('NEXT_PUBLIC_MORPHEUS_NETWORK', 'mainnet');
    const mainnet = await request(tag);
    expect(mainnet.status).toBe(200);
    expect(mainnet.headers.get('etag')).not.toBe(tag);
    expect(await mainnet.json()).toEqual({
      selected: networkRegistry.mainnet,
      available: networkRegistry,
    });
    vi.stubEnv('NEXT_PUBLIC_MORPHEUS_NETWORK', 'invalid');
    await expect(request(tag)).rejects.toThrow(/Invalid MORPHEUS/);
    vi.stubEnv('NEXT_PUBLIC_MORPHEUS_NETWORK', 'testnet');
    expect((await request(tag)).status).toBe(304);
  });
});

describe('Network comparison', () => {
  it('keeps both sides of each publication while matching names, hashes and URLs', () => {
    const all = searchRegistry('  ').flatMap((section) => section.entries);
    expect(registrySize).toBe(33);
    expect(new Set(all.map((entry) => entry.label)).size).toBe(registrySize);
    const { mainnet, testnet } = networkRegistry;
    const hash = mainnet.neo_n3.contracts.morpheus_datafeed;
    const result = searchRegistry('  ' + hash.toUpperCase() + ' ');
    expect(result).toMatchObject([
      {
        title: 'Contracts',
        entries: [
          {
            label: 'MorpheusDataFeed',
            mainnet: { text: hash },
            testnet: { text: testnet.neo_n3.contracts.morpheus_datafeed },
          },
        ],
      },
    ]);
    expect(
      searchRegistry('rpc  ' + testnet.neo_n3.rpc_url)[0]?.entries.map((row) => row.label)
    ).toEqual(['Neo N3 RPC']);
    expect(searchRegistry('Data feed')[0]?.entries[0]?.label).toBe('MorpheusDataFeed');
    expect(searchRegistry('no-such-contract')).toEqual([]);
  });
  it('never offers placeholder values for copying', () => {
    for (const value of [
      'unassigned',
      'unpublished',
      'deployment-specific',
      '  ',
      undefined,
      null,
    ]) {
      expect(registryValue(value).available).toBe(false);
    }
    expect(registryValue(0)).toEqual({ text: '0', available: true });
    const html = renderToStaticMarkup(<DocsNetworks />);
    expect(html).toContain('unpublished');
    expect(html).not.toContain('Copy Testnet NeoDIDRegistry');
    expect(html).toContain('Copy Mainnet NeoDIDRegistry');
  });
  it.each(['mainnet', 'testnet'])(
    'labels each network even when both addresses match in %s',
    (network) => {
      route.query = 'network=' + network;
      const html = renderToStaticMarkup(<DocsNetworks />);
      expect(html).toContain('data-selected="' + network + '"');
      expect(html).toContain('/explorer?network=' + network);
      expect(html).toContain('aria-label="Search network registry"');
      const buttons = [...html.matchAll(/aria-label="Copy ([^"]+)"/g)].map((match) => match[1]);
      expect(buttons).toContain('Mainnet MorpheusOracle');
      expect(buttons).toContain('Testnet MorpheusOracle');
      expect(new Set(buttons).size).toBe(buttons.length);
    }
  );
});
