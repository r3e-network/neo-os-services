import { catalogHeaders, staticCatalog } from '@/lib/catalog-response';
import { DEFAULT_FEED_SYMBOLS, getFeedDescriptor } from '@/lib/feed-defaults';

// Re-homed (2026-06): the feed catalog is the static, canonical symbol list
// (lib/feed-defaults.DEFAULT_FEED_SYMBOLS) shared with the workbench.
const status = staticCatalog({ pairs: DEFAULT_FEED_SYMBOLS });
const descriptors = DEFAULT_FEED_SYMBOLS.map((pair) => {
  const descriptor = getFeedDescriptor(pair);
  return { pair, ...(descriptor ? { descriptor } : {}) };
});

export async function GET(request: Request) {
  if (new URL(request.url).searchParams.get('view') === 'status') return status(request);
  if (request.method === 'HEAD') return new Response(null, { headers: catalogHeaders });
  // Full responses carry a request-time timestamp, unlike the status view.
  return Response.json(
    {
      pairs: DEFAULT_FEED_SYMBOLS,
      descriptors,
      generated_at: new Date().toISOString(),
      source: 'static-config',
    },
    { headers: catalogHeaders }
  );
}
