import { serveRuntimeRequest } from '@/lib/runtime-request';
import { jsonTag, matchesJsonTag } from '@/lib/conditional-json';
import { isRecord } from '@/lib/feed-snapshot';
import { normalizeNetworkKey } from '@/lib/networks';
import { getFeedsStatusBody, type FeedsStatusBody } from '@/lib/feeds-status';
import { recordOperationLog } from '@/lib/operation-logs';
import { createRateLimitedHandler } from '@/lib/rate-limit';

// Both pages verify the same price and age evidence. The detail view also
// needs the fields displayed by the pair list and used by its search.
function statusView(body: FeedsStatusBody, view: 'status' | 'details') {
  return {
    ...body,
    configured: body.configured.map((row) => {
      const { pair, status, synced, fresh, stale, age_seconds, stale_after_seconds, chain } = row;
      const evidence = {
        pair,
        status,
        synced,
        fresh,
        stale,
        age_seconds,
        stale_after_seconds,
        chain:
          isRecord(chain) && 'price_display' in chain
            ? { price_display: chain.price_display }
            : null,
      };
      if (view === 'status') return evidence;
      const { descriptor, market_closed, delta_pct } = row;
      return {
        ...evidence,
        market_closed,
        delta_pct,
        descriptor: isRecord(descriptor)
          ? {
              label: descriptor.label,
              sourceSymbol: descriptor.sourceSymbol,
              category: descriptor.category,
              meaning: descriptor.meaning,
              unit: descriptor.unit,
            }
          : null,
      };
    }),
  };
}

type StatusView = 'status' | 'details' | 'full';
type EncodedView = { body: FeedsStatusBody; json: string; tag?: string };
const views = new WeakMap<FeedsStatusBody, Partial<Record<StatusView, EncodedView>>>();

// The source body already includes the network and the freshness deadline.
// Only cache its three public representations. Logging, rate limits, headers
// and response streams must belong to each individual request.
function encodedView(full: FeedsStatusBody, requested: string | null) {
  const view = requested === 'status' || requested === 'details' ? requested : 'full';
  let cached = views.get(full);
  if (!cached) {
    cached = {};
    views.set(full, cached);
  }
  const hit = cached[view];
  if (hit) return hit;
  const body = view === 'full' ? full : statusView(full, view);
  const json = JSON.stringify(body);
  // Revalidate only the details representation. A timestamp alone cannot
  // distinguish two networks or two different prices captured in the same ms.
  const tag = view === 'details' && !full.chain_error ? jsonTag(json) : undefined;
  const encoded = { body, json, tag };
  cached[view] = encoded;
  return encoded;
}

const handleGet = createRateLimitedHandler(
  async function GET(request: Request) {
    const params = new URL(request.url).searchParams;
    const requested = params.get('network');
    const network = normalizeNetworkKey(requested);
    if (requested && !network) {
      return Response.json({ error: 'Expected network mainnet or testnet' }, { status: 400 });
    }
    const { body: full, cache } = await getFeedsStatusBody({
      network: network ?? undefined,
      signal: request.signal,
    });
    const { body, json, tag } = encodedView(full, params.get('view'));
    const unchanged = matchesJsonTag(request, tag);
    const httpStatus = unchanged ? 304 : 200;
    await recordOperationLog({
      route: '/api/feeds/status',
      method: 'GET',
      category: 'feed',
      requestPayload: Object.fromEntries(params.entries()),
      responsePayload: unchanged ? undefined : body,
      httpStatus,
      metadata: { cache },
    });
    return new Response(unchanged ? null : json, {
      status: httpStatus,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'x-morpheus-network': full.network,
        ...(tag && { etag: tag }),
      },
    });
  },
  { scope: 'feeds_status', maxRequests: 30, windowMs: 60_000 }
);

export async function GET(request: Request) {
  return serveRuntimeRequest(request, () => handleGet(request));
}
