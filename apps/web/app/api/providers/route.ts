import { badRequest } from '@/lib/api-helpers';
import { staticCatalog } from '@/lib/catalog-response';
import { isKnownNetworkKey } from '@/lib/networks';
import { BUILTIN_PROVIDER_CATALOG } from '@/lib/provider-catalog';

// Re-homed (2026-06): the runtime's /providers handler is a fixed, secret-free,
// network-independent list (workers/nitro-worker/src/oracle/providers.js
// BUILTIN_PROVIDER_CATALOG), so apps/web serves it statically instead of proxying
// the retired runtime. The optional ?network validation is kept for parity/UX.
const full = staticCatalog({ providers: BUILTIN_PROVIDER_CATALOG });
const status = staticCatalog({ providers: BUILTIN_PROVIDER_CATALOG.map(({ id }) => ({ id })) });

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const network = params.get('network');
  if (network && !isKnownNetworkKey(network)) {
    return badRequest(`unknown network "${network}"; expected "mainnet" or "testnet"`);
  }
  return params.get('view') === 'status' ? status(request) : full(request);
}
