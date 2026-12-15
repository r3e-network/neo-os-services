import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_FEED_SYMBOLS } from '@/lib/feed-defaults';
import { checks } from '@/lib/service-probes';
import { createStatusChecks, STATUS_INTERVAL, type StatusReport } from '@/lib/status-checks';
import { startVisibleRefresh } from '@/lib/use-visible-refresh';

vi.mock('@/lib/operation-logs', () => ({ recordOperationLog: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

it('cancels the pending RPC via the route and reopens only the incomplete check on foreground', async () => {
  vi.stubEnv('NEXT_PUBLIC_MORPHEUS_NETWORK', 'testnet');
  const routes = {
    web: (await import('../app/api/health/route')).GET,
    runtime: (await import('../app/api/runtime/status/route')).GET,
    chain: (await import('../app/api/onchain/state/route')).GET,
    feeds: (await import('../app/api/feeds/status/route')).GET,
    catalog: (await import('../app/api/feeds/catalog/route')).GET,
    providers: (await import('../app/api/providers/route')).GET,
  };
  vi.useFakeTimers();
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
  const origin = 'https://local.invalid';
  vi.stubGlobal('window', { location: { origin } });
  const visibility = (hidden: boolean) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  };
  const calls: string[] = [];
  const chainStatus: number[] = [];
  const updaters: AbortSignal[] = [];
  const records = DEFAULT_FEED_SYMBOLS.map((pair) => ({
    type: 'Struct',
    value: [pair, '1', '5000000', String(Math.floor(Date.now() / 1000)), '', '1'].map((value) => ({
      type: 'String',
      value,
    })),
  }));
  // Use the actual six GET handlers. Only the runtime box and RPC are stubs.
  vi.stubGlobal('fetch', async (input: URL | string, init: RequestInit) => {
    const url = new URL(input);
    if (url.origin === origin) {
      const check = checks.find(({ path }) => new URL(path, origin).pathname === url.pathname)!;
      calls.push(check.key);
      const response = await routes[check.key](new Request(input, init));
      if (check.key === 'chain') chainStatus.push(response.status);
      return response;
    }
    if (init.method === 'GET')
      return Response.json({ network: 'mainnet', ready: true, status: 'ok' });
    const method = JSON.parse(String(init.body)).params[1];
    if (method === 'updater') {
      updaters.push(init.signal!);
      if (updaters.length === 1) return new Promise<Response>(() => {});
    }
    const item =
      method === 'getAllFeedRecords'
        ? { type: 'Array', value: records }
        : { type: 'Integer', value: '15' };
    return Response.json({ result: { state: 'HALT', stack: [item] } });
  });

  const reports: StatusReport[] = [];
  const timer = startVisibleRefresh(
    createStatusChecks('mainnet', (report) => reports.push(report)),
    STATUS_INTERVAL
  );
  try {
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toEqual(checks.map((c) => c.key));
    expect(reports.at(-1)?.results.filter((row) => row.status === 'operational')).toHaveLength(5);
    calls.length = 0;
    visibility(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(updaters[0].aborted).toBe(true);
    expect(chainStatus).toEqual([499]);
    expect(calls).toHaveLength(0);
    visibility(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual(['chain']);
    expect(chainStatus).toEqual([499, 200]);
    expect(updaters).toHaveLength(2);
    expect(reports.at(-1)?.results.every((row) => row.status === 'operational')).toBe(true);
  } finally {
    timer.dispose();
  }
});
