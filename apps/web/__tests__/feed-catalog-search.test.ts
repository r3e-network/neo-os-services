import { it, expect } from 'vitest';
import { filterCatalogPairs } from '@/lib/feed-catalog-search';
import { DEFAULT_FEED_SYMBOLS } from '@/lib/feed-defaults';

it.each([
  ['Bitcoin', 'BTC-USD'],
  ['XBR/USD', 'BRENT-USD'],
  ['twelvedata:NEO_USD', 'NEO-USD'],
  ['WTI Crude Oil', 'WTI-USD'],
])('finds the canonical pair via %s', (term, symbol) => {
  const { symbols, descriptors } = filterCatalogPairs(term);
  expect(symbols).toEqual(['TWELVEDATA:' + symbol]);
  expect(descriptors.map((row) => row.pair)).toEqual(symbols);
});

it('keeps category results ordered, supports zero matches, and restores all configured pairs', () => {
  expect(filterCatalogPairs('Crude Oil').symbols).toEqual([
    'TWELVEDATA:BRENT-USD',
    'TWELVEDATA:WTI-USD',
  ]);
  const fx = filterCatalogPairs('fx');
  expect(fx.descriptors.length).toBeGreaterThan(0);
  expect(fx.descriptors.every((row) => row.category === 'FX')).toBe(true);
  expect(fx.symbols).toEqual(fx.descriptors.map((row) => row.pair).sort());
  expect(filterCatalogPairs('does-not-exist')).toEqual({ symbols: [], descriptors: [] });
  expect(filterCatalogPairs('').symbols).toEqual([...DEFAULT_FEED_SYMBOLS].sort());
});

it('discovers all configured feeds by their exact source symbols and alt separators', () => {
  for (const descriptor of filterCatalogPairs('').descriptors) {
    for (const term of [
      descriptor.sourceSymbol,
      descriptor.pair.toLowerCase().replaceAll('-', '_'),
    ]) {
      expect(filterCatalogPairs(term).symbols, term).toContain(descriptor.pair);
    }
  }
});
