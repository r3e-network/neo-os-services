import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DocsDatafeeds from '../app/docs/datafeeds/page';
import { readExample } from '../app/docs/datafeeds/FeedReference';
import { DEFAULT_FEED_SYMBOLS, RETIRED_FEED_SYMBOLS } from '../lib/feed-defaults';
import { networkRegistry } from '../lib/networks';

const route = vi.hoisted(() => ({ query: '' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(route.query) }));

describe('Datafeeds read reference', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_MORPHEUS_NETWORK', 'testnet');
    route.query = '';
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it.each([
    ['', 'testnet'],
    ['network=MAINNET', 'mainnet'],
    ['network=mainnet&network=testnet', 'mainnet'],
    ['network=testnet&network=mainnet', 'testnet'],
  ] as const)('uses the selected deployment for %s', (query, key) => {
    route.query = query;
    const html = renderToStaticMarkup(<DocsDatafeeds />);
    const network = networkRegistry[key].neo_n3;
    expect(html).toContain(network.contracts.morpheus_datafeed);
    expect(html).not.toContain(
      networkRegistry[key === 'mainnet' ? 'testnet' : 'mainnet'].neo_n3.contracts.morpheus_datafeed
    );
    const domain = network.domains.morpheus_datafeed;
    if (domain) expect(html).toContain(domain);
    else expect(html).not.toContain('NeoNS');
    expect(html).not.toContain('unassigned');
    const pair = encodeURIComponent(DEFAULT_FEED_SYMBOLS[0]);
    expect(html).toContain('/api/feeds/' + pair + '?network=' + key);
    expect(html).toContain('/docs/feed-status?network=' + key + '&amp;pair=' + pair);
  });
  it('exposes all advertised pairs without a second static table or redundant snippets', () => {
    const html = renderToStaticMarkup(<DocsDatafeeds />);
    expect(Array.from(html.matchAll(/<option[^>]*>([^<]+)<\/option>/g), (m) => m[1])).toEqual(
      DEFAULT_FEED_SYMBOLS
    );
    expect(html).not.toContain('<table');
    for (const retired of RETIRED_FEED_SYMBOLS) expect(html).not.toContain(retired);
    expect(html.match(/data-code-block/g)).toHaveLength(1);
  });
  it.each(['mainnet', 'testnet'] as const)(
    'builds one read using the exact storage key and %s contract',
    (key) => {
      const hash = networkRegistry[key].neo_n3.contracts.morpheus_datafeed;
      for (const pair of DEFAULT_FEED_SYMBOLS) {
        const rpc = JSON.parse(readExample(pair, hash, true));
        expect(rpc).toEqual({
          jsonrpc: '2.0',
          id: 1,
          method: 'invokefunction',
          params: [hash, 'getLatest', [{ type: 'String', value: pair }]],
        });
        const snippet = readExample(pair, hash, false);
        expect(snippet).toContain(hash);
        expect(snippet).toContain('"' + pair + '"');
        expect(snippet).toContain('"getLatest", CallFlags.ReadOnly');
        expect(snippet).toContain('timestamp = (BigInteger)record[3]');
        expect(snippet).toContain('Runtime.Time / 1000 - timestamp');
        expect(snippet).toContain('timestamp > 0 && age >= 0 && age <= maxAgeSeconds');
        expect(snippet).toContain('return (BigInteger)record[2]');
      }
    }
  );
});
