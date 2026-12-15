import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { OverviewActivity } from '@/components/dashboard/OverviewActivity';
import { selectPair } from '@/components/dashboard/useCatalogPair';
import { monitorPairs } from '@/lib/feed-catalog-search';
import { DEFAULT_FEED_SYMBOLS } from '@/lib/feed-defaults';
import type { DashboardFeed } from '@/lib/dashboard-feeds';

const route = vi.hoisted(() => ({ search: '' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(route.search) }));
afterEach(() => {
  vi.unstubAllGlobals();
  route.search = '';
});

const [neo, gas, btc] = DEFAULT_FEED_SYMBOLS;
const fresh: DashboardFeed = {
  state: 'Fresh',
  price: '5.10',
  timestamp: '2026-10-01T01:00:10Z',
  age: 10,
  limit: 900,
  closed: false,
};
const feeds = new Map(DEFAULT_FEED_SYMBOLS.map((pair) => [pair, fresh]));
const partial = new Map(feeds);
partial.set(btc, { ...fresh, price: '87.52', state: 'Stale' });
partial.set(gas, { ...fresh, state: 'Expired' });
partial.delete(DEFAULT_FEED_SYMBOLS[3]);

it('keeps the ordered list and detail in sync under alias, attention and empty filters', () => {
  expect(monitorPairs('', false, partial, btc).visible.map((row) => row.symbol)).toEqual(
    DEFAULT_FEED_SYMBOLS
  );
  expect(monitorPairs('', false, partial, btc).selected.symbol).toBe(btc);
  expect(monitorPairs('', true, feeds, neo).visible).toHaveLength(0);
  expect(monitorPairs('', true, feeds, neo).selected).toBeUndefined();
  const filtered = monitorPairs('', true, partial, neo);
  expect(filtered.visible.map((row) => row.symbol)).toEqual([gas, btc, DEFAULT_FEED_SYMBOLS[3]]);
  expect(filtered.selected.symbol).toBe(gas);
  for (const term of ['Bitcoin', 'btc_usd', 'TWELVEDATA:BTC/USD']) {
    const result = monitorPairs(term, true, partial, neo);
    expect(result.visible).toHaveLength(1);
    expect(result.selected.symbol).toBe(btc);
  }
  expect(monitorPairs('Bitcoin', true, feeds, btc).selected).toBeUndefined();
  expect(monitorPairs('missing-token', false, partial, neo).selected).toBeUndefined();
});

function render(network: 'mainnet' | 'testnet', available = true) {
  return renderToStaticMarkup(
    <OverviewActivity
      isInitialLoading={false}
      isRefreshing={false}
      retry={!available}
      feedAvailable={available}
      feeds={partial}
      onRefresh={() => {}}
      networkKey={network}
      datafeedContract={'0x' + 'a'.repeat(40)}
      datafeedDomain="example.invalid"
    />
  );
}

it.each(['testnet', 'mainnet'] as const)(
  'uses the confirmed pair and %s links in the selected panel',
  (network) => {
    route.search = 'catalogPair=TWELVEDATA%3ABTC-USD';
    const html = render(network);
    expect(html).toContain('<h3>Bitcoin</h3>');
    expect(html).toContain('$87.52');
    expect(html).toContain('for reference only');
    expect(html).not.toContain('/api/feeds/');
    expect(html).toContain('?network=' + network);
    expect(html).toContain('aria-label="Choose a feed"');
    expect(html).toContain('Unavailable');
  }
);

it('offers a retry without inventing per-pair outcomes on whole-feed failure', () => {
  const html = render('mainnet', false);
  expect(html).toContain('Retry');
  expect(html).not.toContain('Unavailable');
  expect(html).not.toContain('Choose a feed');
  expect(html).not.toContain('Selected feed detail');
  expect(html).not.toContain('Search feeds');
});

it('remembers only an explicitly selected pair without new history entries or losing an anchor', () => {
  const location = new URL('http://localhost/?network=mainnet&workflow=overview#oracle-workbench');
  const replaceState = vi.fn((_state: unknown, _title: string, url: URL) => {
    location.href = url.href;
  });
  vi.stubGlobal('window', { location, history: { replaceState } });
  selectPair(btc);
  selectPair(btc);
  expect(replaceState).toHaveBeenCalledTimes(1);
  expect(location.href).toBe(
    'http://localhost/?network=mainnet&workflow=overview&catalogPair=TWELVEDATA%3ABTC-USD#oracle-workbench'
  );
});
