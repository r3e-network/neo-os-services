import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as jobs } from '../app/api/relayer/jobs/route';
import { GET as deadLetters } from '../app/api/relayer/dead-letters/route';
import { GET as metrics } from '../app/api/relayer/metrics/route';

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  record: vi.fn(async () => {}),
}));
vi.mock('@/lib/server-supabase', async (original) => ({
  ...(await original<typeof import('@/lib/server-supabase')>()),
  getServerSupabaseClient: () => ({ from: mocks.from }),
}));
vi.mock('@/lib/operation-logs', () => ({ recordOperationLog: mocks.record }));

const routes = [
  { path: 'jobs', read: jobs, field: 'jobs', limit: 50 },
  { path: 'metrics', read: metrics, field: 'runs', limit: 10 },
  { path: 'dead-letters', read: deadLetters, field: 'dead_letters', limit: 20 },
];

function request(path: string, extra = '', signal?: AbortSignal) {
  return new Request('https://web.test/api/relayer/' + path + '?network=testnet' + extra, {
    headers: { 'x-admin-api-key': 'test-only' },
    signal,
  });
}

function fakeQuery() {
  const result = { data: [{ id: 'one' }, { id: 'two' }], error: null };
  const query = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    abortSignal: vi.fn().mockReturnThis(),
    then: (resolve: (value: typeof result) => unknown) => resolve(result),
  };
  mocks.from.mockReturnValue(query);
  return query;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('MORPHEUS_RELAYER_ADMIN_API_KEY', 'test-only');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.each(routes)('relayer $path', ({ path, read, field, limit }) => {
  it('bounds page size and retains its default, filters and payload', async () => {
    for (const [suffix, expected] of [
      ['', limit],
      ['&limit=99999', 200],
      ['&limit=-2', 1],
      ['&limit=7.9', 7],
      ['&limit=no', limit],
    ] as const) {
      const query = fakeQuery();
      const response = await read(request(path, suffix + '&chain=neo_n3&status=pending'));
      expect(query.limit).toHaveBeenCalledWith(expected);
      expect(query.eq).toHaveBeenCalledWith('network', 'testnet');
      if (field === 'jobs') {
        expect(query.eq).toHaveBeenCalledWith('chain', 'neo_n3');
        expect(query.eq).toHaveBeenCalledWith('status', 'pending');
      }
      if (field === 'dead_letters') expect(query.eq).toHaveBeenCalledWith('status', 'exhausted');
      expect(await response.json()).toEqual({
        network: 'testnet',
        [field]: [{ id: 'one' }, { id: 'two' }],
        ...(field === 'runs' ? { latest: { id: 'one' } } : {}),
      });
      expect(response.headers.get('cache-control')).toContain('no-store');
    }
    expect(mocks.record).toHaveBeenCalledTimes(5);
  });

  it('keeps authorization ahead of the database', async () => {
    const response = await read(new Request('https://web.test/api/relayer/' + path));
    expect(response.status).toBe(401);
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({ httpStatus: 401 }));
  });

  it('does not start a disconnected read', async () => {
    fakeQuery();
    expect((await read(request(path, '', AbortSignal.abort()))).status).toBe(499);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it('interrupts only the disconnected read and discards its late success', async () => {
    const controller = new AbortController();
    const query = fakeQuery();
    const pending = read(request(path, '', controller.signal));
    controller.abort();
    const response = await pending;
    expect(query.abortSignal.mock.calls[0]?.[0].aborted).toBe(true);
    expect(response.status).toBe(499);
    expect(await response.text()).toBe('');
    expect((await read(request(path))).status).toBe(200);
    expect(mocks.record).toHaveBeenCalledTimes(2);
  });

  it('reports a database deadline separately from an empty queue', async () => {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    fakeQuery();
    const pending = read(request(path));
    controller.abort();
    const response = await pending;
    expect(response.status).toBe(504);
    expect(await response.json()).toMatchObject({ error: expect.stringMatching(/timed out/) });
    expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({ httpStatus: 504 }));
  });
});
