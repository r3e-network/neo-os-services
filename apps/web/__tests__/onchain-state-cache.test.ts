import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// fetchNeoN3State fans out 7 RPC reads per uncached fetchOnchainState call.
const RPC_READS_PER_FETCH = 7;

const selectedNetwork = {
  network: 'testnet',
  neo_n3: {
    rpc_url: 'https://rpc.test.example',
    contracts: {
      morpheus_oracle: '0xoracle',
      morpheus_datafeed: '0xdatafeed',
    },
    domains: {},
  },
};

const getSelectedNetwork = vi.fn(() => selectedNetwork);
const getSelectedNetworkKey = vi.fn((override?: string | null) => override || 'testnet');

vi.mock('@/lib/networks', () => ({ getSelectedNetwork, getSelectedNetworkKey }));

function stubSuccessfulRpc() {
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    const item =
      JSON.parse(String(init.body)).params[1] === 'getAllFeedRecords'
        ? { type: 'Array', value: [] }
        : { type: 'Integer', value: '0' };
    return Response.json({ result: { state: 'HALT', stack: [item] } });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('onchain state cache', () => {
  beforeEach(async () => {
    vi.resetModules();
    getSelectedNetwork.mockClear();
    getSelectedNetworkKey.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('serves a repeat (network, limit) read from the short server-side cache', async () => {
    const fetchMock = stubSuccessfulRpc();
    const { fetchOnchainState, resetOnchainStateCache } = await import('@/lib/onchain-state');
    resetOnchainStateCache();

    const first = await fetchOnchainState(12);
    const second = await fetchOnchainState(12);

    expect(second).toBe(first);
    expect(fetchMock).toHaveBeenCalledTimes(RPC_READS_PER_FETCH);
  });

  it('shares the snapshot across limits but isolates networks', async () => {
    const fetchMock = stubSuccessfulRpc();
    const { fetchOnchainState, resetOnchainStateCache } = await import('@/lib/onchain-state');
    resetOnchainStateCache();

    await fetchOnchainState(12, 'testnet');
    await fetchOnchainState(24, 'testnet'); // different limit -> same RPC snapshot
    await fetchOnchainState(12, 'mainnet'); // different network -> miss
    await fetchOnchainState(12, 'testnet'); // repeat -> hit

    expect(fetchMock).toHaveBeenCalledTimes(RPC_READS_PER_FETCH * 2);
  });

  it('forces a fresh chain read after resetOnchainStateCache()', async () => {
    const fetchMock = stubSuccessfulRpc();
    const { fetchOnchainState, resetOnchainStateCache } = await import('@/lib/onchain-state');
    resetOnchainStateCache();

    await fetchOnchainState(12);
    resetOnchainStateCache();
    await fetchOnchainState(12);

    expect(fetchMock).toHaveBeenCalledTimes(RPC_READS_PER_FETCH * 2);
  });

  it('performs seven reads for 60 concurrent callers and preserves each limit and full count', async () => {
    const records = Array.from({ length: 205 }, (_, index) => ({
      type: 'Struct',
      value: ['NEO-USD', '1', '42', String(index + 1), '', '1'].map((value) => ({
        type: 'String',
        value,
      })),
    }));
    const rpc = vi.fn(async (_url, init) => {
      const item =
        JSON.parse(init.body).params[1] === 'getAllFeedRecords'
          ? { type: 'Array', value: records }
          : { type: 'Integer', value: '0' };
      return Response.json({ result: { state: 'HALT', stack: [item] } });
    });
    vi.stubGlobal('fetch', rpc);
    const { fetchOnchainState } = await import('@/lib/onchain-state');
    const limits = [1, 12, 50, 200, 400, NaN];
    const results = await Promise.all(
      Array.from({ length: 60 }, (_, i) => fetchOnchainState(limits[i % 6]))
    );
    expect(rpc).toHaveBeenCalledTimes(7);
    for (const [i, result] of results.entries()) {
      expect(result.neo_n3.datafeed?.records).toHaveLength([1, 12, 50, 200, 200, 12][i % 6]);
      expect(result.neo_n3.datafeed?.pair_count).toBe(205);
      expect(result.neo_n3.datafeed?.records[0].timestamp).toBe('205');
    }
  });

  it('rejects empty RPC envelopes, coalesces failures, and recovers after two seconds', async () => {
    vi.useFakeTimers();
    const rpc = stubSuccessfulRpc();
    rpc.mockResolvedValueOnce(Response.json({}));
    const { fetchOnchainState } = await import('@/lib/onchain-state');
    expect((await fetchOnchainState()).neo_n3.error).toMatch(/Invalid RPC/);
    expect((await fetchOnchainState(1)).neo_n3.error).toBeTruthy();
    expect(rpc).toHaveBeenCalledTimes(7);
    vi.advanceTimersByTime(2000);
    expect((await fetchOnchainState()).neo_n3.error).toBeNull();
    vi.advanceTimersByTime(11999);
    await fetchOnchainState();
    expect(rpc).toHaveBeenCalledTimes(14);
    vi.advanceTimersByTime(1);
    await fetchOnchainState();
    expect(rpc).toHaveBeenCalledTimes(21);
  });

  it('does not restore an in-flight entry after a reset', async () => {
    const rpc = stubSuccessfulRpc();
    const { fetchOnchainState, resetOnchainStateCache } = await import('@/lib/onchain-state');
    const old = fetchOnchainState();
    resetOnchainStateCache();
    await old;
    await fetchOnchainState();
    expect(rpc).toHaveBeenCalledTimes(14);
  });

  it('cancels all stalled reads on the primary and reserves time for failover', async () => {
    vi.useFakeTimers();
    const network = {
      ...selectedNetwork,
      neo_n3: { ...selectedNetwork.neo_n3, rpc_urls: ['https://slow.example'] },
    };
    getSelectedNetwork.mockReturnValueOnce(network).mockReturnValueOnce(network);
    const primary: AbortSignal[] = [];
    const fallback = stubSuccessfulRpc();
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      if (url !== 'https://slow.example') return fallback(url, init);
      primary.push(init.signal!);
      return new Promise(() => {});
    });
    const { fetchOnchainState } = await import('@/lib/onchain-state');
    const result = fetchOnchainState();
    await vi.advanceTimersByTimeAsync(3999);
    expect(primary).toHaveLength(7);
    expect(fallback).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).neo_n3.error).toBeNull();
    expect(primary.every((signal) => signal.aborted)).toBe(true);
    expect(fallback).toHaveBeenCalledTimes(7);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds a stalled response body even when fetch ignores abort', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', async () => ({ ok: true, json: () => new Promise(() => {}) }));
    const { fetchOnchainState } = await import('@/lib/onchain-state');
    const result = fetchOnchainState();
    await vi.advanceTimersByTimeAsync(8000);
    expect((await result).neo_n3.error).toMatch(/timed out/);
    expect(vi.getTimerCount()).toBe(0);
  });
});
