import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from '../app/api/compute/functions/route';
import { resetRateLimitMap } from '../lib/rate-limit';
import { proxyToNitro } from '../lib/nitro';

const { config, log } = vi.hoisted(() => ({
  config: {
    selectedNetworkKey: 'testnet',
    nitroApiUrls: ['https://primary.test'],
    publicNitroApiUrls: ['https://primary.test', 'https://alternate.test'],
  },
  log: vi.fn(),
}));

vi.mock('../lib/config', () => ({ appConfig: config }));
vi.mock('../lib/operation-logs', () => ({ recordOperationLog: log }));
vi.mock('../lib/upstash', () => ({ isUpstashConfigured: () => false }));
vi.mock('../lib/supabase-rate-limit', () => ({ isSupabaseRateLimitConfigured: () => false }));

const read = (signal?: AbortSignal) =>
  GET(new Request('https://example.test/api/compute/functions', { signal }));
const catalog = (name = 'hash') => Response.json({ functions: [name] });
const fetcher = vi.fn();

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'test');
  resetRateLimitMap();
  config.selectedNetworkKey = 'testnet';
  config.publicNitroApiUrls = ['https://primary.test', 'https://alternate.test'];
  log.mockReset();
  fetcher.mockReset().mockImplementation(async () => catalog());
  vi.stubGlobal('fetch', fetcher);
});
afterEach(() => {
  resetRateLimitMap();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('public function catalog reads', () => {
  it('shares one failover sequence with independent quotas, logs and response bodies', async () => {
    fetcher.mockImplementation(async (url: string) =>
      url.startsWith('https://primary.test')
        ? Response.json({ error: 'retry' }, { status: 503 })
        : catalog()
    );
    const responses = await Promise.all(Array.from({ length: 31 }, () => read()));
    expect(responses[30].status).toBe(429);
    const accepted = responses.slice(0, 30);
    expect(accepted.map((r) => r.headers.get('x-ratelimit-remaining'))).toEqual(
      Array.from({ length: 30 }, (_, i) => String(29 - i))
    );
    expect(await Promise.all(accepted.map((r) => r.json()))).toEqual(
      Array(30).fill({ functions: ['hash'] })
    );
    expect(log).toHaveBeenCalledTimes(30);
    console.info('catalog batch', {
      accepted: accepted.length,
      upstream: fetcher.mock.calls.length,
      logs: log.mock.calls.length,
    });
    expect(responses.every((r) => r.headers.get('cache-control') === 'no-store')).toBe(true);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      'https://primary.test/compute/functions',
      'https://alternate.test/compute/functions',
    ]);
  });

  it('never serves a completed success or failure to a retry', async () => {
    fetcher
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(catalog('new'))
      .mockResolvedValueOnce(catalog('newer'));
    const failed = await Promise.all([read(), read()]);
    expect(failed.map((r) => r.status)).toEqual([503, 503]);
    expect(await (await read()).json()).toEqual({ functions: ['new'] });
    expect(await (await read()).json()).toEqual({ functions: ['newer'] });
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it('a cancelled first subscriber cannot take down another reader', async () => {
    const first = new AbortController();
    const a = read(first.signal);
    const b = read();
    first.abort();
    const [abandoned, ok] = await Promise.all([a, b]);
    expect(abandoned.status).toBe(499);
    expect(abandoned.headers.get('cache-control')).toBe('no-store');
    expect(abandoned.body).toBeNull();
    expect(await ok.json()).toEqual({ functions: ['hash'] });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledOnce();
  });

  it('releases the last reader before headers, skips fallback and permits a same-turn retry', async () => {
    const ctrl = new AbortController();
    let finish!: (r: Response) => void;
    const lateCancel = vi.fn();
    let finishRetry!: (r: Response) => void;
    fetcher
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finish = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finishRetry = resolve;
          })
      );
    const first = read(ctrl.signal);
    const signal = fetcher.mock.calls[0][1].signal;
    ctrl.abort();
    const retry = read();
    finish(new Response(new ReadableStream({ cancel: lateCancel }), { status: 503 }));
    await new Promise((resolve) => setImmediate(resolve));
    expect(signal.aborted).toBe(true);
    expect((await first).status).toBe(499);
    expect(lateCancel).toHaveBeenCalledOnce();
    // The late completion must not evict the in-flight replacement.
    const joined = read();
    finishRetry(catalog('fresh'));
    for (const response of await Promise.all([retry, joined])) {
      expect(await response.json()).toEqual({ functions: ['fresh'] });
    }
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(2);
  });

  it('cancels a stalled body even when the transport ignores the signal', async () => {
    const ctrl = new AbortController();
    const cancel = vi.fn();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([123]));
      },
      cancel,
    });
    fetcher.mockResolvedValueOnce(new Response(stream));
    const response = read(ctrl.signal);
    await new Promise((resolve) => setImmediate(resolve));
    expect(stream.locked).toBe(true);
    ctrl.abort();
    await new Promise((resolve) => setImmediate(resolve));
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
    expect((await response).status).toBe(499);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(log).not.toHaveBeenCalled();
  });

  it('bounds retries including a stalled body to one 30-second budget', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    fetcher
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce(new Response(new ReadableStream({ cancel })));
    const response = read();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledOnce();
    expect((await response).status).toBe(503);
    expect(vi.getTimerCount()).toBe(0);
    expect((await read()).status).toBe(200);
  });

  it('does not start an already abandoned read', async () => {
    expect((await read(AbortSignal.abort())).status).toBe(499);
    expect(fetcher).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('does not share custom requests with the public route', async () => {
    const init = { method: 'GET', signal: new AbortController().signal };
    const operation = {
      route: '/api/compute/functions',
      category: 'compute' as const,
      confidential: false,
    };
    await Promise.all([
      read(),
      read(),
      proxyToNitro('/compute/functions', { ...init, headers: { accept: 'text/plain' } }, operation),
      proxyToNitro('/compute/functions', init, { ...operation, confidential: true }),
      proxyToNitro('/compute/functions', { ...init, method: 'POST', body: '{}' }, operation),
    ]);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it('keeps overlapping networks and different endpoints separate', async () => {
    fetcher.mockImplementation(async (url: string, init: RequestInit) =>
      catalog(new Headers(init.headers).get('x-morpheus-network') + ' ' + new URL(url).hostname)
    );
    const testnet = read();
    config.selectedNetworkKey = 'mainnet';
    const mainnet = read();
    config.publicNitroApiUrls = ['https://replacement.test'];
    const other = read();
    const results = await Promise.all([testnet, mainnet, other]);
    expect(await Promise.all(results.map((r) => r.json()))).toEqual([
      { functions: ['testnet primary.test'] },
      { functions: ['mainnet primary.test'] },
      { functions: ['mainnet replacement.test'] },
    ]);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('uses the remaining time for fallback after a slow primary and preserves UTF-8', async () => {
    vi.useFakeTimers();
    const bytes = new TextEncoder().encode(JSON.stringify({ functions: ['算术'] }));
    fetcher
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream({
            start(controller) {
              for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
              controller.close();
            },
          })
        )
      );
    const first = read();
    const second = read();
    await vi.advanceTimersByTimeAsync(15_001);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);
    expect(await (await first).json()).toEqual({ functions: ['算术'] });
    expect(await (await second).json()).toEqual({ functions: ['算术'] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('can forward an empty, non-retryable 204 without constructing an illegal body', async () => {
    fetcher.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const response = await read();
    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
    expect(fetcher).toHaveBeenCalledOnce();
  });
});
