import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GET as quote } from '../app/api/feeds/[symbol]/route';
import { GET as aggregate } from '../app/api/onchain/aggregate/route';
import { buildFeedsStatusBody } from '../lib/feeds-status';
import { fetchFeedState, resetOnchainStateCache } from '../lib/onchain-state';

vi.hoisted(() => vi.stubEnv('NEXT_PUBLIC_MORPHEUS_NETWORK', 'testnet'));
vi.mock('@/lib/runtime-status', () => ({
  buildRuntimeStatusSnapshotForNetwork: async () => ({ runtime: { status: 'operational' } }),
}));

const now = 1800000030;
const pair = 'TWELVEDATA:NEO-USD';
const other = 'TWELVEDATA:GAS-USD';
const item = (type: string, value: unknown) => ({ type, value });
const integer = (value: unknown) => item('Integer', value);
const bytes = (text: string) => item('ByteString', Buffer.from(text).toString('base64'));
const record = (name = pair, timestamp = now - 30) => [
  bytes(name),
  integer('42'),
  integer('2287000'),
  integer(String(timestamp)),
  bytes(''),
  integer('1'),
];
const feeds = (...rows: ReturnType<typeof record>[]) =>
  item(
    'Array',
    rows.map((row) => item('Struct', row))
  );
const quoteFor = (symbol = 'NEO-USD') =>
  quote(new Request('http://localhost/api/feeds/' + symbol + '?network=mainnet'), {
    params: Promise.resolve({ symbol }),
  });
const batch = () =>
  aggregate(
    new Request('http://localhost/api/onchain/aggregate?network=mainnet&pairs=NEO-USD,GAS-USD')
  );
let read: (count: number) => unknown;
let calls = 0;
let partial = false;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now * 1000);
  calls = 0;
  partial = false;
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const method = JSON.parse(String(init.body)).params[1];
    if (method === 'getAllFeedRecords') {
      const rpc = read(++calls);
      return Response.json(rpc, { status: partial && calls === 1 ? 206 : 200 });
    }
    return Response.json({ result: { state: 'HALT', stack: [integer('1')] } });
  });
});
afterEach(() => {
  resetOnchainStateCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  ['scientific price', 2, integer('1e2')],
  ['unsafe numeric price', 2, integer(Number.MAX_SAFE_INTEGER + 1)],
  ['wrapped Integer', 2, integer(['2287000'])],
  ['array price', 2, item('Array', [integer('2287000')])],
  ['numeric bytes', 2, bytes('2287000')],
  ['scientific timestamp', 3, integer('18e8')],
  ['wrapped timestamp', 3, integer(['1800000000'])],
  ['invalid round', 1, item('Boolean', true)],
  ['invalid attestation type', 4, integer('123')],
  ['invalid attestation bytes', 4, item('ByteString', '!invalid!')],
  ['invalid source', 5, item('Array', [integer('1')])],
] as const)(
  'isolates %s across the single, aggregate and status routes',
  async (name, index, bad) => {
    const invalid = record();
    invalid[index] = bad;
    read = () => ({ result: { state: 'HALT', stack: [feeds(invalid, record(other))] } });
    const [single, combined, status] = await Promise.all([
      quoteFor(),
      batch(),
      buildFeedsStatusBody({ network: 'mainnet' }),
    ]);
    const body = await single.json();
    const { quotes } = await combined.json();
    const row = status.configured.find((row) => row.pair === pair);
    console.info('invalid feed', {
      name,
      status: body.status,
      price: body.price,
      batch: quotes[pair].status,
      fresh: row?.fresh,
      reads: calls,
    });
    expect(body.status).not.toBe('ok');
    expect(body.price).toBeUndefined();
    expect(single.headers.get('cache-control')).toBe('no-store');
    expect(quotes[pair].price).toBeNull();
    expect(row?.fresh).toBe(false);
    expect(quotes[other]).toMatchObject({ status: 'ok', price: 2.287 });
    expect(status.fresh_configured_pair_count).toBe(1);
    expect(calls).toBe(1);
  }
);

it('blocks an older alias when the newest observation has an invalid price', async () => {
  const malformed = record('BINANCE-SPOT:NEO-USD', now - 1);
  malformed[2] = integer(['1000000']);
  read = () => ({ result: { state: 'HALT', stack: [feeds(record(), malformed)] } });
  expect(await (await quoteFor()).json()).toMatchObject({ status: 'unavailable' });
  expect(calls).toBe(1);
});

it.each([
  'exception',
  'additional stack entry',
  'array state',
  'RPC error',
  'partial HTTP',
  'failed result',
  'result error',
])('fails over a contradictory %s before sharing a quote', async (condition) => {
  partial = condition === 'partial HTTP';
  const invalid = record();
  invalid[2] = integer('99000000');
  const stack = feeds(invalid);
  const first = {
    ...(condition === 'RPC error' ? { error: { code: -1 } } : {}),
    result: {
      ...(condition === 'failed result' ? { success: false } : {}),
      ...(condition === 'result error' ? { error: 'failure' } : {}),
      state: condition === 'array state' ? ['HALT'] : 'HALT',
      exception: condition === 'exception' ? 'fault' : null,
      stack: condition === 'additional stack entry' ? [stack, stack] : [stack],
    },
  };
  read = (n) => (n === 1 ? first : { result: { state: 'HALT', stack: [feeds(record())] } });
  const responses = await Promise.all(Array.from({ length: 12 }, () => quoteFor()));
  const prices = await Promise.all(responses.map(async (r) => (await r.json()).price));
  console.info('fallback', { condition, reads: calls, price: prices[0] });
  expect(prices).toEqual(Array(12).fill(2.287));
  expect(calls).toBe(2);
});

it('preserves exact integer strings, including a round above Number.MAX_SAFE_INTEGER', async () => {
  const row = record();
  row[1] = integer('900719925474099312345');
  row[2] = integer('900719925474099312345');
  read = () => ({ result: { state: 'HALT', stack: [feeds(row)] } });
  expect(await (await quoteFor()).json()).toMatchObject({
    status: 'ok',
    price_units: '900719925474099312345',
    price_display: '900719925474099.312345',
    round_id: '900719925474099312345',
  });
  expect(calls).toBe(1);
});

it('keeps distinct aggregate and provider keys and binary attestation bytes', async () => {
  const provider = record();
  provider[4] = bytes('A'.repeat(32));
  const aggregate = record('AGG:NEO-USD');
  aggregate[4] = bytes('a'.repeat(20));
  aggregate[2] = integer(5678901);
  read = () => ({ result: { state: 'HALT', stack: [feeds(provider, aggregate)] } });
  const [a, b, snapshot] = await Promise.all([
    quoteFor(),
    quoteFor('AGG:NEO-USD'),
    fetchFeedState('mainnet'),
  ]);
  expect(await a.json()).toMatchObject({ status: 'ok', price_display: '2.287000' });
  expect(await b.json()).toMatchObject({ status: 'ok', price_display: '5.678901' });
  const records = snapshot.neo_n3.datafeed?.records ?? [];
  expect(records.find((r) => r.pair === pair)?.attestation_hash).toBe('0x' + '41'.repeat(32));
  expect(records.find((r) => r.pair === 'AGG:NEO-USD')?.attestation_hash).toBe(
    '0x' + '61'.repeat(20)
  );
  expect(calls).toBe(1);
});

it('continues to decode a legacy reversed provider key and accept zero metadata', async () => {
  const legacy = record([...pair].reverse().join(''));
  legacy[1] = integer('0');
  legacy[5] = integer('0');
  read = () => ({ result: { state: 'HALT', stack: [feeds(legacy)] } });
  expect(await (await quoteFor()).json()).toMatchObject({
    status: 'ok',
    price_display: '2.287000',
    round_id: '0',
  });
  expect(calls).toBe(1);
});

it('keeps a corrupt encoded key from overriding another asset, without requiring Base64 padding', async () => {
  const wrong = record(pair, now - 1);
  wrong[0] = item('ByteString', Buffer.from(pair).toString('base64') + '!');
  wrong[2] = integer('99000000');
  const good = record('NEO-USD');
  good[0] = item('ByteString', Buffer.from('NEO-USD').toString('base64').replace(/=+$/, ''));
  read = () => ({ result: { state: 'HALT', stack: [feeds(wrong, good)] } });
  expect(await (await quoteFor()).json()).toMatchObject({
    status: 'ok',
    price_display: '2.287000',
  });
  expect(calls).toBe(1);
});
