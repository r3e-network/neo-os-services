import test from 'node:test';
import assert from 'node:assert/strict';
import worker from './worker.mjs';

test('Fura proxy pins api.n3index.dev and preserves JSON-RPC context', async () => {
  const original = globalThis.fetch;
  let seen;
  globalThis.fetch = async (request) => {
    seen = request;
    return new Response('{"ok":true}', { status: 200 });
  };
  try {
    const response = await worker.fetch(
      new Request('https://fura.neoos.network/mainnet', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"jsonrpc":"2.0"}',
      })
    );
    assert.equal(response.status, 200);
    assert.equal(seen.url, 'https://api.n3index.dev/mainnet');
    assert.equal(await seen.text(), '{"jsonrpc":"2.0"}');
  } finally {
    globalThis.fetch = original;
  }
});

test('Fura proxy does not allow a caller-controlled upstream', async () => {
  const original = globalThis.fetch;
  let seenUrl = '';
  globalThis.fetch = async (request) => {
    seenUrl = request.url;
    return new Response(null, { status: 204 });
  };
  try {
    await worker.fetch(new Request('https://indexer.neoos.network/https://evil.example/a'));
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(new URL(seenUrl).origin, 'https://api.n3index.dev');
});

test('Fura identifies forwarded denials without masking errors or changing client identity', async t => {
  const marker = 'x-neoos-fura-upstream-status';
  const agent = 'neo-os-fura-test/1.0';
  const fetchMock = t.mock.method(globalThis, 'fetch', async () =>
    new Response('denied', {
      status: 403,
      headers: { [marker]: 'incorrect', 'cache-control': 'no-store' },
    })
  );
  for (const host of ['fura.neoos.network', 'indexer.neoos.network']) {
    const response = await worker.fetch(
      new Request(`https://${host}/mainnet/status`, {
        headers: { 'user-agent': agent },
      })
    );
    assert.equal(response.status, 403);
    assert.equal(response.headers.get(marker), '403');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(await response.text(), 'denied');
    const upstream = fetchMock.mock.calls.at(-1).arguments[0];
    assert.equal(upstream.headers.get('user-agent'), agent);
  }
  assert.equal(fetchMock.mock.callCount(), 2);
});

test('Fura removes misleading denial diagnostics from other responses', async t => {
  const marker = 'x-neoos-fura-upstream-status';
  for (const status of [200, 401, 429, 503]) {
    const mock = t.mock.method(globalThis, 'fetch', async () =>
      new Response('original', { status, headers: { [marker]: '403' } })
    );
    const response = await worker.fetch(new Request('https://fura.neoos.network/mainnet/status'));
    assert.equal(response.status, status);
    assert.equal(response.headers.has(marker), false);
    assert.equal(await response.text(), 'original');
    mock.mock.restore();
  }
});
