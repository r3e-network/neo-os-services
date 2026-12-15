import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolverUrl, startResolution } from '@/app/launchpad/neodid-resolver/resolver';
import {
  DEFAULT_NEODID_SERVICE_DID as service,
  DEFAULT_NEODID_VAULT_DID as vault,
} from '@/lib/neodid-did-common';

const document = { id: vault, service: [] };
const envelope = { didDocument: document, didDocumentMetadata: { versionId: '1' } };
const tick = () => vi.advanceTimersByTimeAsync(0);

describe('NeoDID resolver read lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('keeps deployment network and page parameters out of the lookup', () => {
    expect(resolverUrl('  ' + service + '  ', 'resolution')).toBe(
      '/api/neodid/resolve?did=' + encodeURIComponent(service)
    );
    expect(resolverUrl(vault, 'document')).toBe(
      '/api/neodid/resolve?did=' + encodeURIComponent(vault) + '&format=document'
    );
  });

  it('coalesces an immediate effect replay without suppressing the next explicit refresh', async () => {
    const fetcher = vi.fn(async () => Response.json(envelope));
    vi.stubGlobal('fetch', fetcher);
    const update = vi.fn();
    startResolution(vault, 'resolution', update)();
    const stop = startResolution(vault, 'resolution', update);
    await tick();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({ ok: true, body: envelope });
    stop();
    startResolution(vault, 'resolution', update);
    await tick();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts the superseded request and ignores late completion even during body decoding', async () => {
    let release!: (value: unknown) => void;
    const old = Response.json({});
    vi.spyOn(old, 'json').mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      })
    );
    const fetcher = vi
      .fn(async (_url: string, _init: RequestInit) => Response.json(document))
      .mockResolvedValueOnce(old);
    vi.stubGlobal('fetch', fetcher);
    const update = vi.fn();
    const retire = startResolution(service, 'resolution', update);
    await tick();
    retire();
    startResolution(vault, 'document', update);
    await tick();
    expect(fetcher.mock.calls[0][1].signal?.aborted).toBe(true);
    release({ didDocument: { id: service } });
    await tick();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({ ok: true, body: document });
  });

  it('limits the entire wait, ignores a late success after timeout and supports a retry', async () => {
    let release!: (response: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi
        .fn(async () => Response.json(document))
        .mockReturnValueOnce(
          new Promise<Response>((resolve) => {
            release = resolve;
          })
        )
    );
    const update = vi.fn();
    startResolution(vault, 'document', update);
    await tick();
    await vi.advanceTimersByTimeAsync(12_001);
    expect(update).toHaveBeenCalledWith({
      ok: false,
      message: expect.stringContaining('timed out'),
    });
    release(Response.json(document));
    await tick();
    expect(update).toHaveBeenCalledTimes(1);
    startResolution(vault, 'document', update);
    await tick();
    expect(update).toHaveBeenLastCalledWith({ ok: true, body: document });
  });

  it.each([
    [200, '<html>Oops</html>', 'DID document'],
    [200, JSON.stringify(document), 'DID document'],
    [200, 'null', 'DID document'],
    [401, '{"error":"unauthorized"}', 'authorization'],
    [429, '', 'Too many requests'],
    [400, '{"didResolutionMetadata":{"message":"Unknown DID"}}', 'Unknown DID'],
    [503, '', '503'],
  ] as const)(
    'rejects invalid or failed payloads with status %i',
    async (status, body, message) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(body, { status }))
      );
      const update = vi.fn();
      startResolution(vault, 'resolution', update);
      await tick();
      expect(update).toHaveBeenCalledWith({ ok: false, message: expect.stringContaining(message) });
    }
  );
});
