import { NEODID_SUPPORTED_PROVIDERS } from '@/lib/provider-catalog';

// Re-homed (2026-06): the runtime's /neodid/providers handler returns a fixed,
// secret-free identity-provider list (workers/nitro-worker/src/neodid/index.js
// SUPPORTED_PROVIDERS), so apps/web serves it statically instead of proxying the
// retired runtime.
// Share the fixed JSON, keeping the body stream and headers local to each GET.
const providersJson = JSON.stringify({ providers: NEODID_SUPPORTED_PROVIDERS });

export async function GET() {
  return new Response(providersJson, {
    headers: {
      'content-type': 'application/json',
      'cache-control': 'public, max-age=300, stale-while-revalidate=600',
    },
  });
}
