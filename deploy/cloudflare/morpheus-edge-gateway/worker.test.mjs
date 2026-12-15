import test from 'node:test';
import assert from 'node:assert/strict';

import worker from './worker.mjs';

function createEnv(overrides = {}) {
  return {
    MORPHEUS_ORIGIN_URL: 'https://origin.test',
    MORPHEUS_MAINNET_ORIGIN_URL: 'https://origin.test/mainnet',
    MORPHEUS_TESTNET_ORIGIN_URL: 'https://origin.test/testnet',
    MORPHEUS_MAINNET_FEED_ORIGIN_URL: 'https://feed-origin.test/mainnet',
    MORPHEUS_TESTNET_FEED_ORIGIN_URL: 'https://feed-origin.test/testnet',
    MORPHEUS_ORIGIN_TOKEN: 'origin-secret',
    ...overrides,
  };
}

function createCtx() {
  return {
    waitUntil() {},
  };
}

function createCaches() {
  return {
    default: {
      async match() {
        return null;
      },
      async put() {},
    },
  };
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const originalFetch = global.fetch;
const originalCaches = global.caches;

test.afterEach(() => {
  global.fetch = originalFetch;
  global.caches = originalCaches;
});

test('edge gateway serves the public runtime catalog without origin fetch', async () => {
  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls += 1;
    throw new Error('origin fetch should not happen for runtime catalog');
  };
  global.caches = createCaches();

  const response = await worker.fetch(
    new Request('https://oracle.meshmini.app/testnet/api/runtime/catalog'),
    createEnv(),
    createCtx()
  );

  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.envelope.version, '2026-04-tee-v1');
  assert.equal(
    payload.networks.testnet.morpheus.publicApiUrl,
    'https://oracle.meshmini.app/testnet'
  );
  assert.ok(payload.workflows.some((item) => item.id === 'automation.upkeep'));
  assert.equal(fetchCalls, 0);
});

test('edge gateway rejects a mainnet runtime exposed through the testnet health lane', async () => {
  global.fetch = async () =>
    jsonResponse(200, {
      status: 'ok',
      ready: true,
      runtime: 'morpheus-enclave-server',
      network: 'mainnet',
    });
  global.caches = createCaches();

  const response = await worker.fetch(
    new Request('https://oracle.meshmini.app/testnet/health'),
    createEnv(),
    createCtx()
  );

  assert.equal(response.status, 503);
  assert.equal(response.headers.get('x-morpheus-network'), 'testnet');
  const payload = await response.json();
  assert.equal(payload.status, 'degraded');
  assert.equal(payload.ready, false);
  assert.equal(payload.error, 'runtime_network_mismatch');
  assert.equal(payload.requested_network, 'testnet');
  assert.equal(payload.actual_network, 'mainnet');
});

test('edge gateway keeps a matching runtime health response available and cacheable', async () => {
  const cached = [];
  global.fetch = async () =>
    jsonResponse(200, {
      status: 'ok',
      ready: true,
      runtime: 'morpheus-enclave-server',
      network: 'testnet',
    });
  global.caches = {
    default: {
      async match() {
        return null;
      },
      put(_request, response) {
        cached.push(response);
      },
    },
  };

  const response = await worker.fetch(
    new Request('https://oracle.meshmini.app/testnet/health'),
    createEnv(),
    createCtx()
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'public, max-age=15');
  assert.equal((await response.json()).network, 'testnet');
  assert.equal(cached.length, 1);
});

test('edge gateway serves runtime status from origin health and info probes', async () => {
  const calls = [];
  global.fetch = async (input, init = {}) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const target = new URL(request.url);
    calls.push({
      path: target.pathname,
      network: target.searchParams.get('network'),
      headers: Object.fromEntries(request.headers.entries()),
    });

    if (target.pathname === '/testnet/api/runtime/health') {
      return jsonResponse(200, { status: 'ok', network: 'testnet' });
    }

    if (target.pathname === '/testnet/api/runtime/info') {
      return jsonResponse(200, {
        version: '1.2.3',
        dstack: {
          app_id: 'app-123',
          compose_hash: 'compose-hash-123',
          client_kind: 'dstack',
        },
      });
    }

    return jsonResponse(404, { error: 'not found', path: target.pathname });
  };
  global.caches = createCaches();

  const response = await worker.fetch(
    new Request('https://oracle.meshmini.app/testnet/api/runtime/status'),
    createEnv(),
    createCtx()
  );

  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.deepEqual(
    calls.map((call) => call.path),
    ['/testnet/api/runtime/health', '/testnet/api/runtime/info']
  );
  assert.deepEqual(
    calls.map((call) => call.network),
    ['testnet', 'testnet']
  );
  assert.equal(calls[0].headers.authorization, 'Bearer origin-secret');
  assert.equal(calls[1].headers.authorization, 'Bearer origin-secret');
  assert.equal(payload.catalog.envelope.version, '2026-04-tee-v1');
  assert.equal(payload.catalog.links.catalog, '/api/runtime/catalog');
  assert.equal(payload.runtime.status, 'operational');
  assert.equal(payload.runtime.health.state, 'ok');
  assert.equal(payload.runtime.health.network, 'testnet');
  assert.equal(payload.runtime.info.appId, 'app-123');
});

test('edge gateway runtime status fails closed when origin health reports another network', async () => {
  global.fetch = async (input, init = {}) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const target = new URL(request.url);
    if (target.pathname === '/testnet/api/runtime/health') {
      return jsonResponse(200, { status: 'ok', ready: true, network: 'mainnet' });
    }
    if (target.pathname === '/testnet/api/runtime/info') {
      return jsonResponse(200, { version: '1.2.3' });
    }
    return jsonResponse(404, { error: 'not found' });
  };
  global.caches = createCaches();

  const response = await worker.fetch(
    new Request('https://oracle.meshmini.app/testnet/api/runtime/status'),
    createEnv(),
    createCtx()
  );

  assert.equal(response.status, 503);
  const payload = await response.json();
  assert.equal(payload.runtime.status, 'down');
  assert.equal(payload.runtime.health.ok, false);
  assert.equal(payload.runtime.health.statusCode, 503);
  assert.equal(payload.runtime.health.detail, 'runtime_network_mismatch');
});

test('edge gateway blocks raw sensitive runtime-origin routes without trusted credentials', async () => {
  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls += 1;
    return jsonResponse(200, { derived: { app_id: 'should-not-leak' } });
  };
  global.caches = createCaches();

  for (const path of [
    '/testnet/runtime/keys/derived',
    '/testnet/keys/derived',
    '/testnet/info',
    '/testnet/oracle/query',
    '/testnet/oracle/smart-fetch',
    '/testnet/compute/execute',
    '/testnet/neodid/bind',
  ]) {
    const response = await worker.fetch(
      new Request(`https://oracle.meshmini.app${path}`),
      createEnv(),
      createCtx()
    );
    assert.equal(response.status, 401, path);
    assert.deepEqual(await response.json(), { error: 'unauthorized' });
  }
  assert.equal(fetchCalls, 0);
});

test('edge gateway returns 503 for retired raw runtime routes even with a trusted token', async () => {
  const calls = [];
  global.fetch = async (input, init = {}) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    calls.push(new URL(request.url).pathname);
    return jsonResponse(200, { derived: { app_id: 'app-123' } });
  };
  global.caches = createCaches();

  const response = await worker.fetch(
    new Request('https://oracle.meshmini.app/testnet/runtime/keys/derived', {
      headers: { authorization: 'Bearer edge-runtime-token' },
    }),
    createEnv({ MORPHEUS_EDGE_RUNTIME_TOKEN: 'edge-runtime-token' }),
    createCtx()
  );

  // The trusted token passes the auth gate, but raw runtime routes (keys/derived,
  // compute, AA) require the retired runtime and are not mapped to the apps/web API
  // -> clean 503, never proxied.
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, 'runtime_route_unavailable');
  assert.equal(calls.length, 0);
});

test('edge gateway returns 503 for the retired oracle feed-publication lane', async () => {
  const calls = [];
  global.fetch = async (input, init = {}) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    calls.push(new URL(request.url).pathname);
    return jsonResponse(200, { mode: 'pricefeed' });
  };
  global.caches = createCaches();

  const response = await worker.fetch(
    new Request('https://oracle.meshmini.app/testnet/oracle/feed', {
      method: 'POST',
      body: JSON.stringify({ symbols: ['TWELVEDATA:NEO-USD'] }),
    }),
    createEnv(),
    createCtx()
  );

  // /oracle/feed was the legacy feed-write lane; feeds are now pushed on-chain by the
  // box, so the edge no longer proxies it.
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, 'runtime_route_unavailable');
  assert.equal(calls.length, 0);
});

// A fetch stub that hangs until its AbortSignal fires (the hung-origin failure
// mode), so the worker's AbortSignal.timeout is what frees it — never the stub.
//
// A real hung origin holds an open socket, which keeps the event loop alive.
// Node unrefs the AbortSignal.timeout timer, so without a stand-in handle the
// loop drains while the request is pending and Node 22's test runner cancels
// this test and every test after it in the file. The stand-in is a ref'd guard
// that rejects after HANG_GUARD_MS: a worker that never aborts still fails,
// through the elapsed-time assertions, instead of hanging the run.
const HANG_GUARD_MS = 10_000;
function hangingFetch() {
  return (input, init = {}) =>
    new Promise((_resolve, reject) => {
      const signal = init.signal;
      if (signal?.aborted) {
        reject(signal.reason || new Error('aborted'));
        return;
      }
      const guard = setTimeout(
        () => reject(new Error('hangingFetch: the worker never aborted the origin request')),
        HANG_GUARD_MS
      );
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(guard);
          reject(signal.reason || new Error('aborted'));
        },
        { once: true }
      );
      // No resolve path: the origin "hangs".
    });
}

test('edge gateway fails fast to 503 when a proxied origin hangs (B7)', async () => {
  global.fetch = hangingFetch();
  global.caches = createCaches();

  const startedAt = Date.now();
  const response = await worker.fetch(
    // A mapped public route (proxied to apps/web) exercises the proxy/hang path.
    new Request('https://oracle.meshmini.app/testnet/oracle/public-key'),
    // 1s timeout (clamped floor) keeps the test fast but proves the abort path.
    createEnv({ MORPHEUS_EDGE_ORIGIN_TIMEOUT_MS: '1000' }),
    createCtx()
  );
  const elapsed = Date.now() - startedAt;

  assert.equal(response.status, 503);
  const payload = await response.json();
  assert.equal(payload.error, 'origin_unavailable');
  // Resolved via the timeout, well under Cloudflare's ~30s wall clock.
  assert.ok(elapsed < 5000, `expected fast fail, took ${elapsed}ms`);
});

test('edge gateway runtime status reports "down" fast when origin probes hang (B7)', async () => {
  global.fetch = hangingFetch();
  global.caches = createCaches();

  const startedAt = Date.now();
  const response = await worker.fetch(
    new Request('https://oracle.meshmini.app/testnet/api/runtime/status'),
    createEnv({ MORPHEUS_EDGE_PROBE_TIMEOUT_MS: '1000' }),
    createCtx()
  );
  const elapsed = Date.now() - startedAt;

  // Both probes time out -> snapshot resolves to down (503) instead of stalling.
  assert.equal(response.status, 503);
  const payload = await response.json();
  assert.equal(payload.runtime.status, 'down');
  assert.ok(elapsed < 5000, `expected fast fail, took ${elapsed}ms`);
});

// --- A4: rate-limit backend failure fails closed with 503 ---

test('edge gateway fails closed with 503 when the Upstash rate-limit backend 5xxs (A4)', async () => {
  let pipelineCalls = 0;
  global.fetch = async (input, init = {}) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const target = new URL(request.url);
    // The shared rate-limit helper posts to <upstash>/pipeline; simulate an
    // Upstash outage (5xx) which makes applyUpstashRateLimit throw.
    if (target.pathname.endsWith('/pipeline')) {
      pipelineCalls += 1;
      return jsonResponse(503, { error: 'service unavailable' });
    }
    throw new Error(`origin fetch should not be reached on rate-limit backend failure: ${target}`);
  };
  global.caches = createCaches();

  const response = await worker.fetch(
    // /vrf/random maps to the rate-limited 'vrf' route, is not runtime-auth
    // gated, and turnstile is disabled (no TURNSTILE_WORKER_SECRET).
    new Request('https://oracle.meshmini.app/testnet/vrf/random', { method: 'POST' }),
    createEnv({
      UPSTASH_REDIS_REST_URL: 'https://upstash.test',
      UPSTASH_REDIS_REST_TOKEN: 'upstash-token',
    }),
    createCtx()
  );

  assert.equal(response.status, 503);
  const payload = await response.json();
  assert.equal(payload.error, 'rate_limit_backend_unavailable');
  assert.equal(payload.route, 'vrf');
  assert.equal(pipelineCalls, 1);
});

// --- A3-edge: constant-time trusted-token compare ---

test('edge gateway accepts a valid trusted token and rejects an equal-length mismatch (A3-edge)', async () => {
  const calls = [];
  global.fetch = async (input, init = {}) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    calls.push(new URL(request.url).pathname);
    return jsonResponse(200, { derived: { app_id: 'app-123' } });
  };
  global.caches = createCaches();

  // The configured token; a runtime-auth-gated route exercises the trusted
  // token check (isTrustedAutomationRequest).
  const token = 'edge-runtime-token-1234567890';
  const env = createEnv({ MORPHEUS_EDGE_RUNTIME_TOKEN: token });

  const ok = await worker.fetch(
    new Request('https://oracle.meshmini.app/testnet/runtime/keys/derived', {
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
    createCtx()
  );
  // Valid token PASSES the constant-time auth gate; the raw runtime route itself is
  // retired, so it resolves to 503 (not 401) — proving auth accepted the token.
  assert.equal(ok.status, 503);
  assert.equal((await ok.json()).error, 'runtime_route_unavailable');
  assert.equal(calls.length, 0);

  // Equal-length-but-different token must be REJECTED at auth (401), distinct from
  // the accepted-token 503 above — constant-time compare does not early-accept on a
  // length match.
  const wrong = token.slice(0, -1) + (token.endsWith('X') ? 'Y' : 'X');
  assert.equal(wrong.length, token.length);
  const denied = await worker.fetch(
    new Request('https://oracle.meshmini.app/testnet/runtime/keys/derived', {
      headers: { authorization: `Bearer ${wrong}` },
    }),
    env,
    createCtx()
  );
  assert.equal(denied.status, 401);
  assert.deepEqual(await denied.json(), { error: 'unauthorized' });
  assert.equal(calls.length, 0);
});

// --- F10-edge: x-morpheus-runtime discriminator + catalog-derived capabilities ---

test('edge gateway runtime status surfaces the origin runtime discriminator and catalog capabilities (F10)', async () => {
  global.fetch = async (input, init = {}) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const target = new URL(request.url);
    if (target.pathname === '/testnet/api/runtime/health') {
      return new Response(JSON.stringify({ status: 'ok', network: 'testnet' }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-morpheus-runtime': 'tee-box-runtime',
        },
      });
    }
    if (target.pathname === '/testnet/api/runtime/info') {
      return new Response(JSON.stringify({ version: '1.0.0', dstack: { app_id: 'app-123' } }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-morpheus-runtime': 'tee-box-runtime',
        },
      });
    }
    return jsonResponse(404, { error: 'not found', path: target.pathname });
  };
  global.caches = createCaches();

  const response = await worker.fetch(
    new Request('https://oracle.meshmini.app/testnet/api/runtime/status'),
    createEnv(),
    createCtx()
  );

  assert.equal(response.status, 200);
  // Discriminator header travels with the response.
  assert.equal(response.headers.get('x-morpheus-runtime'), 'tee-box-runtime');
  const payload = await response.json();
  assert.equal(payload.runtime.origin, 'tee-box-runtime');
  // Capabilities are derived from the shared catalog (single source of truth).
  assert.equal(payload.runtime.capabilities.catalogVersion, '2026-04-tee-v1');
  assert.equal(payload.runtime.capabilities.teeRequired, true);
  assert.ok(payload.runtime.capabilities.workflowIds.includes('oracle.query'));
  assert.ok(payload.runtime.capabilities.capabilityIds.includes('oracle_query'));
  assert.deepEqual(payload.runtime.capabilities.automationTriggerKinds, ['interval', 'threshold']);
});

test('edge gateway runtime status reports an unknown discriminator when the origin omits the header (F10)', async () => {
  global.fetch = async (input, init = {}) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const target = new URL(request.url);
    if (target.pathname === '/testnet/api/runtime/health') {
      return jsonResponse(200, { status: 'ok', network: 'testnet' });
    }
    if (target.pathname === '/testnet/api/runtime/info') {
      return jsonResponse(200, { version: '1.0.0', dstack: { app_id: 'app-123' } });
    }
    return jsonResponse(404, { error: 'not found' });
  };
  global.caches = createCaches();

  const response = await worker.fetch(
    new Request('https://oracle.meshmini.app/testnet/api/runtime/status'),
    createEnv(),
    createCtx()
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-morpheus-runtime'), 'unknown');
  const payload = await response.json();
  assert.equal(payload.runtime.origin, null);
});

// Regression for the 2026-08 staleness fix: the origin marks a stale quote
// `cache-control: no-store` + `x-morpheus-feed-stale: 1` and deliberately keeps
// HTTP 200 so the diagnostic body stays readable. The edge previously keyed its
// caching off `response.ok` alone, so it overwrote that with
// `public, max-age=15` AND `cache.put`, pinning a stale price at the edge — the
// exact thing the origin change exists to prevent.
test('edge gateway does not cache a stale feed quote the origin marked no-store', async () => {
  let cachePutCalls = 0;
  global.caches = {
    default: {
      async match() {
        return null;
      },
      async put() {
        cachePutCalls += 1;
      },
    },
  };
  global.fetch = async () =>
    new Response(
      JSON.stringify({
        status: 'stale',
        degraded: true,
        symbol: 'TWELVEDATA:BTC-USD',
        error_code: 'FEED_QUOTE_STALE',
        age_seconds: 279681,
      }),
      {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          'x-morpheus-feed-stale': '1',
        },
      }
    );

  const response = await worker.fetch(
    new Request('https://edge.test/testnet/feeds/price/TWELVEDATA:BTC-USD'),
    createEnv(),
    createCtx()
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-morpheus-feed-stale'), '1');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(cachePutCalls, 0);
});

// --- R-18: an unprefixed path is served on the deployment's own network ---
//
// edge.neoos.network fronts a mainnet-only runtime. Unprefixed paths used to be
// pinned to testnet, so the documented public /health and /v1/status asked the
// runtime for testnet, got a mainnet answer, and reported a healthy runtime as
// down (HTTP 503 runtime_network_mismatch).

// The apps/web origin in front of a runtime that serves mainnet only: health
// always names mainnet, whichever lane asked, and the status route is only
// operational for mainnet.
function mainnetOnlyOrigin(calls) {
  return async (input, init = {}) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const target = new URL(request.url);
    const network = target.searchParams.get('network');
    calls.push({ path: target.pathname, network });
    if (target.pathname.endsWith('/api/runtime/health')) {
      return jsonResponse(200, {
        status: 'ok',
        ready: true,
        runtime: 'morpheus-enclave-server',
        network: 'mainnet',
      });
    }
    if (target.pathname.endsWith('/api/runtime/info')) {
      return jsonResponse(200, { version: '1.2.3', dstack: { app_id: 'app-123' } });
    }
    if (target.pathname.endsWith('/api/runtime/status')) {
      return network === 'mainnet'
        ? jsonResponse(200, { runtime: { status: 'operational' } })
        : jsonResponse(503, {
            runtime: { status: 'down', health: { detail: 'runtime_network_mismatch' } },
          });
    }
    if (target.pathname.endsWith('/api/oracle/public-key')) {
      return jsonResponse(200, { network });
    }
    return jsonResponse(404, { error: 'not found', path: target.pathname });
  };
}

function refuseOriginFetch() {
  return async (input) => {
    throw new Error(
      `origin fetch must not happen: ${input instanceof Request ? input.url : input}`
    );
  };
}

test('edge gateway serves unprefixed /health on the deployment network (R-18)', async () => {
  const calls = [];
  global.fetch = mainnetOnlyOrigin(calls);
  global.caches = createCaches();

  const response = await worker.fetch(
    new Request('https://edge.neoos.network/health'),
    createEnv({ MORPHEUS_NETWORK: 'mainnet' }),
    createCtx()
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-morpheus-network'), 'mainnet');
  const payload = await response.json();
  assert.equal(payload.status, 'ok');
  assert.equal(payload.network, 'mainnet');
  assert.deepEqual(calls, [{ path: '/mainnet/api/runtime/health', network: 'mainnet' }]);
});

test('edge gateway serves unprefixed /v1/status on the deployment network (R-18)', async () => {
  const calls = [];
  global.fetch = mainnetOnlyOrigin(calls);
  global.caches = createCaches();

  const response = await worker.fetch(
    new Request('https://edge.neoos.network/v1/status'),
    createEnv({ MORPHEUS_NETWORK: 'mainnet' }),
    createCtx()
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-morpheus-network'), 'mainnet');
  assert.equal((await response.json()).runtime.status, 'operational');
  assert.deepEqual(calls, [{ path: '/mainnet/api/runtime/status', network: 'mainnet' }]);
});

test('edge gateway runtime status probes the deployment network for an unprefixed path (R-18)', async () => {
  const calls = [];
  global.fetch = mainnetOnlyOrigin(calls);
  global.caches = createCaches();

  const response = await worker.fetch(
    new Request('https://edge.neoos.network/api/runtime/status'),
    // The configured label is matched without regard to case or padding.
    createEnv({ MORPHEUS_NETWORK: ' Mainnet ' }),
    createCtx()
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-morpheus-network'), 'mainnet');
  const payload = await response.json();
  assert.equal(payload.runtime.health.network, 'mainnet');
  assert.equal(payload.runtime.health.ready, true);
  assert.equal(payload.runtime.status, 'operational');
  assert.deepEqual(calls, [
    { path: '/mainnet/api/runtime/health', network: 'mainnet' },
    { path: '/mainnet/api/runtime/info', network: 'mainnet' },
  ]);
});

test('edge gateway serves every unprefixed public route on the deployment network (R-18)', async () => {
  const calls = [];
  global.fetch = mainnetOnlyOrigin(calls);
  global.caches = createCaches();

  const response = await worker.fetch(
    new Request('https://edge.neoos.network/oracle/public-key'),
    createEnv({ MORPHEUS_NETWORK: 'mainnet' }),
    createCtx()
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-morpheus-network'), 'mainnet');
  assert.equal((await response.json()).network, 'mainnet');
  assert.deepEqual(calls, [{ path: '/mainnet/api/oracle/public-key', network: 'mainnet' }]);
});

test('edge gateway answers 400 naming /mainnet and /testnet when the deployment names no network (R-18)', async () => {
  global.fetch = refuseOriginFetch();
  global.caches = createCaches();

  for (const path of ['/health', '/v1/status', '/api/runtime/status', '/oracle/public-key']) {
    const response = await worker.fetch(
      new Request(`https://edge.neoos.network${path}`),
      createEnv(),
      createCtx()
    );
    assert.equal(response.status, 400, path);
    assert.equal(response.headers.get('cache-control'), 'no-store', path);
    assert.equal(response.headers.get('x-morpheus-network'), null, path);
    const payload = await response.json();
    assert.equal(payload.error, 'network_required', path);
    assert.deepEqual(
      payload.routes,
      {
        mainnet: `https://edge.neoos.network/mainnet${path}`,
        testnet: `https://edge.neoos.network/testnet${path}`,
      },
      path
    );
  }
});

test('edge gateway refuses an unsupported MORPHEUS_NETWORK instead of guessing a network (R-18)', async () => {
  global.fetch = refuseOriginFetch();
  global.caches = createCaches();
  const env = createEnv({ MORPHEUS_NETWORK: 'staging' });

  for (const path of ['/', '/health', '/v1/status']) {
    const response = await worker.fetch(
      new Request(`https://edge.neoos.network${path}`),
      env,
      createCtx()
    );
    assert.equal(response.status, 500, path);
    assert.equal(response.headers.get('cache-control'), 'no-store', path);
    assert.equal((await response.json()).error, 'invalid_network_configuration', path);
  }

  // An explicit network label does not depend on the deployment default.
  const calls = [];
  global.fetch = mainnetOnlyOrigin(calls);
  const explicit = await worker.fetch(
    new Request('https://edge.neoos.network/mainnet/health'),
    env,
    createCtx()
  );
  assert.equal(explicit.status, 200);
  assert.equal(explicit.headers.get('x-morpheus-network'), 'mainnet');
  assert.deepEqual(calls, [{ path: '/mainnet/api/runtime/health', network: 'mainnet' }]);
});

test('edge gateway never treats an unknown path label as a network (R-18)', async () => {
  global.fetch = refuseOriginFetch();
  global.caches = createCaches();

  for (const path of ['/staging/health', '/devnet/v1/status', '/mainnet-x/health']) {
    const response = await worker.fetch(
      new Request(`https://edge.neoos.network${path}`),
      createEnv({ MORPHEUS_NETWORK: 'mainnet' }),
      createCtx()
    );
    assert.equal(response.status, 503, path);
    const payload = await response.json();
    assert.equal(payload.error, 'runtime_route_unavailable', path);
    assert.equal(payload.network, 'mainnet', path);
    assert.equal(payload.route, path, path);
    // The refusal lists the public routes in their network-qualified form.
    assert.match(payload.message, /\/mainnet or \/testnet/, path);
  }
});

test('edge gateway index reports the deployment network as its default (R-18)', async () => {
  global.fetch = refuseOriginFetch();
  global.caches = createCaches();

  const configured = await worker.fetch(
    new Request('https://edge.neoos.network/'),
    createEnv({ MORPHEUS_NETWORK: 'mainnet' }),
    createCtx()
  );
  assert.equal(configured.status, 200);
  const payload = await configured.json();
  assert.equal(payload.default_network, 'mainnet');
  assert.deepEqual(payload.routes, {
    mainnet: 'https://edge.neoos.network/mainnet/health',
    testnet: 'https://edge.neoos.network/testnet/health',
  });

  const unconfigured = await worker.fetch(
    new Request('https://edge.neoos.network/'),
    createEnv(),
    createCtx()
  );
  assert.equal(unconfigured.status, 200);
  assert.equal((await unconfigured.json()).default_network, null);
});

test('edge gateway sends an unprefixed confidential passthrough to the deployment network lane (R-18)', async () => {
  // The runtime box is the one origin the edge addresses by path prefix rather
  // than by ?network=, so an unprefixed decrypt must reach the deployment
  // network's lane, not whichever lane a bare path used to default to.
  const calls = [];
  global.fetch = async (input) => {
    const request = input instanceof Request ? input : new Request(String(input));
    calls.push({ url: request.url, network: request.headers.get('x-morpheus-network') });
    return jsonResponse(200, { status: 'revealed' });
  };
  global.caches = createCaches();

  const response = await worker.fetch(
    new Request('https://edge.neoos.network/oracle/decrypt', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ciphertext: 'opaque' }),
    }),
    createEnv({
      MORPHEUS_NETWORK: 'mainnet',
      MORPHEUS_RUNTIME_BOX_URL: 'https://box.test',
      MORPHEUS_RATE_LIMITER: { limit: async () => ({ success: true }) },
    }),
    createCtx()
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-morpheus-network'), 'mainnet');
  assert.equal(response.headers.get('x-morpheus-route'), 'runtime-box');
  assert.deepEqual(calls, [{ url: 'https://box.test/mainnet/oracle/decrypt', network: 'mainnet' }]);
});

test('edge gateway still caches a fresh feed quote for its configured ttl', async () => {
  let cachePutCalls = 0;
  global.caches = {
    default: {
      async match() {
        return null;
      },
      async put() {
        cachePutCalls += 1;
      },
    },
  };
  global.fetch = async () =>
    new Response(JSON.stringify({ status: 'ok', symbol: 'TWELVEDATA:BTC-USD', price: 72001.79 }), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'public, max-age=15',
        'x-morpheus-feed-stale': '0',
      },
    });

  const response = await worker.fetch(
    new Request('https://edge.test/mainnet/feeds/price/TWELVEDATA:BTC-USD'),
    createEnv(),
    createCtx()
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'public, max-age=15');
  assert.equal(cachePutCalls, 1);
});

test('historical transactions stay off both public networks and never forward to a signer', async () => {
  let forwarded = 0;
  const limiter = { limit: async () => ({ success: true }) };
  global.caches = createCaches();
  global.fetch = async () => {
    forwarded++;
    throw new Error('unexpected upstream request');
  };
  for (const network of ['testnet', 'mainnet']) {
    for (const route of ['/relay/transaction', '/txproxy/invoke']) {
      const response = await worker.fetch(
        new Request('https://oracle.meshmini.app/' + network + route, {
          method: 'POST',
          body: '{}',
        }),
        createEnv({ MORPHEUS_RATE_LIMITER: limiter }),
        createCtx()
      );
      assert.equal(response.status, 503);
      const body = await response.json();
      assert.equal(body.error, 'runtime_route_unavailable');
      assert.equal(body.route, route);
      assert.equal(body.network, network);
      assert.match(body.message, /No transaction was submitted/);
      assert.equal(forwarded, 0);
    }
  }
});

// An intentionally non-expiring Cache API. Exercise the worker's own age
// checks even if the store supplies neither Date nor Age on a cache hit.
function publicReads(origin) {
  const items = new Map();
  const calls = [];
  const limits = [];
  const pending = [];
  global.caches = {
    default: {
      async match(key) {
        return items.get(key.url)?.clone();
      },
      async put(key, value) {
        items.set(key.url, value);
      },
    },
  };
  global.fetch = async (input) => {
    const url = new URL(input.url);
    calls.push(url);
    return origin(url, input);
  };
  const read = async (path, network = 'mainnet', headers) => {
    const response = await worker.fetch(
      new Request('https://edge.test' + path, { headers }),
      createEnv({
        MORPHEUS_NETWORK: network,
        MORPHEUS_RATE_LIMITER: {
          limit: async ({ key }) => {
            limits.push(key);
            return { success: true };
          },
        },
      }),
      { waitUntil: (task) => pending.push(task) }
    );
    await Promise.all(pending.splice(0));
    assert.equal(response.headers.has('x-morpheus-edge-stored-at'), false);
    return response;
  };
  return { read, items, calls, limits };
}

test('status always uses the route network, preserves the selected view and checks old and new origins', async () => {
  const { read, calls, items } = publicReads((url) => {
    const network = url.searchParams.get('network');
    if (url.searchParams.get('view') === 'details')
      return new Response(null, {
        status: 304,
        headers: { 'x-morpheus-network': network, etag: '"same"' },
      });
    return Response.json({ network });
  });
  for (const network of ['mainnet', 'testnet']) {
    const other = network === 'testnet' ? 'mainnet' : 'testnet';
    const status = await read(
      '/' + network + '/feeds/status?network=' + other + '&view=status',
      other
    );
    assert.equal((await status.json()).network, network);
    assert.equal(status.headers.get('x-morpheus-network'), network);
    assert.equal(calls.at(-1).searchParams.get('view'), 'status');
    assert.deepEqual(calls.at(-1).searchParams.getAll('network'), [network]);
    const details = await read('/feeds/status?view=details', network, {
      'if-none-match': '"same"',
    });
    assert.equal(details.status, 304);
    assert.equal(details.headers.get('x-morpheus-network'), network);
    assert.equal(details.headers.get('etag'), '"same"');
  }
  assert.equal(items.size, 0);
  for (const response of [
    Response.json({ network: 'mainnet', configured: [{ price: 8 }] }),
    Response.json({}, { headers: { 'x-morpheus-network': 'mainnet' } }),
    new Response(null, { status: 304, headers: { 'x-morpheus-network': 'mainnet' } }),
  ]) {
    global.fetch = async () => response;
    const refusal = await read('/testnet/feeds/status');
    assert.equal(refusal.status, 503);
    assert.equal(refusal.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await refusal.json(), {
      error: 'feed_network_mismatch',
      requested_network: 'testnet',
      actual_network: 'mainnet',
    });
  }
});

test('equivalent quote URLs reuse a read while distinct inputs and networks stay separate', async () => {
  const { read, items, calls, limits } = publicReads((url) =>
    Response.json(
      {
        path: url.pathname,
        provider: url.searchParams.get('provider'),
        network: url.searchParams.get('network'),
      },
      { headers: { 'cache-control': 'public, max-age=15' } }
    )
  );
  for (const path of [
    '/mainnet/prices/TWELVEDATA%3ANEO-USD?provider=one',
    '/feeds/price/TWELVEDATA:NEO-USD?provider=one',
    '/prices/TWELVEDATA%3aNEO-USD/?network=testnet&provider=one',
    '/mainnet/feeds/price/TWELVEDATA:NEO-USD?provider=one&network=TESTNET',
  ]) {
    const r = await read(path);
    assert.equal(r.headers.get('x-morpheus-route'), 'feeds-price');
    assert.deepEqual(await r.json(), {
      path: '/mainnet/api/feeds/TWELVEDATA:NEO-USD',
      provider: 'one',
      network: 'mainnet',
    });
  }
  assert.equal(limits.length, 4, 'every cache hit is still rate limited');
  assert.equal(calls.length, 1);
  await read('/prices/TWELVEDATA:NEO-USD?provider=two');
  await read('/prices/TWELVEDATA:NEO-USD?provider=one&provider_params=invalid');
  await read('/prices/TWELVEDATA:GAS-USD?provider=one');
  const switched = await read('/feeds/price/TWELVEDATA:NEO-USD?provider=one', 'testnet');
  assert.equal((await switched.json()).network, 'testnet');
  assert.equal(switched.headers.get('x-morpheus-network'), 'testnet');
  assert.equal(calls.length, 5);
  for (const headers of [
    { 'cache-control': 'no-cache' },
    { 'cache-control': 'no-store' },
    { range: 'bytes=0-3' },
    { 'if-none-match': '"same"' },
  ]) {
    const r = await read('/prices/TWELVEDATA:NEO-USD?provider=one', 'mainnet', headers);
    assert.equal(r.headers.get('cache-control'), 'no-store');
  }
  assert.equal(items.size, 5);
  assert.equal(calls.length, 9);
  for (const symbol of ['catalog', 'status', 'A/B', 'A%2FB', 'A%253AB', 'A%3FB']) {
    assert.equal((await read('/prices/' + symbol)).status, 503);
  }
  assert.equal(calls.length, 9);
});

test('quote budgets count down across hits and expire before a fresh quote becomes stale', async (t) => {
  const start = Date.now();
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const path = '/feeds/price/NEO-USD';
  const { read, calls } = publicReads(() =>
    now - start < 2000
      ? Response.json(
          { status: 'ok', price: 5 },
          { headers: { 'cache-control': 'public, max-age=2' } }
        )
      : Response.json(
          { status: 'stale' },
          { headers: { 'cache-control': 'no-store', 'x-morpheus-feed-stale': '1' } }
        )
  );
  assert.equal((await read(path)).headers.get('cache-control'), 'public, max-age=2');
  now = start + 1000;
  assert.equal((await read(path)).headers.get('cache-control'), 'public, max-age=1');
  now = start + 1500;
  assert.equal((await read(path)).headers.get('cache-control'), 'no-store');
  assert.equal(calls.length, 1);
  now = start + 2000;
  assert.deepEqual(await (await read(path)).json(), { status: 'stale' });
  assert.deepEqual(await (await read(path)).json(), { status: 'stale' });
  assert.equal(calls.length, 3);
});

test('public key metadata respects the Web deadline, network, clock rollback, and origin age', async (t) => {
  const start = Date.UTC(2026, 7, 19, 1, 2, 3);
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const { read, calls } = publicReads((url) =>
    Response.json(
      { network: url.searchParams.get('network') },
      {
        headers: {
          'cache-control': 'public, max-age=60, s-maxage="12"',
          age: '3',
          date: new Date(now - 1000).toUTCString(),
        },
      }
    )
  );
  const path = '/oracle/public-key';
  assert.equal((await read(path)).headers.get('cache-control'), 'public, max-age=9');
  now += 7000;
  assert.equal((await read(path)).headers.get('cache-control'), 'public, max-age=2');
  assert.equal(calls.length, 1);
  now += 2000;
  await read(path);
  assert.equal(calls.length, 2);
  now -= 1;
  await read(path);
  assert.equal(calls.length, 3);
  assert.equal((await (await read(path, 'testnet')).json()).network, 'testnet');
  assert.equal(calls.length, 4);
  global.fetch = async () => Response.json({}, { headers: { 'cache-control': 'max-age=300' } });
  assert.equal((await read(path + '?v=2')).headers.get('cache-control'), 'public, max-age=30');
});

test('zero, missing, malformed, private and stale budgets are never cached as successful prices', async () => {
  for (const extra of [
    {},
    { 'cache-control': 'max-age=0' },
    { 'cache-control': 'public, max-age=15, s-maxage=0' },
    { 'cache-control': 'public, no-cache, max-age=2' },
    { 'cache-control': 'private, max-age=15' },
    { 'cache-control': 'max-age=5.5' },
    { 'cache-control': 'max-age=5', age: '5' },
    { 'cache-control': 'max-age=15', 'x-morpheus-feed-stale': '1' },
    { 'cache-control': 'max-age=15', 'x-morpheus-upstream-status': '503' },
  ]) {
    const { read, items } = publicReads(() => Response.json({}, { headers: extra }));
    const response = await read('/prices/NEO-USD');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(items.size, 0);
  }
});

test('a broken cache falls back to the origin without failing a fresh response', async () => {
  const { read, calls } = publicReads(() =>
    Response.json({ price: 5 }, { headers: { 'cache-control': 'max-age=10' } })
  );
  const cache = global.caches.default;
  global.caches.default = {
    match: async () => {
      throw new Error('read unavailable');
    },
    put: async () => {
      throw new Error('write unavailable');
    },
  };
  const path = '/prices/NEO-USD';
  assert.equal((await (await read(path)).json()).price, 5);
  global.caches.default = cache;
  await read(path);
  await read(path);
  assert.equal(calls.length, 2);
});

const hostedWeb = 'https://oracle.neoos.network';
function readHosted(path, init) {
  return worker.fetch(
    new Request('https://edge.neoos.network/' + path, init),
    createEnv({ MORPHEUS_MAINNET_ORIGIN_URL: hostedWeb, MORPHEUS_TESTNET_ORIGIN_URL: hostedWeb }),
    createCtx()
  );
}

test('hosted Web uses public reads for origin and status probes', async () => {
  global.caches = createCaches();
  const calls = [];
  global.fetch = async (request) => {
    calls.push(request);
    return Response.json({ ready: true, status: 'ok', network: 'mainnet' });
  };
  const options = {
    headers: { authorization: 'placeholder', cookie: 'sample=1', 'x-api-key': 'placeholder' },
  };
  await readHosted('mainnet/health?extra=1&network=testnet', options);
  await readHosted('mainnet/v1/status', options);
  assert.equal((await readHosted('mainnet/providers', { method: 'POST' })).status, 405);
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.equal(new URL(call.url).origin, hostedWeb);
    assert.equal(new URL(call.url).search, '?network=mainnet');
    assert.equal(call.redirect, 'manual');
    for (const k of ['authorization', 'cookie', 'x-api-key']) assert(!call.headers.has(k));
  }
});

test('hosted Web does not cache an unavailable key or a stale quote under an old successful status', async () => {
  let writes = 0;
  global.caches = createCaches();
  global.caches.default.put = async () => {
    writes++;
  };
  for (const [path, payload] of [
    [
      'oracle/public-key',
      { available: false, public_key: null, error: 'oracle_public_key_unavailable' },
    ],
    ['feeds/price/NEO-USD', { status: 'stale', error: 'feed_quote_stale' }],
    ['prices/NEO-USD', { status: 'unavailable' }],
  ]) {
    global.fetch = async () =>
      Response.json(payload, { headers: { 'cache-control': 'public, max-age=30' } });
    const r = await readHosted('testnet/' + path);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await r.json(), payload);
  }
  assert.equal(writes, 0);
});

test('hosted Web checks the network on body, header and cache confirmations', async () => {
  global.caches = createCaches();
  for (const [path, payload] of [
    [
      'feeds/status',
      Response.json({ network: 'mainnet' }, { headers: { 'x-morpheus-network': 'testnet' } }),
    ],
    [
      'feeds/status',
      Response.json({ network: 'testnet' }, { headers: { 'x-morpheus-network': 'mainnet' } }),
    ],
    ['feeds/status', new Response(null, { status: 304 })],
    ['oracle/public-key', Response.json({ available: true, source: { network: 'mainnet' } })],
    ['prices/NEO-USD', Response.json({ status: 'ok', contract: 'unexpected', stale: false })],
    ['prices/NEO-USD', new Response('bad payload')],
  ]) {
    global.fetch = async () => payload;
    const r = await readHosted('testnet/' + path);
    assert.equal(r.status, 503, path);
    assert.equal(r.headers.get('cache-control'), 'no-store');
  }
  global.fetch = async () =>
    new Response(null, { status: 304, headers: { 'x-morpheus-network': 'testnet' } });
  assert.equal(
    (await readHosted('testnet/feeds/status', { headers: { 'if-none-match': '"same"' } })).status,
    304
  );
});

test('hosted Web caches only current chain results in its own cache namespace', async () => {
  const catalog = await (await readHosted('mainnet/api/runtime/catalog')).json();
  const contracts = catalog.networks.mainnet.contracts;
  const writes = [];
  global.caches = createCaches();
  global.caches.default.put = async (req) => {
    writes.push(req.url);
  };
  for (const [path, payload] of [
    [
      'oracle/public-key',
      {
        available: true,
        public_key: 'example',
        source: { network: 'mainnet', oracle_contract: contracts.morpheusOracle },
      },
    ],
    [
      'feeds/price/NEO-USD',
      { status: 'ok', price: 1, stale: false, contract: contracts.morpheusDatafeed },
    ],
  ]) {
    global.fetch = async () =>
      Response.json(payload, { headers: { 'cache-control': 'public, max-age=10' } });
    const r = await readHosted('mainnet/' + path);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'public, max-age=10');
  }
  assert.equal(writes.length, 2);
  assert(writes.every((url) => new URL(url).pathname.startsWith('/__morpheus/web-v3/mainnet/')));
});

test('hosted Web declines unready and contradictory health reports', async () => {
  global.caches = createCaches();
  for (const body of [
    { network: 'testnet', status: 'ok', ready: true },
    { network: 'mainnet', status: 'degraded', ready: false },
  ]) {
    global.fetch = async () => Response.json(body);
    const r = await readHosted('mainnet/health');
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('cache-control'), 'no-store');
  }
});

test('hosted status removes only stale live prices without changing chain history or fresh rows', async () => {
  const body = {
    network: 'mainnet',
    status: 'degraded',
    generated_at: '2026-12-15T16:44:46.975Z',
    alerts: ['FEED STALE TWELVEDATA:NEO-USD'],
    configured: [
      {
        pair: 'TWELVEDATA:NEO-USD',
        stale: true,
        fresh: false,
        status: 'stale',
        chain: { price_display: '1.507000', round_id: '1796013882', timestamp: '1796013882' },
        live: { price: 1.507, price_display: '1.507000', error: 'stale' },
      },
      { status: 'fresh', fresh: true, stale: false, live: { price: 2.3 } },
      { status: 'not_synced', live: { error: 'not_synced' } },
      { status: 'stale', chain: { price_display: '4.200000' } },
      { stale: true, live: { price: 8 } },
      { status: 'stale', live: { price: 7 } },
      { live: { error: 'stale', price: 6 } },
    ],
  };
  let calls = 0;
  global.fetch = async () => {
    calls++;
    return Response.json(body, {
      headers: {
        'cache-control': 'public, max-age=300',
        'x-morpheus-network': 'mainnet',
        'access-control-allow-origin': '*',
        'content-length': '1234',
        'content-encoding': 'gzip',
        etag: '"old"',
        'last-modified': 'Tue, 15 Dec 2026 16:44:46 GMT',
        'content-digest': 'old',
      },
    });
  };
  const r = await readHosted('mainnet/feeds/status');
  assert.equal(calls, 1);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-morpheus-network'), 'mainnet');
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  for (const name of [
    'content-length',
    'content-encoding',
    'etag',
    'last-modified',
    'content-digest',
  ]) {
    assert.equal(r.headers.has(name), false);
  }
  for (const i of [0, 4, 5, 6]) body.configured[i].live.price = null;
  assert.deepEqual(await r.json(), body);
});

test('hosted status preserves compact, current and already corrected payload bytes', async () => {
  for (const row of [
    { stale: true, chain: { price_display: '9.500000' } },
    { stale: false, fresh: true, live: { price: 5 } },
    { stale: true, live: { error: 'stale', price: null } },
  ]) {
    const raw = JSON.stringify({ network: 'testnet', configured: [row] }, null, 2);
    global.fetch = async () => new Response(raw, { headers: { etag: '"unchanged"' } });
    const r = await readHosted('testnet/feeds/status?view=details');
    assert.equal(await r.text(), raw);
    assert.equal(r.headers.get('etag'), '"unchanged"');
    assert.equal(r.headers.get('cache-control'), 'no-store');
  }
});

test('hosted status refuses the wrong network before normalizing stale rows', async () => {
  global.fetch = async () =>
    Response.json({
      network: 'mainnet',
      status: 'degraded',
      configured: [{ stale: true, live: { price: 1234 } }],
    });
  const r = await readHosted('testnet/feeds/status');
  assert.equal(r.status, 503);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await r.json(), {
    error: 'feed_network_mismatch',
    requested_network: 'testnet',
  });
});
