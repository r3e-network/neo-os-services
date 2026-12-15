import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GET as publicInfo } from '../app/api/oracle/public-key/route';
import { GET as chainState } from '../app/api/onchain/state/route';
import { resetOnchainStateCache } from '../lib/onchain-state';

vi.mock('@/lib/operation-logs', () => ({ recordOperationLog: vi.fn() }));
vi.mock('@/lib/networks', () => ({
  getSelectedNetworkKey: (network: string) => network || 'testnet',
  isKnownNetworkKey: (network: string) => ['mainnet', 'testnet'].includes(network),
  getSelectedNetwork: (network: string) => ({
    network,
    neo_n3: {
      rpc_urls: ['https://first.invalid', 'https://second.invalid'],
      rpc_url: 'https://first.invalid',
      contracts: { morpheus_oracle: network + '-oracle', morpheus_datafeed: network + '-feed' },
      domains: {},
    },
  }),
}));

const read = (network = 'testnet') =>
  publicInfo(new Request('http://localhost/api/oracle/public-key?network=' + network));
const state = (view: string) =>
  chainState(new Request('http://localhost/api/onchain/state?network=testnet&view=' + view));

let mode: 'ready' | 'unset' | 'bad-version' | 'slow' | 'hung' | 'offline' | 'bad-feed';
const calls: { url: string; method: string; signal: AbortSignal }[] = [];
const fields = [
  'oracleEncryptionPublicKey',
  'oracleEncryptionAlgorithm',
  'oracleEncryptionKeyVersion',
  'oracleVerificationPublicKey',
];

beforeEach(() => {
  resetOnchainStateCache();
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 0, 8));
  calls.length = 0;
  mode = 'ready';
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const [contract, method] = JSON.parse(String(init.body)).params;
    calls.push({ url, method, signal: init.signal! });
    const first = url.includes('first');
    const tag = (first ? 'one-' : 'two-') + contract;
    if (mode === 'hung' || (mode === 'slow' && first)) return new Promise(() => {});
    if (
      mode === 'offline' ||
      (mode === 'bad-version' && first && method === 'oracleEncryptionKeyVersion') ||
      (mode === 'bad-feed' && method === 'getAllFeedRecords')
    )
      return new Response(null, { status: 503 });
    const item =
      method === 'getAllFeedRecords'
        ? { type: 'Array', value: [] }
        : method === 'requestFee'
          ? { type: 'Integer', value: '12300000' }
          : mode === 'unset'
            ? { type: 'Any' }
            : method === 'oracleEncryptionKeyVersion'
              ? { type: 'Integer', value: first ? '17' : '18' }
              : { type: 'String', value: tag };
    return Response.json({ result: { state: 'HALT', stack: [item] } });
  });
});
afterEach(() => {
  resetOnchainStateCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('coalesces a burst by network and bounds HTTP caching by the original observation', async () => {
  const responses = await Promise.all(Array.from({ length: 60 }, () => read()));
  console.info('public-burst', { callers: responses.length, rpc: calls.length });
  expect(calls.map((c) => c.method).sort()).toEqual([...fields].sort());
  expect((await responses[0].json()).public_key).toBe('one-testnet-oracle');
  expect((await (await read('mainnet')).json()).public_key).toBe('one-mainnet-oracle');
  vi.advanceTimersByTime(11999);
  expect((await read()).headers.get('cache-control')).toBe('public, max-age=18');
  expect(calls).toHaveLength(8);
  vi.advanceTimersByTime(1);
  await read();
  expect(calls).toHaveLength(12);
});

it('does not splice version and metadata together from different nodes', async () => {
  mode = 'bad-version';
  const body = await (await read()).json();
  expect(body).toMatchObject({
    public_key: 'two-testnet-oracle',
    algorithm: 'two-testnet-oracle',
    verification_public_key: 'two-testnet-oracle',
    key_version: '18',
  });
});

it('cancels stalled attempts and reaches the fallback before the workbench timeout', async () => {
  mode = 'slow';
  const pending = read();
  await vi.advanceTimersByTimeAsync(4000);
  expect(calls).toHaveLength(8);
  expect(calls.slice(0, 4).every((c) => c.signal.aborted)).toBe(true);
  expect((await (await pending).json()).public_key).toBe('two-testnet-oracle');
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['offline', 'unset'] as const)(
  'recovers from %s after two seconds without pinning failures in the browser',
  async (condition) => {
    mode = condition;
    const failed = await read();
    expect((await failed.json()).available).toBe(false);
    expect(failed.headers.get('cache-control')).toBe('no-store');
    const attempts = calls.length;
    mode = 'ready';
    vi.advanceTimersByTime(1999);
    expect((await (await read()).json()).available).toBe(false);
    expect(calls).toHaveLength(attempts);
    vi.advanceTimersByTime(1);
    expect((await (await read()).json()).available).toBe(true);
    expect(calls).toHaveLength(attempts + 4);
  }
);

it('shares overlapping methods with a full view and honours explicit invalidation', async () => {
  await Promise.all([read(), state('full')]);
  expect(calls).toHaveLength(8);
  expect(new Set(calls.map((c) => c.method)).size).toBe(8);
  resetOnchainStateCache();
  await read();
  expect(calls).toHaveLength(12);
});

it('keeps the fee and public metadata available independently of the price registry', async () => {
  mode = 'bad-feed';
  const [fee, info] = await Promise.all([state('oracle'), read()]);
  expect((await fee.json()).neo_n3.oracle.request_fee_display).toBe('0.12300000 GAS');
  expect((await info.json()).available).toBe(true);
  expect(calls).toHaveLength(5);
  expect(calls.map((c) => c.method)).not.toContain('getAllFeedRecords');
});

it('releases every stalled reader at the total deadline and starts a new group on recovery', async () => {
  mode = 'hung';
  const pending = Promise.all([read(), read()]);
  await vi.advanceTimersByTimeAsync(8000);
  const [first, other] = await pending;
  expect((await first.json()).available).toBe(false);
  expect(other.headers.get('cache-control')).toBe('no-store');
  expect(calls).toHaveLength(8);
  expect(calls.every((c) => c.signal.aborted)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  mode = 'ready';
  vi.advanceTimersByTime(2000);
  expect((await (await read()).json()).available).toBe(true);
  expect(calls).toHaveLength(12);
});
