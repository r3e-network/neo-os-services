import { jsonTag, matchesJsonTag } from '@/lib/conditional-json';
import { getSelectedNetwork, networkRegistry } from '@/lib/networks';
import { publicApiHandler } from '@/lib/public-api-handler';
import { recordOperationLog } from '@/lib/operation-logs';
import { emptyQuerySchema } from '@/lib/validators';

function validateQuery(request: Request) {
  const url = new URL(request.url);
  const result = emptyQuerySchema.safeParse(Object.fromEntries(url.searchParams));
  if (!result.success) {
    return {
      success: false as const,
      response: Response.json({ error: 'invalid query parameters' }, { status: 400 }),
    };
  }
  return { success: true as const };
}

// The registry is bundled configuration, replaced as a unit on deployment.
// Resolve the selected network on every request. Cache only the two possible
// encodings, never request-specific headers, rate limits or response streams.
type Network = ReturnType<typeof getSelectedNetwork>;
type RegistryBody = { selected: Network; available: typeof networkRegistry };
const views = new WeakMap<Network, { body: RegistryBody; json: string; tag: string }>();

function registryView() {
  const selected = getSelectedNetwork();
  const hit = views.get(selected);
  if (hit) return hit;
  const body = { selected, available: networkRegistry };
  const json = JSON.stringify(body);
  const view = { body, json, tag: jsonTag(json) };
  views.set(selected, view);
  return view;
}

export const GET = publicApiHandler(
  async (request) => {
    const { body, json, tag } = registryView();
    const unchanged = matchesJsonTag(request, tag);
    const httpStatus = unchanged ? 304 : 200;
    await recordOperationLog({
      route: '/api/networks',
      method: 'GET',
      category: 'network',
      responsePayload: unchanged ? undefined : body,
      httpStatus,
    });
    return new Response(unchanged ? null : json, {
      status: httpStatus,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'private, no-cache',
        etag: tag,
      },
    });
  },
  {
    requireAuth: false,
    rateLimit: { scope: 'networks', maxRequests: 60, windowMs: 60_000 },
    validate: validateQuery,
  }
);
