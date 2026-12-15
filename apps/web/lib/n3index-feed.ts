export function buildN3IndexFeedNotificationUrl(
  network: 'mainnet' | 'testnet',
  contractHash: string,
  limit = 100
) {
  const contract = contractHash.trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(contract)) throw new Error('Invalid feed contract');

  // Fura's network/contract/event index applies the window *after* both
  // filters. Projecting just these fields skips the block and raw log reads.
  const params = new URLSearchParams({
    network: `eq.${network}`,
    contract_hash: `eq.${contract}`,
    event_name: 'eq.FeedUpdated',
    select: 'network,contract_hash,event_name,txid,block_index,vm_state,state_json',
    limit: String(Math.max(Math.min(limit, 500), 1)),
    order: 'block_index.desc',
  });
  return `https://api.n3index.dev/rest/v1/contract_notifications?${params.toString()}`;
}
