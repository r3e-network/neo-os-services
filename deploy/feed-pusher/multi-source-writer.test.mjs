import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

process.env.FEED_PUSHER_SKIP_MAIN = '1';
const { collectPricesMultiSource } = await import('./feed-pusher.mjs');

async function fixture(payloads, symbols = ['BTC-USD']) {
  const calls = [],
    logs = [];
  const prices = await collectPricesMultiSource(symbols, {
    fetchImpl: async (url) => {
      const host = new URL(url).hostname;
      calls.push(host);
      const body = payloads[host];
      if (!body) throw new Error('offline fixture');
      return { ok: true, json: async () => body };
    },
    report: (msg) => logs.push(msg),
  });
  return { prices, calls, logs };
}

const binance = { 'data-api.binance.vision': { price: '100.25' } };
const okx = { 'www.okx.com': { data: [{ last: '100.25' }] } };
const usd = { 'api.coingecko.com': { bitcoin: { usd: 100 } } };

test('the multi-source writer checks independent venues, uses USD and deduplicates symbols', async () => {
  const { prices, calls, logs } = await fixture({ ...binance, ...usd }, ['BTC-USD', 'BTC-USD']);
  assert.deepEqual(prices, { 'BTC-USD': 100 });
  assert.deepEqual(logs, []);
  assert.equal(new Set(calls).size, calls.length);
  assert.ok(calls.every((h) => !h.includes('twelvedata')));
});

test('a diagnostic quote, unconfirmed USDT or a large spread cannot set a USD price', async () => {
  for (const [data, expected] of [
    [binance, /single_source/],
    [usd, /single_source/],
    [{ ...binance, ...okx }, /no_usd_quote/],
    [{ ...binance, 'api.coingecko.com': { bitcoin: { usd: 88 } } }, /spread_/],
    [{ 'api.coingecko.com': { bitcoin: { usd: true } } }, /no_source/],
  ]) {
    const { prices, logs } = await fixture(data);
    assert.deepEqual(prices, {});
    assert.equal(logs.length, 1);
    assert.match(logs[0], expected);
  }
});

test('the writer avoids fetching daily closes without another source', async () => {
  const { calls, prices, logs } = await fixture({}, ['AAPL-USD', 'SPY-USD', 'unsupported']);
  assert.deepEqual(calls, []);
  assert.deepEqual(prices, {});
  assert.equal(logs.length, 3);
});

test('multi-source mode needs no TwelveData key but still rejects a missing mainnet budget before fetching', () => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-prices-env-'));
  try {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./feed-pusher.mjs', import.meta.url))],
      {
        env: {
          PATH: process.env.PATH,
          FEED_NETWORK: 'mainnet',
          FEED_CHAINS: 'neo-n3',
          USE_MULTI_SOURCE: '1',
          PUSH_LOG: join(dir, 'feed.log'),
          PUSH_STATUS: join(dir, 'feed.json'),
        },
        encoding: 'utf8',
        timeout: 5000,
      }
    );
    assert.equal(result.status, 1);
    assert.match(result.stdout, /missing_write_budget/);
    assert.doesNotMatch(result.stdout, /missing_td_key|TD_KEY is required/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
