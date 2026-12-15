import { describe, expect, it } from 'vitest';
import { getAllFeedDescriptors } from '../lib/feed-defaults';
import { buildFeedSearchIndex, filterFeedList, type PairRow } from '../lib/feed-list';

const states = ['fresh', 'stale', 'not_synced'] as const;
const rows: PairRow[] = getAllFeedDescriptors().map((descriptor, i) => ({
  ...descriptor,
  status: states[i % 3],
  age: i % 3 === 2 ? null : 1,
  budget: 60,
  closed: false,
  delta: null,
  price: i % 3 === 2 ? '' : '123.45',
}));
const index = buildFeedSearchIndex(rows);

describe('Feed status search and freshness counts', () => {
  it('counts each exact canonical pair only once and keeps the same row for display', () => {
    for (const row of rows) {
      const { counts, groups } = filterFeedList(index, row.pair, true, 'all');
      expect(counts).toEqual({ all: 1, fresh: 0, stale: 0, not_synced: 0, [row.status]: 1 });
      expect(groups.get(row.category)?.[0]).toBe(row);
    }
  });

  it('keeps exact deep links strict even if a provider symbol is a valid free-text query', () => {
    const exact = filterFeedList(index, 'BTC/USD', true, 'all');
    expect(exact.counts.all).toBe(0);
    expect(exact.groups.size).toBe(0);
    const { counts, groups } = filterFeedList(index, 'btc/usd', false, 'all');
    expect(counts.all).toBe(1);
    expect(groups.get('Crypto')?.[0].pair).toBe('TWELVEDATA:BTC-USD');
  });

  it('keeps counts for other statuses even when the active filter excludes the match', () => {
    const { counts, groups } = filterFeedList(index, 'NEO/USD', false, 'stale');
    expect(counts).toEqual({ all: 1, fresh: 1, stale: 0, not_synced: 0 });
    expect(groups.size).toBe(0);
    expect(filterFeedList(index, 'unlisted pair', false, 'all').counts).toEqual({
      all: 0,
      fresh: 0,
      stale: 0,
      not_synced: 0,
    });
  });

  it.each(['', 'FX', 'Crypto', 'USD', 'Bitcoin', 'crude oil', 'XBR/USD', '1 GAS'])(
    'keeps every count actionable and each category in feed order for "%s"',
    (query) => {
      const unfiltered = filterFeedList(index, query, false, 'all');
      expect(unfiltered.counts.all).toBeGreaterThan(0);
      for (const filter of ['all', ...states] as const) {
        const { counts, groups } = filterFeedList(index, query, false, filter);
        const shown = [...groups.values()].flat();
        expect(counts).toEqual(unfiltered.counts);
        expect(shown.length).toBe(counts[filter]);
        for (const [category, entries] of groups) {
          expect(entries).toEqual(
            unfiltered.groups
              .get(category)
              ?.filter((row) => filter === 'all' || row.status === filter)
          );
        }
      }
    }
  );
});
