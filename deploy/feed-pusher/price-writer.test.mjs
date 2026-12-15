import test from 'node:test';
import assert from 'node:assert/strict';

process.env.FEED_PUSHER_SKIP_MAIN = '1';
const { collectPricesMultiSource } = await import('./feed-pusher.mjs');

function fixtures(binance, okx, requests = []) {
  return async (url) => {
    const { hostname } = new URL(url);
    requests.push(hostname);
    let body;
    if (hostname === 'data-api.binance.vision') body = { price: binance };
    else if (hostname === 'www.okx.com') body = { data: [{ last: okx }] };
    else if (hostname === 'query1.finance.yahoo.com') {
      body = { chart: { result: [{ indicators: { quote: [{ close: [123] }] } }] } };
    } else throw new Error('Provider offline');
    return { ok: true, json: async () => body };
  };
}

test('writer accepts two agreeing spot sources, excluding daily closes and duplicate symbols', async () => {
  const requests = [];
  const quotes = await collectPricesMultiSource(
    ['NEO-USD', 'AAPL-USD', 'NEO-USD'],
    fixtures('100', '100.5', requests)
  );
  assert.deepEqual(quotes, { 'NEO-USD': 100.25 });
  assert.equal(requests.filter((h) => h === 'data-api.binance.vision').length, 1);
  assert.ok(!requests.includes('query1.finance.yahoo.com'));
});

test('writer cannot substitute a daily close for a live observation', async () => {
  const requests = [];
  await assert.rejects(
    collectPricesMultiSource(['AAPL-USD'], fixtures(null, null, requests)),
    /no cross-checked prices/
  );
  assert.deepEqual(requests, []);
});

for (const [name, a, b] of [
  ['lone source', '100', null],
  ['spread above 100 bps', '100', '102'],
  ['boolean coercion', '1', true],
  ['array coercion', [100], '100'],
  ['non-finite midpoint', '1e308', '1e308'],
  ['no source', null, null],
]) {
  test(`writer refuses ${name}`, async () => {
    await assert.rejects(
      collectPricesMultiSource(['NEO-USD'], fixtures(a, b)),
      /no cross-checked prices/
    );
  });
}
