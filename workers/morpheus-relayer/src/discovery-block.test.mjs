import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEmptyRelayerState } from './state.js';
import { processChainByRequestCursor } from './request-processor.js';
import {
  getNeoN3LatestBlock,
  getNeoN3LatestRequestId,
  scanNeoN3OracleRequests,
  scanNeoN3OracleRequestsById,
  getNeoN3IndexedBlock,
  scanNeoN3OracleRequestsViaN3Index,
} from './neo-n3.js';

const config = () => ({
  network: 'testnet',
  neo_n3: {
    rpcUrl: 'https://primary.invalid',
    rpcUrls: ['https://fallback.invalid'],
    indexerUrl: 'https://indexer.invalid/rest/v1',
    oracleContract: '0x' + 'a'.repeat(40),
  },
});
const row = { network: 'testnet', last_indexed_block: 123 };
const evidence = (height, network = 'testnet') => ({
  'X-Read-Evidence': JSON.stringify([{ network, as_of_block: height, indexed_tip_block: height }]),
});

test('discovery requests the configured network and committed cursor together, including genesis', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (raw) => {
    const url = new URL(raw);
    assert.equal(url.pathname, '/rest/v1/indexer_state');
    assert.equal(url.searchParams.get('select'), 'network,last_indexed_block');
    assert.equal(url.searchParams.get('network'), 'eq.testnet');
    assert.equal(url.searchParams.get('limit'), '1');
    return calls++ === 0
      ? Response.json([{ ...row, last_indexed_block: 0 }], { headers: evidence(0) })
      : Response.json([{ ...row, last_indexed_block: '123' }], { headers: evidence(122) });
  });
  assert.equal(await getNeoN3IndexedBlock(config()), 0);
  assert.equal(await getNeoN3IndexedBlock(config()), 123);
  assert.equal(calls, 2);
});

test('discovery never coerces partial, invalid or unrelated indexer replies to a cursor', async (t) => {
  const replies = [
    ...[true, 0.5, -1, 2 ** 32, '1e3', '0x10', ' 2', [], null].map(
      (last_indexed_block) => () => Response.json([{ ...row, last_indexed_block }])
    ),
    () => Response.json([{ ...row, network: 'mainnet' }]),
    () => Response.json([{ last_indexed_block: 123 }]),
    () => Response.json([row, row]),
    () => Response.json([row], { headers: evidence(124) }),
    () => Response.json([row], { headers: evidence(122, 'mainnet') }),
    () => Response.json([row], { headers: evidence(-1) }),
    () => Response.json([row], { headers: { 'X-Read-Evidence': 'bad' } }),
    () => Response.json([row], { headers: { 'X-Upstream-Source': 'stale-if-error' } }),
    () => Response.json([row], { status: 206, headers: { 'Content-Range': 'items 0-0/2' } }),
  ];
  t.mock.method(globalThis, 'fetch', async () => replies.shift()());
  while (replies.length) await assert.rejects(getNeoN3IndexedBlock(config()), /n3index/);
});

test('discovery does not default an unsupported network to testnet', async (t) => {
  const read = t.mock.method(globalThis, 'fetch', async () => Response.json([row]));
  const bad = { ...config(), network: 'unknown' };
  await assert.rejects(getNeoN3IndexedBlock(bad), /network/);
  await assert.rejects(scanNeoN3OracleRequestsViaN3Index(bad, 10, 10), /network/);
  assert.equal(read.mock.calls.length, 0);
});

test('discovery releases failed indexer responses without awaiting a stalled body', async (t) => {
  let cancel = 0,
    timer;
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            timer = setTimeout(() => controller.close(), 80);
          },
          cancel() {
            clearTimeout(timer);
            cancel++;
          },
        }),
        { status: 503 }
      )
  );
  await assert.rejects(getNeoN3IndexedBlock(config()), /503/);
  await assert.rejects(scanNeoN3OracleRequestsViaN3Index(config(), 120, 123), /503/);
  assert.equal(cancel, 2);
});

test('discovery refuses stale cache provenance and unproven empty windows', async (t) => {
  const replies = [
    { 'X-Upstream-Source': 'stale-if-error' },
    { 'X-Edge-Cache': 'STALE' },
    { 'CF-Cache-Status': 'UPDATING' },
    { 'X-N3Index-Stale-Age-Seconds': '50' },
    { Warning: '110 - "Response is stale"' },
    { 'X-Edge-Filtered-Fallback': 'contract_notifications' },
    evidence(123, 'mainnet'),
    evidence(122),
  ];
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json([], { headers: replies.shift() ?? evidence(123) })
  );
  while (replies.length)
    await assert.rejects(scanNeoN3OracleRequestsViaN3Index(config(), 120, 123), /n3index/);
  assert.deepEqual(await scanNeoN3OracleRequestsViaN3Index(config(), 120, 123), []);
});

test('discovery validates RPC counts before healthy-node promotion and accepts genesis', async (t) => {
  const healthy = { id: 1, jsonrpc: '2.0', result: 1 };
  const replies = [
    ...['10', null, false, {}, -1, 0, 1.5, 2 ** 32].map((result) => ({ ...healthy, result })),
    { ...healthy, id: '1' },
    { ...healthy, jsonrpc: '1.0' },
    { ...healthy, success: false },
    { ...healthy, error: false },
  ];
  const read = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(JSON.parse(options.body).method, 'getblockcount');
    return url === 'https://primary.invalid'
      ? Response.json(replies.shift())
      : Response.json(healthy);
  });
  while (replies.length) {
    const c = config();
    assert.equal(await getNeoN3LatestBlock(c), 0);
    assert.equal(c.neo_n3.rpcUrl, 'https://fallback.invalid');
    const before = read.mock.calls.length;
    assert.equal(await getNeoN3LatestBlock(c), 0);
    assert.equal(read.mock.calls.length, before + 1);
  }
});

test('discovery surfaces a failed RPC source when no proven count remains', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ jsonrpc: '2.0', id: 1, result: 100 }, { status: 206 })
  );
  const c = config();
  await assert.rejects(getNeoN3LatestBlock(c), /getblockcount/);
  assert.equal(c.neo_n3.rpcUrl, 'https://primary.invalid');
});

test('discovery rejects partial notification pages without a range', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json([], { status: 206 }));
  await assert.rejects(scanNeoN3OracleRequestsViaN3Index(config(), 120, 123), /partial page range/);
});

const rpcReply = (result, id = 1) => Response.json({ jsonrpc: '2.0', id, result });
const halt = (item) => ({ state: 'HALT', stack: [item] });
const integer = (value) => ({ type: 'Integer', value });
const bytes = (text) => ({ type: 'ByteString', value: Buffer.from(text).toString('base64') });
function requestRecord(id) {
  // Current 15-field KernelRequest, including Status, Success and FeePaid.
  return {
    type: 'Struct',
    value: [
      integer(String(id)),
      bytes('app'),
      bytes('mod'),
      bytes('query'),
      bytes('data'),
      bytes('owner'),
      bytes(''),
      bytes(''),
      integer('0'),
      integer('4040'),
      integer('0'),
      { type: 'Boolean', value: false },
      bytes(''),
      bytes(''),
      integer('0'),
    ],
  };
}

test('discovery requires a safe integer request cursor and retries malformed counts', async (t) => {
  const bad = [
    ...[null, '9007199254740993', Number.MAX_SAFE_INTEGER + 1, '1.5', -1, '0x10', '', '1e2'].map(
      (value) => () => rpcReply(halt(integer(value)))
    ),
    () => rpcReply(halt(bytes('10'))),
    () => rpcReply({ state: 'FAULT', stack: [integer('5')] }),
    () => rpcReply({ stack: [integer('5')] }),
    () => rpcReply(halt(integer(5)), 2),
    () =>
      Response.json(
        { id: 1, jsonrpc: '2.0', result: halt(integer(5)) },
        { headers: { 'X-Edge-Cache': 'STALE' } }
      ),
  ];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(JSON.parse(options.body).params[1], 'getTotalRequests');
    return url === 'https://primary.invalid' ? bad.shift()() : rpcReply(halt(integer('0')));
  });
  while (bad.length) {
    const cfg = config();
    assert.equal(await getNeoN3LatestRequestId(cfg), 0);
    assert.equal(cfg.neo_n3.rpcUrl, 'https://fallback.invalid');
  }
});

test('discovery verifies request identity and status before accepting a provider or a gap', async (t) => {
  const c = config();
  const wrong = requestRecord(24);
  const read = t.mock.method(globalThis, 'fetch', async (url) =>
    rpcReply(halt(url === 'https://primary.invalid' ? wrong : requestRecord(23)))
  );
  const [event] = await scanNeoN3OracleRequestsById(c, 23, 23);
  assert.equal(event.requestId, '23');
  assert.equal(event.payloadText, 'data');
  assert.equal(c.neo_n3.rpcUrl, 'https://fallback.invalid');
  assert.equal(read.mock.calls.length, 2);
  const scan = () => scanNeoN3OracleRequestsById(c, 23, 23);
  const record = requestRecord(23);
  read.mock.mockImplementation(async () => rpcReply(halt(record)));
  record.value[8] = integer('2');
  assert.deepEqual(await scan(), []);
  record.value[8] = integer('9');
  await assert.rejects(scan(), /status/);
  record.value[8] = integer('0');
  record.value[0] = integer('0');
  await assert.rejects(scan(), /identity/);
  record.value[3] = bytes('');
  record.value[4] = bytes('');
  record.value[1] = record.value[2] = bytes('');
  record.value[9] = integer('0');
  assert.deepEqual(await scan(), []);
  record.value[0] = integer('23');
  await assert.rejects(scan(), /operation/);
  record.value.length = 6;
  await assert.rejects(scan(), /record/);
});

test('discovery stops each nested block scan and cancels siblings after terminal read failure', async (t) => {
  const c = config();
  c.concurrency = 2;
  let release;
  const started = new Promise((resolve) => {
    release = resolve;
  });
  const logs = [];
  const blocks = [];
  const read = t.mock.method(globalThis, 'fetch', async (url, init) => {
    const {
      method,
      params: [value],
    } = JSON.parse(init.body);
    if (method === 'getblock') {
      blocks.push(value);
      if (value === 101) {
        await started;
        throw new Error('missing block 101');
      }
      return rpcReply({
        index: value,
        tx: Array.from({ length: 12 }, (_, i) => ({ txid: 'tx' + i })),
      });
    }
    assert.equal(method, 'getapplicationlog');
    logs.push({ value, url, signal: init.signal });
    if (logs.length === 4) release();
    return new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted sibling')), {
        once: true,
      });
    });
  });
  await assert.rejects(scanNeoN3OracleRequests(c, 100, 109), /missing block 101/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(blocks, [100, 101, 101]);
  assert.equal(logs.length, 4);
  assert.ok(logs.every((log) => log.signal.aborted && log.url === 'https://primary.invalid'));
  read.mock.mockImplementation(async (_, init) => {
    assert.equal(init.signal.aborted, false);
    return rpcReply({ index: JSON.parse(init.body).params[0], tx: [] });
  });
  assert.deepEqual(await scanNeoN3OracleRequests(c, 100, 101), []);
});

test('discovery aborts pending request rows without waiting for their bodies or retrying peers', async (t) => {
  let signal;
  const reads = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const id = JSON.parse(init.body).params[2][0].value;
    reads.push([url, id]);
    if (id === '2') return rpcReply({ state: 'FAULT', exception: 'read fault' });
    signal = init.signal;
    return new Response(
      new ReadableStream({
        start(controller) {
          signal.addEventListener('abort', () => controller.error(new Error('canceled body')), {
            once: true,
          });
        },
      })
    );
  });
  const cfg = config();
  cfg.concurrency = 2;
  await assert.rejects(scanNeoN3OracleRequestsById(cfg, 1, 5), /read fault/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(signal.aborted, true);
  assert.deepEqual(reads, [
    ['https://primary.invalid', '1'],
    ['https://primary.invalid', '2'],
    ['https://fallback.invalid', '2'],
  ]);
});

test('discovery retries a mismatched settled request without advancing past the missing id', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'discovery-read-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = createEmptyRelayerState();
  state.neo_n3.last_request_id = 22;
  const local = {
    ...config(),
    stateFile: join(dir, 'state.json'),
    concurrency: 2,
    maxBlocksPerTick: 10,
    startRequestIds: {},
    durableQueue: { enabled: false },
    backpressure: { maxFreshEventsPerTick: 32, maxRetryEventsPerTick: 16, deferDelayMs: 250 },
  };
  local.neo_n3.rpcUrls = [];
  const ids = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const params = JSON.parse(init.body).params;
    if (params[1] === 'getTotalRequests') return rpcReply(halt(integer('23')));
    assert.equal(params[1], 'getRequest');
    ids.push(params[2][0].value);
    const settled = requestRecord(ids.length === 1 ? 24 : 23);
    settled.value[8] = integer('1');
    settled.value[10] = integer('5000');
    return rpcReply(halt(settled));
  });
  const tick = () =>
    processChainByRequestCursor(
      local,
      state,
      { info() {}, debug() {}, warn() {}, error() {} },
      'neo_n3',
      {
        hasConfig: () => true,
        getLatestRequestId: getNeoN3LatestRequestId,
        scan: scanNeoN3OracleRequestsById,
      }
    );
  assert.equal((await tick()).scanned_requests, null);
  assert.equal(state.neo_n3.last_request_id, 22);
  assert.deepEqual((await tick()).scanned_requests, { from: 23, to: 23, latest_request_id: 23 });
  assert.equal(state.neo_n3.last_request_id, 23);
  assert.deepEqual(ids, ['23', '23']);
});

test('discovery keeps the legacy 12-slot request layout and rejects malformed timestamps', async (t) => {
  const legacy = {
    type: 'Array',
    value: [
      integer('7'),
      bytes('query'),
      bytes('legacy data'),
      bytes('receiver'),
      bytes('onResult'),
      bytes('owner'),
      bytes(''),
      integer('100'),
      integer('0'),
      integer('0'),
      bytes(''),
      bytes(''),
    ],
  };
  t.mock.method(globalThis, 'fetch', async () => rpcReply({ ...halt(legacy), exception: '' }));
  const scan = () => scanNeoN3OracleRequestsById(config(), 7, 7);
  const [event] = await scan();
  assert.equal(event.callbackMethod, 'onResult');
  assert.equal(event.requestId, '7');
  assert.equal(event.payloadText, 'legacy data');
  legacy.value.push(integer('0'));
  assert.deepEqual(await scan(), [event]);
  legacy.value[8] = integer('err');
  await assert.rejects(scan(), /integer/);
});
