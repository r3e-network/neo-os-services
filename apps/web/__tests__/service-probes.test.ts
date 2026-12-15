import { describe, it, expect } from 'vitest';
import { buildPublicRuntimeStatusSnapshot } from '@r3e-network/neo-os-services-shared/public-runtime';
import { checks, classify } from '../lib/service-probes';
import { readFeedSnapshot } from '../lib/feed-snapshot';

function runtime() {
  return buildPublicRuntimeStatusSnapshot({
    catalog: {
      topology: { executionPlane: 'CVM', riskPlane: 'onchain' },
      automation: { triggerKinds: ['interval'] },
    },
    health: { ok: true, status: 200, body: { network: 'testnet', ready: true, status: 'ok' } },
    info: { ok: true, status: 200, body: { app_id: 'example' } },
  });
}

const row = {
  pair: 'NEO-USD',
  status: 'fresh',
  synced: true,
  fresh: true,
  age_seconds: 90,
  stale_after_seconds: 90,
  chain: { price_display: '5' },
};
const feed = {
  network: 'testnet',
  generated_at: new Date().toISOString(),
  status: 'ok',
  configured_pair_count: 1,
  synced_configured_pair_count: 1,
  fresh_configured_pair_count: 1,
  not_synced_configured_pair_count: 0,
  stale_configured_pair_count: 0,
  configured: [row],
};
describe('status evidence', () => {
  it.each(checks)('does not certify an empty or unrelated payload for $name', ({ key }) => {
    for (const body of [
      null,
      '',
      {},
      [],
      { ok: true },
      '<html>',
      { runtime: null, catalog: {} },
      { runtime: { status: 'operational' }, catalog: {} },
    ]) {
      expect(classify(key, 'testnet', 200, body).status).toBe('degraded');
    }
  });
  it('requires both runtime readiness and HTTP success, and retains outage details', () => {
    const snapshot = runtime();
    expect(classify('runtime', 'testnet', 200, snapshot).status).toBe('operational');
    expect(classify('runtime', 'mainnet', 200, snapshot).status).toBe('degraded');
    expect(classify('runtime', 'testnet', 503, snapshot).status).toBe('degraded');
    snapshot.runtime.health.ready = false;
    expect(classify('runtime', 'testnet', 200, snapshot).status).toBe('degraded');
    snapshot.runtime.status = 'down';
    snapshot.runtime.health.detail = 'Offline';
    expect(classify('runtime', 'testnet', 503, snapshot)).toMatchObject({
      status: 'down',
      detail: 'Offline',
    });
  });
  it('rejects inconsistent feed summaries and wrong networks', () => {
    expect(classify('feeds', 'testnet', 200, feed).status).toBe('operational');
    expect(readFeedSnapshot(feed, 'mainnet')).toBeNull();
    expect(readFeedSnapshot({ ...feed, fresh_configured_pair_count: 0 }, 'testnet')).toBeNull();
    for (const overrides of [
      { age_seconds: 91 },
      { status: undefined },
      { age_seconds: null },
      { fresh: false },
      { chain: null },
    ]) {
      expect(
        readFeedSnapshot({ ...feed, configured: [{ ...row, ...overrides }] }, 'testnet')
      ).toBeNull();
    }
  });
  it('distinguishes stale prices from a chain read failure', () => {
    const stale = {
      ...feed,
      status: 'degraded',
      fresh_configured_pair_count: 0,
      stale_configured_pair_count: 1,
      configured: [{ ...row, fresh: false, status: 'stale', age_seconds: 91 }],
    };
    expect(classify('feeds', 'testnet', 200, stale)).toMatchObject({
      status: 'degraded',
      detail: '0 of 1 fresh · 1 stale',
    });
    expect(readFeedSnapshot({ ...stale, chain_error: 'Offline' }, 'testnet')).toBeNull();
  });
});
