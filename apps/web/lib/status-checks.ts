import type { NetworkKey } from './networks';
import { checks, probe, type Result } from './service-probes';
import { cancelled, type RefreshMode } from './use-visible-refresh';

export const STATUS_INTERVAL = 30_000;

const checking: Result = { status: 'checking' };

export type StatusReport = {
  results: Result[];
  lastFullCheck: number | null;
  retrying: number;
};

export const initialStatus: StatusReport = {
  results: checks.map(() => checking),
  lastFullCheck: null,
  retrying: 0,
};

// A tab switch can interrupt one slow service after the others have already
// finished. Keep each verified row in this mounted network's current round,
// independently of its caller. Pending and failed rows are never evidence.
type Progress = {
  results: Result[];
  lastFullCheck: number | null;
  completingFull: boolean;
  observedAt: number;
  refreshBy: number;
};

export function createStatusChecks(network: NetworkKey, publish: (report: StatusReport) => void) {
  let previous: Progress | undefined;
  // A malformed 200 can stay fresh in the browser for several polls. Bypass
  // that entry until a successful catalog read replaces it, even if a retry
  // is interrupted before it can report a result.
  const failed = new Set<(typeof checks)[number]['key']>();

  async function read(signal: AbortSignal, mode: RefreshMode) {
    if (signal.aborted) return;
    const now = Date.now();
    const recent =
      mode === 'retry' && previous && now >= previous.observedAt && now < previous.refreshBy
        ? previous
        : undefined;
    const candidates = recent
      ? recent.results.map((result) =>
          result.status !== 'operational' || (result.validUntil != null && now >= result.validUntil)
            ? checking
            : result
        )
      : initialStatus.results;
    const count = candidates.filter((item) => item.status === 'checking').length;
    const resume = count > 0 && count < checks.length ? recent : undefined;
    const round: Progress = {
      results: resume ? candidates : initialStatus.results,
      lastFullCheck: previous?.lastFullCheck ?? null,
      completingFull: resume?.completingFull ?? true,
      observedAt: now,
      refreshBy: resume?.refreshBy ?? now + STATUS_INTERVAL,
    };
    // A new full read invalidates all earlier observations up front. Late
    // completions from the interrupted controller cannot mutate this round.
    previous = round;
    const active = () => previous === round && !cancelled(signal);
    const report = (retrying: number) =>
      publish({ results: round.results, lastFullCheck: round.lastFullCheck, retrying });
    const retrying = round.completingFull ? 0 : count;
    let remaining = resume ? count : checks.length;
    report(retrying);

    await Promise.all(
      checks.map(async (check, i) => {
        if (round.results[i].status !== 'checking') return;
        const result = await probe(
          check,
          network,
          signal,
          failed.has(check.key) ? 'reload' : 'default'
        );
        if (!active()) return;
        if (result.status === 'operational') failed.delete(check.key);
        else failed.add(check.key);
        round.results = round.results.map((item, index) => (index === i ? result : item));
        // A later callback can observe an earlier wall time after a clock correction.
        round.observedAt = Math.max(round.observedAt, Date.now());
        if (--remaining) report(retrying);
      })
    );
    if (!active()) return;
    const completedAt = Date.now();
    if (round.completingFull) round.lastFullCheck = completedAt;
    // Preserve the earlier deadline whenever any measurement was reused,
    // including a restored first round with no prior full-check timestamp.
    if (!resume) round.refreshBy = completedAt + STATUS_INTERVAL;
    round.observedAt = Math.max(round.observedAt, completedAt);
    round.completingFull = false;
    report(0);
    const validUntil = round.results.every((item) => item.status === 'operational')
      ? round.results.find((item) => item.feeds)?.validUntil
      : undefined;
    return { validUntil: validUntil ?? 0, refreshBy: round.refreshBy };
  }
  return read;
}
