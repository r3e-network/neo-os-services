import test from 'node:test';
import assert from 'node:assert/strict';
import { wallet as neonWallet } from '@cityofzion/neon-js';

import {
  buildSignAndBroadcastNeoN3Tx,
  confirmNeoN3FulfillExecution,
  scanNeoN3OracleRequests,
  scanNeoN3OracleRequestsById,
  scanNeoN3OracleRequestsViaN3Index,
} from './neo-n3.js';
import { classifyError } from './fulfillment.js';

// Deterministic throwaway test key (not used anywhere live).
const TEST_PK = '59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const TEST_SCRIPT = '51';

const baseConfig = {
  neo_n3: {
    rpcUrl: 'https://neo-rpc.test',
    networkMagic: 894710606,
  },
};

function stubNeoRpc(handlers, calls) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ method: body.method, params: body.params });
    const handler = handlers[body.method];
    if (!handler) throw new Error(`unexpected RPC method ${body.method}`);
    const result = typeof handler === 'function' ? handler(body.params) : handler;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }),
    };
  };
}

test('buildSignAndBroadcastNeoN3Tx builds, fees, double-signs, and broadcasts a local-signer tx', async () => {
  const account = new neonWallet.Account(TEST_PK);
  const calls = [];
  let signCalls = 0;
  const originalFetch = global.fetch;
  try {
    global.fetch = stubNeoRpc(
      {
        getblockcount: 100,
        invokescript: { state: 'HALT', gasconsumed: '1000000' },
        calculatenetworkfee: { networkfee: '345000' },
        sendrawtransaction: { hash: '0xabc' },
      },
      calls
    );

    const { txHash, signedBase64, transaction } = await buildSignAndBroadcastNeoN3Tx(
      baseConfig,
      TEST_SCRIPT,
      {
        scriptHash: account.scriptHash,
        sign: (tx) => {
          signCalls += 1;
          tx.witnesses = [];
          tx.sign(account, baseConfig.neo_n3.networkMagic);
        },
      },
      { label: 'Neo N3 test transfer' }
    );

    assert.match(txHash, /^0x[0-9a-f]{64}$/);
    assert.equal(transaction.validUntilBlock, 220);
    // systemFee = gasconsumed + 0.001 GAS padding (no headroom by default).
    assert.equal(transaction.systemFee.toString(), '1100000');
    // networkFee = calculatenetworkfee + 0.001 GAS padding.
    assert.equal(transaction.networkFee.toString(), '445000');
    // Signed once for fee sizing, once for the final witness.
    assert.equal(signCalls, 2);
    assert.deepEqual(
      calls.map((entry) => entry.method),
      ['getblockcount', 'invokescript', 'calculatenetworkfee', 'sendrawtransaction']
    );
    // R2-1.2: this single getblockcount also pins the removal of the redundant pre-flight
    // health probe from fulfillNeoN3Request (Round-1 change b7642ba). buildSignAndBroadcastNeoN3Tx
    // is the actual submit path that probe used to pre-empt; asserting exactly one getblockcount
    // here means a re-added probe would surface as a second entry. fulfillNeoN3Request itself
    // (custody updater + this submit path) is covered end-to-end in relayer.test.mjs via the
    // mocked custody signer service + Neo RPC fetch stubs.
    assert.deepEqual(calls[3].params, [signedBase64]);
  } finally {
    global.fetch = originalFetch;
  }
});

test('buildSignAndBroadcastNeoN3Tx applies system-fee headroom and runs the fee-balance hook before the final sign', async () => {
  const account = new neonWallet.Account(TEST_PK);
  const calls = [];
  const feeBalanceCalls = [];
  let signCalls = 0;
  let verifyWitnessCalls = 0;
  const originalFetch = global.fetch;
  try {
    global.fetch = stubNeoRpc(
      {
        getblockcount: 100,
        invokescript: { state: 'HALT', gasconsumed: '1000000' },
        calculatenetworkfee: { networkfee: '345000' },
        sendrawtransaction: { hash: '0xabc' },
      },
      calls
    );

    const { transaction } = await buildSignAndBroadcastNeoN3Tx(
      baseConfig,
      TEST_SCRIPT,
      {
        scriptHash: account.scriptHash,
        sign: (tx) => {
          signCalls += 1;
          tx.witnesses = [];
          tx.sign(account, baseConfig.neo_n3.networkMagic);
        },
        verifyWitness: () => {
          verifyWitnessCalls += 1;
          assert.equal(signCalls, 2);
        },
      },
      {
        systemFeeHeadroom: true,
        ensureFeeBalance: (requiredFee) => {
          feeBalanceCalls.push({ requiredFee, signCallsAtCheck: signCalls });
        },
        buildTestInvokeFaultError: (exception) => exception || 'unused fault message',
      }
    );

    // systemFee = gasconsumed + 20% headroom + 0.001 GAS padding.
    assert.equal(transaction.systemFee.toString(), '1300000');
    assert.equal(transaction.networkFee.toString(), '445000');
    // The hook sees the full fee bill (system + raw network fee + padding)
    // and runs after the fee-sizing signature but before the final one.
    assert.deepEqual(feeBalanceCalls, [{ requiredFee: 1745000n, signCallsAtCheck: 1 }]);
    assert.equal(signCalls, 2);
    assert.equal(verifyWitnessCalls, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test('buildSignAndBroadcastNeoN3Tx fails closed on a FAULTing test invoke without signing or broadcasting', async () => {
  const account = new neonWallet.Account(TEST_PK);
  const calls = [];
  let signCalls = 0;
  const originalFetch = global.fetch;
  try {
    global.fetch = stubNeoRpc(
      {
        getblockcount: 100,
        invokescript: { state: 'FAULT', exception: 'boom' },
      },
      calls
    );

    await assert.rejects(
      buildSignAndBroadcastNeoN3Tx(
        baseConfig,
        TEST_SCRIPT,
        {
          scriptHash: account.scriptHash,
          sign: () => {
            signCalls += 1;
          },
        },
        { label: 'Neo N3 updater fee top-up' }
      ),
      { message: 'Neo N3 updater fee top-up test invoke faulted: boom' }
    );

    assert.equal(signCalls, 0);
    assert.ok(!calls.some((entry) => entry.method === 'sendrawtransaction'));
  } finally {
    global.fetch = originalFetch;
  }
});

test('buildSignAndBroadcastNeoN3Tx lets call sites shape the FAULT error message', async () => {
  const account = new neonWallet.Account(TEST_PK);
  const originalFetch = global.fetch;
  try {
    global.fetch = stubNeoRpc(
      {
        getblockcount: 100,
        invokescript: { state: 'FAULT', exception: 'request fee not paid' },
      },
      []
    );

    await assert.rejects(
      buildSignAndBroadcastNeoN3Tx(
        baseConfig,
        TEST_SCRIPT,
        { scriptHash: account.scriptHash, sign: () => {} },
        {
          buildTestInvokeFaultError: (exception) =>
            exception || 'Neo N3 automation queue test invoke faulted for 0xrequester',
        }
      ),
      { message: 'request fee not paid' }
    );
  } finally {
    global.fetch = originalFetch;
  }
});

// ===================================================================
// scanNeoN3OracleRequestsById — batched-scan equivalence (OR-W2-04)
// ===================================================================

function byteString(text) {
  return { type: 'ByteString', value: Buffer.from(text, 'utf8').toString('base64') };
}

function integerItem(value) {
  return { type: 'Integer', value: String(value) };
}

// 14-field kernel getRequest record: [id, appId, moduleId, operation, payload,
// requester, sponsor, callbackContract, callbackMethod, createdAtMs,
// fulfilledAtMs, status, resultText, errorText].
function kernelRequestRecord(requestId, { fulfilled = false } = {}) {
  return {
    type: 'Array',
    value: [
      integerItem(requestId),
      byteString('miniapp-os'),
      byteString('oracle.fetch'),
      byteString('privacy_oracle'),
      byteString('{"url":"https://example.test"}'),
      byteString('NScanner1111111111111111111111111'),
      byteString(''),
      byteString('0x0123456789012345678901234567890101234567'),
      byteString('onOracleResult'),
      integerItem(1700000000000),
      integerItem(fulfilled ? 1700000001000 : 0),
      integerItem(fulfilled ? 2 : 1),
      byteString(''),
      byteString(''),
    ],
  };
}

function emptyKernelRequestRecord() {
  return {
    type: 'Array',
    value: Array.from({ length: 14 }, (_, index) =>
      index === 0 || index === 9 || index === 10 ? integerItem(0) : byteString('')
    ),
  };
}

function stubGetRequestRpc(recordsById, calls) {
  return stubNeoRpc(
    {
      invokefunction: (params) => {
        const requestId = Number(params?.[2]?.[0]?.value || 0);
        const entry = recordsById[requestId];
        if (entry === 'FAULT') {
          return { state: 'FAULT', exception: `boom for ${requestId}`, stack: [] };
        }
        return { state: 'HALT', stack: [entry || emptyKernelRequestRecord()] };
      },
    },
    calls
  );
}

const scanConfig = (concurrency) => ({
  concurrency,
  neo_n3: {
    rpcUrl: 'https://neo-rpc.test',
    oracleContract: '0xaabbccddeeff00112233445566778899aabbccdd',
    networkMagic: 894710606,
  },
});

test('scanNeoN3OracleRequestsById batched scan is equivalent to the sequential path', async () => {
  // Equivalence gate for the bounded-concurrency scan: the same stubbed RPC is
  // scanned sequentially (concurrency 1) and concurrently; both must produce
  // identical, ascending-id pending-only event lists.
  const recordsById = {
    1: kernelRequestRecord(1),
    2: kernelRequestRecord(2, { fulfilled: true }),
    3: kernelRequestRecord(3),
    4: emptyKernelRequestRecord(),
    5: kernelRequestRecord(5),
  };
  const originalFetch = global.fetch;
  try {
    const sequentialCalls = [];
    global.fetch = stubGetRequestRpc(recordsById, sequentialCalls);
    const sequential = await scanNeoN3OracleRequestsById(scanConfig(1), 1, 5);

    const batchedCalls = [];
    global.fetch = stubGetRequestRpc(recordsById, batchedCalls);
    const batched = await scanNeoN3OracleRequestsById(scanConfig(4), 1, 5);

    assert.deepEqual(batched, sequential);
    assert.deepEqual(
      batched.map((event) => event.requestId),
      ['1', '3', '5']
    );
    // Both paths issue exactly one getRequest per id in the range.
    assert.equal(sequentialCalls.length, 5);
    assert.equal(batchedCalls.length, 5);
  } finally {
    global.fetch = originalFetch;
  }
});

test('scanNeoN3OracleRequestsById still aborts the scan on a FAULTed getRequest', async () => {
  const recordsById = {
    1: kernelRequestRecord(1),
    2: 'FAULT',
    3: kernelRequestRecord(3),
  };
  const originalFetch = global.fetch;
  try {
    global.fetch = stubGetRequestRpc(recordsById, []);
    await assert.rejects(scanNeoN3OracleRequestsById(scanConfig(4), 1, 3), /boom for 2/);
  } finally {
    global.fetch = originalFetch;
  }
});

// ===================================================================
// scanNeoN3OracleRequests — batched block-cursor-scan equivalence
// ===================================================================

const ORACLE_CONTRACT = '0xaabbccddeeff00112233445566778899aabbccdd';

// MiniAppRequestQueued state layout:
// [requestId, appId, moduleId, operation, requester, sponsor, payload].
function queuedNotification(requestId) {
  return {
    contract: ORACLE_CONTRACT,
    eventname: 'MiniAppRequestQueued',
    state: {
      type: 'Array',
      value: [
        integerItem(requestId),
        byteString('miniapp-os'),
        byteString('oracle.fetch'),
        byteString('privacy_oracle'),
        byteString('NScanner1111111111111111111111111'),
        byteString(''),
        byteString('{"url":"https://example.test"}'),
      ],
    },
  };
}

// Notification emitted by an unrelated contract; the scan must ignore it.
function unrelatedNotification() {
  return {
    contract: '0x1111111111111111111111111111111111111111',
    eventname: 'Transfer',
    state: { type: 'Array', value: [byteString('noise')] },
  };
}

// Build the block fixture: blockByHeight maps a height to an array of txs, each
// tx an array of notifications. appLogByTx maps a txHash to its execution
// notifications. A notification array of 'TRANSPORT' signals getapplicationlog
// should fail (transport error) for that tx.
function buildBlockFixture(blockSpec) {
  const blockByHeight = {};
  const appLogByTx = {};
  for (const [height, txs] of Object.entries(blockSpec)) {
    blockByHeight[Number(height)] = {
      index: Number(height),
      tx: txs.map((_, index) => ({ txid: `0xtx${height}_${index}` })),
    };
    txs.forEach((notifications, index) => {
      appLogByTx[`0xtx${height}_${index}`] = notifications;
    });
  }
  return { blockByHeight, appLogByTx };
}

function stubBlockScanRpc(fixture, calls) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ method: body.method, params: body.params });
    if (body.method === 'getblock') {
      const height = Number(body.params?.[0]);
      const result = fixture.blockByHeight[height] || { index: height, tx: [] };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }),
      };
    }
    if (body.method === 'getapplicationlog') {
      const txHash = body.params?.[0];
      const notifications = fixture.appLogByTx[txHash];
      if (notifications === 'TRANSPORT') {
        throw new Error(`transport boom for ${txHash}`);
      }
      const result = {
        txid: txHash,
        executions: [{ vmstate: 'HALT', notifications: notifications || [] }],
      };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }),
      };
    }
    throw new Error(`unexpected RPC method ${body.method}`);
  };
}

const blockScanConfig = (concurrency) => ({
  concurrency,
  neo_n3: {
    rpcUrl: 'https://neo-rpc.test',
    oracleContract: ORACLE_CONTRACT,
    networkMagic: 894710606,
  },
});

test('scanNeoN3OracleRequests batched scan is equivalent to the sequential path', async () => {
  // Equivalence gate for the batched block-cursor scan: the same stubbed RPC is
  // scanned sequentially (concurrency 1) and concurrently; both must produce
  // identical event lists in ascending block / tx / notification order, and
  // ignore notifications from other contracts and non-request events.
  const fixture = buildBlockFixture({
    100: [[queuedNotification(1)], [unrelatedNotification(), queuedNotification(2)]],
    101: [], // empty block
    102: [[unrelatedNotification()]], // only noise → no events
    103: [[queuedNotification(3), queuedNotification(4)]],
  });
  const originalFetch = global.fetch;
  try {
    const sequentialCalls = [];
    global.fetch = stubBlockScanRpc(fixture, sequentialCalls);
    const sequential = await scanNeoN3OracleRequests(blockScanConfig(1), 100, 103);

    const batchedCalls = [];
    global.fetch = stubBlockScanRpc(fixture, batchedCalls);
    const batched = await scanNeoN3OracleRequests(blockScanConfig(4), 100, 103);

    assert.deepEqual(batched, sequential);
    assert.deepEqual(
      batched.map((event) => `${event.blockNumber}:${event.requestId}`),
      ['100:1', '100:2', '103:3', '103:4']
    );
    // Both paths issue one getblock per height (4) plus one getapplicationlog
    // per tx (2 + 0 + 1 + 1 = 4) = 8 calls.
    assert.equal(sequentialCalls.length, 8);
    assert.equal(batchedCalls.length, 8);
  } finally {
    global.fetch = originalFetch;
  }
});

test('scanNeoN3OracleRequests aborts the scan on a transport error mid-range', async () => {
  // A getapplicationlog transport failure on any block must reject the whole
  // scan so the block cursor never advances past an unscanned height.
  const fixture = buildBlockFixture({
    100: [[queuedNotification(1)]],
    101: ['TRANSPORT'],
    102: [[queuedNotification(2)]],
  });
  const originalFetch = global.fetch;
  try {
    global.fetch = stubBlockScanRpc(fixture, []);
    await assert.rejects(scanNeoN3OracleRequests(blockScanConfig(4), 100, 102), /transport boom/);
  } finally {
    global.fetch = originalFetch;
  }
});

function rawByteString(bytes) {
  return { type: 'ByteString', value: Buffer.from(bytes).toString('base64') };
}

async function withStubbedFetch(stub, run) {
  const originalFetch = global.fetch;
  try {
    global.fetch = stub;
    return await run();
  } finally {
    global.fetch = originalFetch;
  }
}

function indexedNotificationRow(notification) {
  return {
    block_index: 100,
    notification_index: 0,
    txid: '0xindexed',
    vm_state: 'HALT',
    event_name: notification.eventname,
    state_json: { value: notification.state.value },
  };
}

const n3IndexConfig = () => ({
  network: 'testnet',
  maxBlocksPerTick: 10,
  neo_n3: {
    indexerUrl: 'https://n3index.test',
    oracleContract: ORACLE_CONTRACT,
  },
});

test('block scanning preserves non-UTF8 and script-hash-looking payload bytes', async () => {
  const nonUtf8 = queuedNotification(90);
  nonUtf8.state.value[6] = rawByteString([0xff]);
  const hashPayload = queuedNotification(91);
  const hashBytes = Array.from({ length: 20 }, (_, index) => index + 1);
  hashPayload.state.value[6] = rawByteString(hashBytes);
  const fixture = buildBlockFixture({ 100: [[nonUtf8, hashPayload]] });

  const events = await withStubbedFetch(stubBlockScanRpc(fixture, []), () =>
    scanNeoN3OracleRequests(blockScanConfig(1), 100, 100)
  );
  assert.equal(events.length, 2);
  assert.equal(events[0].payloadText, '\uFFFD');
  assert.equal(events[0].payloadHex, 'ff');
  assert.equal(events[1].payloadText, `0x${Buffer.from(hashBytes).reverse().toString('hex')}`);
  assert.equal(events[1].payloadHex, Buffer.from(hashBytes).toString('hex'));
});

test('request-id scanning preserves raw bytes and distinguishes explicit empty payload', async () => {
  const record = kernelRequestRecord(7);
  record.value[4] = rawByteString([0xff]);
  const [event] = await withStubbedFetch(stubGetRequestRpc({ 7: record }, []), () =>
    scanNeoN3OracleRequestsById(scanConfig(1), 7, 7)
  );
  assert.equal(event.payloadText, '\uFFFD');
  assert.equal(event.payloadHex, 'ff');

  record.value[4] = { type: 'ByteString', value: '' };
  const [empty] = await withStubbedFetch(stubGetRequestRpc({ 7: record }, []), () =>
    scanNeoN3OracleRequestsById(scanConfig(1), 7, 7)
  );
  assert.equal(empty.payloadText, '');
  assert.equal(empty.payloadHex, '0x');
});

test('n3index scanning preserves raw bytes instead of decoded replacement text', async () => {
  const notification = queuedNotification(92);
  notification.state.value[6] = rawByteString([0xff]);
  const rows = [indexedNotificationRow(notification)];
  const events = await withStubbedFetch(
    async () => new Response(JSON.stringify(rows), { status: 200 }),
    () => scanNeoN3OracleRequestsViaN3Index(n3IndexConfig(), 100, 100)
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].payloadText, '\uFFFD');
  assert.equal(events[0].payloadHex, 'ff');
});

test('all N3 scan entrypoints fail closed on missing or wrongly typed raw payload', async () => {
  const badNotification = queuedNotification(1);
  badNotification.state.value[6] = { type: 'String', value: '/w==' };
  const fixture = buildBlockFixture({ 100: [[badNotification]] });
  await withStubbedFetch(stubBlockScanRpc(fixture, []), () =>
    assert.rejects(scanNeoN3OracleRequests(blockScanConfig(1), 100, 100), /must be a ByteString/)
  );

  const missingNotification = queuedNotification(2);
  missingNotification.state.value.pop();
  await withStubbedFetch(
    async () =>
      new Response(JSON.stringify([indexedNotificationRow(missingNotification)]), {
        status: 200,
      }),
    () =>
      assert.rejects(
        scanNeoN3OracleRequestsViaN3Index(n3IndexConfig(), 100, 100),
        /stack item is missing/
      )
  );

  const badRecord = kernelRequestRecord(3);
  badRecord.value[4] = { type: 'String', value: '/w==' };
  await withStubbedFetch(stubGetRequestRpc({ 3: badRecord }, []), () =>
    assert.rejects(scanNeoN3OracleRequestsById(scanConfig(1), 3, 3), /must be a ByteString/)
  );
});

// ===================================================================
// confirmNeoN3FulfillExecution timeout handling (B6)
// ===================================================================

// getapplicationlog stub that always returns an execution with no vmstate yet
// (the broadcast race / dropped-tx case). A small real delay lets the confirm
// loop's deadline elapse on the first iteration without the 1s inter-poll sleep.
function stubPendingAppLogRpc() {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method !== 'getapplicationlog') {
      throw new Error(`unexpected RPC method ${body.method}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: { executions: [{}] } }),
    };
  };
}

const confirmConfig = (overrides = {}) => ({
  neo_n3: {
    rpcUrl: 'https://neo-rpc.test',
    networkMagic: 894710606,
    fulfillConfirmTimeoutMs: 1,
    ...overrides,
  },
});

test('confirmNeoN3FulfillExecution throws a transient timeout when the app log never confirms', async () => {
  // A dropped/unmined fulfillRequest must NOT be silently recorded as fulfilled:
  // the confirm must throw a "timed out" error so it re-broadcasts next tick.
  const originalFetch = global.fetch;
  try {
    global.fetch = stubPendingAppLogRpc();
    await assert.rejects(
      confirmNeoN3FulfillExecution(confirmConfig(), '42', '0xdeadbeef'),
      (error) => {
        assert.match(error.message, /confirmation timed out/);
        // classifyError must route this to the transient retry lane, not permanent.
        assert.equal(classifyError(error.message).level, 'transient');
        return true;
      }
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('confirmNeoN3FulfillExecution honors the opt-out flag and degrades to UNKNOWN', async () => {
  // Operators can restore the prior best-effort behavior via the flag.
  const originalFetch = global.fetch;
  try {
    global.fetch = stubPendingAppLogRpc();
    const outcome = await confirmNeoN3FulfillExecution(
      confirmConfig({ fulfillConfirmThrowOnTimeout: false }),
      '42',
      '0xdeadbeef'
    );
    assert.equal(outcome.vm_state, 'UNKNOWN');
  } finally {
    global.fetch = originalFetch;
  }
});

test('confirmNeoN3FulfillExecution still throws (never resolves) on a confirmed FAULT', async () => {
  // A real FAULT must always throw regardless of the timeout flag — never masked.
  const originalFetch = global.fetch;
  try {
    global.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.method, 'getapplicationlog');
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { executions: [{ vmstate: 'FAULT', exception: 'ASSERT failed' }] },
          }),
      };
    };
    await assert.rejects(
      confirmNeoN3FulfillExecution(confirmConfig(), '42', '0xdeadbeef'),
      /faulted/
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('n3index scopes historical reads to 200 heights and follows every notification page', async () => {
  const seen = [];
  const events = await withStubbedFetch(
    async (url, options) => {
      const params = new URL(url).searchParams;
      const heights = params.get('block_index')?.slice(4, -1).split(',').map(Number);
      assert.ok(heights && heights.length <= 200);
      assert.equal(options.headers.prefer, 'count=exact');
      const offset = Number(params.get('offset'));
      const limit = Number(params.get('limit'));
      seen.push([heights[0], heights.at(-1), offset]);
      if (heights[0] === 300) return Response.json([]);
      const count = 2501;
      const rows = Array.from({ length: Math.min(count - offset, limit) }, (_, i) => ({
        ...indexedNotificationRow(queuedNotification(offset + i + 1)),
        notification_index: offset + i,
        network: 'testnet',
        contract_hash: ORACLE_CONTRACT,
      }));
      return Response.json(rows, {
        headers: {
          'Content-Range': `items ${offset}-${offset + rows.length - 1}/${count}`,
        },
      });
    },
    () => scanNeoN3OracleRequestsViaN3Index(n3IndexConfig(), 100, 300)
  );
  assert.equal(events.length, 2501);
  assert.deepEqual(
    events.map((e) => e.logIndex),
    Array.from({ length: 2501 }, (_, i) => i)
  );
  assert.deepEqual(seen, [
    ...[0, 500, 1000, 1500, 2000, 2500].map((offset) => [100, 299, offset]),
    [300, 300, 0],
  ]);
});

test('n3index refuses corrupt, incomplete, duplicate or unrelated pages before advancing', async () => {
  const row = indexedNotificationRow(queuedNotification(2));
  for (const makeResponse of [
    () => new Response('broken'),
    () => Response.json({ data: [] }),
    () => Response.json([row, row]),
    () => Response.json([{ ...row, network: 'mainnet' }]),
    () => Response.json([{ ...row, contract_hash: '0xwrong' }]),
    () => Response.json([{ ...row, block_index: 101 }]),
    () => Response.json([{ ...row, notification_index: null }]),
    () => Response.json([row], { headers: { 'Content-Range': 'items 1-1/2' } }),
    () => Response.json([], { headers: { 'Content-Range': 'items */2501' } }),
  ]) {
    await withStubbedFetch(makeResponse, () =>
      assert.rejects(scanNeoN3OracleRequestsViaN3Index(n3IndexConfig(), 100, 100), /n3index/)
    );
  }
});

test('n3index honors a server page smaller than the requested limit and detects changed totals', async () => {
  const row = indexedNotificationRow(queuedNotification(1));
  for (const changed of [true, false]) {
    const run = () =>
      withStubbedFetch(
        async (url) => {
          const offset = Number(new URL(url).searchParams.get('offset'));
          assert.ok(offset <= 1);
          return Response.json([{ ...row, notification_index: 1 - offset }], {
            status: 206,
            headers: { 'Content-Range': `${offset}-${offset}/${changed && offset ? 3 : 2}` },
          });
        },
        () => scanNeoN3OracleRequestsViaN3Index(n3IndexConfig(), 100, 100)
      );
    if (changed) await assert.rejects(run(), /n3index/);
    else
      assert.deepEqual(
        (await run()).map((e) => e.logIndex),
        [0, 1]
      );
  }
});

test('block scanning skips FAULT and retries incomplete blocks or unrelated execution logs', async (t) => {
  const config = blockScanConfig(1);
  const txid = '0x' + 'b'.repeat(64);
  const block = { index: 100, tx: [{ hash: txid }] };
  const good = { vmstate: 'HALT', notifications: [queuedNotification(3)] };
  const log = {
    txid,
    executions: [{ vmstate: 'FAULT', notifications: [queuedNotification(2)] }, good],
  };
  let currentBlock = block;
  let currentLog = log;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { id, method } = JSON.parse(init.body);
    calls.push(method);
    const result = method === 'getblock' ? currentBlock : currentLog;
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  const scan = () => scanNeoN3OracleRequests(config, 100, 100);
  assert.deepEqual(
    (await scan()).map((e) => e.requestId),
    ['3']
  );
  for (const invalid of [
    null,
    {},
    { ...block, index: 101 },
    { ...block, tx: [{}] },
    { ...block, tx: [...block.tx, ...block.tx] },
  ]) {
    calls.length = 0;
    currentBlock = invalid;
    await assert.rejects(scan(), /getblock/);
    assert.deepEqual(calls, ['getblock']);
  }
  currentBlock = block;
  for (const invalid of [
    null,
    {},
    { ...log, txid: '0xother' },
    { txid, executions: [] },
    ...[
      {},
      { vmstate: 'HALT' },
      { ...good, vmstate: 'pending' },
      { ...good, exception: 'fault' },
    ].map((execution) => ({ txid, executions: [execution] })),
  ]) {
    currentLog = invalid;
    await assert.rejects(scan(), /getapplicationlog/);
  }
});

test('block scanning only promotes a provider after validating response and block identities', async (t) => {
  const cfg = blockScanConfig(1);
  cfg.neo_n3.rpcUrls = ['https://second.invalid', 'https://third.invalid'];
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(url);
    return Response.json({
      jsonrpc: '2.0',
      id: calls.length === 1 ? 2 : 1,
      result: { index: calls.length === 2 ? 99 : 100, tx: [] },
    });
  });
  assert.deepEqual(await scanNeoN3OracleRequests(cfg, 100, 100), []);
  assert.equal(calls.length, 3);
  assert.equal(cfg.neo_n3.rpcUrl, 'https://third.invalid');
});

test('n3index counts failed rows towards the page offset without returning them as requests', async (t) => {
  const row = indexedNotificationRow(queuedNotification(42));
  const offsets = [];
  const replies = [
    Response.json([{ ...row, vm_state: 'FAULT', state_json: null }], {
      headers: { 'Content-Range': '0-0/2' },
    }),
    Response.json([{ ...row, notification_index: 1 }], { headers: { 'Content-Range': '1-1/2' } }),
    Response.json([{ ...row, vm_state: '' }]),
    Response.json([{ ...row, vm_state: undefined }]),
    Response.json([row], { status: 206, headers: { 'Content-Range': '0-0/*' } }),
  ];
  t.mock.method(globalThis, 'fetch', async (url) => {
    offsets.push(new URL(url).searchParams.get('offset'));
    return replies.shift();
  });
  const scan = () => scanNeoN3OracleRequestsViaN3Index(n3IndexConfig(), 100, 100);
  assert.deepEqual(
    (await scan()).map((e) => e.requestId),
    ['42']
  );
  assert.deepEqual(offsets, ['0', '1']);
  await assert.rejects(scan(), /execution state/);
  await assert.rejects(scan(), /execution state/);
  await assert.rejects(scan(), /unproven/);
});
