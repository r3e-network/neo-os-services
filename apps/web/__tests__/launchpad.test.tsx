import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DocsQuickstart from '../app/docs/quickstart/page';
import DocsTemplates from '../app/docs/templates/page';
import { getNetworkPageConfig } from '../components/dashboard/networkSelection';
import { goalUrl, journeys, selectedJourney, stepHref } from '../components/launchpad/journeys';
import { Launchpad } from '../components/launchpad/Launchpad';
import { networkRegistry } from '../lib/networks';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('network=mainnet&goal=compute&via=header'),
}));

describe('Launchpad navigation', () => {
  it.each([true, false])('uses the selected network and goal when embedded is %s', (embedded) => {
    const markup = renderToStaticMarkup(<Launchpad embedded={embedded} />);
    expect(markup).toContain('/explorer?network=mainnet&amp;workflow=compute');
    expect(markup).toContain('/docs/studio?network=mainnet&amp;workflow=compute');
    expect(markup).toContain(
      'Copy address ' + networkRegistry.mainnet.neo_n3.examples.oracle_callback_consumer
    );
    expect(markup).not.toContain(networkRegistry.testnet.neo_n3.examples.oracle_callback_consumer);
    expect(markup).not.toContain('via=header');
  });
  it.each(['testnet', 'mainnet'] as const)(
    'keeps %s on all steps, routing directly to the selected workbench and studio',
    (network) => {
      expect(journeys.map((goal) => goal.id)).toEqual([
        'oracle',
        'compute',
        'zero_code',
        'verify',
        'neodid',
      ]);
      for (const goal of journeys) {
        const routes = goal.steps.map((step) => stepHref(step.path, network, goal));
        for (const route of routes) {
          expect(new URL(route, 'https://example.invalid').searchParams.getAll('network')).toEqual([
            network,
          ]);
        }
        if (['oracle', 'compute', 'zero_code'].includes(goal.id)) {
          const suffix = goal.id === 'compute' ? '&workflow=compute' : '';
          expect(routes).toContain('/explorer?network=' + network + suffix);
          expect(routes).toContain('/docs/studio?network=' + network + suffix);
        }
      }
    }
  );

  it('retains the goal across navigation without duplicating query parameters', () => {
    const href = 'https://example.invalid/docs/launchpad?network=testnet&via=one&via=two#steps';
    const next = goalUrl(href.replace('#steps', '&goal=verify&goal=oracle#steps'), 'compute');
    expect(next.searchParams.getAll('goal')).toEqual(['compute']);
    expect(selectedJourney(next.searchParams.get('goal')).title).toBe('Privacy Compute');
    expect(goalUrl(next.href, 'oracle').href).toBe(href);
    expect(goalUrl(next.href, 'unknown').href).toBe(href);
    expect(selectedJourney(null).id).toBe('oracle');
  });
});

describe('Network-specific documentation', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_MORPHEUS_NETWORK', 'testnet');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it.each([
    { name: 'quickstart', page: DocsQuickstart },
    { name: 'templates', page: DocsTemplates },
  ])('renders matching addresses and scoped next steps in $name', async ({ page }) => {
    for (const network of ['mainnet', 'testnet'] as const) {
      const other = network === 'mainnet' ? 'testnet' : 'mainnet';
      const markup = renderToStaticMarkup(
        await page({ searchParams: Promise.resolve({ network: [network, other] }) })
      );
      expect(markup).toContain(networkRegistry[network].neo_n3.examples.oracle_callback_consumer);
      expect(markup).not.toContain(networkRegistry[other].neo_n3.examples.oracle_callback_consumer);
      expect(markup).toContain('/explorer?network=' + network + '"');
      expect(markup).not.toContain('0.01 GAS');
      if (page === DocsQuickstart)
        expect(markup).toContain('/api/oracle/public-key?network=' + network);
    }
  });
  it('uses the deployment default only without a selection', async () => {
    expect((await getNetworkPageConfig({})).networkKey).toBe('testnet');
    expect(
      (await getNetworkPageConfig({ searchParams: Promise.resolve({ network: 'MAINNET' }) }))
        .networkKey
    ).toBe('mainnet');
    await expect(
      getNetworkPageConfig({ searchParams: Promise.resolve({ network: 'unknown' }) })
    ).rejects.toThrow('Invalid network override');
  });
});
