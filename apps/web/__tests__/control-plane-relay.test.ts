import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The web control plane must not sign or hold Neo N3 key material: both on-chain
 * lanes (fulfillment, automation queueing) relay through the Nitro worker's
 * custody-signed /txproxy/invoke endpoint as the updater account. These tests
 * pin the wire contract — correct endpoint/headers, JSON contract params, the
 * `web-*` request-id namespace, and above all that no wif/private_key is ever
 * attached to the relay request.
 */

const resolveSupabaseNetwork = vi.fn(() => 'testnet');
const getServerSupabaseClient = vi.fn<() => unknown>(() => null);

vi.mock('@/lib/server-supabase', () => ({
  getServerSupabaseClient,
  resolveSupabaseNetwork,
  isAuthorizedAdminRequest: vi.fn(() => false),
}));

const ORACLE_HASH = '0xf54d8584ef82315c1800373272ab08ae0db2d5ef';

function relayResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// The route/lib modules imported below reach lib/config, which resolves the
// Morpheus network at module-evaluation time. Pin it here instead of relying on
// the ambient shell so this file is hermetic: identical behaviour with no env
// at all (CI) and with MORPHEUS_NETWORK or NEXT_PUBLIC_MORPHEUS_NETWORK
// exported to either value. Assigned directly rather than via vi.stubEnv
// because this file's vi.unstubAllEnvs() would otherwise drop it before the
// dynamic imports run.
const originalNetworkEnv = {
  MORPHEUS_NETWORK: process.env.MORPHEUS_NETWORK,
  NEXT_PUBLIC_MORPHEUS_NETWORK: process.env.NEXT_PUBLIC_MORPHEUS_NETWORK,
};

describe('control-plane custody relay wrappers', () => {
  let fetchCalls: { url: string; init: RequestInit }[];

  beforeAll(() => {
    process.env.MORPHEUS_NETWORK = 'testnet';
    process.env.NEXT_PUBLIC_MORPHEUS_NETWORK = 'testnet';
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(originalNetworkEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  beforeEach(() => {
    vi.resetModules();
    fetchCalls = [];
    vi.stubEnv('MORPHEUS_RUNTIME_TOKEN', 'runtime-token');
    vi.stubEnv('MORPHEUS_RUNTIME_URL', 'https://runtime.test');
    vi.stubEnv('CONTRACT_MORPHEUS_ORACLE_HASH', ORACLE_HASH);
    vi.stubEnv('NEO_RPC_URL', 'https://rpc.test');
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      fetchCalls.push({ url, init });
      return relayResponse({
        request_id: JSON.parse(String(init.body)).request_id,
        tx_hash: '0x' + 'ab'.repeat(32),
        vm_state: 'HALT',
        exception: null,
      });
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('rejects a Neo N3 magic override that differs from the reviewed registry', async () => {
    vi.stubEnv('NEO_NETWORK_MAGIC', '42');
    const { resolveNeoN3Runtime } = await import('../lib/neo-control-plane');
    expect(() => resolveNeoN3Runtime('testnet')).toThrow(
      /configured Neo N3 network magic conflicts with reviewed testnet identity/
    );
  });

  it('fulfillNeoN3RequestViaBackend relays fulfillRequest without signer material', async () => {
    const { fulfillNeoN3RequestViaBackend } = await import('../lib/neo-control-plane');
    const result = await fulfillNeoN3RequestViaBackend({
      network: 'testnet',
      requestId: '42',
      success: true,
      result: 'ok',
      error: '',
      verificationSignature: '0x'.concat('cd'.repeat(64)),
    });

    expect(result).toEqual({
      tx_hash: '0x' + 'ab'.repeat(32),
      vm_state: 'HALT',
      exception: null,
      target_chain: 'neo_n3',
    });

    expect(fetchCalls).toHaveLength(1);
    const { url, init } = fetchCalls[0];
    expect(url).toBe('https://runtime.test/txproxy/invoke');
    const headers = new Headers(init.headers as HeadersInit);
    expect(headers.get('authorization')).toBe('Bearer runtime-token');
    expect(headers.get('x-nitro-token')).toBe('runtime-token');

    const body = JSON.parse(String(init.body));
    expect(body.target_chain).toBe('neo_n3');
    expect(body.network).toBe('testnet');
    expect(body.contract_hash).toBe(ORACLE_HASH);
    expect(body.method).toBe('fulfillRequest');
    expect(body.request_id).toBe('web-fulfill-42');
    expect(body.wait).toBe(true);
    expect(body.params).toEqual([
      { type: 'integer', value: '42' },
      { type: 'boolean', value: true },
      { type: 'bytearray', value: Buffer.from('ok', 'utf8').toString('hex') },
      { type: 'string', value: '' },
      { type: 'bytearray', value: 'cd'.repeat(64) },
    ]);
    expect(JSON.stringify(body)).not.toMatch(/"(wif|private_key|privateKey)"/);
  });

  it('queueNeoN3AutomationViaBackend relays queueAutomationRequest without signer material', async () => {
    const { queueNeoN3AutomationViaBackend } = await import('../lib/neo-control-plane');
    const payloadText = JSON.stringify({ raw_payload: 'ping' });
    const result = await queueNeoN3AutomationViaBackend({
      network: 'testnet',
      requester: '0x' + '11'.repeat(20),
      requestType: 'automation_cron',
      payloadText,
      callbackContract: '0x' + '22'.repeat(20),
      callbackMethod: 'onCallback',
      requestId: 'job-7-run-3',
    });

    expect(result).toEqual({
      tx_hash: '0x' + 'ab'.repeat(32),
      request_id: 'job-7-run-3',
      target_chain: 'neo_n3',
      queue_method: 'queueAutomationRequest',
    });

    // A job without a registration id never reads the kernel ABI.
    expect(fetchCalls).toHaveLength(1);
    const body = JSON.parse(String(fetchCalls[0].init.body));
    expect(body.method).toBe('queueAutomationRequest');
    expect(body.request_id).toBe('web-queue-job-7-run-3');
    expect(body.wait).toBe(false);
    expect(body.params).toEqual([
      { type: 'hash160', value: '0x' + '11'.repeat(20) },
      { type: 'string', value: 'automation_cron' },
      { type: 'bytearray', value: Buffer.from(payloadText, 'utf8').toString('hex') },
      { type: 'hash160', value: '0x' + '22'.repeat(20) },
      { type: 'string', value: 'onCallback' },
    ]);
    expect(JSON.stringify(body)).not.toMatch(/"(wif|private_key|privateKey)"/);
  });

  function stubKernelAbi(methods: { name: string; parameters: unknown[] }[] | null) {
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      fetchCalls.push({ url, init });
      if (url === 'https://rpc.test') {
        const rpc = JSON.parse(String(init.body));
        expect(rpc.method).toBe('getcontractstate');
        expect(rpc.params).toEqual([ORACLE_HASH]);
        return relayResponse({
          jsonrpc: '2.0',
          id: 1,
          result: methods
            ? { hash: ORACLE_HASH, manifest: { abi: { methods } } }
            : { hash: ORACLE_HASH },
        });
      }
      return relayResponse({
        request_id: JSON.parse(String(init.body)).request_id,
        tx_hash: '0x' + 'ab'.repeat(32),
        vm_state: 'HALT',
        exception: null,
      });
    });
  }

  const LEGACY_QUEUE = { name: 'queueAutomationRequest', parameters: [{}, {}, {}, {}, {}] };
  const EXECUTION_QUEUE = { name: 'queueAutomationExecution', parameters: [{}, {}, {}, {}] };

  it('queues a registered job through the R-01 execution lane on an upgraded kernel', async () => {
    stubKernelAbi([LEGACY_QUEUE, EXECUTION_QUEUE]);
    const { queueNeoN3AutomationViaBackend } = await import('../lib/neo-control-plane');
    const payloadText = JSON.stringify({ raw_payload: 'ping' });
    const result = await queueNeoN3AutomationViaBackend({
      network: 'testnet',
      requester: '0x' + '11'.repeat(20),
      requestType: 'privacy_oracle',
      payloadText,
      callbackContract: '0x' + '22'.repeat(20),
      callbackMethod: 'onCallback',
      requestId: 'job-7-run-3',
      registrationRequestId: '57',
    });

    expect(result.queue_method).toBe('queueAutomationExecution');
    expect(fetchCalls.map((call) => call.url)).toEqual([
      'https://rpc.test',
      'https://runtime.test/txproxy/invoke',
    ]);
    const body = JSON.parse(String(fetchCalls[1].init.body));
    expect(body.method).toBe('queueAutomationExecution');
    expect(body.request_id).toBe('web-queue-job-7-run-3');
    expect(body.params).toEqual([
      { type: 'integer', value: '57' },
      { type: 'hash160', value: '0x' + '11'.repeat(20) },
      { type: 'string', value: 'privacy_oracle' },
      { type: 'bytearray', value: Buffer.from(payloadText, 'utf8').toString('hex') },
    ]);
    expect(JSON.stringify(body)).not.toMatch(/"(wif|private_key|privateKey)"/);
  });

  it('keeps a registered job on the legacy lane while the kernel lacks the execution lane', async () => {
    stubKernelAbi([LEGACY_QUEUE]);
    const { queueNeoN3AutomationViaBackend } = await import('../lib/neo-control-plane');
    const result = await queueNeoN3AutomationViaBackend({
      network: 'testnet',
      requester: '0x' + '11'.repeat(20),
      requestType: 'privacy_oracle',
      payloadText: '{}',
      callbackContract: '0x' + '22'.repeat(20),
      callbackMethod: 'onCallback',
      requestId: '1',
      registrationRequestId: '57',
    });
    expect(result.queue_method).toBe('queueAutomationRequest');
    const body = JSON.parse(String(fetchCalls[1].init.body));
    expect(body.method).toBe('queueAutomationRequest');
    expect(body.params).toHaveLength(5);
  });

  it('refuses to queue when the kernel ABI cannot be read', async () => {
    stubKernelAbi(null);
    const { queueNeoN3AutomationViaBackend } = await import('../lib/neo-control-plane');
    await expect(
      queueNeoN3AutomationViaBackend({
        network: 'testnet',
        requester: '0x' + '11'.repeat(20),
        requestType: 'privacy_oracle',
        payloadText: '{}',
        callbackContract: '0x' + '22'.repeat(20),
        callbackMethod: 'onCallback',
        requestId: '1',
        registrationRequestId: '57',
      })
    ).rejects.toThrow(/no ABI/);
    expect(fetchCalls.map((call) => call.url)).toEqual(['https://rpc.test']);
  });

  it('surfaces the worker refusal so duplicate queueing maps to already-queued', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        relayResponse({ error: 'request_id already used', request_id: 'web-queue-1' }, 409)
      )
    );
    const { queueNeoN3AutomationViaBackend } = await import('../lib/neo-control-plane');
    await expect(
      queueNeoN3AutomationViaBackend({
        network: 'testnet',
        requester: '0x' + '11'.repeat(20),
        requestType: 'automation_cron',
        payloadText: '{}',
        callbackContract: '0x' + '22'.repeat(20),
        callbackMethod: 'onCallback',
        requestId: '1',
      })
    ).rejects.toThrow(/request_id already used/);
  });

  const callback = {
    network: 'testnet' as const,
    requestId: '7',
    success: true,
    result: '',
    error: '',
    verificationSignature: 'ab',
  };
  const hash = '0x' + 'ab'.repeat(32);

  it.each([
    ['empty hash', { tx_hash: '' }],
    ['short hash', { tx_hash: '0x1234' }],
    ['non-hex hash', { tx_hash: '0x' + 'zz'.repeat(32) }],
    ['zero hash', { tx_hash: '0'.repeat(64) }],
    ['non-string hash', { tx_hash: [hash] }],
    ['different relay operation', { request_id: 'web-queue-7' }],
    ['different network', { network: 'mainnet' }],
    ['different network magic', { network_magic: 860833102 }],
    ['different chain', { target_chain: 'neo_x' }],
    ['worker error', { error: 'request_id already used' }],
    ['negative acknowledgement', { ok: false }],
    ['explicit failure', { success: false }],
    ['execution fault', { vm_state: 'FAULT' }],
    ['ambiguous VM state', { vm_state: 'HALT, FAULT' }],
    ['execution exception', { exception: 'failed' }],
    [
      'conflicting log states',
      { app_log: { executions: [{ vmstate: 'HALT', VMState: 'FAULT' }] } },
    ],
    [
      'different application log',
      { app_log: { txid: 'cd'.repeat(32), executions: [{ vmstate: 'HALT' }] } },
    ],
    ['missing execution', { app_log: { executions: [] } }],
    ['later fault', { app_log: { executions: [{ vmstate: 'HALT' }, { VMState: 'FAULT' }] } }],
    ['log exception', { app_log: { executions: [{ VMState: 'HALT', Exception: 'failed' }] } }],
  ] as const)('rejects HTTP 200 with %s without trying another runtime', async (_, fields) => {
    vi.stubEnv('NEXT_PUBLIC_MORPHEUS_RUNTIME_URL', 'https://runtime-backup.test');
    const mock = vi.fn(async () => relayResponse({ tx_hash: hash, vm_state: 'HALT', ...fields }));
    vi.stubGlobal('fetch', mock);
    const { fulfillNeoN3RequestViaBackend } = await import('../lib/neo-control-plane');
    await expect(fulfillNeoN3RequestViaBackend(callback)).rejects.toThrow(/^worker relay/);
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it('keeps hash-only legacy receipts and does not mistake a negative callback payload for a relay error', async () => {
    const bareHash = hash.slice(2).toUpperCase();
    vi.stubGlobal('fetch', async () => relayResponse({ tx_hash: bareHash }));
    const { fulfillNeoN3RequestViaBackend } = await import('../lib/neo-control-plane');
    await expect(fulfillNeoN3RequestViaBackend({ ...callback, success: false })).resolves.toEqual({
      tx_hash: bareHash,
      vm_state: null,
      exception: null,
      target_chain: 'neo_n3',
    });
  });

  it('accepts matching worker metadata and successful application logs', async () => {
    const { fulfillNeoN3RequestViaBackend, resolveNeoN3Runtime } =
      await import('../lib/neo-control-plane');
    vi.stubGlobal('fetch', async () =>
      relayResponse({
        request_id: 'web-fulfill-7',
        target_chain: 'neo_n3',
        network: 'testnet',
        network_magic: String(resolveNeoN3Runtime('testnet').networkMagic),
        tx_hash: hash,
        vm_state: 'HALT',
        app_log: {
          txid: hash.slice(2).toUpperCase(),
          executions: [{ VMState: 'HALT', Exception: null }],
        },
      })
    );
    await expect(fulfillNeoN3RequestViaBackend(callback)).resolves.toMatchObject({
      tx_hash: hash,
      vm_state: 'HALT',
    });
  });

  it.each([200, 409])(
    'does not attribute an unrelated HTTP %i receipt to the job',
    async (status) => {
      const response = status === 409 ? { error: 'request_id already used' } : { tx_hash: hash };
      vi.stubGlobal('fetch', async () =>
        relayResponse({ ...response, request_id: 'web-queue-8' }, status)
      );
      const { queueNeoN3AutomationViaBackend } = await import('../lib/neo-control-plane');
      await expect(
        queueNeoN3AutomationViaBackend({
          network: 'testnet',
          requestId: '7',
          requester: '0x' + '11'.repeat(20),
          requestType: 'automation_cron',
          payloadText: '{}',
          callbackContract: '0x' + '22'.repeat(20),
          callbackMethod: 'onCallback',
        })
      ).rejects.toThrow(/worker relay returned a different request_id/);
    }
  );

  it('fails over to the next runtime URL on a retryable status', async () => {
    vi.stubEnv('NEXT_PUBLIC_MORPHEUS_RUNTIME_URL', 'https://runtime-backup.test');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        fetchCalls.push({ url, init: {} });
        if (String(url).startsWith('https://runtime.test')) {
          return new Response('upstream unavailable', { status: 503 });
        }
        return relayResponse({ tx_hash: '0x' + 'ab'.repeat(32), vm_state: 'HALT' });
      })
    );
    const { fulfillNeoN3RequestViaBackend } = await import('../lib/neo-control-plane');
    const result = await fulfillNeoN3RequestViaBackend({
      network: 'testnet',
      requestId: '7',
      success: true,
      result: '',
      error: '',
      verificationSignature: 'ab',
    });
    expect(result.tx_hash).toBe('0x' + 'ab'.repeat(32));
    expect(fetchCalls.map((call) => call.url)).toEqual([
      'https://runtime.test/txproxy/invoke',
      'https://runtime-backup.test/txproxy/invoke',
    ]);
  });

  // The original unauthenticated Node health contract predates readiness.
  const nodeHealth = {
    status: 'ok',
    runtime: 'nitro-worker',
    features: ['relay/transaction', 'txproxy/invoke'],
  };

  function productionRuntime(health: () => Response, submit?: () => Response) {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_MORPHEUS_RUNTIME_URL', 'https://runtime-backup.test');
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      fetchCalls.push({ url, init });
      if (init.method === 'GET') return health();
      if (!submit) throw new Error('unexpected invocation');
      return submit();
    });
  }

  it.each([
    ['Rust', () => relayResponse({ ...nodeHealth, runtime: 'morpheus-enclave-server' })],
    ['no txproxy', () => relayResponse({ ...nodeHealth, features: ['relay/transaction'] })],
    ['bad features', () => relayResponse({ ...nodeHealth, features: 'txproxy/invoke' })],
    ['malformed', () => new Response('invalid JSON')],
    ['unavailable', () => relayResponse(nodeHealth, 503)],
    ['redirect', () => Response.redirect('https://unrelated.test/health')],
    [
      'timeout',
      () => {
        throw new Error('runtime.test timeout');
      },
    ],
  ] as const)(
    'production refuses %s without sending operator intent or credentials',
    async (_, health) => {
      productionRuntime(health);
      const { fulfillNeoN3RequestViaBackend, LegacyTxProxyUnavailable } =
        await import('../lib/neo-control-plane');
      await expect(fulfillNeoN3RequestViaBackend(callback)).rejects.toBeInstanceOf(
        LegacyTxProxyUnavailable
      );
      expect(fetchCalls).toHaveLength(1);
      const [{ url, init }] = fetchCalls;
      expect(url).toBe('https://runtime.test/health');
      expect(init).toMatchObject({
        method: 'GET',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
      });
      expect(init.headers).toBeUndefined();
      expect(init.body).toBeUndefined();
    }
  );

  it.each([
    'https://runtime.test/mainnet',
    'https://runtime.test/?node=bad',
    'https://user:pass@runtime.test',
  ])('refuses a contradictory or credential-bearing base before discovery (%s)', async (base) => {
    vi.stubEnv('MORPHEUS_RUNTIME_URL', base);
    productionRuntime(() => relayResponse(nodeHealth));
    const { fulfillNeoN3RequestViaBackend, LegacyTxProxyUnavailable } =
      await import('../lib/neo-control-plane');
    await expect(fulfillNeoN3RequestViaBackend(callback)).rejects.toBeInstanceOf(
      LegacyTxProxyUnavailable
    );
    expect(fetchCalls).toHaveLength(0);
  });

  it('keeps both manual operations on the configured historical worker without caching discovery', async () => {
    vi.stubEnv('MORPHEUS_RUNTIME_URL', 'https://runtime.test/testnet/');
    const tx_hash = '0x' + '12'.repeat(32);
    productionRuntime(
      () =>
        relayResponse(
          fetchCalls.length === 1
            ? nodeHealth
            : {
                ...nodeHealth,
                ready: false,
                readiness: { checks: { feed_fresh: false } },
              }
        ),
      () => relayResponse({ tx_hash })
    );
    const { fulfillNeoN3RequestViaBackend, queueNeoN3AutomationViaBackend } =
      await import('../lib/neo-control-plane');
    expect((await fulfillNeoN3RequestViaBackend(callback)).tx_hash).toBe(tx_hash);
    expect(
      (
        await queueNeoN3AutomationViaBackend({
          network: 'testnet',
          requester: '0x' + '11'.repeat(20),
          requestType: 'automation_cron',
          payloadText: '{}',
          callbackContract: '0x' + '22'.repeat(20),
          callbackMethod: 'onCallback',
          requestId: 'manual',
        })
      ).tx_hash
    ).toBe(tx_hash);
    expect(fetchCalls.map(({ url }) => url)).toEqual([
      'https://runtime.test/testnet/health',
      'https://runtime.test/testnet/txproxy/invoke',
      'https://runtime.test/testnet/health',
      'https://runtime.test/testnet/txproxy/invoke',
    ]);
    for (const index of [1, 3]) {
      const { init } = fetchCalls[index];
      expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' });
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer runtime-token');
      expect(JSON.parse(String(init.body)).method).toBe(
        index === 1 ? 'fulfillRequest' : 'queueAutomationRequest'
      );
    }
  });

  it('never fails over a custody relay in production', async () => {
    productionRuntime(
      () => relayResponse(nodeHealth),
      () => new Response('upstream unavailable', { status: 503 })
    );
    const { fulfillNeoN3RequestViaBackend } = await import('../lib/neo-control-plane');
    await expect(fulfillNeoN3RequestViaBackend(callback)).rejects.toThrow(/worker relay failed/i);
    expect(fetchCalls.map(({ url }) => url)).toEqual([
      'https://runtime.test/health',
      'https://runtime.test/txproxy/invoke',
    ]);
  });

  it('operator routes distinguish missing txproxy from a queued or broadcast transaction', async () => {
    productionRuntime(() => relayResponse({ status: 'ok', runtime: 'morpheus-enclave-server' }));
    vi.stubEnv('MORPHEUS_WORKFLOW_API_KEY', 'workflow-test');
    const callbackRoute =
      await import('../app/api/internal/control-plane/callback-broadcast/route');
    const automationRoute =
      await import('../app/api/internal/control-plane/automation-execute/route');
    const from = vi.fn().mockReturnThis();
    getServerSupabaseClient.mockReturnValueOnce({
      from,
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: async () => ({
        data: { status: 'active', chain: 'neo_n3', execution_request_type: 'automation_cron' },
      }),
    });
    const request = (key: string) =>
      new Request('http://local/', {
        method: 'POST',
        headers: { 'x-morpheus-workflow-key': key },
        body: JSON.stringify({
          target_chain: 'neo_n3',
          request_id: '8',
          network: 'testnet',
          verification_signature: 'ab',
          automation_id: 'manual',
        }),
      });
    for (const route of [callbackRoute, automationRoute]) {
      expect((await route.POST(request('runtime-token'))).status).toBe(401);
      const response = await route.POST(request('workflow-test'));
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: 'manual relay requires a compatible Nitro worker',
      });
    }
    expect(from.mock.calls).toEqual([['morpheus_automation_jobs']]);
    expect(fetchCalls.map(({ url }) => url)).toEqual([
      'https://runtime.test/health',
      'https://runtime.test/health',
    ]);
  });
});
