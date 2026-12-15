'use client';

import { useSearchParams } from 'next/navigation';
import { DEFAULT_FEED_SYMBOLS } from '@/lib/feed-defaults';

export function useCatalogPair() {
  const requestedPair = useSearchParams().get('catalogPair');
  return requestedPair && DEFAULT_FEED_SYMBOLS.includes(requestedPair)
    ? requestedPair
    : DEFAULT_FEED_SYMBOLS[0];
}

// The catalog and monitor share only the confirmed symbol, never free text,
// quotes or network data. A new deployment must load its own observations.
export function selectPair(symbol: string) {
  const url = new URL(window.location.href);
  if (url.searchParams.get('catalogPair') === symbol) return;
  url.searchParams.set('catalogPair', symbol);
  window.history.replaceState(null, '', url);
}
