import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { ProviderConfigPanel, readProviderConfigs } from '@/components/provider-config-panel';

afterEach(() => vi.unstubAllGlobals());

it('does not fetch a default project for blank scope or enable its actions', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const html = renderToStaticMarkup(<ProviderConfigPanel />);
  for (const action of ['Save Config', 'Refresh', 'Delete']) {
    expect(html).toMatch(new RegExp(`<button[^>]*disabled[^>]*>${action}</button>`));
  }
  const signal = new AbortController().signal;
  expect(await readProviderConfigs('  ', 'key', signal)).toBeUndefined();
  expect(await readProviderConfigs('beta', '  ', signal)).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

it('requests only the selected project without caching and accepts an empty list', async () => {
  const signal = new AbortController().signal;
  const fetch = vi.fn(async (url: string, options: RequestInit) => {
    expect(url).toBe('/api/provider-configs?project_slug=A%26B');
    expect(options).toMatchObject({ method: 'GET', cache: 'no-store', signal });
    expect(new Headers(options.headers).get('x-admin-api-key')).toBe('key');
    return Response.json({ project_slug: 'A&B', configs: [] });
  });
  vi.stubGlobal('fetch', fetch);
  expect(await readProviderConfigs(' A&B ', ' key ', signal)).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('rejects a late reply even if the transport ignores cancellation', async () => {
  const controller = new AbortController();
  const fetch = vi.fn(async () =>
    Response.json({ project_slug: 'alpha', configs: [{ provider_id: 'old' }] })
  );
  vi.stubGlobal('fetch', fetch);
  const pending = readProviderConfigs('alpha', 'key', controller.signal);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  await expect(readProviderConfigs('beta', 'key', controller.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  [Response.json({ project_slug: 'alpha', configs: [] }), 'Unexpected'],
  [Response.json({ project_slug: 'beta', configs: null }), 'Unexpected'],
  [Response.json({ project_slug: 'beta', configs: [null] }), 'Unexpected'],
  [Response.json({ project_slug: 'beta', configs: [] }, { status: 401 }), 'HTTP 401'],
  [new Response('sensitive debug details', { status: 503 }), 'HTTP 503'],
] as const)(
  'distinguishes wrong-project, invalid or failed replies from empty configs (%#)',
  async (response, message) => {
    vi.stubGlobal('fetch', async () => response);
    await expect(readProviderConfigs('beta', 'key', new AbortController().signal)).rejects.toThrow(
      message
    );
  }
);
