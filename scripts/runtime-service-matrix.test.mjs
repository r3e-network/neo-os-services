import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NITRO_SHARED_SECRET = 'runtime-matrix-test-secret';
process.env.NITRO_API_TOKEN = 'runtime-matrix-test-secret';
process.env.MORPHEUS_WORKER_NEO_N3_PRIVATE_KEY =
  '1111111111111111111111111111111111111111111111111111111111111111';
process.env.NEO_RPC_URL = 'https://neo-rpc.test';
process.env.MORPHEUS_ALLOW_EPHEMERAL_KEY = 'true';
process.env.MORPHEUS_ALLOW_UNPINNED_SIGNERS = 'true';

const { RUNTIME_SERVICE_MATRIX, __resolveBaseUrlCandidatesForTests } =
  await import('./runtime-service-matrix.mjs');
const { listCapabilityFeatures, listRuntimeCapabilityFeatures } =
  await import('../workers/nitro-worker/src/capabilities.js');
const { listBuiltinComputeFunctions } =
  await import('../workers/nitro-worker/src/compute/index.js');

test('runtime service matrix covers every worker capability feature', () => {
  const coveredFeatures = new Set(
    RUNTIME_SERVICE_MATRIX.map((entry) => entry.capabilityFeature).filter(Boolean)
  );
  const shared = listRuntimeCapabilityFeatures();
  assert.deepEqual(
    shared.filter((feature) => !coveredFeatures.has(feature)),
    []
  );
  const legacy = listCapabilityFeatures().filter((feature) => !shared.includes(feature));
  const probes = RUNTIME_SERVICE_MATRIX.filter(
    (entry) => entry.serviceClass === 'legacy_transaction_boundary'
  );
  assert.deepEqual(probes.map(({ path }) => path.slice(1)).sort(), legacy.sort());
  for (const feature of legacy) assert.ok(!coveredFeatures.has(feature));
});

test('runtime service matrix covers every builtin privacy compute function', () => {
  const coveredBuiltins = new Set(
    RUNTIME_SERVICE_MATRIX.map((entry) => entry.computeFunction).filter(Boolean)
  );
  const missing = listBuiltinComputeFunctions()
    .map((entry) => entry.name)
    .filter((name) => !coveredBuiltins.has(name));
  assert.deepEqual(missing, []);
});

test('runtime service matrix includes positive probes for key Morpheus service classes', () => {
  const serviceClasses = new Set(RUNTIME_SERVICE_MATRIX.map((entry) => entry.serviceClass));
  assert.ok(serviceClasses.has('runtime'));
  assert.ok(serviceClasses.has('privacy_oracle'));
  assert.ok(serviceClasses.has('privacy_compute'));
  assert.ok(serviceClasses.has('randomness'));
  assert.ok(serviceClasses.has('datafeed'));
  assert.ok(serviceClasses.has('neodid'));
  assert.ok(serviceClasses.has('paymaster'));
  assert.ok(serviceClasses.has('chain_signing'));

  const positiveIds = new Set(
    RUNTIME_SERVICE_MATRIX.filter((entry) => entry.expectation !== 'fail_closed').map(
      (entry) => entry.id
    )
  );
  for (const id of [
    'oracle:query',
    'oracle:smart-fetch',
    'oracle:confidential-query',
    'compute:privacy.mask',
    'compute:fhe.noise_budget_estimate',
    'compute:zkp.zerc20.single_withdraw.verify',
    'vrf:random',
    'neodid:bind',
    'paymaster:authorize',
  ]) {
    assert.ok(positiveIds.has(id), `missing positive probe ${id}`);
  }
});

test('runtime service matrix keeps feed publication on the non-blocking path', () => {
  const feedProbe = RUNTIME_SERVICE_MATRIX.find((entry) => entry.id === 'oracle:feed');
  assert.ok(feedProbe, 'missing oracle:feed probe');
  assert.equal(feedProbe.payload.wait, false);
  assert.equal(feedProbe.payload.refresh_onchain_baseline, false);
  assert.ok(feedProbe.expectedStatuses.includes(202));
});

test('runtime service matrix paymaster probe avoids idempotency collisions', async () => {
  const paymasterProbe = RUNTIME_SERVICE_MATRIX.find((entry) => entry.id === 'paymaster:authorize');
  assert.ok(paymasterProbe, 'missing paymaster:authorize probe');
  assert.equal(typeof paymasterProbe.payload, 'function');

  const first = await paymasterProbe.payload({ network: 'mainnet' });
  const second = await paymasterProbe.payload({ network: 'mainnet' });

  assert.equal(first.network, 'mainnet');
  assert.equal(first.dapp_id, 'runtime-service-matrix-mainnet');
  assert.match(first.operation_hash, /^0x[0-9a-f]{64}$/);
  assert.equal(first.idempotency_key, first.operation_hash);
  assert.notEqual(first.operation_hash, second.operation_hash);
});

test('runtime service matrix keeps registry fallback behind local custom domains', async () => {
  const candidates = await __resolveBaseUrlCandidatesForTests({
    network: 'mainnet',
    localEnvOverride: {
      MORPHEUS_MAINNET_CUSTOM_DOMAIN: 'morpheus-mainnet.meshmini.app',
    },
  });
  assert.equal(candidates[0], 'https://morpheus-mainnet.meshmini.app');
  assert.ok(candidates.includes('https://oracle.meshmini.app/mainnet'));
});

test('compute history probes correlate real IDs and reject empty lists, synthetic success and missing handlers', async (t) => {
  const { runProbe } = await import('./runtime-service-matrix.mjs');
  const { createHash } = await import('node:crypto');
  const context = {
    authToken: 'local',
    network: 'testnet',
    baseUrl: 'http://local',
    timeoutMs: 1000,
  };
  const run = (id) =>
    runProbe(
      RUNTIME_SERVICE_MATRIX.find((e) => e.id === id),
      context
    );
  let answer;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, body: init.body, headers: init.headers });
    return Response.json(answer[1], { status: answer[0] });
  });
  const digest = createHash('sha256')
    .update(JSON.stringify({ data: 'morpheus' }))
    .digest('hex');
  answer = [200, { result: { digest }, verification: {} }];
  assert.equal((await run('compute:hash.sha256')).ok, true);
  const id = JSON.parse(calls[0].body).request_id;
  const row = { id, status: 'completed', started_at_ms: 10, finished_at_ms: 11 };
  answer = [200, { jobs: [], mode: 'morpheus-compute' }];
  assert.equal((await run('compute:jobs')).ok, false);
  answer = [200, { jobs: [row], mode: 'morpheus-compute' }];
  assert.equal((await run('compute:jobs')).ok, true);
  answer = [200, { ...row, result: null, finished_at_ms: 13 }];
  assert.equal((await run('compute:jobs-id')).ok, false);
  answer = [200, { ...row, result: null }];
  const detail = await run('compute:jobs-id');
  assert.equal(detail.ok, true);
  assert.equal(detail.path, '/compute/jobs/' + id);
  assert.equal((await run('compute:jobs-unknown')).ok, false);
  answer = [404, { error: 'not found' }];
  assert.equal((await run('compute:jobs-unknown')).ok, false);
  answer = [404, { id: id + '-missing', status: 'not_found', error: 'compute job not found' }];
  assert.equal((await run('compute:jobs-unknown')).ok, true);
  for (const call of calls) {
    assert.equal(call.headers['x-morpheus-job-scope'], context.job.scope);
    assert.ok(!(call.url + call.body + JSON.stringify(detail)).includes(context.job.scope));
  }
});

test('both price probes require the requested provider and a matching commitment', async (t) => {
  const { runProbe } = await import('./runtime-service-matrix.mjs');
  const { stableStringify } = await import('@r3e-network/neo-os-services-shared/utils');
  const { createHash } = await import('node:crypto');
  const quote = {
    feed_id: 'twelvedata:NEO-USD',
    provider: 'twelvedata',
    price: '12.5',
    provider_pair: 'NEO-USD',
    pair: 'TWELVEDATA:NEO-USD',
    timestamp: '2026-10-20T00:00:00.000Z',
  };
  const digest = createHash('sha256').update(stableStringify(quote)).digest('hex');
  const proof = { signature: 'fixture', public_key: 'fixture', attestation_hash: digest };
  const valid = { ...quote, ...proof, verification: { ...proof, output_hash: digest } };
  let response;
  t.mock.method(globalThis, 'fetch', async () => Response.json(response));
  for (const id of ['feeds:price', 'feeds:price-symbol']) {
    const entry = RUNTIME_SERVICE_MATRIX.find((e) => e.id === id);
    const run = () =>
      runProbe(entry, { authToken: 'local', baseUrl: 'http://local', timeoutMs: 1000 });
    response = valid;
    assert.equal((await run()).ok, true);
    for (const patch of [
      { price: '1' },
      { provider: 'different' },
      { public_key: 'other' },
      { price: '-1' },
      { timestamp: 'invalid' },
      { verification: null },
      { quotes: [], price: null },
    ]) {
      response = { ...valid, ...patch };
      assert.equal((await run()).ok, false);
    }
  }
});

test('historical transaction probes require explicit refusal and submit no intent or credentials', async (t) => {
  const { runProbe } = await import('./runtime-service-matrix.mjs');
  const context = {
    network: 'testnet',
    baseUrl: 'http://local/testnet',
    authToken: 'must-not-send',
    timeoutMs: 1000,
  };
  let answer;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.authorization, undefined);
    assert.equal(init.headers['x-morpheus-network'], context.network);
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(init.body), {});
    return Response.json(answer[1], { status: answer[0] });
  });
  for (const id of ['chain:txproxy-invoke', 'chain:relay-transaction']) {
    const entry = RUNTIME_SERVICE_MATRIX.find((row) => row.id === id);
    assert.equal(entry.expectation, 'fail_closed');
    const host = {
      runtime: 'morpheus-enclave-server',
      status: 'error',
      error: 'unknown network route',
    };
    const edge = {
      error: 'runtime_route_unavailable',
      network: context.network,
      route: entry.path,
    };
    for (answer of [
      [404, host],
      [404, { error: 'not found', path: entry.path }],
      [503, edge],
    ]) {
      assert.ok((await runProbe(entry, context)).ok);
    }
    for (answer of [
      [200, {}],
      [400, {}],
      [401, {}],
      [502, {}],
      [404, {}],
      [404, { error: 'not found', path: '/other' }],
      [404, { ...host, runtime: 'nitro-worker' }],
      [503, {}],
      [503, { ...edge, network: 'mainnet' }],
      [503, { ...edge, route: '/other' }],
    ]) {
      assert.equal((await runProbe(entry, context)).ok, false);
    }
  }
});
