// Treat a provider's BTC/USD and the storage symbol BTC-USD alike for
// discovery. Price reads still use only the selected canonical storage key.
export function normalizeFeedSearch(value: string) {
  return value.toLowerCase().replace(/[\s/\-_:]/g, '');
}

type SearchableFeed = {
  pair: string;
  sourceSymbol: string;
  category: string;
  label: string;
  meaning: string;
};

export function feedSearchFields(feed: SearchableFeed) {
  return [feed.pair, feed.sourceSymbol, feed.label, feed.category, feed.meaning].map(
    normalizeFeedSearch
  );
}
