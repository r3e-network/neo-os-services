import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import HomePage from '../app/page';
import { jumpToWorkbench } from '../lib/network-navigation';
import { networkRegistry } from '../lib/networks';

const route = vi.hoisted(() => ({
  search: '',
  links: [] as { href: string; prefetch?: boolean }[],
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(route.search),
}));
vi.mock('next/link', () => ({
  default: ({
    href,
    prefetch,
    children,
  }: {
    href: string;
    prefetch?: boolean;
    children: React.ReactNode;
  }) => {
    route.links.push({ href, prefetch });
    return <a href={href}>{children}</a>;
  },
}));
vi.mock('next/dynamic', () => ({ default: () => () => null }));

beforeEach(() => {
  route.search = '';
  route.links = [];
  vi.stubEnv('NEXT_PUBLIC_MORPHEUS_NETWORK', 'testnet');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('workbench home', () => {
  it.each([
    ['', 'Compose Request', 'Oracle Requests'],
    ['invalid', 'Compose Request', 'Oracle Requests'],
    ['compute', 'Open Compute', 'Private Compute'],
    ['providers', 'Browse Pairs', 'Data Catalog'],
    ['studio', 'Open Studio', 'Starter Studio'],
    ['devhub', 'View Examples', 'Developer Hub'],
    ['overview', 'View Runtime', 'Runtime Status'],
  ])(
    'keeps the current %s workflow on a keyboard-accessible local jump',
    async (workflow, action, label) => {
      route.search = new URLSearchParams({ workflow }).toString();
      const html = renderToStaticMarkup(
        await HomePage({ searchParams: Promise.resolve({ workflow }) })
      );
      expect(html).toContain('aria-label="' + label + ' workspace"');
      const picker = html.match(/<select[^>]*>(.*?)<\/select>/)?.[1] ?? '';
      expect(picker.match(/<option /g)).toHaveLength(6);
      expect(picker.match(/selected=""/g)).toHaveLength(1);
      expect(picker).toContain('selected="">' + label + '</option>');
      expect(html).toMatch(new RegExp('<a[^>]*href="#oracle-workbench"[^>]*>\\s*' + action));
      expect(html).toMatch(/<section[^>]*id="oracle-workbench"[^>]*tabindex="-1"/i);
    }
  );

  it.each(['mainnet', 'testnet'] as const)(
    'shows the %s deployment and opens services on demand',
    async (network) => {
      const other = network === 'mainnet' ? 'testnet' : 'mainnet';
      route.search = 'network=' + network + '&network=' + other;
      const html = renderToStaticMarkup(
        await HomePage({ searchParams: Promise.resolve({ network: [network, other] }) })
      );
      expect(html).toContain('NeoOS Oracle Workbench');
      expect(html).toContain('Neo N3 ' + (network === 'mainnet' ? 'Mainnet' : 'Testnet'));
      expect(html).toContain(
        'Copy address ' + networkRegistry[network].neo_n3.contracts.morpheus_oracle
      );
      expect(html).not.toContain('direct testnet requests');
      const links = route.links.map((link) => link.href);
      for (const path of [
        '/launchpad',
        '/docs/api-reference',
        '/docs/networks',
        '/verifier',
        '/status',
      ]) {
        expect(links).toContain(path + '?network=' + network);
      }
      expect(route.links.every((link) => link.prefetch === false)).toBe(true);
      expect(links.some((href) => href.includes('network=' + other))).toBe(false);
    }
  );
});

it('uses router-aware history for fragment jumps, focuses the workbench and respects modified clicks', () => {
  const pushState = vi.fn();
  const target = { focus: vi.fn(), scrollIntoView: vi.fn() };
  const location = { hash: '' };
  vi.stubGlobal('window', { location, history: { pushState } });
  vi.stubGlobal('document', {
    getElementById: (id: string) => (id === 'oracle-workbench' ? target : null),
  });
  const click = {
    button: 0,
    defaultPrevented: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    preventDefault: vi.fn(),
  };
  for (const modifier of [
    { button: 1 },
    { defaultPrevented: true },
    { ctrlKey: true },
    { shiftKey: true },
    { metaKey: true },
    { altKey: true },
  ]) {
    jumpToWorkbench({ ...click, ...modifier });
  }
  expect(click.preventDefault).not.toHaveBeenCalled();
  expect(target.focus).not.toHaveBeenCalled();
  jumpToWorkbench(click);
  expect(click.preventDefault).toHaveBeenCalledOnce();
  expect(pushState).toHaveBeenCalledWith(null, '', '#oracle-workbench');
  expect(target.focus).toHaveBeenCalledWith({ preventScroll: true });
  expect(target.scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
  location.hash = '#oracle-workbench';
  jumpToWorkbench(click);
  expect(pushState).toHaveBeenCalledOnce();
  expect(target.focus).toHaveBeenCalledTimes(2);
});
