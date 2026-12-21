import test from 'node:test';
import { createHash } from 'node:crypto';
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

test('Fura identifies forwarded denials without masking errors or changing client identity', async (t) => {
  const marker = 'x-neoos-fura-upstream-status';
  const agent = 'neo-os-fura-test/1.0';
  const fetchMock = t.mock.method(
    globalThis,
    'fetch',
    async () =>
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

test('Fura removes misleading denial diagnostics from other responses', async (t) => {
  const marker = 'x-neoos-fura-upstream-status';
  for (const status of [200, 401, 429, 503]) {
    const mock = t.mock.method(
      globalThis,
      'fetch',
      async () => new Response('original', { status, headers: { [marker]: '403' } })
    );
    const response = await worker.fetch(new Request('https://fura.neoos.network/mainnet/status'));
    assert.equal(response.status, status);
    assert.equal(response.headers.has(marker), false);
    assert.equal(await response.text(), 'original');
    mock.mock.restore();
  }
});

const clientUrl = 'https://fura.neoos.network/sdk/python/1.0/neoos_fura.py';

for (const [version, size, expected] of [
  ['1.0', 6520, '662b8b5ff1dc1dfde1fd13c5c02e27dd2063354a701f6b653f88a44f5781707b'],
  ['1.1', 7553, 'cc9a3b526a4868e8fb396a0f760e69b69f0d7cb938e4756a89c599f20787e5e7'],
  ['1.3', 9007, '366eab511744576a80e3e558df28625b373134f59cc1f6c5a3b324b963a7998b'],
  ['1.2', 7709, '37642da58b860d9ebc70a9d75b70a677ab3762a850d63335a2fa5d51ceee66a5'],
]) {
  test(
    'GET and HEAD serve the pinned Fura ' + version + ' attachment without contacting the origin',
    async (t) => {
      const url = clientUrl.replace('/1.0/', '/' + version + '/');
      const origin = t.mock.method(globalThis, 'fetch', () =>
        assert.fail('unexpected origin request')
      );
      const get = await worker.fetch(new Request(url));
      const head = await worker.fetch(new Request(url, { method: 'HEAD' }));
      assert.equal(origin.mock.callCount(), 0);
      assert.equal(get.status, 200);
      assert.equal(head.status, 200);
      assert.equal(head.body, null);
      assert.deepEqual([...head.headers], [...get.headers]);
      assert.equal(get.headers.get('content-type'), 'application/octet-stream');
      assert.equal(get.headers.get('content-disposition'), 'attachment; filename="neoos_fura.py"');
      assert.equal(get.headers.get('x-content-type-options'), 'nosniff');
      assert.match(get.headers.get('cache-control'), /no-transform/);
      const file = Buffer.from(await get.arrayBuffer());
      assert.equal(file.length, size);
      const digest = createHash('sha256').update(file).digest();
      assert.equal(digest.toString('hex'), expected);
      assert.ok(file.includes(Buffer.from('NeoOS-Fura-Python/' + version)));
      assert.equal(get.headers.get('repr-digest'), `sha-256=:${digest.toString('base64')}:`);
    }
  );
}

test('the download leaves other hosts, URLs, HTTP methods and cancellations alone', async (t) => {
  const origin = t.mock.method(
    globalThis,
    'fetch',
    async () => new Response(null, { status: 204 })
  );
  const requests = [
    new Request(clientUrl.replace('fura.', 'indexer.')),
    new Request(clientUrl.replace('https:', 'http:')),
    new Request(clientUrl + '/'),
    new Request(clientUrl + '?download'),
    new Request(clientUrl.replace('1.0/', '9.9/')),
    ...['POST', 'PUT', 'OPTIONS', 'DELETE', 'PATCH'].map(
      (method) => new Request(clientUrl, { method })
    ),
  ];
  for (const request of requests) {
    const response = await worker.fetch(request);
    assert.equal(response.status, 204);
    const forwarded = origin.mock.calls.at(-1).arguments[0];
    const { pathname, search } = new URL(request.url);
    assert.equal(forwarded.url, 'https://api.n3index.dev' + pathname + search);
    assert.equal(forwarded.method, request.method);
  }
  const cancelled = await worker.fetch(new Request(clientUrl, { signal: AbortSignal.abort() }));
  assert.equal(cancelled.status, 499);
  assert.equal(origin.mock.callCount(), requests.length);
});
