import { configuredRuntimeInfo } from '@/lib/runtime-status';
import { serveRuntimeProbe } from '@/lib/runtime-health';

// Re-homed (2026-06): the box does not serve /info publicly and dstack metadata is
// not on-chain, so serve the configured enclave identity (labeled source:'config')
// instead of proxying the retired runtime.
export async function GET(request: Request) {
  return serveRuntimeProbe(request, (network) =>
    Response.json(configuredRuntimeInfo(network), {
      // Even a headerless first response must be distinct from an explicit
      // forwarded network on the same URL.
      headers: { 'cache-control': 'public, max-age=60', vary: 'x-morpheus-network' },
    })
  );
}
