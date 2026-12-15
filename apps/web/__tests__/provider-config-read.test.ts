import { createClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GET } from '../app/api/provider-configs/route';

const mocks = vi.hoisted(() => ({ access: vi.fn(), record: vi.fn() }));
vi.mock('@/lib/registry-access', () => ({ authorizeProjectAccess: mocks.access }));
vi.mock('@/lib/operation-logs', () => ({ recordOperationLog: mocks.record }));

function request(signal?: AbortSignal) {
  return new Request('https://web.test/api/provider-configs?project_slug=alpha&network=testnet', {
    signal,
  });
}
function fixture() {
  const data = [
    { provider_id: 'source', enabled: true, config: { apiKey: 'synthetic-1234', symbol: 'TEST' } },
  ];
  const query = {
    from: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    abortSignal: vi.fn().mockResolvedValue({ data, error: null }),
  };
  mocks.access.mockResolvedValue({ ok: true, projectId: 'id-alpha', supabase: query });
  return query;
}
beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.restoreAllMocks());

it('preserves project authorization, ordering, masking and summary-only logs', async () => {
  const query = fixture();
  const req = request();
  const response = await GET(req);
  expect(mocks.access).toHaveBeenCalledWith(req, 'alpha', 'testnet', 'provider_config');
  expect(query.eq).toHaveBeenCalledWith('project_id', 'id-alpha');
  expect(query.eq).toHaveBeenCalledWith('network', 'testnet');
  expect(query.order).toHaveBeenCalledWith('provider_id');
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(await response.json()).toMatchObject({
    project_slug: 'alpha',
    configs: [{ config: { apiKey: '***1234', symbol: 'TEST' } }],
  });
  expect(mocks.record).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(mocks.record.mock.calls)).not.toContain('1234');
});

it('stops before access resolution or the private query on disconnect', async () => {
  const query = fixture();
  expect((await GET(request(AbortSignal.abort()))).status).toBe(499);
  expect(mocks.access).not.toHaveBeenCalled();
  const controller = new AbortController();
  const pending = GET(request(controller.signal));
  controller.abort();
  expect((await pending).status).toBe(499);
  expect(query.from).not.toHaveBeenCalled();
});

it('preserves the access refusal without querying configs', async () => {
  const query = fixture();
  mocks.access.mockResolvedValueOnce({
    ok: false,
    response: Response.json({ error: 'not found' }, { status: 404 }),
  });
  expect((await GET(request())).status).toBe(404);
  expect(query.from).not.toHaveBeenCalled();
  expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({ httpStatus: 404 }));
});

it.each(['reject', 'success', 'error'])(
  'discards a disconnected read on late %s without affecting the next request',
  async (mode) => {
    const query = fixture();
    const controller = new AbortController();
    query.abortSignal.mockImplementationOnce(async () => {
      controller.abort();
      if (mode === 'reject') throw new DOMException('aborted', 'AbortError');
      return {
        data: [{ provider_id: 'stale' }],
        error: mode === 'error' ? { message: 'upstream abort' } : null,
      };
    });
    const response = await GET(request(controller.signal));
    expect(query.abortSignal.mock.calls[0][0].aborted).toBe(true);
    expect(response.status).toBe(499);
    expect(await response.text()).toBe('');
    expect(JSON.stringify(mocks.record.mock.calls)).not.toContain('stale');
    expect((await GET(request())).status).toBe(200);
    expect(query.abortSignal.mock.calls[1][0].aborted).toBe(false);
  }
);

it('checks the ten-second read budget even on late successes', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
  fixture();
  const response = await GET(request());
  expect(timeout).toHaveBeenCalledWith(10_000);
  expect(response.status).toBe(504);
  expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({ httpStatus: 504 }));
});

// Exercise the installed PostgREST response parser without contacting a service.
// It can represent an empty 404 or 204 as a success with data: null.
it.each([
  [404, null, 502],
  [204, null, 502],
  [200, null, 502],
  [200, 'null', 502],
  [200, '{}', 502],
  [200, '[null]', 502],
  [200, '[{"provider_id":"source","enabled":true,"config":{"token":"fixture-secret"}},null]', 502],
  [200, '[{"provider_id":"source","enabled":true,"config":null}]', 502],
  [200, '[]', 200],
] as const)('handles provider table HTTP %i body %j as HTTP %i', async (status, body, expected) => {
  const read = vi.fn<typeof fetch>(async () => new Response(body, { status }));
  const supabase = createClient('https://db.test', 'local-fixture', {
    global: { fetch: read },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  mocks.access.mockResolvedValueOnce({ ok: true, projectId: 'id-alpha', supabase });
  const response = await GET(request());
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0][1]?.method).toBe('GET');
  expect(response.status).toBe(expected);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(await response.json()).toEqual(
    expected === 200
      ? { project_slug: 'alpha', network: 'testnet', configs: [] }
      : { error: 'Invalid provider configuration response' }
  );
  expect(mocks.record).toHaveBeenCalledTimes(1);
  expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({ httpStatus: expected }));
  expect(JSON.stringify(mocks.record.mock.calls)).not.toContain('fixture-secret');
});
