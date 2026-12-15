import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { ProvidersTab } from '@/components/dashboard/ProvidersTab';
import {
  DEFAULT_FEED_SYMBOLS,
  getFeedDescriptor,
  getAllFeedDescriptors,
  parseFeedSymbols,
} from '@/lib/feed-defaults';
import { feedSearchFields, normalizeFeedSearch } from '@/lib/feed-search';

const links = vi.hoisted(() => [] as { href: string; prefetch?: boolean }[]);
const route = vi.hoisted(() => ({ search: '' }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(route.search),
}));
vi.mock('next/link', () => ({
  default: ({
    href,
    prefetch,
    children,
  }: {
    href: string;
    prefetch?: boolean;
    children: React.ReactNode;
  }) => {
    links.push({ href, prefetch });
    return <a href={href}>{children}</a>;
  },
}));

beforeEach(() => {
  links.length = 0;
  route.search = '';
});

it.each(['mainnet', 'testnet'] as const)('links all canonical pairs to %s on demand', (network) => {
  for (const descriptor of getAllFeedDescriptors()) {
    const pair = encodeURIComponent(descriptor.pair);
    route.search = 'catalogPair=' + pair;
    const html = renderToStaticMarkup(<ProvidersTab network={network} />);
    expect(html).toContain(`href="/api/feeds/${pair}?network=${network}"`);
    expect(links.pop()).toEqual({
      href: `/docs/feed-status?network=${network}&pair=${pair}`,
      prefetch: false,
    });
  }
});

it('keeps the active pair visible before expanding the full table', () => {
  const html = renderToStaticMarkup(<ProvidersTab network="mainnet" />);
  expect(html).toContain('aria-label="Storage key">TWELVEDATA:NEO-USD');
  expect(html).toContain('TwelveData symbol');
  expect(html).toContain('Canonical Pair Table (32)');
  expect(html).not.toContain('<tbody>');
  expect(html.match(/aria-pressed=/g)).toHaveLength(DEFAULT_FEED_SYMBOLS.length);
  expect(links).toEqual([
    { href: '/docs/feed-status?network=mainnet&pair=TWELVEDATA%3ANEO-USD', prefetch: false },
  ]);
});

it('uses canonical keys for price queries while supporting provider symbols in the discovery UI', () => {
  const rows = getAllFeedDescriptors().map((row) => ({
    key: row.pair,
    fields: feedSearchFields(row),
  }));
  for (const [alias, expected] of [
    ['XBR/USD', 'BRENT-USD'],
    ['NG/USD', 'NATGAS-USD'],
    ['C_1', 'CORN-USD'],
    ['S_1', 'SOY-USD'],
    ['W_1', 'WHEAT-USD'],
    ['btc/usd', 'BTC-USD'],
  ]) {
    const matching = rows.filter((row) =>
      row.fields.some((field) => field.includes(normalizeFeedSearch(alias)))
    );
    expect(matching.map((row) => row.key)).toEqual(['TWELVEDATA:' + expected]);
  }
});

it('omits empty provider entries, keeps explicit custom pairs and leaves defaults for omitted configuration', () => {
  expect(getFeedDescriptor('TWELVEDATA:')).toBeNull();
  expect(parseFeedSymbols('TWELVEDATA:,gas-usd, custom-usd, ,')).toEqual([
    'TWELVEDATA:GAS-USD',
    'TWELVEDATA:CUSTOM-USD',
  ]);
  expect(parseFeedSymbols()).toEqual(DEFAULT_FEED_SYMBOLS);
});

it.each(['mainnet', 'testnet'] as const)(
  'restores only registered keys after a switch to %s',
  (network) => {
    route.search = 'catalogPair=TWELVEDATA%3ABRENT-USD';
    const html = renderToStaticMarkup(<ProvidersTab network={network} />);
    expect(html).toContain('aria-label="Storage key">TWELVEDATA:BRENT-USD');
    expect(html).toContain('XBR/USD');
    expect(html).toContain(`/api/feeds/TWELVEDATA%3ABRENT-USD?network=${network}`);
    route.search = 'catalogPair=UNKNOWN';
    expect(renderToStaticMarkup(<ProvidersTab network={network} />)).not.toContain('UNKNOWN');
  }
);
