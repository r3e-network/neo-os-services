'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

export type RefreshMode = 'full' | 'retry';

// Returning a verified deadline lets a brief tab switch resume the original
// schedule. Unverified, interrupted and expired reads retry on foreground.
type RefreshRead = (
  signal: AbortSignal,
  mode: RefreshMode
) => Promise<{ validUntil: number; refreshBy?: number } | void>;

// Manual refresh, foreground and timer all enter through the same gate.
// The caller handles request errors, including a timeout. Navigation and
// backgrounding are silent cancellation, never a failed service check.
export function startVisibleRefresh(run: RefreshRead, intervalMs: number, timeoutMs = 10000) {
  let scheduled: { due: number; validUntil: number } | undefined;
  let active: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    clearTimeout(timer);
    clearTimeout(deadline);
    active?.abort();
    active = undefined;
  };
  const refresh = async (mode: RefreshMode = 'full') => {
    if (active || document.hidden) return;
    clearTimeout(timer);
    scheduled = undefined;
    const request = new AbortController();
    active = request;
    deadline = setTimeout(
      () => request.abort(new DOMException('Request timed out', 'TimeoutError')),
      timeoutMs
    );
    let wait = intervalMs;
    try {
      const snapshot = await run(request.signal, mode);
      if (snapshot && active === request) {
        const now = Date.now();
        // A targeted retry can finish close to (or beyond) the original
        // poll deadline. Retrying must never renew the untouched checks.
        if (snapshot.refreshBy !== undefined) {
          const remaining = snapshot.refreshBy - now;
          wait = remaining > 0 && remaining <= intervalMs ? remaining : 0;
        }
        if (!request.signal.aborted) {
          scheduled = { due: now + wait, validUntil: snapshot.validUntil };
        }
      }
    } finally {
      if (active === request) {
        active = undefined;
        clearTimeout(deadline);
        if (!document.hidden) timer = setTimeout(refresh, wait);
      }
    }
  };
  const visibility = () => {
    if (document.hidden) return stop();
    const now = Date.now();
    const remaining = scheduled ? scheduled.due - now : 0;
    if (scheduled && now < scheduled.validUntil && remaining > 0 && remaining <= intervalMs) {
      clearTimeout(timer);
      timer = setTimeout(refresh, remaining);
    } else {
      void refresh('retry');
    }
  };
  timer = setTimeout(refresh, 0);
  document.addEventListener('visibilitychange', visibility);
  return {
    refresh: () => refresh(),
    retry: () => refresh('retry'),
    dispose() {
      document.removeEventListener('visibilitychange', visibility);
      stop();
    },
  };
}

export function useVisibleRefreshControls(run: RefreshRead, intervalMs: number, timeoutMs = 10000) {
  const current = useRef<ReturnType<typeof startVisibleRefresh> | null>(null);
  useEffect(() => {
    const polling = startVisibleRefresh(run, intervalMs, timeoutMs);
    current.current = polling;
    return () => {
      current.current = null;
      polling.dispose();
    };
  }, [run, intervalMs, timeoutMs]);
  const refresh = useCallback(() => void current.current?.refresh(), []);
  const retry = useCallback(() => void current.current?.retry(), []);
  return { refresh, retry };
}

export function useVisibleRefresh(run: RefreshRead, intervalMs: number, timeoutMs = 10000) {
  return useVisibleRefreshControls(run, intervalMs, timeoutMs).refresh;
}

export function cancelled(signal: AbortSignal) {
  return signal.aborted && signal.reason?.name !== 'TimeoutError';
}

// Hidden monitors can cross many quote deadlines. Recompute once with the
// current wall clock on return, without replaying every missed transition.
export function watchVisibleDeadline(until: number, expire: (now: number) => void) {
  if (!Number.isFinite(until)) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function dispose() {
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', check);
  }
  function check() {
    clearTimeout(timer);
    if (document.hidden) return;
    const now = Date.now();
    if (now < until) {
      // A large backward clock shift can exceed the signed timer range.
      // Re-check later instead of spinning on a clamped 1 ms timeout.
      timer = setTimeout(check, Math.min(until - now, 2_147_483_647));
      return;
    }
    dispose();
    expire(now);
  }
  document.addEventListener('visibilitychange', check);
  check();
  return dispose;
}

// Warn on the first budget transition even if another probe is still
// running. Expiration never adds an upstream request or resets filters.
export function useSnapshotExpired(until?: number) {
  const [expiredAt, setExpiredAt] = useState<number>();
  useEffect(() => {
    if (until === undefined) return;
    return watchVisibleDeadline(until, () => setExpiredAt(until));
  }, [until]);
  return until !== undefined && (expiredAt === until || Date.now() >= until);
}
