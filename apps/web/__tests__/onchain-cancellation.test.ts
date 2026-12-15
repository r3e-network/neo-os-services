import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GET as state } from '@/app/api/onchain/state/route';
import { GET as aggregate } from '@/app/api/onchain/aggregate/route';
import { GET as status } from '@/app/api/feeds/status/route';
import { GET as quote } from '@/app/api/feeds/[symbol]/route';
import { GET as metadata } from '@/app/api/oracle/public-key/route';
import { resetOnchainStateCache, fetchFeedState } from '@/lib/onchain-state';
import { resetFeedsStatusCache } from '@/lib/feeds-status';
import { resetRateLimitMap } from '@/lib/rate-limit';

// Loading the real networks module in the partial mock reads the default
// network before tests begin. Match the explicit testnet requests below.
vi.hoisted(() => {
  vi.stubEnv('MORPHEUS_NETWORK', 'testnet');
  vi.stubEnv('NEXT_PUBLIC_MORPHEUS_NETWORK', 'testnet');
});
afterAll(() => vi.unstubAllEnvs());

vi.mock('@/lib/operation-logs', () => ({ recordOperationLog: vi.fn() }));
vi.mock('@/lib/runtime-status', () => ({
  buildRuntimeStatusSnapshotForNetwork: async () => ({
    runtime: { status: 'operational' },
    catalog: { topology: {}, automation: {} },
  }),
}));
vi.mock('@/lib/networks', async (original) => ({
  ...(await original<typeof import('@/lib/networks')>()),
  getSelectedNetwork: (network: string) => ({
    network,
    neo_n3: {
      rpc_urls: ['https://one.invalid', 'https://two.invalid'],
      rpc_url: 'https://one.invalid',
      contracts: { morpheus_oracle: network + '-oracle', morpheus_datafeed: network + '-feed' },
      domains: {},
    },
  }),
}));

const calls: { signal: AbortSignal; method: string; finish: () => void }[] = [];
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
beforeEach(() => {
  vi.useFakeTimers();
  resetOnchainStateCache();
  resetFeedsStatusCache();
  resetRateLimitMap();
  calls.length = 0;
  // Ignore abort deliberately: the server must still release the route and timer.
  vi.stubGlobal(
    'fetch',
    (_url: string, init: RequestInit) =>
      new Promise<Response>((resolve) => {
        const method = JSON.parse(String(init.body)).params[1];
        const item =
          method === 'getAllFeedRecords'
            ? { type: 'Array', value: [] }
            : { type: 'Integer', value: '15' };
        calls.push({
          signal: init.signal!,
          method,
          finish: () => resolve(Response.json({ result: { state: 'HALT', stack: [item] } })),
        });
      })
  );
});
afterEach(() => {
  resetOnchainStateCache();
  resetFeedsStatusCache();
  resetRateLimitMap();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const cases = [
  ['full', state, 7],
  ['fee', state, 1],
  ['monitor', aggregate, 2],
  ['details', status, 1],
  ['quote', (r: Request) => quote(r, { params: Promise.resolve({ symbol: 'NEO-USD' }) }), 1],
  ['metadata', metadata, 4],
] as const;

function request(controller: AbortController, view: string) {
  return new Request(
    'https://local.invalid/read?network=testnet&view=' + (view === 'fee' ? 'oracle' : view),
    { signal: controller.signal }
  );
}
it.each(cases)(
  'releases abandoned %s calls immediately without failover',
  async (view, route, total) => {
    const controller = new AbortController();
    let done = false;
    const response = route(request(controller, view)).then((r) => {
      done = true;
      return r;
    });
    await tick();
    expect(calls).toHaveLength(total);
    controller.abort();
    await tick();
    const immediate = {
      done,
      active: calls.filter((c) => !c.signal.aborted).length,
      timers: vi.getTimerCount(),
    };
    await tick(8100);
    const result = await response;
    expect(immediate).toEqual({ done: true, active: 0, timers: 0 });
    expect(calls).toHaveLength(total);
    expect(result.status).toBe(499);
    expect(result.headers.get('cache-control')).toBe('no-store');
  }
);

it('does no work for already disconnected callers', async () => {
  const owner = new AbortController();
  owner.abort();
  for (const [view, route] of cases) expect((await route(request(owner, view))).status).toBe(499);
  expect(calls).toHaveLength(0);
});

it('keeps a shared state load and publishes its cache when its first caller leaves', async () => {
  const first = new AbortController();
  const second = new AbortController();
  const a = state(request(first, 'full'));
  const b = state(request(second, 'full'));
  expect(calls).toHaveLength(7);
  first.abort();
  expect((await a).status).toBe(499);
  expect(calls.every((c) => !c.signal.aborted)).toBe(true);
  calls.forEach((c) => c.finish());
  expect((await b).status).toBe(200);
  second.abort();
  expect((await state(request(new AbortController(), 'full'))).status).toBe(200);
  expect(calls).toHaveLength(7);
  expect(vi.getTimerCount()).toBe(0);
});

it('detaches only the unused transports when full state, fees and feed status share a node', async () => {
  const full = new AbortController();
  const fee = new AbortController();
  const details = new AbortController();
  const a = state(request(full, 'full'));
  const b = state(request(fee, 'fee'));
  const c = status(request(details, 'details'));
  await tick();
  expect(calls).toHaveLength(7);
  full.abort();
  expect((await a).status).toBe(499);
  const active = () => calls.filter((c) => !c.signal.aborted).map((c) => c.method);
  expect(active()).toEqual(['requestFee', 'getAllFeedRecords']);
  fee.abort();
  expect((await b).status).toBe(499);
  expect(active()).toEqual(['getAllFeedRecords']);
  calls.find((c) => c.method === 'getAllFeedRecords')!.finish();
  expect((await c).status).toBe(200);
  expect(vi.getTimerCount()).toBe(0);
  expect(calls).toHaveLength(7);
});

it('retains a non-cancellable reader after a nested status read is aborted', async () => {
  const owner = new AbortController();
  const a = status(request(owner, 'details'));
  await tick();
  const b = fetchFeedState('testnet');
  owner.abort();
  expect((await a).status).toBe(499);
  expect(calls).toHaveLength(1);
  expect(calls[0].signal.aborted).toBe(false);
  calls[0].finish();
  expect((await b).neo_n3.datafeed?.pair_count).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('evicts synchronously, allows immediate replacement and ignores late abandoned completions', async () => {
  const owner = new AbortController();
  const a = state(request(owner, 'full'));
  owner.abort();
  const b = state(request(new AbortController(), 'full'));
  expect(calls).toHaveLength(14);
  calls.slice(0, 7).forEach((c) => c.finish());
  await tick();
  expect((await a).status).toBe(499);
  const c = state(request(new AbortController(), 'full'));
  expect(calls).toHaveLength(14);
  expect(calls.slice(7).every((c) => !c.signal.aborted)).toBe(true);
  calls.slice(7).forEach((c) => c.finish());
  expect((await b).status).toBe(200);
  expect((await c).status).toBe(200);
  expect(vi.getTimerCount()).toBe(0);
});

it('aborts a secondary attempt without cancelling a reader on the other network', async () => {
  const closed = new AbortController();
  const a = state(request(closed, 'fee'));
  const b = state(new Request('https://local.invalid/read?network=mainnet&view=oracle'));
  await tick(4001);
  expect(calls).toHaveLength(4);
  expect(calls.map((c) => c.signal.aborted)).toEqual([true, true, false, false]);
  closed.abort();
  expect((await a).status).toBe(499);
  expect(calls[2].signal.aborted).toBe(true);
  expect(calls[3].signal.aborted).toBe(false);
  calls[3].finish();
  expect((await b).status).toBe(200);
  expect(vi.getTimerCount()).toBe(0);
});
