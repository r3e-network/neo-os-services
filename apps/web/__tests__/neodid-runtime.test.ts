import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveMorpheusDid } from '@/lib/neodid-did';
import {
  DEFAULT_NEODID_SERVICE_DID as service,
  DEFAULT_NEODID_VAULT_DID as vault,
} from '@/lib/neodid-did-common';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/config', () => ({
  appConfig: {
    selectedNetworkKey: 'testnet',
    publicNitroApiUrls: ['https://node.test'],
    appUrl: 'https://site.test',
  },
}));
vi.mock('@/lib/onchain-data', () => ({
  NETWORKS: { neo_n3: { domains: {}, neodid: 'test-registry' } },
}));

const origin = 'https://site.test';
const read = (did: string, format?: string) => resolveMorpheusDid(did, { origin, format });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('NeoDID runtime reads', () => {
  it('returns static vault documents without probing the runtime for unused metadata', async () => {
    const fetcher = vi.fn(async () => Response.json({ compose_hash: 'probe' }));
    vi.stubGlobal('fetch', fetcher);
    const document = await read(vault, 'document');
    const byHeader = await resolveMorpheusDid(vault, { origin, accept: 'application/did+ld+json' });
    expect(byHeader).toEqual(document);
    expect(document.body.id).toBe(vault);
    expect(fetcher).toHaveBeenCalledTimes(0);
    const detailed = await read(vault);
    expect(detailed.body.didDocument).toEqual(document.body);
    expect(detailed.body.didDocumentMetadata).toMatchObject({ versionId: 'probe' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('shares only the active deployment snapshot across concurrent reads, never the documents', async () => {
    let count = 0;
    const fetcher = vi.fn(async () =>
      Response.json({ compose_hash: 'v' + ++count, web3auth: { audience_configured: true } })
    );
    vi.stubGlobal('fetch', fetcher);
    const reads = await Promise.all(
      Array.from({ length: 24 }, (_, i) => read(i % 2 ? service : vault))
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(
      'https://node.test/neodid/runtime',
      expect.objectContaining({ cache: 'no-store' })
    );
    reads.forEach((result, i) => {
      expect(result.body.didDocument).toMatchObject({ id: i % 2 ? service : vault });
      expect(result.body.didDocumentMetadata).toMatchObject({ versionId: 'v1' });
    });
    expect(reads[1].body.didDocument).not.toBe(reads[3].body.didDocument);
    const next = await read(service);
    expect(next.body.didDocumentMetadata).toMatchObject({ versionId: 'v2' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each(['headers', 'body'])(
    'limits stalled %s even when the transport ignores abort and permits the next read',
    async (stage) => {
      vi.useFakeTimers();
      const stalled = new Promise<never>(() => {});
      const fetcher = vi.fn(async (_url: string, _init: RequestInit) =>
        Response.json({ compose_hash: 'fresh' })
      );
      const response = Response.json({});
      vi.spyOn(response, 'json').mockImplementation(() => stalled);
      fetcher.mockImplementationOnce(async () => (stage === 'body' ? response : stalled));
      vi.stubGlobal('fetch', fetcher);
      const result = vi.fn();
      void read(service).then(result);
      await vi.advanceTimersByTimeAsync(8001);
      expect(result).toHaveBeenCalledWith(
        expect.objectContaining({
          body: expect.objectContaining({
            didDocumentMetadata: expect.objectContaining({ versionId: 'unversioned' }),
          }),
        })
      );
      expect(fetcher.mock.calls[0][1].signal?.aborted).toBe(true);
      expect((await read(service)).body.didDocumentMetadata).toMatchObject({ versionId: 'fresh' });
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it('retries after malformed JSON or a failed upstream response without caching the failure', async () => {
    const fetcher = vi
      .fn(async () => Response.json({ compose_hash: 'recovered' }))
      .mockResolvedValueOnce(new Response('{'))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetcher);
    for (const versionId of ['unversioned', 'unversioned', 'recovered']) {
      expect((await read(service)).body.didDocumentMetadata).toMatchObject({ versionId });
    }
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});
