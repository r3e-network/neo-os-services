import { afterEach, expect, it, vi } from 'vitest';
import { GET } from '../app/api/onchain/state/route';
import { resetOnchainStateCache } from '@/lib/onchain-state';

vi.mock('@/lib/operation-logs', () => ({ recordOperationLog: vi.fn() }));
afterEach(() => {
  resetOnchainStateCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const request = (network = 'testnet', view = 'oracle') =>
  GET(new Request(`https://example.test/api/onchain/state?network=${network}&view=${view}`));

function mockRpc(fee: unknown = '12300000', feedsOk = true) {
  const methods: string[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const method = JSON.parse(String(init.body)).params[1];
    methods.push(method);
    const item =
      method === 'getAllFeedRecords' && feedsOk
        ? { type: 'Array', value: [] }
        : { type: 'Integer', value: fee };
    return Response.json({ result: { state: 'HALT', stack: [item] } });
  });
  return methods;
}

it('coalesces 60 cold workbench requests, isolates networks and leaves full reads complete', async () => {
  const methods = mockRpc();
  const rows = await Promise.all(Array.from({ length: 60 }, async () => (await request()).json()));
  expect(methods).toEqual(['requestFee']);
  const first = rows[0];
  expect(first.ok).toBe(true);
  expect(first.neo_n3.oracle.request_fee_display).toBe('0.12300000 GAS');
  expect(first.neo_n3.datafeed).toBeNull();
  expect(first.neo_n3.oracle).not.toHaveProperty('updater');
  expect(rows.every((row) => row.generated_at === first.generated_at)).toBe(true);
  expect((await request('invalid')).status).toBe(400);
  expect((await (await request('mainnet')).json()).network).toBe('mainnet');
  expect(methods).toEqual(['requestFee', 'requestFee']);
  const full = await (await request('testnet', 'full')).json();
  expect(full.neo_n3.datafeed.records).toEqual([]);
  expect(methods).toHaveLength(9);
});

it('projects a warm snapshot without mutation or extending its expiry', async () => {
  vi.useFakeTimers();
  const methods = mockRpc('0');
  const full = await (await request('testnet', 'full')).json();
  vi.advanceTimersByTime(11999);
  const projection = await (await request()).json();
  expect(projection.generated_at).toBe(full.generated_at);
  expect(projection.neo_n3.oracle.request_fee_display).toBe('0.00000000 GAS');
  expect(projection.neo_n3.oracle).not.toHaveProperty('updater');
  expect(await (await request('testnet', 'full')).json()).toEqual(full);
  expect(methods).toHaveLength(7);
  vi.advanceTimersByTime(1);
  await request();
  expect(methods).toHaveLength(8);
});

it('keeps Oracle available when unrelated feed data is malformed', async () => {
  mockRpc('42', false);
  expect((await request('testnet', 'full')).status).toBe(503);
  expect((await request()).status).toBe(200);
});

it.each([null, '', '-1', '1.1', {}] as unknown[])(
  'rejects a malformed fee %j and retries after two seconds',
  async (fee) => {
    vi.useFakeTimers();
    mockRpc(fee);
    expect((await request()).status).toBe(503);
    const methods = mockRpc();
    expect((await request()).status).toBe(503);
    expect(methods).toHaveLength(0);
    vi.advanceTimersByTime(2000);
    expect((await request()).status).toBe(200);
  }
);

it('aborts stalled reads and returns a failure within the total time budget', async () => {
  vi.useFakeTimers();
  const signals: AbortSignal[] = [];
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    signals.push(init.signal!);
    return new Promise(() => {});
  });
  const pending = request();
  await vi.advanceTimersByTimeAsync(8000);
  expect((await pending).status).toBe(503);
  expect(signals.length).toBeGreaterThan(0);
  expect(signals.every((signal) => signal.aborted)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});
