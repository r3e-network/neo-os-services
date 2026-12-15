import type { NetworkKey } from './networks';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function seconds(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function firstStaleAt(observed: number, budget: number, age: number) {
  return (Math.floor(observed / 1000) + Math.floor(budget - age) + 1) * 1000;
}

// A cached "fresh" row must stop being served when its first stale
// second begins. A UTC date change can also change the market budget.
export function feedValidUntil(generatedAt: string, configured: Array<Record<string, unknown>>) {
  const observed = Date.parse(generatedAt);
  const midnight = new Date(observed).setUTCHours(24, 0, 0, 0);
  let expires = midnight;
  for (const row of configured) {
    // A future timestamp is stale until the observation second arrives.
    // Re-evaluate then, without ever promoting the cached row on its own.
    const age = row.age_seconds;
    if (row.status === 'stale' && typeof age === 'number' && age < 0) {
      expires = Math.min(expires, (Math.floor(observed / 1000) + Math.ceil(-age)) * 1000);
    }
    if (row.fresh !== true) continue;
    expires = Math.min(
      expires,
      firstStaleAt(observed, Number(row.stale_after_seconds), Number(row.age_seconds))
    );
  }
  return expires;
}

// Summary and details must interpret the same rows. A synced record by itself
// proves nothing about freshness. Reject counts that contradict the evidence.
export function readFeedSnapshot(body: unknown, network: NetworkKey) {
  if (
    !isRecord(body) ||
    body.network !== network ||
    !Number.isFinite(Date.parse(text(body.generated_at))) ||
    !Array.isArray(body.configured) ||
    !body.configured.length ||
    body.configured.length !== body.configured_pair_count ||
    body.chain_error ||
    body.ok === false ||
    body.error ||
    body.degraded === true
  )
    return null;
  const rows = [];
  const pairs = new Set<string>();
  let fresh = 0,
    stale = 0;
  for (const item of body.configured) {
    if (!isRecord(item)) return null;
    const pair = text(item.pair);
    if (!pair || pairs.has(pair)) return null;
    pairs.add(pair);
    const descriptor = isRecord(item.descriptor) ? item.descriptor : {};
    const age = seconds(item.age_seconds);
    const budget = seconds(item.stale_after_seconds);
    const price = isRecord(item.chain) ? text(item.chain.price_display) : '';
    const status = item.status;
    if (status !== 'fresh' && status !== 'stale' && status !== 'not_synced') return null;
    if (item.synced !== (status !== 'not_synced') || item.fresh !== (status === 'fresh'))
      return null;
    if (item.synced && (!price || !Number.isFinite(Number(price)) || Number(price) <= 0))
      return null;
    if (status === 'fresh') {
      if (age === null || !budget || age > budget || item.stale === true) return null;
      fresh++;
    } else if (status === 'stale') stale++;
    rows.push({
      pair,
      status: status as 'fresh' | 'stale' | 'not_synced',
      age,
      budget,
      closed: item.market_closed === true,
      price: item.synced ? price : '',
      label: text(descriptor.label),
      sourceSymbol: text(descriptor.sourceSymbol),
      category: text(descriptor.category) || 'Other',
      meaning: text(descriptor.meaning),
      unit: text(descriptor.unit),
      delta:
        typeof item.delta_pct === 'number' && Number.isFinite(item.delta_pct)
          ? item.delta_pct
          : null,
    });
  }
  const missing = rows.length - fresh - stale;
  if (
    body.fresh_configured_pair_count !== fresh ||
    body.stale_configured_pair_count !== stale ||
    body.synced_configured_pair_count !== fresh + stale ||
    body.not_synced_configured_pair_count !== missing ||
    body.status !== (fresh === rows.length ? 'ok' : 'degraded') ||
    (body.status === 'ok' && Array.isArray(body.alerts) && body.alerts.length)
  )
    return null;
  const generatedAt = text(body.generated_at);
  return {
    rows,
    fresh,
    stale,
    missing,
    generatedAt,
    validUntil: feedValidUntil(generatedAt, body.configured),
  };
}
export type FeedSnapshot = NonNullable<ReturnType<typeof readFeedSnapshot>>;
