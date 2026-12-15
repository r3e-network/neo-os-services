import type { DashboardFeed } from './dashboard-feeds';
import { DEFAULT_FEED_SYMBOLS, getFeedDescriptor } from './feed-defaults';
import { feedSearchFields, normalizeFeedSearch } from './feed-search';

// Resolve labels and aliases once for the catalog. Price pages build the
// same search fields from the verified rows without loading this registry.
const entries = DEFAULT_FEED_SYMBOLS.map((symbol) => {
  const descriptor = getFeedDescriptor(symbol);
  const fields = descriptor ? feedSearchFields(descriptor) : [normalizeFeedSearch(symbol)];
  return { symbol, descriptor, fields };
});

const alphabetical = [...entries].sort((a, b) =>
  a.symbol === b.symbol ? 0 : a.symbol < b.symbol ? -1 : 1
);

function matchesTerm(term: string) {
  const query = normalizeFeedSearch(term);
  return (row: (typeof entries)[number]) =>
    !query || row.fields.some((field) => field.includes(query));
}

export function filterCatalogPairs(term: string) {
  const matches = alphabetical.filter(matchesTerm(term));
  return {
    symbols: matches.map((row) => row.symbol),
    descriptors: matches.flatMap((row) => (row.descriptor ? [row.descriptor] : [])),
  };
}

// Keep the monitor's network-first ordering. A filtered-out selection stays
// in the URL but must never supply the price or metadata of a visible row.
export function monitorPairs(
  term: string,
  attention: boolean,
  feeds: ReadonlyMap<string, DashboardFeed>,
  preferred: string
) {
  const matches = matchesTerm(term);
  const visible = entries.filter(
    (row) => matches(row) && (!attention || feeds.get(row.symbol)?.state !== 'Fresh')
  );
  return { visible, selected: visible.find((row) => row.symbol === preferred) ?? visible[0] };
}
