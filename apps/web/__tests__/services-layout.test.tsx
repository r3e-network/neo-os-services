import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Layout } from '../components/ui/Layout';
import StatusPage from '../app/status/page';
import { initialStatus } from '../lib/status-checks';
import { checks } from '../lib/service-probes';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/docs/feed-status',
  useRouter: () => ({}),
}));

const initial = initialStatus.results;
beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_MORPHEUS_NETWORK', 'testnet');
});
afterEach(() => {
  vi.unstubAllEnvs();
  initialStatus.results = initial;
});

it('presents one network switch and highlights only the most specific destination', () => {
  const html = renderToStaticMarkup(<Layout>Content</Layout>);
  expect(html.match(/aria-label="Network: /g)).toHaveLength(1);
  expect(html.match(/aria-current="page"/g)).toHaveLength(1);
  expect(html).toMatch(/<a[^>]*aria-current="page"[^>]*>Feeds<\/a>/);
  expect(html).toContain('aria-controls="services-destinations"');
  expect(html).toContain('id="services-destinations"');
  expect(html).toMatch(/<main[^>]*id="main-content"[^>]*tabindex="-1"/i);
});

it('does not direct people to a failed check while checks are pending or healthy', () => {
  expect(renderToStaticMarkup(<StatusPage />)).not.toContain('href="#service-');
  initialStatus.results = checks.map(() => ({ status: 'operational' }));
  expect(renderToStaticMarkup(<StatusPage />)).not.toContain('href="#service-');
});

it('links to the highest-priority check without reordering the results', () => {
  initialStatus.results = checks.map(({ key }) => ({
    status: key === 'web' ? 'degraded' : key === 'feeds' ? 'down' : 'operational',
  }));
  const html = renderToStaticMarkup(<StatusPage />);
  expect(html).toContain('href="#service-feeds"');
  expect(html).toMatch(/<article[^>]*id="service-feeds"[^>]*tabindex="-1"/i);
  expect(html.indexOf('id="service-web"')).toBeLessThan(html.indexOf('id="service-feeds"'));
});
