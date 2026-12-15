import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createWorkspaceRead,
  feeCheck,
  metadataCheck,
} from '@/components/dashboard/oracleWorkspaceReads';
import { getDashboardNetworkConfig } from '@/components/dashboard/networkSelection';
import type { NetworkKey } from '@/lib/networks';

const epoch = Date.UTC(2026, 0, 1);
const source = (network: NetworkKey) => ({
  network,
  chain: 'neo_n3',
  oracle_contract: getDashboardNetworkConfig(network).oracleContract,
});
const metadata = (network: NetworkKey = 'mainnet') => ({
  available: true,
  degraded: false,
  source: source(network),
  public_key: 'fixture-' + network,
  key_source: 'neo_n3_contract',
});
const response = (body: unknown, cache = 'public, max-age=30', age = '0', date = epoch) =>
  Response.json(body, {
    headers: { 'cache-control': cache, age, date: new Date(date).toUTCString() },
  });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(epoch);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('workbench read lifecycle', () => {
  it('skips the discarded StrictMode mount and shares one pending check across editors', async () => {
    const fetch = vi.fn(async () => response(metadata()));
    vi.stubGlobal('fetch', fetch);
    const publish = vi.fn();
    const reader = createWorkspaceRead(metadataCheck, publish);
    const first = reader.start('mainnet');
    reader.stop();
    await Promise.all([
      first,
      reader.start('mainnet'),
      reader.start('mainnet'),
      reader.start('mainnet', true),
    ]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(publish.mock.calls.map(([v]) => v.status.level)).toEqual(['loading', 'ready']);
    expect(vi.getTimerCount()).toBe(0);
    const other = createWorkspaceRead(metadataCheck, vi.fn());
    await other.start('mainnet');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('never publishes or clears a newer network check when a cancelled request finishes late', async () => {
    let resolve!: (value: Response) => void;
    const held = new Promise<Response>((done) => {
      resolve = done;
    });
    const fetch = vi
      .fn()
      .mockReturnValueOnce(held)
      .mockResolvedValueOnce(response(metadata('testnet')));
    vi.stubGlobal('fetch', fetch);
    const publish = vi.fn();
    const reader = createWorkspaceRead(metadataCheck, publish);
    const prior = reader.start('mainnet');
    await Promise.resolve();
    await reader.start('testnet');
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    resolve(response(metadata()));
    await prior;
    await reader.start('testnet');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledTimes(3);
    expect(publish.mock.lastCall?.[0]).toMatchObject({
      network: 'testnet',
      value: { public_key: 'fixture-testnet' },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('charges Age and transit time to the advertised lifetime, without renewing it on hits', async () => {
    const fetch = vi
      .fn()
      .mockImplementationOnce(async () => {
        vi.advanceTimersByTime(1400);
        return response(metadata(), 'public, max-age=8', '5');
      })
      .mockResolvedValueOnce(response(metadata()));
    vi.stubGlobal('fetch', fetch);
    const reader = createWorkspaceRead(metadataCheck, vi.fn());
    await reader.start('mainnet');
    vi.advanceTimersByTime(1599);
    await reader.start('mainnet');
    expect(fetch).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    await reader.start('mainnet');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    'no-store',
    'public, max-age=0',
    'public, max-age=31',
    'private, max-age=30',
    'public, max-age=30, no-cache',
  ])('does not reuse metadata with policy %s', async (policy) => {
    const fetch = vi.fn(async () => response(metadata(), policy));
    vi.stubGlobal('fetch', fetch);
    const reader = createWorkspaceRead(metadataCheck, vi.fn());
    await reader.start('mainnet');
    await reader.start('mainnet');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('never renews aged responses or trusts a publication status for another network', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response(metadata(), 'public, max-age=10', '0', epoch - 9500))
      .mockResolvedValueOnce(response(metadata(), 'public, max-age=10', '10'))
      .mockResolvedValueOnce(
        response({ available: false, key_source: 'onchain-unset', source: source('testnet') })
      );
    vi.stubGlobal('fetch', fetch);
    const publish = vi.fn();
    const reader = createWorkspaceRead(metadataCheck, publish);
    for (let i = 0; i < 3; i++) await reader.start('mainnet');
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(publish.mock.lastCall?.[0].status.label).toBe('Public key unavailable');
  });

  it('drops incomplete, degraded or wrong-network metadata and retries without using browser cache', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const publish = vi.fn();
    const reader = createWorkspaceRead(metadataCheck, publish);
    for (const patch of [
      { available: false },
      { degraded: true },
      { public_key: ' ' },
      { source: undefined },
      { source: source('testnet') },
      { source: { ...source('mainnet'), oracle_contract: 'wrong-contract' } },
    ]) {
      fetch.mockResolvedValueOnce(response({ ...metadata(), ...patch }));
      await reader.start('mainnet');
      expect(publish.mock.lastCall?.[0]).toMatchObject({
        value: null,
        status: { level: 'blocked' },
      });
    }
    fetch.mockResolvedValueOnce(
      response({ available: false, key_source: 'onchain-unset', source: source('mainnet') })
    );
    await reader.start('mainnet');
    expect(publish.mock.lastCall?.[0].status.label).toBe('Public key not published');
    fetch.mockResolvedValueOnce(response(metadata()));
    await reader.start('mainnet', true);
    expect(fetch.mock.lastCall?.[1].cache).toBe('no-store');
    expect(publish.mock.lastCall?.[0].status.level).toBe('ready');
  });

  it('allows an immediate recovery after a timed out request and does not leak timers', async () => {
    const fetch = vi
      .fn()
      .mockImplementationOnce(
        (_url: string, { signal }: { signal: AbortSignal }) =>
          new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          })
      )
      .mockResolvedValueOnce(response(metadata()));
    vi.stubGlobal('fetch', fetch);
    const publish = vi.fn();
    const reader = createWorkspaceRead(metadataCheck, publish);
    const pending = reader.start('mainnet');
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(10000);
    await pending;
    expect(publish.mock.lastCall?.[0].status.detail).toContain('timed out');
    await reader.start('mainnet');
    expect(publish.mock.lastCall?.[0].status.level).toBe('ready');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retains independent fee verification, original fee expiry and forced refresh', async () => {
    const body = {
      ok: true,
      network: 'mainnet',
      generated_at: new Date(epoch).toISOString(),
      neo_n3: {
        oracle: {
          contract: source('mainnet').oracle_contract,
          request_fee_display: '0.12000000 GAS',
        },
      },
    };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response(body))
      .mockResolvedValueOnce(response(body))
      .mockResolvedValueOnce(response({ ...body, network: 'testnet' }));
    vi.stubGlobal('fetch', fetch);
    const publish = vi.fn();
    const reader = createWorkspaceRead(feeCheck, publish);
    await reader.start('mainnet');
    expect(publish.mock.lastCall?.[0]).toMatchObject({
      until: epoch + 12000,
      status: { level: 'ready' },
    });
    await reader.start('mainnet');
    expect(fetch).toHaveBeenCalledOnce();
    await reader.start('mainnet', true);
    expect(fetch).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(12000);
    await reader.start('mainnet');
    expect(publish.mock.lastCall?.[0]).toMatchObject({ value: null, status: { level: 'blocked' } });
  });
});
