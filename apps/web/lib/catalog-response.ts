import { jsonTag, matchesJsonTag } from './conditional-json';

export const catalogHeaders = {
  'cache-control': 'public, max-age=300, stale-while-revalidate=600',
  'content-type': 'application/json',
} as const;

// Only bundled, network-independent catalogs can share this encoding. Each
// request still gets its own headers and stream, including after a 304.
export function staticCatalog(body: object) {
  const json = JSON.stringify(body);
  const etag = jsonTag(json);
  const headers = { ...catalogHeaders, etag };

  return (request: Request) => {
    const unchanged = matchesJsonTag(request, etag);
    return new Response(unchanged || request.method === 'HEAD' ? null : json, {
      status: unchanged ? 304 : 200,
      headers,
    });
  };
}
