import type { LiveQuote } from './dashboard-types';
import { firstStaleAt } from './feed-snapshot';
import { DEFAULT_FEED_SYMBOLS } from './feed-defaults';

export type DashboardFeed = {
  state: 'Fresh' | 'Stale' | 'Expired';
  price: string;
  timestamp: string | null;
  age: number | null;
  limit: number | null;
  closed: boolean;
};

// The aggregate quote map covers every requested symbol. Its record page can
// be much smaller, so it cannot determine availability or the synced count.
export function dashboardFeeds(
  quotes: Record<string, LiveQuote>,
  generatedAt: string,
  now: number
) {
  const observed = Date.parse(generatedAt);
  const midnight = new Date(observed).setUTCHours(24, 0, 0, 0);
  const feeds = new Map<string, DashboardFeed>();
  let nextCheck = Infinity;
  let freshCount = 0;
  for (const pair of DEFAULT_FEED_SYMBOLS) {
    const quote = quotes[pair];
    if (!quote || (quote.status !== 'ok' && quote.status !== 'stale')) continue;
    const price = quote.price_display;
    if (typeof price !== 'string' || !Number.isFinite(Number(price)) || Number(price) <= 0)
      continue;
    const age = quote.age_seconds;
    const limit = quote.stale_after_seconds;
    const knownAge = typeof age === 'number' && Number.isFinite(age) && age >= 0;
    const knownLimit = typeof limit === 'number' && Number.isFinite(limit) && limit > 0;
    const timestamp =
      typeof quote.timestamp_iso === 'string' ? Date.parse(quote.timestamp_iso) : NaN;
    let state: DashboardFeed['state'] = 'Stale';
    if (quote.status === 'ok') {
      if (
        !knownAge ||
        !knownLimit ||
        age > limit ||
        !Number.isFinite(observed) ||
        !Number.isFinite(timestamp) ||
        timestamp > observed ||
        Number(quote.price) !== Number(price)
      )
        continue;
      const deadline = Math.min(
        midnight,
        firstStaleAt(observed, limit, age),
        firstStaleAt(timestamp, limit, 0)
      );
      state = now < deadline ? 'Fresh' : 'Expired';
      if (state === 'Fresh') {
        nextCheck = Math.min(nextCheck, deadline);
        freshCount++;
      }
    }
    feeds.set(pair, {
      state,
      price,
      timestamp: Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null,
      age: knownAge ? age : null,
      limit: knownLimit ? limit : null,
      closed: quote.market_closed === true,
    });
  }
  return { feeds, nextCheck, freshCount };
}

export const MONITOR_INTERVAL_MS = 20_000;

// Resume the original polling deadline only when every component is current.
// The fee, feed list and runtime can predate assembly of the HTTP response.
export function monitorResumeWindow(
  summary: Pick<ReturnType<typeof dashboardFeeds>, 'freshCount' | 'nextCheck'>,
  observations: { generatedAt: string; oracleAt?: string; feedsAt?: string; runtimeAt?: string },
  now: number
) {
  if (summary.freshCount !== DEFAULT_FEED_SYMBOLS.length) return;
  const { generatedAt, oracleAt, feedsAt, runtimeAt } = observations;
  let validUntil = summary.nextCheck;
  for (const value of [generatedAt, oracleAt, feedsAt, runtimeAt]) {
    const time = typeof value === 'string' ? Date.parse(value) : NaN;
    if (!Number.isFinite(time) || time > now) return;
    validUntil = Math.min(validUntil, time + MONITOR_INTERVAL_MS);
  }
  return validUntil > now ? { validUntil } : undefined;
}
