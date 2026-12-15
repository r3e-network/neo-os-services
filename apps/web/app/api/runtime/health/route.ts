import { fetchBoxHealth, serveRuntimeProbe } from '@/lib/runtime-health';

// Re-homed (2026-06): probe the attested in-TEE enclave /health directly instead of
// proxying the retired runtime gateway. Returns the box health body verbatim.
export async function GET(request: Request) {
  return serveRuntimeProbe(request, async (network) => {
    const health = await fetchBoxHealth(network, request.signal);
    return Response.json(health.body, {
      status: health.ok ? 200 : 503,
      headers: { 'cache-control': 'no-store' },
    });
  });
}
