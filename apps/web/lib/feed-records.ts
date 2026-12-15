import { classifyFeedAge, type FeedAgeClassification } from './feed-freshness';
import { normalizeFeedSymbol } from './feed-defaults';
import type { OnchainFeedRecord } from './onchain-state';

const indexes = new WeakMap<readonly OnchainFeedRecord[], ReadonlyMap<string, OnchainFeedRecord>>();

// Snapshots are sorted newest first. Never fall back to an older price when
// the newest observation is invalid, even across provider aliases.
export function feedIndex(records: readonly OnchainFeedRecord[]) {
  const cached = indexes.get(records);
  if (cached) return cached;
  const index = new Map<string, OnchainFeedRecord>();
  for (const record of records) {
    if (!record.pair?.trim()) continue;
    const key = normalizeFeedSymbol(record.pair);
    if (key && !index.has(key)) index.set(key, record);
  }
  indexes.set(records, index);
  return index;
}

export function validQuote(record?: OnchainFeedRecord): record is OnchainFeedRecord {
  const price = Number(record?.price_display);
  return Number.isFinite(price) && price > 0;
}

// The classifier uses whole UTC seconds. Share the calculation only for
// the same immutable observation, canonical symbol and second. The HTTP
// cache budget still depends on the exact response time in milliseconds.
const ages = new WeakMap<
  OnchainFeedRecord,
  {
    pair: string;
    second: number;
    age: FeedAgeClassification;
  }
>();

export function feedRecordAge(record: OnchainFeedRecord, pair: string, nowMs: number) {
  const second = Math.floor(nowMs / 1000);
  const existing = ages.get(record);
  if (existing && existing.pair === pair && existing.second === second) return existing.age;
  const age = classifyFeedAge(record.timestamp, { pair, nowMs });
  ages.set(record, { pair, second, age });
  return age;
}
