import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startVisibleRefresh, watchVisibleDeadline } from '@/lib/use-visible-refresh';

function visibility(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('preserves the poll deadline across quick tab switches and never polls in the background', async () => {
  const run = vi.fn(async () => ({ validUntil: Date.now() + 90_000 }));
  const timer = startVisibleRefresh(run, 30_000);
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 3; i++) {
    visibility(true);
    await vi.advanceTimersByTimeAsync(5000);
    visibility(false);
  }
  await vi.advanceTimersByTimeAsync(14_999);
  expect(run).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(run).toHaveBeenCalledTimes(2);
  visibility(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(run).toHaveBeenCalledTimes(2);
  visibility(false);
  expect(run).toHaveBeenCalledTimes(3);
  timer.dispose();
  visibility(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(run).toHaveBeenCalledTimes(3);
});

it('resumes immediately on expiry, errors or unverified reads and honors manual refresh', async () => {
  const run = vi
    .fn(async (): Promise<{ validUntil: number } | void> => {})
    .mockResolvedValueOnce({ validUntil: Date.now() + 1000 })
    .mockResolvedValueOnce({ validUntil: Date.now() + 50_000 });
  const timer = startVisibleRefresh(run, 30_000);
  await vi.advanceTimersByTimeAsync(0);
  visibility(true);
  await vi.advanceTimersByTimeAsync(1000);
  visibility(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(run).toHaveBeenCalledTimes(2);
  await timer.refresh();
  expect(run).toHaveBeenCalledTimes(3);
  visibility(true);
  visibility(false);
  expect(run).toHaveBeenCalledTimes(4);
  timer.dispose();
});

it('does not let an interrupted check suppress retries or overwrite a new schedule', async () => {
  let finish!: () => void;
  const run = vi
    .fn(async (_signal: AbortSignal): Promise<{ validUntil: number } | void> => {})
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ validUntil: Date.now() + 60_000 });
        })
    );
  const timer = startVisibleRefresh(run, 30_000);
  await vi.advanceTimersByTimeAsync(0);
  await timer.refresh();
  expect(run).toHaveBeenCalledTimes(1);
  visibility(true);
  expect(run.mock.calls[0][0].aborted).toBe(true);
  visibility(false);
  await vi.advanceTimersByTimeAsync(0);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  visibility(true);
  visibility(false);
  expect(run).toHaveBeenCalledTimes(3);
  timer.dispose();
});

it('starts deferred while hidden and retries timed out reads even if a late response looks usable', async () => {
  visibility(true);
  const run = vi.fn(async (signal: AbortSignal) => {
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
    return { validUntil: Date.now() + 60_000 };
  });
  const timer = startVisibleRefresh(run, 30_000);
  await vi.advanceTimersByTimeAsync(500);
  expect(run).not.toHaveBeenCalled();
  visibility(false);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(run.mock.calls[0][0].reason.name).toBe('TimeoutError');
  visibility(true);
  visibility(false);
  expect(run).toHaveBeenCalledTimes(2);
  timer.dispose();
});

it('pauses local expiry while hidden and reports the current time once on return', () => {
  const expire = vi.fn();
  const start = Date.now();
  const dispose = watchVisibleDeadline(start + 1000, expire);
  vi.advanceTimersByTime(250);
  visibility(true);
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(32_750);
  expect(expire).not.toHaveBeenCalled();
  visibility(false);
  visibility(true);
  visibility(false);
  expect(expire).toHaveBeenCalledExactlyOnceWith(start + 33_000);
  expect(vi.getTimerCount()).toBe(0);
  dispose?.();
});

it('preserves the original expiry through short switches and disposes hidden views', () => {
  const start = Date.now();
  const expire = vi.fn();
  visibility(true);
  const dispose = watchVisibleDeadline(start + 1000, expire);
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(400);
  visibility(false);
  vi.advanceTimersByTime(599);
  expect(expire).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(expire).toHaveBeenCalledExactlyOnceWith(start + 1000);
  dispose?.();

  const leave = watchVisibleDeadline(start + 2000, expire);
  visibility(true);
  leave?.();
  vi.advanceTimersByTime(1000);
  visibility(false);
  expect(expire).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('does not spin if the deadline moves beyond the platform timer range', () => {
  const expire = vi.fn();
  const timer = vi.spyOn(globalThis, 'setTimeout');
  const wall = Date.now();
  const dispose = watchVisibleDeadline(wall + 2_147_484_647, expire);
  try {
    expect(timer).toHaveBeenLastCalledWith(expect.any(Function), 2_147_483_647);
    vi.advanceTimersByTime(2_147_483_647);
    expect(timer).toHaveBeenLastCalledWith(expect.any(Function), 1000);
    expect(expire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(expire).toHaveBeenCalledExactlyOnceWith(wall + 2_147_484_647);
  } finally {
    dispose?.();
    timer.mockRestore();
  }
});

it('re-arms an early timer after a backward clock correction and ignores infinite deadlines', () => {
  const start = Date.now();
  const expire = vi.fn();
  watchVisibleDeadline(Infinity, expire);
  expect(vi.getTimerCount()).toBe(0);
  const dispose = watchVisibleDeadline(start + 1000, expire);
  vi.setSystemTime(start - 500);
  vi.advanceTimersByTime(1000);
  expect(expire).not.toHaveBeenCalled();
  vi.advanceTimersByTime(500);
  expect(expire).toHaveBeenCalledExactlyOnceWith(start + 1000);
  dispose?.();
});
