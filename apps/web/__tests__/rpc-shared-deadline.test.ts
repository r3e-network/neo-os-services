import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  fetchFeedState,
  fetchOnchainSnapshot,
  fetchOraclePublicInfo,
  fetchOracleState,
  resetOnchainStateCache,
} from '@/lib/onchain-state';

vi.mock('@/lib/networks', () => ({
  getSelectedNetworkKey: (key: string) => key,
  getSelectedNetwork: (network: string) => ({
    network,
    neo_n3: {
      rpc_urls: nodes,
      contracts: { morpheus_oracle: 'oracle', morpheus_datafeed: 'feed' },
    },
  }),
}));

const first = 'https://one.invalid';
const second = 'https://two.invalid';
const third = 'https://three.invalid';
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const calls: { url: string; method: string; signal: AbortSignal }[] = [];
let nodes: string[];
let wait: (node: string, method: string) => number;

function item(url: string, method: string) {
  const value = url === first ? '1' : url === second ? '2' : '3';
  if (method === 'getAllFeedRecords') return { type: 'Array', value: [] };
  if (method === 'oracleEncryptionPublicKey') return { type: 'String', value: 'key-' + value };
  return { type: 'Integer', value };
}

beforeEach(() => {
  vi.useFakeTimers();
  nodes = [first, second];
  wait = (url) => (url === first ? Infinity : 50);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const method = JSON.parse(String(init.body)).params[1];
    calls.push({ url, method, signal: init.signal! });
    const delay = wait(url, method);
    // The transport may ignore abort, or even succeed after the attempt has expired.
    if (delay === Infinity) return new Promise(() => {});
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    return Response.json({ result: { state: 'HALT', stack: [item(url, method)] } });
  });
});

afterEach(() => {
  resetOnchainStateCache();
  calls.length = 0;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('moves staggered fee, feed and public metadata readers to the same fallback in one wave', async () => {
  const started = Date.now();
  const full = fetchOnchainSnapshot('testnet');
  await tick(3000);
  const late = Promise.all([
    fetchOracleState('testnet'),
    fetchFeedState('testnet'),
    fetchOraclePublicInfo('testnet'),
  ]).then(([fee, feed, info]) => ({
    elapsed: Date.now() - started,
    fee: fee.neo_n3.oracle?.request_fee_raw,
    count: feed.neo_n3.datafeed?.pair_count,
    key: info.publicKey,
    version: info.keyVersion,
  }));
  await tick(999);
  expect(calls).toHaveLength(8);
  await tick(4051);
  const measured = { ...(await late), reads: calls.length };
  console.info('staggered views', measured);
  expect(measured).toEqual({
    elapsed: 4050,
    fee: '2',
    count: 0,
    key: 'key-2',
    version: '2',
    reads: 16,
  });
  expect((await full).neo_n3.oracle?.request_fee_raw).toBe('2');
  expect(calls.every((call) => call.signal.aborted)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('rejects a late primary response instead of returning a different fee to a joined caller', async () => {
  wait = (url, method) => (url === first && method === 'requestFee' ? 4700 : 0);
  const full = fetchOnchainSnapshot('mainnet');
  await tick(3000);
  const late = fetchOracleState('mainnet');
  await tick(1800);
  const warm = await fetchOracleState('mainnet');
  const fees = [await full, await late, warm].map((body) => body.neo_n3.oracle?.request_fee_raw);
  console.info('full, joined, warm', fees);
  expect(fees).toEqual(['2', '2', '2']);
  expect(calls).toHaveLength(14);
});

it('retries the entire joining snapshot on one node, including on a second shared timeout', async () => {
  nodes.push(third);
  wait = (url, method) => (url !== third && method === 'requestFee' ? Infinity : 50);
  const early = fetchOracleState('mainnet');
  await tick(3000);
  const full = fetchOnchainSnapshot('mainnet');
  await tick(3050);
  expect(calls.filter((call) => call.url === third)).toHaveLength(7);
  expect((await early).neo_n3.oracle?.request_fee_raw).toBe('3');
  expect((await full).neo_n3.oracle).toMatchObject({ request_fee_raw: '3', updater: '3' });
  expect(calls).toHaveLength(21);
  expect(vi.getTimerCount()).toBe(0);
});

it('does not forward a disconnect or a cancelled timer from the initiating reader', async () => {
  wait = () => 4500;
  const owner = new AbortController();
  const full = fetchOnchainSnapshot('mainnet', owner.signal);
  await tick(3000);
  const fee = fetchOracleState('mainnet');
  owner.abort();
  await expect(full).rejects.toMatchObject({ name: 'AbortError' });
  expect(calls.filter((c) => !c.signal.aborted).map((c) => c.method)).toEqual(['requestFee']);
  await tick(1500);
  expect((await fee).neo_n3.oracle?.request_fee_raw).toBe('1');
  expect(calls).toHaveLength(7);
  expect(vi.getTimerCount()).toBe(0);
});

it('never transfers the final node deadline to a reader with time remaining', async () => {
  nodes = [first];
  wait = () => 8500;
  const full = fetchOnchainSnapshot('mainnet');
  await tick(3000);
  const fee = fetchOracleState('mainnet');
  await tick(5500);
  expect((await full).neo_n3.error).toMatch(/timed out/);
  expect((await fee).neo_n3.oracle?.request_fee_raw).toBe('1');
  expect(calls).toHaveLength(7);
  expect(vi.getTimerCount()).toBe(0);
});

it('does not transfer the deadline of an unrelated field after shared reads have settled', async () => {
  wait = (url, method) => {
    if (url === second) return 0;
    if (method === 'updater') return Infinity;
    return method === 'oracleEncryptionPublicKey' ? 1800 : 3500;
  };
  const early = fetchOnchainSnapshot('testnet');
  await tick(3000);
  const info = fetchOraclePublicInfo('testnet');
  await tick(1800);
  expect((await early).neo_n3.oracle?.request_fee_raw).toBe('2');
  expect(await info).toMatchObject({ publicKey: 'key-1', keyVersion: '1' });
  expect(calls).toHaveLength(15);
  expect(vi.getTimerCount()).toBe(0);
});

it('preserves the short failure cooldown and retries after all joined attempts fail', async () => {
  wait = () => Infinity;
  const early = fetchOnchainSnapshot('mainnet');
  await tick(3000);
  const fee = fetchOracleState('mainnet');
  await tick(5000);
  expect((await early).neo_n3.error).toMatch(/timed out/);
  const fallback = calls.filter((c) => c.url === second && c.method === 'requestFee');
  expect(fallback).toHaveLength(1);
  expect(fallback[0].signal.aborted).toBe(false);
  await tick(3000);
  expect((await fee).neo_n3.error).toMatch(/timed out/);
  expect(fallback[0].signal.aborted).toBe(true);
  wait = () => 0;
  await tick(1999);
  expect((await fetchOracleState('mainnet')).neo_n3.error).toMatch(/timed out/);
  expect(calls).toHaveLength(14);
  await tick(1);
  const retry = await fetchOracleState('mainnet');
  expect(retry.neo_n3.oracle?.request_fee_raw).toBe('1');
  expect(calls).toHaveLength(15);
  expect(vi.getTimerCount()).toBe(0);
});
