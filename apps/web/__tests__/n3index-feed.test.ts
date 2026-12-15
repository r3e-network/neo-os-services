import { describe, expect, it } from 'vitest';
import { buildN3IndexFeedNotificationUrl } from '../lib/n3index-feed';
import { networkRegistry } from '../lib/networks';

describe('on-chain feed event lookup', () => {
  it.each(['mainnet', 'testnet'] as const)('filters %s before taking the window', (network) => {
    const hash = networkRegistry[network].neo_n3.contracts.morpheus_datafeed;
    const url = new URL(buildN3IndexFeedNotificationUrl(network, hash, 200));
    expect(url.pathname).toBe('/rest/v1/contract_notifications');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      network: 'eq.' + network,
      contract_hash: 'eq.' + hash,
      event_name: 'eq.FeedUpdated',
      order: 'block_index.desc',
      limit: '200',
      select: 'network,contract_hash,event_name,txid,block_index,vm_state,state_json',
    });
  });

  it('rejects an unconfigured or invalid feed instead of querying all contracts', () => {
    for (const invalid of ['', '0xfeed']) {
      expect(() => buildN3IndexFeedNotificationUrl('mainnet', invalid)).toThrow();
    }
  });
});
