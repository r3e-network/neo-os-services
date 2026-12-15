import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GET as state } from '../app/api/onchain/state/route';
import { GET as info } from '../app/api/oracle/public-key/route';
import { resetOnchainStateCache } from '../lib/onchain-state';

vi.mock('@/lib/operation-logs', () => ({ recordOperationLog: vi.fn() }));
vi.mock('@/lib/networks', () => ({
  getSelectedNetworkKey: () => 'testnet',
  isKnownNetworkKey: (network: string) => network === 'testnet',
  getSelectedNetwork: () => ({
    network: 'testnet',
    neo_n3: {
      rpc_urls: ['https://first.invalid', 'https://next.invalid'],
      contracts: { morpheus_oracle: 'oracle', morpheus_datafeed: 'feed' },
    },
  }),
}));

const fee = (signal?: AbortSignal) =>
  state(new Request('http://localhost/api/onchain/state?network=testnet&view=oracle', { signal }));
const metadata = () => info(new Request('http://localhost/api/oracle/public-key?network=testnet'));
const integer = (value: unknown) => ({ type: 'Integer', value });
const text = (value: string) => ({
  type: 'ByteString',
  value: Buffer.from(value).toString('base64'),
});
const halt = (item: unknown) => ({ state: 'HALT', stack: [item] });
const ok = (item: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result: halt(item) });

const calls: string[] = [];
let rpc: (first: boolean, method: string) => Response | Promise<Response>;
beforeEach(() => {
  vi.useFakeTimers();
  calls.length = 0;
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    const [, method] = JSON.parse(String(init.body)).params;
    calls.push(method);
    return rpc(url === 'https://first.invalid', method);
  });
});

afterEach(() => {
  resetOnchainStateCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([503, 429, 206])(
  'leaves HTTP %i without waiting for the body or cancel handshake',
  async (status) => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    rpc = (first) =>
      first ? new Response(new ReadableStream({ cancel }), { status }) : ok(integer('42'));
    const start = Date.now();
    const pending = Promise.all(Array.from({ length: 12 }, () => fee())).then((responses) => ({
      elapsed: Date.now() - start,
      responses,
    }));
    await vi.advanceTimersByTimeAsync(4000);
    const { responses, elapsed } = await pending;
    console.info('oracle failover', {
      status,
      elapsed,
      calls: calls.length,
      cancellations: cancel.mock.calls.length,
    });
    expect(elapsed).toBe(0);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['requestFee', 'requestFee']);
    for (const response of responses)
      expect((await response.json()).neo_n3.oracle.request_fee_raw).toBe('42');
    expect(vi.getTimerCount()).toBe(0);
  }
);

it('discards unread late headers after disconnect without touching a replacement', async () => {
  let release!: (response: Response) => void;
  rpc = () =>
    new Promise<Response>((resolve) => {
      release = resolve;
    });
  const owner = new AbortController();
  const pending = fee(owner.signal);
  owner.abort();
  expect((await pending).status).toBe(499);
  rpc = () => ok(integer('42'));
  const replacement = fee();
  const cancel = vi.fn();
  const late = new Response(new ReadableStream({ cancel }));
  const parse = vi.spyOn(late, 'json');
  release(late);
  await vi.advanceTimersByTimeAsync(0);
  expect(parse).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect((await (await replacement).json()).neo_n3.oracle.request_fee_raw).toBe('42');
  expect((await fee()).status).toBe(200);
  expect(calls).toHaveLength(2);
});

const wrong = halt(integer('999'));
it.each([
  ['mismatched id', { id: 2, result: wrong }],
  ['null id', { id: null, result: wrong }],
  ['protocol mismatch', { jsonrpc: '1.0', result: wrong }],
  ['failed envelope', { success: false, result: wrong }],
  ['exception', { result: { ...wrong, exception: 'failed' } }],
  ['result error', { result: { ...wrong, error: { code: -1 } } }],
  ['failed result', { result: { ...wrong, success: false } }],
  ['array state', { result: { ...wrong, state: ['HALT'] } }],
  ['ambiguous stack', { result: { ...wrong, stack: [integer('999'), integer('0')] } }],
] as const)('never publishes or caches a fee from a %s', async (reason, payload) => {
  rpc = (first) => (first ? Response.json(payload) : ok(integer('42')));
  const response = await fee();
  const cached = await (await fee()).json();
  console.info('fee', {
    reason,
    calls: calls.length,
    cached: cached.neo_n3.oracle.request_fee_raw,
  });
  expect((await response.json()).neo_n3.oracle.request_fee_raw).toBe('42');
  expect(cached.neo_n3.oracle.request_fee_raw).toBe('42');
  expect(calls).toHaveLength(2);
});

it('signals a failed fee read and probes again after the short failure interval', async () => {
  rpc = () => Response.json({ result: { ...wrong, exception: 'execution aborted' } });
  const response = await fee();
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ ok: false, neo_n3: { oracle: null } });
  rpc = () => ok(integer('0'));
  vi.advanceTimersByTime(1999);
  expect((await fee()).status).toBe(503);
  vi.advanceTimersByTime(1);
  expect((await (await fee()).json()).neo_n3.oracle.request_fee_raw).toBe('0');
  expect(calls).toHaveLength(3);
});

const key = 'oracleEncryptionPublicKey';
const version = 'oracleEncryptionKeyVersion';
function metadataItem(first: boolean, method: string) {
  if (method === version) return integer(first ? '4' : '5');
  return text((first ? 'old-' : 'new-') + method);
}
it.each([
  ['wrapped string', key, { type: 'String', value: ['wrong'] }],
  ['malformed bytes', key, { type: 'ByteString', value: text('wrong').value + '!' }],
  ['unexpected binary', key, { type: 'ByteString', value: '/w==' }],
  ['non-null Any', key, { type: 'Any', value: 'wrong' }],
  ['wrong type', key, integer('100')],
  ['missing version', version, { type: 'Integer' }],
  ['unpublished version beside a published key', version, { type: 'Any' }],
  ['malformed version', version, integer('1e3')],
  ['wrapped version', version, integer(['7'])],
] as const)('retries all four public metadata fields for a %s', async (reason, field, invalid) => {
  rpc = (first, method) => ok(first && method === field ? invalid : metadataItem(first, method));
  const body = await (await metadata()).json();
  console.info('metadata', {
    reason,
    calls: calls.length,
    version: body.key_version,
    available: body.available,
  });
  expect(body).toMatchObject({
    available: true,
    public_key: 'new-' + key,
    key_version: '5',
    algorithm: 'new-oracleEncryptionAlgorithm',
    verification_public_key: 'new-oracleVerificationPublicKey',
  });
  expect(calls).toHaveLength(8);
});

it('distinguishes malformed metadata on every node from a genuinely unpublished key', async () => {
  rpc = (_first, method) => ok(method === key ? integer('3') : metadataItem(true, method));
  const response = await metadata();
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toMatchObject({
    available: false,
    key_source: 'unavailable',
    public_key: null,
  });
  vi.advanceTimersByTime(2000);
  rpc = (_first, method) => ok(method === version ? integer('0') : { type: 'Any' });
  expect(await (await metadata()).json()).toMatchObject({
    available: false,
    key_source: 'onchain-unset',
  });
  expect(calls).toHaveLength(12);
});

it('retains an all-Any unpublished response without probing another deployment', async () => {
  rpc = () => ok({ type: 'Any' });
  expect(await (await metadata()).json()).toMatchObject({
    available: false,
    key_source: 'onchain-unset',
    key_version: '0',
  });
  expect(calls).toHaveLength(4);
});

it('accepts unpadded RPC bytes and preserves text without applying feed prefix reversal', async () => {
  const value = 'public-text:ATADEVLEWT';
  const item = { type: 'ByteString', value: text(value).value.replace(/=+$/, '') };
  rpc = (_first, method) => {
    const field = method === key ? item : metadataItem(true, method);
    return Response.json({ result: halt(field) });
  };
  expect(await (await metadata()).json()).toMatchObject({
    available: true,
    public_key: value,
    key_version: '4',
  });
  expect(calls).toHaveLength(4);
});
