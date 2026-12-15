import { feedSearchFields, normalizeFeedSearch } from './feed-search';
import { readFeedSnapshot, type FeedSnapshot } from './feed-snapshot';
import type { NetworkKey } from './networks';

export type PairRow = FeedSnapshot['rows'][number];
export type FeedFilter = 'all' | PairRow['status'];

export function buildFeedSearchIndex(rows: PairRow[]) {
  return rows.map((row) => ({ row, fields: feedSearchFields(row) }));
}

export function filterFeedList(
  index: ReturnType<typeof buildFeedSearchIndex>,
  query: string,
  exact: boolean,
  filter: FeedFilter
) {
  const term = normalizeFeedSearch(query);
  const counts = { all: 0, fresh: 0, stale: 0, not_synced: 0 };
  const groups = new Map<string, PairRow[]>();
  for (const { row, fields } of index) {
    if (exact ? row.pair !== query : term && !fields.some((field) => field.includes(term)))
      continue;
    // Every freshness button describes the result of pressing that button
    // within the current search, independent of the currently selected status.
    counts.all++;
    counts[row.status]++;
    if (filter !== 'all' && row.status !== filter) continue;
    const group = groups.get(row.category) ?? [];
    group.push(row);
    groups.set(row.category, group);
  }
  return { counts, groups };
}

export type FeedDetails = {
  network: NetworkKey;
  tag: string | null;
  snapshot: FeedSnapshot;
  receivedAt: number;
};

function canRevalidate(details: FeedDetails, network: NetworkKey) {
  const now = Date.now();
  return (
    details.network === network &&
    !!details.tag &&
    details.receivedAt <= now &&
    details.snapshot.validUntil > now
  );
}

export async function readFeedDetails(
  network: NetworkKey,
  signal: AbortSignal,
  previous: FeedDetails | null
): Promise<FeedDetails> {
  // Only offer a validator for a known representation in this network's
  // mounted view. Manual and foreground checks always reach the server.
  const prior = previous && canRevalidate(previous, network) ? previous : null;
  const response = await fetch('/api/feeds/status?view=details&network=' + network, {
    signal,
    cache: 'no-store',
    headers: prior?.tag ? { 'If-None-Match': prior.tag } : undefined,
  });
  signal.throwIfAborted();
  const tag = response.headers.get('etag');
  if (response.status === 304) {
    if (!prior) throw new Error('Unexpected feed response without a verified snapshot.');
    if (tag === prior.tag && canRevalidate(prior, network)) return prior;
    // If the deadline passed in transit, or the validator was removed,
    // fetch once without it. A second 304 cannot enter this branch.
    return readFeedDetails(network, signal, null);
  }
  if (!response.ok) throw new Error('Feed request failed (HTTP ' + response.status + ').');
  const body = await response.json().catch(() => null);
  signal.throwIfAborted();
  const snapshot = readFeedSnapshot(body, network);
  if (!snapshot)
    throw new Error(
      body?.chain_error
        ? 'On-chain feed data is unavailable.'
        : 'Could not verify the feed snapshot for ' + network + '.'
    );
  return { network, tag, snapshot, receivedAt: Date.now() };
}
