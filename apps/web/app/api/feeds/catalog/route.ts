import { DEFAULT_FEED_SYMBOLS, getFeedDescriptor } from '@/lib/feed-defaults';

// Re-homed (2026-06): the feed catalog is the static, canonical symbol list
// (lib/feed-defaults.DEFAULT_FEED_SYMBOLS) shared with the workbench.
export async function GET(request: Request) {
  return Response.json(
    new URL(request.url).searchParams.get('view') === 'status'
      ? { pairs: DEFAULT_FEED_SYMBOLS }
      : {
          pairs: [...DEFAULT_FEED_SYMBOLS],
          descriptors: DEFAULT_FEED_SYMBOLS.map((pair) => {
            const descriptor = getFeedDescriptor(pair);
            return { pair, ...(descriptor ? { descriptor } : {}) };
          }),
          generated_at: new Date().toISOString(),
          source: 'static-config',
        },
    { headers: { 'cache-control': 'public, max-age=300, stale-while-revalidate=600' } }
  );
}
