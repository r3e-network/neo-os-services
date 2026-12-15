import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { checks, probe, type Result } from '@/lib/service-probes';
import { createStatusChecks, STATUS_INTERVAL, type StatusReport } from '@/lib/status-checks';
import { startVisibleRefresh } from '@/lib/use-visible-refresh';

vi.mock('@/lib/service-probes', async (original) => ({
  ...(await original<typeof import('@/lib/service-probes')>()),
  probe: vi.fn(),
}));

const keys = checks.map((check) => check.key);
const now = Date.parse('2026-06-11T13:00:00Z');
const mock = vi.mocked(probe);
let issues: Partial<Record<(typeof keys)[number], Result>>;
let feedDeadline: number;
const calls = () => mock.mock.calls.map(([check]) => check.key);

function visibility(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}

function monitor(network: 'mainnet' | 'testnet' = 'mainnet') {
  const reports: StatusReport[] = [];
  const read = createStatusChecks(network, (report) => reports.push(report));
  return {
    reports,
    read,
    full: () => read(new AbortController().signal, 'full'),
    retry: () => read(new AbortController().signal, 'retry'),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
  issues = { feeds: { status: 'degraded', detail: 'One stale price' } };
  feedDeadline = now + 90_000;
  mock.mockReset().mockImplementation(async ({ key }) => {
    const issue = issues[key];
    if (issue) return issue;
    if (key === 'feeds') {
      return {
        status: 'operational',
        validUntil: feedDeadline,
        feeds: { fresh: 3, stale: 0, missing: 0 },
      };
    }
    return { status: 'operational', latency: 45 };
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('retains healthy measurements and retries only the affected services, keeping the full-check time', async () => {
  const { reports, full, retry } = monitor();
  issues.runtime = { status: 'down' };
  expect(await full()).toEqual({ validUntil: 0, refreshBy: now + STATUS_INTERVAL });
  expect(calls()).toEqual(keys);
  const first = reports.at(-1)!;
  reports.length = 0;
  mock.mockClear();
  vi.setSystemTime(now + 12_000);
  delete issues.runtime;
  await retry();
  expect(calls()).toEqual(['runtime', 'feeds']);
  expect(reports[0].retrying).toBe(2);
  expect(reports[0].results.filter((item) => item.status === 'checking')).toHaveLength(2);
  expect(reports[0].results[0]).toBe(first.results[0]);
  expect(reports.at(-1)?.lastFullCheck).toBe(now);
  issues = {};
  mock.mockClear();
  expect(await retry()).toEqual({ validUntil: feedDeadline, refreshBy: now + STATUS_INTERVAL });
  expect(calls()).toEqual(['feeds']);
  expect(reports.at(-1)?.results.every((item) => item.status === 'operational')).toBe(true);
});

it('includes expired feeds even when a different service prompted the retry', async () => {
  const { full, retry } = monitor();
  issues = { chain: { status: 'down' } };
  feedDeadline = now + 1_000;
  await full();
  mock.mockClear();
  vi.setSystemTime(feedDeadline);
  await retry();
  expect(calls()).toEqual(['chain', 'feeds']);
});

it('always reads all six on explicit refresh and never reuses results across networks', async () => {
  const { full } = monitor();
  await full();
  mock.mockClear();
  await full();
  expect(calls()).toEqual(keys);
  mock.mockClear();
  await monitor('testnet').retry();
  expect(calls()).toEqual(keys);
  expect(mock.mock.calls.every(([, network]) => network === 'testnet')).toBe(true);
});

it.each([-1, STATUS_INTERVAL, STATUS_INTERVAL + 1])(
  'does a full read outside the previous poll window (%i ms)',
  async (elapsed) => {
    const { full, retry } = monitor();
    await full();
    mock.mockClear();
    vi.setSystemTime(now + elapsed);
    await retry();
    expect(calls()).toEqual(keys);
  }
);

it('promotes a retry of all services to a new full round', async () => {
  const { full, retry, reports } = monitor();
  for (const key of keys) issues[key] = { status: 'down' };
  await full();
  issues = {};
  vi.setSystemTime(now + 4_000);
  mock.mockClear();
  await retry();
  expect(calls()).toEqual(keys);
  expect(reports.at(-1)?.lastFullCheck).toBe(now + 4_000);
});

it('does not publish interrupted work or allow it to overwrite a newer result', async () => {
  const { full, retry, read, reports } = monitor();
  await full();
  let finish!: (value: Result) => void;
  mock.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
  const pending = new AbortController();
  const old = read(pending.signal, 'retry');
  pending.abort();
  mock.mockClear();
  issues = {};
  await retry();
  expect(calls()).toEqual(['feeds']);
  const last = reports.at(-1);
  finish({ status: 'down' });
  expect(await old).toBeUndefined();
  expect(reports.at(-1)).toBe(last);
});

it('does not reschedule the full check after repeated resumes or a successful retry', async () => {
  const timer = startVisibleRefresh(monitor().read, STATUS_INTERVAL);
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 3; i++) {
    visibility(true);
    await vi.advanceTimersByTimeAsync(5_000);
    visibility(false);
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(calls()).toEqual([...keys, 'feeds', 'feeds', 'feeds']);
  issues = {};
  await timer.retry();
  mock.mockClear();
  visibility(true);
  await vi.advanceTimersByTimeAsync(500);
  visibility(false);
  await vi.advanceTimersByTimeAsync(14_499);
  expect(calls()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(calls()).toEqual(keys);
  timer.dispose();
});

it('runs a due full poll immediately after a slow retry, without overlapping requests', async () => {
  const timer = startVisibleRefresh(monitor().read, STATUS_INTERVAL);
  await vi.advanceTimersByTimeAsync(29_000);
  mock.mockClear();
  let finish!: (value: Result) => void;
  mock.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
  const retry = timer.retry();
  await timer.refresh();
  await timer.retry();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(calls()).toEqual(['feeds']);
  finish({ status: 'degraded' });
  await retry;
  await vi.advanceTimersByTimeAsync(1);
  expect(calls()).toEqual(['feeds', ...keys]);
  timer.dispose();
});

it('keeps the original deadline after a retry timeout and still retries the timed-out row on foreground', async () => {
  const timer = startVisibleRefresh(monitor().read, STATUS_INTERVAL);
  await vi.advanceTimersByTimeAsync(8_000);
  mock.mockClear();
  mock.mockImplementationOnce(async (_check, _network, signal) => {
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
    return { status: 'down', detail: 'Check timed out' };
  });
  const retry = timer.retry();
  await vi.advanceTimersByTimeAsync(10_000);
  await retry;
  expect(calls()).toEqual(['feeds']);
  visibility(true);
  visibility(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(calls()).toEqual(['feeds', 'feeds']);
  await vi.advanceTimersByTimeAsync(12_000);
  expect(calls()).toEqual(['feeds', 'feeds', ...keys]);
  timer.dispose();
});

it('refreshes only the expired price evidence after a previously healthy tab returns', async () => {
  issues = {};
  feedDeadline = now + 1_000;
  const timer = startVisibleRefresh(monitor().read, STATUS_INTERVAL);
  await vi.advanceTimersByTimeAsync(0);
  mock.mockClear();
  visibility(true);
  await vi.advanceTimersByTimeAsync(1_000);
  feedDeadline = now + 90_000;
  visibility(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(calls()).toEqual(['feeds']);
  await vi.advanceTimersByTimeAsync(29_000);
  expect(calls()).toEqual(['feeds', ...keys]);
  timer.dispose();
});

it('never starts a canceled round or lets it discard a reusable baseline', async () => {
  const { full, read, reports, retry } = monitor();
  await full();
  mock.mockClear();
  reports.length = 0;
  const stopped = new AbortController();
  stopped.abort();
  await read(stopped.signal, 'full');
  expect(calls()).toEqual([]);
  expect(reports).toHaveLength(0);
  await retry();
  expect(calls()).toEqual(['feeds']);
});

it('refuses to reuse earlier health after an interrupted full refresh', async () => {
  const { full, read, retry } = monitor();
  await full();
  const stopped = new AbortController();
  const pending = read(stopped.signal, 'full');
  stopped.abort();
  await pending;
  mock.mockClear();
  await retry();
  expect(calls()).toEqual(keys);
});

it('continues the first interrupted check without sending healthy rows back to checking', async () => {
  issues = {};
  let delayed!: (value: Result) => void;
  mock.mockImplementationOnce(() => new Promise((resolve) => (delayed = resolve)));
  const { read, reports } = monitor();
  const timer = startVisibleRefresh(read, STATUS_INTERVAL);
  await vi.advanceTimersByTimeAsync(1_000);
  const before = reports.at(-1)!;
  expect(before.lastFullCheck).toBeNull();
  expect(before.results.filter((r) => r.status === 'operational')).toHaveLength(5);
  visibility(true);
  const count = reports.length;
  await vi.advanceTimersByTimeAsync(2_000);
  mock.mockClear();
  visibility(false);
  expect(calls()).toEqual(['web']);
  expect(reports[count].lastFullCheck).toBeNull();
  expect(reports[count].results.slice(1)).toEqual(before.results.slice(1));
  await vi.advanceTimersByTimeAsync(0);
  const completed = reports.at(-1);
  expect(completed?.lastFullCheck).toBe(now + 3_000);
  expect(completed?.results.every((row) => row.status === 'operational')).toBe(true);
  delayed({ status: 'down' });
  await vi.advanceTimersByTimeAsync(0);
  expect(reports.at(-1)).toBe(completed);
  mock.mockClear();
  await vi.advanceTimersByTimeAsync(26_999);
  expect(calls()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(calls()).toEqual(keys);
  timer.dispose();
});

it('holds only successful checks from the latest full attempt and never reuses a failed or expired feed', async () => {
  const { full, read, retry, reports } = monitor();
  issues = {};
  await full();
  vi.setSystemTime(now + 8_000);
  feedDeadline = now + 10_000;
  issues = { runtime: { status: 'down' } };
  let finish!: (value: Result) => void;
  mock.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
  const stop = new AbortController();
  const stale = read(stop.signal, 'full');
  await vi.advanceTimersByTimeAsync(0);
  stop.abort();
  finish({ status: 'operational' });
  await stale;
  mock.mockClear();
  issues = {};
  vi.setSystemTime(now + 10_000);
  feedDeadline = now + 45_000;
  const first = reports.length;
  expect(await retry()).toEqual({
    refreshBy: now + 8_000 + STATUS_INTERVAL,
    validUntil: feedDeadline,
  });
  expect(calls()).toEqual(['web', 'runtime', 'feeds']);
  expect(reports[first].lastFullCheck).toBe(now);
  expect(reports.at(-1)?.lastFullCheck).toBe(now + 10_000);
});

it('saves new healthy rows during an interrupted retry without extending the original window', async () => {
  const { full, read, retry, reports } = monitor();
  issues = { web: { status: 'down' }, runtime: { status: 'down' } };
  await full();
  let finish!: (value: Result) => void;
  mock.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
  issues = {};
  const stop = new AbortController();
  const pending = read(stop.signal, 'retry');
  await vi.advanceTimersByTimeAsync(4000);
  stop.abort();
  finish({ status: 'operational' });
  await pending;
  mock.mockClear();
  expect(await retry()).toEqual({ validUntil: feedDeadline, refreshBy: now + STATUS_INTERVAL });
  expect(calls()).toEqual(['web']);
  expect(reports.at(-1)?.lastFullCheck).toBe(now);
});

it.each([-1, STATUS_INTERVAL])(
  'starts over when resuming outside the interrupted check window (%i ms)',
  async (elapsed) => {
    const { read, retry } = monitor();
    issues = {};
    let finish!: (value: Result) => void;
    mock.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const stop = new AbortController();
    const pending = read(stop.signal, 'full');
    await vi.advanceTimersByTimeAsync(0);
    stop.abort();
    finish({ status: 'operational' });
    await pending;
    vi.setSystemTime(now + elapsed);
    mock.mockClear();
    await retry();
    expect(calls()).toEqual(keys);
  }
);

it('rechecks all rows after the clock rolls back between service completions', async () => {
  const { read, retry } = monitor();
  issues = {};
  const pending: Array<(result: Result) => void> = [];
  for (let i = 0; i < 3; i++) {
    mock.mockImplementationOnce(() => new Promise((resolve) => pending.push(resolve)));
  }
  const stop = new AbortController();
  const first = read(stop.signal, 'full');
  await vi.advanceTimersByTimeAsync(0);
  vi.setSystemTime(now + 4_000);
  pending[0]({ status: 'operational' });
  await vi.advanceTimersByTimeAsync(0);
  vi.setSystemTime(now + 2_000);
  pending[1]({ status: 'operational' });
  await vi.advanceTimersByTimeAsync(0);
  stop.abort();
  pending[2]({ status: 'operational' });
  await first;
  mock.mockClear();
  await retry();
  expect(calls()).toEqual(keys);
});
