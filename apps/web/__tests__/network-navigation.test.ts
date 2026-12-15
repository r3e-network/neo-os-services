import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { networkChange, workflowUrl } from '../lib/network-navigation';

const base = 'https://workbench.invalid';

describe('network navigation', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_MORPHEUS_NETWORK', 'testnet');
    vi.stubEnv('MORPHEUS_NETWORK', 'testnet');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    '/explorer',
    '/launchpad',
    '/docs/launchpad',
    '/docs/networks',
    '/verifier',
    '/docs/datafeeds',
    '/docs/feed-status',
    '/docs/studio',
    '/status',
  ])('can refresh only the selected network view on %s', (path) => {
    const href = base + path + '?network=mainnet&filter=stale&source=a&source=b#panel';
    const change = networkChange(href, 'testnet');
    expect(change?.clientOnly).toBe(true);
    expect(change?.url.href).toBe(href.replace('mainnet', 'testnet'));
  });

  it('never uses a shallow change when the server renders the network', () => {
    const home = base + '/?workflow=overview#oracle-workbench';
    expect(networkChange(home, 'mainnet')?.clientOnly).toBe(false);
    expect(networkChange(base + '/docs/quickstart', 'mainnet')?.clientOnly).toBe(false);
  });

  it('does not reload or create history entries for the active network', () => {
    expect(networkChange(base + '/explorer', 'testnet')).toBeNull();
    expect(networkChange(base + '/status?network=MAINNET', 'mainnet')).toBeNull();
    expect(() => networkChange(base + '/status?network=unknown', 'testnet')).toThrow(
      'Invalid network override'
    );
  });

  it('retains the selected workspace across network changes and restores the default URL', () => {
    const start = base + '/explorer?network=mainnet&via=docs#top';
    const monitor = workflowUrl(start, 'overview');
    const changed = networkChange(monitor.href, 'testnet')!;
    expect(changed.url.searchParams.get('workflow')).toBe('overview');
    expect(networkChange(changed.url.href, 'mainnet')?.url.href).toBe(monitor.href);
    expect(workflowUrl(monitor.href, 'oracle').href).toBe(start);
    const catalog = workflowUrl(monitor.href, 'providers');
    expect(catalog.searchParams.getAll('workflow')).toEqual(['providers']);
  });
});
