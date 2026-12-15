import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { readRelayerState, RelayerOpsPanel } from '@/components/relayer-ops-panel';

afterEach(() => vi.unstubAllGlobals());

it('skips empty credentials and starts in an unloaded, non-actionable state', async () => {
  const mock = vi.fn();
  vi.stubGlobal('fetch', mock);
  const html = renderToStaticMarkup(<RelayerOpsPanel />);
  expect(html).toMatch(/<button[^>]*disabled[^>]*>Sync Relayer State/);
  expect(html).not.toContain('Queue is empty.');
  expect(await readRelayerState('  ', new AbortController().signal)).toBeUndefined();
  expect(mock).not.toHaveBeenCalled();
});

it('reads only the latest snapshot and distinguishes a failed queue from an empty one', async () => {
  const read = vi.fn(async (url: string, options: RequestInit) => {
    expect(new Headers(options.headers).get('x-admin-api-key')).toBe('fixture');
    if (url === '/api/relayer/metrics?limit=1') return Response.json({ latest: { id: 'run' } });
    if (url === '/api/relayer/jobs?limit=10') return Response.json({ jobs: [{ id: 'job' }] });
    return new Response('upstream unavailable', { status: 503 });
  });
  vi.stubGlobal('fetch', read);
  const snapshot = await readRelayerState(' fixture ', new AbortController().signal);
  expect(read).toHaveBeenCalledTimes(3);
  expect(snapshot).toMatchObject({
    latestRun: { id: 'run' },
    recentJobs: [{ id: 'job' }],
    deadLetters: [],
    hints: { queue: 'Queue unavailable.', snapshot: '', jobs: '' },
  });
});

it('does not accept delayed replies from a cancelled refresh', async () => {
  const controller = new AbortController();
  const read = vi.fn(async (_: string, init: RequestInit) => {
    expect(init.signal).toBe(controller.signal);
    return Response.json({ latest: { id: 'stale' }, jobs: [], dead_letters: [] });
  });
  vi.stubGlobal('fetch', read);
  const result = readRelayerState('fixture', controller.signal);
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  await expect(readRelayerState('fixture', controller.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(read).toHaveBeenCalledTimes(3);
});
