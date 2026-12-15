export type DidFormat = 'resolution' | 'document';
export type Resolution =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; message: string };

export function resolverUrl(did: string, format: DidFormat) {
  const query = new URLSearchParams({ did: did.trim() });
  if (format === 'document') query.set('format', format);
  return '/api/neodid/resolve?' + query;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function decodeResponse(response: Response, format: DidFormat): Promise<Resolution> {
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const metadata = isRecord(body) ? body.didResolutionMetadata : null;
    if (isRecord(metadata) && typeof metadata.message === 'string' && metadata.message.trim()) {
      return { ok: false, message: metadata.message };
    }
    const notices: Record<number, string> = {
      400: 'Check the DID syntax and try again.',
      401: 'This deployment requires authorization. Ask the Services operator for resolver access.',
      403: 'This deployment has not granted access to the resolver.',
      429: 'Too many requests. Wait a moment before trying again.',
    };
    return {
      ok: false,
      message:
        notices[response.status] ||
        'Resolver unavailable (HTTP ' + response.status + '). Try again shortly.',
    };
  }
  const document = format === 'document' ? body : isRecord(body) && body.didDocument;
  if (
    !isRecord(body) ||
    !isRecord(document) ||
    typeof document.id !== 'string' ||
    !document.id.startsWith('did:')
  ) {
    return {
      ok: false,
      message: 'The response did not contain a DID document. Try resolving again.',
    };
  }
  return { ok: true, body };
}

// One effect owns the entire read, including decoding. Retired requests must
// never replace a more recent result, even if the transport ignores abort.
export function startResolution(
  did: string,
  format: DidFormat,
  publish: (result: Resolution) => void
) {
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => {
    controller.abort();
    publish({ ok: false, message: 'The resolver timed out. Try again.' });
  }, 12_000);
  // An immediately retired effect (including React's development replay)
  // should not spend a request against the per-minute resolver limit.
  queueMicrotask(async () => {
    if (signal.aborted) return;
    let result: Resolution;
    try {
      const response = await fetch(resolverUrl(did, format), { cache: 'no-store', signal });
      result = await decodeResponse(response, format);
    } catch {
      result = {
        ok: false,
        message: 'Could not reach the resolver. Check your connection and try again.',
      };
    }
    clearTimeout(timer);
    if (!signal.aborted) publish(result);
  });
  return () => {
    clearTimeout(timer);
    controller.abort();
  };
}
