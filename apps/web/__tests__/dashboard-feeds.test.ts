import { expect, it } from 'vitest';
import { dashboardFeeds, monitorResumeWindow } from '../lib/dashboard-feeds';
import { DEFAULT_FEED_SYMBOLS } from '../lib/feed-defaults';

const now = Date.UTC(2026, 7, 12, 12, 0, 0, 750);
const generated = new Date(now).toISOString();
const [neo, gas] = DEFAULT_FEED_SYMBOLS;
const quote = (age: number) => ({
  status: 'ok' as const,
  price: 1.5,
  price_display: '1.500000',
  timestamp_iso: new Date(now - age * 1000).toISOString(),
  age_seconds: age,
  stale_after_seconds: 2700,
});

it('expires only the affected pair, then schedules the next transition', () => {
  const quotes = { [neo]: quote(2700), [gas]: quote(2698) };
  const initial = dashboardFeeds(quotes, generated, now);
  expect(initial.feeds.get(neo)?.state).toBe('Fresh');
  expect(initial.nextCheck).toBe(now + 250);
  const second = dashboardFeeds(quotes, generated, now + 250);
  expect(second.feeds.get(neo)?.state).toBe('Expired');
  expect(second.feeds.get(gas)?.state).toBe('Fresh');
  expect(second.nextCheck).toBe(now + 2250);
  expect(dashboardFeeds(quotes, generated, now + 2250).nextCheck).toBe(Infinity);
});

it('preserves explicitly stale observations solely as reference data', () => {
  const { feeds } = dashboardFeeds(
    { [neo]: { ...quote(5000), status: 'stale', price: null }, [gas]: { status: 'unavailable' } },
    generated,
    now
  );
  expect(feeds.get(neo)).toMatchObject({ state: 'Stale', price: '1.500000' });
  expect(feeds.has(gas)).toBe(false);
});

it('rejects inconsistent or incomplete fresh quotes', () => {
  for (const change of [
    { age_seconds: -1 },
    { price: 0 },
    { price_display: 'NaN' },
    { timestamp_iso: null },
    { age_seconds: 9999 },
    { price: null },
  ]) {
    expect(dashboardFeeds({ [neo]: { ...quote(42), ...change } }, generated, now).feeds.size).toBe(
      0
    );
  }
});

const times = {
  generatedAt: generated,
  oracleAt: generated,
  feedsAt: generated,
  runtimeAt: generated,
};
const allQuotes = Object.fromEntries(DEFAULT_FEED_SYMBOLS.map((key) => [key, quote(60)]));

it('bounds a short resume by the oldest component observation and the first expiry', () => {
  const complete = dashboardFeeds(allQuotes, generated, now);
  expect(complete.freshCount).toBe(DEFAULT_FEED_SYMBOLS.length);
  expect(monitorResumeWindow(complete, times, now)).toEqual({ validUntil: now + 20000 });
  const old = { ...times, oracleAt: new Date(now - 11000).toISOString() };
  expect(monitorResumeWindow(complete, old, now)).toEqual({ validUntil: now + 9000 });
  expect(monitorResumeWindow(complete, old, now + 9000)).toBeUndefined();
  const lastSecond = dashboardFeeds({ ...allQuotes, [gas]: quote(2700) }, generated, now);
  expect(monitorResumeWindow(lastSecond, times, now)).toEqual({ validUntil: now + 250 });
  expect(monitorResumeWindow(lastSecond, times, now + 250)).toBeUndefined();
});

it.each(['generatedAt', 'oracleAt', 'feedsAt', 'runtimeAt'] as const)(
  'rechecks missing, future or expired %s immediately',
  (field) => {
    const summary = dashboardFeeds(allQuotes, generated, now);
    for (const time of [
      '',
      'bad',
      new Date(now + 1).toISOString(),
      new Date(now - 20000).toISOString(),
    ]) {
      expect(monitorResumeWindow(summary, { ...times, [field]: time }, now)).toBeUndefined();
    }
  }
);

it('does not retain an incomplete, stale, invalid or expired monitor', () => {
  for (const change of [
    { status: 'unavailable' as const },
    { ...quote(3600), status: 'stale' as const },
    { ...quote(10), price: null },
  ]) {
    const summary = dashboardFeeds({ ...allQuotes, [neo]: change }, generated, now);
    expect(summary.freshCount).toBe(DEFAULT_FEED_SYMBOLS.length - 1);
    expect(monitorResumeWindow(summary, times, now)).toBeUndefined();
  }
  const expired = dashboardFeeds({ ...allQuotes, [neo]: quote(2700) }, generated, now + 250);
  expect(monitorResumeWindow(expired, times, now + 250)).toBeUndefined();
});
