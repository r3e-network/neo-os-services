import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from '../app/api/feeds/status/route';
import { readFeedDetails } from '../lib/feed-list';
import { resetRateLimitMap } from '../lib/rate-limit';

const { load, log } = vi.hoisted(() => ({ load: vi.fn(), log: vi.fn() }));
vi.mock('@/lib/feeds-status', () => ({ getFeedsStatusBody: load }));
vi.mock('@/lib/operation-logs', () => ({ recordOperationLog: log }));
const now = Date.UTC(2026, 7, 12, 12);
function fixture(network = 'mainnet', price = '8.3') {
  return {
    network,
    generated_at: new Date(now).toISOString(),
    status: 'ok',
    configured_pair_count: 1,
    synced_configured_pair_count: 1,
    fresh_configured_pair_count: 1,
    stale_configured_pair_count: 0,
    not_synced_configured_pair_count: 0,
    configured: [
      {
        pair: 'TWELVEDATA:NEO-USD',
        synced: true,
        fresh: true,
        stale: false,
        status: 'fresh',
        age_seconds: 2,
        stale_after_seconds: 60,
        chain: { price_display: price },
        descriptor: { label: 'NEO', category: 'Crypto' },
      },
    ],
  };
}
function request(tag?: string, view = 'details', network = 'mainnet') {
  return GET(
    new Request('http://localhost/api/feeds/status?view=' + view + '&network=' + network, {
      headers: tag ? { 'If-None-Match': tag } : {},
    })
  );
}
const tag = 'W/"fixture"';
function unchanged(value: string | null = tag) {
  return new Response(null, { status: 304, headers: value ? { etag: value } : {} });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  resetRateLimitMap();
  load.mockReset().mockResolvedValue({ body: fixture(), cache: 'hit' });
  log.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Details route revalidation', () => {
  it('keeps quota, logging and server-side reads on every 304 while omitting the identical body', async () => {
    const first = await request();
    const validator = first.headers.get('etag')!;
    expect(validator).toMatch(/^W\/"[^"]+"$/);
    const next = await request(validator);
    expect(next.status).toBe(304);
    expect(first.headers.get('x-morpheus-network')).toBe('mainnet');
    expect(next.headers.get('x-morpheus-network')).toBe('mainnet');
    expect(await next.text()).toBe('');
    expect(next.headers.get('cache-control')).toBe('no-store');
    expect(next.headers.get('etag')).toBe(validator);
    expect(Number(next.headers.get('x-ratelimit-remaining'))).toBe(
      Number(first.headers.get('x-ratelimit-remaining')) - 1
    );
    expect(load).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenLastCalledWith(
      expect.objectContaining({ httpStatus: 304, responsePayload: undefined })
    );
    expect((await request('"other", ' + validator.slice(2))).status).toBe(304);
    expect((await request('*')).status).toBe(304);
    expect((await request('"different"')).status).toBe(200);
  });
  it('separates networks, same-time updates, representations and unavailable data', async () => {
    const validator = (await request()).headers.get('etag')!;
    for (const view of ['full', 'status', 'unknown']) {
      const other = await request(validator, view);
      expect(other.status).toBe(200);
      expect(other.headers.has('etag')).toBe(false);
    }
    load.mockResolvedValueOnce({ body: fixture('mainnet', '9.0') });
    const changed = await request(validator);
    expect(changed.status).toBe(200);
    expect(changed.headers.get('etag')).not.toBe(validator);
    expect((await changed.json()).configured[0].chain.price_display).toBe('9.0');
    load.mockResolvedValueOnce({ body: fixture('testnet') });
    const network = await request(validator, 'details', 'testnet');
    expect(network.status).toBe(200);
    expect(network.headers.get('x-morpheus-network')).toBe('testnet');
    expect(network.headers.get('etag')).not.toBe(validator);
    load.mockResolvedValueOnce({ body: { ...fixture(), chain_error: 'unavailable' } });
    const error = await request('*');
    expect(error.status).toBe(200);
    expect(error.headers.has('etag')).toBe(false);
    expect((await error.json()).chain_error).toBe('unavailable');
  });
});

describe('Feed details client', () => {
  const signal = new AbortController().signal;
  function client() {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(fixture(), { headers: { etag: tag } }));
    vi.stubGlobal('fetch', fetch);
    return fetch;
  }
  it('reuses only the exact confirmed object and never moves the original deadline', async () => {
    const fetch = client().mockResolvedValueOnce(unchanged());
    const first = await readFeedDetails('mainnet', signal, null);
    const second = await readFeedDetails('mainnet', signal, first);
    expect(second).toBe(first);
    expect(fetch.mock.calls[1][1]).toMatchObject({
      cache: 'no-store',
      headers: { 'If-None-Match': tag },
    });
  });
  it.each(['testnet', 'expired', 'rollback'])('omits the validator for %s', async (reason) => {
    const network = reason === 'testnet' ? 'testnet' : 'mainnet';
    const fetch = client().mockResolvedValueOnce(Response.json(fixture(network, '9.1')));
    const first = await readFeedDetails('mainnet', signal, null);
    if (reason === 'expired') vi.setSystemTime(first.snapshot.validUntil);
    if (reason === 'rollback') vi.setSystemTime(now - 1);
    const next = await readFeedDetails(network, signal, first);
    expect(fetch.mock.calls[1][1]?.headers).toBeUndefined();
    expect(next.snapshot.rows[0].price).toBe('9.1');
  });
  it.each(['missing', 'changed', 'expired'])(
    'retries once without the validator after %s in transit',
    async (reason) => {
      const fetch = client()
        .mockImplementationOnce(async () => {
          if (reason === 'expired') vi.setSystemTime(now + 61000);
          return unchanged(reason === 'missing' ? null : reason === 'changed' ? '"other"' : tag);
        })
        .mockResolvedValueOnce(
          Response.json({
            ...fixture('mainnet', '9.3'),
            generated_at: new Date(now + 61000).toISOString(),
          })
        );
      const first = await readFeedDetails('mainnet', signal, null);
      const next = await readFeedDetails('mainnet', signal, first);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(fetch.mock.calls[2][1]?.headers).toBeUndefined();
      expect(next.snapshot.rows[0].price).toBe('9.3');
    }
  );
  it('never uses an unexpected 304, wrong network or 503 as valid evidence', async () => {
    const fetch = client()
      .mockResolvedValueOnce(unchanged(null))
      .mockResolvedValueOnce(unchanged())
      .mockResolvedValueOnce(Response.json(fixture('testnet')))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    const first = await readFeedDetails('mainnet', signal, null);
    await expect(readFeedDetails('mainnet', signal, first)).rejects.toThrow(
      'without a verified snapshot'
    );
    await expect(readFeedDetails('mainnet', signal, first)).rejects.toThrow('Could not verify');
    await expect(readFeedDetails('mainnet', signal, first)).rejects.toThrow('503');
    expect(fetch).toHaveBeenCalledTimes(5);
  });
  it('rejects a late 304 if the view was abandoned', async () => {
    const controller = new AbortController();
    client().mockImplementationOnce(async () => {
      controller.abort();
      return unchanged();
    });
    const first = await readFeedDetails('mainnet', signal, null);
    await expect(readFeedDetails('mainnet', controller.signal, first)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});
