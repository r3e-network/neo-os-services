import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import DocsLayout from '../app/docs/layout';
import { Layout } from '../components/ui/Layout';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/docs/quickstart',
  useRouter: () => ({}),
}));

// Observe the props that Next uses to register links for viewport prefetching.
const links = vi.hoisted(() => [] as { href: string; prefetch?: boolean }[]);
vi.mock('next/link', () => ({
  default: ({ href, prefetch }: (typeof links)[number]) => {
    links.push({ href, prefetch });
    return null;
  },
}));

beforeEach(() => {
  links.length = 0;
  vi.stubEnv('NEXT_PUBLIC_MORPHEUS_NETWORK', 'testnet');
});
afterEach(() => vi.unstubAllEnvs());

it('does not prefetch the shared menu and footer on every page', () => {
  renderToStaticMarkup(<Layout>Launchpad</Layout>);
  expect(links.map(({ href }) => href)).toEqual(
    expect.arrayContaining(['/launchpad', '/explorer', '/verifier'])
  );
  expect(links.every(({ prefetch }) => prefetch === false)).toBe(true);
});

it('keeps prefetch available to adjacent articles without fetching the whole docs index', () => {
  renderToStaticMarkup(<DocsLayout>Quickstart</DocsLayout>);
  expect(links.filter(({ prefetch }) => prefetch === false).map(({ href }) => href)).toEqual(
    expect.arrayContaining(['/docs/quickstart', '/docs/templates', '/docs/studio'])
  );
  expect(links.filter(({ prefetch }) => prefetch !== false).map(({ href }) => href)).toEqual([
    '/docs/architecture',
    '/docs/launchpad',
  ]);
});
