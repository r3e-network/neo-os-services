import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/neodid/resolve/route';
import { resetRateLimitMap } from '@/lib/rate-limit';
import {
  DEFAULT_NEODID_SERVICE_DID as service,
  DEFAULT_NEODID_VAULT_DID as vault,
} from '@/lib/neodid-did-common';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/config', () => ({
  appConfig: {
    selectedNetworkKey: 'testnet',
    publicNitroApiUrls: ['https://runtime.test'],
    appUrl: 'https://portal.test',
  },
}));
vi.mock('@/lib/onchain-data', () => ({
  NETWORKS: { neo_n3: { domains: {}, neodid: 'test-registry' } },
}));

const fixture = 'test-resolver-runtime';
function resolve(did: string, accept = 'application/json') {
  const url = new URL('/api/neodid/resolve', 'https://portal.test');
  url.searchParams.set('did', did);
  return GET(new Request(url, { headers: { accept, authorization: 'Bearer ' + fixture } }));
}

afterEach(() => {
  resetRateLimitMap();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('the pinned NeoDID GET route uses the Services runtime transport', () => {
  it('skips static vault reads and shares only concurrent runtime lookups across response formats', async () => {
    vi.stubEnv('MORPHEUS_RUNTIME_TOKEN', fixture);
    let version = 0;
    const fetcher = vi.fn(async () => {
      await new Promise<void>((done) => setImmediate(done));
      return Response.json({ compose_hash: 'v' + ++version });
    });
    vi.stubGlobal('fetch', fetcher);

    const document = await resolve(vault, 'application/did+ld+json');
    expect(document.headers.get('content-type')).toContain('application/did+ld+json');
    expect(await document.json()).toMatchObject({ id: vault });
    expect(fetcher).not.toHaveBeenCalled();

    const responses = await Promise.all(
      Array.from({ length: 24 }, (_, i) => resolve(i % 2 ? service : vault))
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(
      'https://runtime.test/neodid/runtime',
      expect.objectContaining({ method: 'GET', cache: 'no-store' })
    );
    for (const [i, response] of responses.entries()) {
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('vary')).toBe('accept');
      expect(await response.json()).toMatchObject({
        didDocument: { id: i % 2 ? service : vault },
        didDocumentMetadata: { versionId: 'v1' },
      });
    }
    expect(await (await resolve(service)).json()).toMatchObject({
      didDocumentMetadata: { versionId: 'v2' },
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
