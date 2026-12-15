import runtimeCatalog from '../public/morpheus-runtime-catalog.json';
import { buildPublicRuntimeStatusSnapshot } from '@r3e-network/neo-os-services-shared/public-runtime';
import { fetchBoxHealth, buildStaticRuntimeInfo } from './runtime-health';

// The shared assembler copies the public summary fields. Keep the source
// catalog private instead of cloning every workflow just to read its version.
export function configuredRuntimeInfo(network?: string | null) {
  return buildStaticRuntimeInfo(runtimeCatalog.envelope?.version || null, network);
}

/**
 * Build the public runtime status snapshot from trustless sources — the
 * attested box /health (liveness), the configured enclave identity, and the
 * static workflow catalog. Extracted from the route handler so it can be
 * reused by the dashboard aggregate endpoint without duplicating logic.
 */
export async function buildRuntimeStatusSnapshotForNetwork(
  networkOverride?: string | null,
  signal?: AbortSignal
): Promise<ReturnType<typeof buildPublicRuntimeStatusSnapshot>> {
  const checkedAt = new Date().toISOString();
  const boxHealth = await fetchBoxHealth(networkOverride, signal);
  return buildPublicRuntimeStatusSnapshot({
    catalog: runtimeCatalog,
    checkedAt,
    health: { ok: boxHealth.ok, status: boxHealth.status, body: boxHealth.body },
    info: { ok: true, status: 200, body: configuredRuntimeInfo(networkOverride) },
  });
}
