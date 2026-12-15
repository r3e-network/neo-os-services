import { serveRuntimeRequest } from './runtime-request';
import { createPublicRuntimeReader, readRuntimeText } from './public-runtime-read';
import {
  getSelectedNetwork,
  getSelectedNetworkKey,
  normalizeNetworkKey,
  type NetworkKey,
} from './networks';
import { getServiceProblemDetail } from './service-health';
import { trimString } from '@r3e-network/neo-os-services-shared/utils';

// The attested in-TEE enclave server exposes /health publicly (unauthenticated).
// This is the real liveness source for the public status surface — NOT the retired
// runtime proxy (oracle.meshmini.app, which serves the emergency stub).
const DEFAULT_BOX_HEALTH_URL = 'https://runtime.meshmini.app/{network}/health';

// An absent selection can inherit the deployment default. An explicit
// unknown or conflicting selection must never return a different network.
export function resolveRuntimeRequestNetwork(request: Request): NetworkKey | null {
  let selected: NetworkKey | null = null;
  for (const label of new URL(request.url).searchParams.getAll('network')) {
    if (!label.trim()) continue;
    const key = normalizeNetworkKey(label);
    if (!key || (selected && selected !== key)) return null;
    selected = key;
  }
  if (selected) return selected;
  const forwarded = request.headers.get('x-morpheus-network')?.trim();
  return forwarded ? normalizeNetworkKey(forwarded) : getSelectedNetworkKey();
}

export function serveRuntimeProbe(
  request: Request,
  run: (network: NetworkKey) => Response | Promise<Response>
) {
  return serveRuntimeRequest(request, async () => {
    const network = resolveRuntimeRequestNetwork(request);
    if (!network) {
      return Response.json(
        {
          error: 'Expected one Neo network: mainnet or testnet',
          error_code: 'UNSUPPORTED_NETWORK',
        },
        { status: 400, headers: { 'cache-control': 'no-store' } }
      );
    }
    return run(network);
  });
}

export function resolveBoxHealthUrl(networkOverride?: string | null): string {
  const networkKey = getSelectedNetworkKey(networkOverride);
  const suffix = networkKey === 'mainnet' ? 'MAINNET' : 'TESTNET';
  const scoped = trimString(
    process.env[`MORPHEUS_BOX_HEALTH_URL_${suffix}` as keyof NodeJS.ProcessEnv]
  );
  const configured = scoped || trimString(process.env.MORPHEUS_BOX_HEALTH_URL);
  return (configured || DEFAULT_BOX_HEALTH_URL).replaceAll('{network}', networkKey);
}

export interface RuntimeProbe {
  ok: boolean;
  status: number;
  body: unknown;
}

// Duplicate consumers receive independent mutable health objects.
const readHealth = createPublicRuntimeReader<RuntimeProbe>(structuredClone);

export async function fetchBoxHealth(
  networkOverride?: string | null,
  signal?: AbortSignal
): Promise<RuntimeProbe> {
  signal?.throwIfAborted();
  const networkKey = getSelectedNetworkKey(networkOverride);
  const url = resolveBoxHealthUrl(networkKey);
  return readHealth(networkKey + ':' + url, signal, (shared) =>
    probeRuntime(networkKey, url, shared)
  );
}

async function probeRuntime(
  networkKey: NetworkKey,
  url: string,
  signal: AbortSignal
): Promise<RuntimeProbe> {
  try {
    const { response, text } = await readRuntimeText(
      url,
      { redirect: 'error' },
      signal,
      8000,
      65536
    );
    const parsed: unknown = JSON.parse(text);
    // Never return a raw response string (or spread string characters into an
    // error envelope). Only structured health documents can supply evidence.
    const body =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};

    const reportedNetwork = normalizeNetworkKey(body.network as string | null);
    if (response.status === 200 && reportedNetwork !== networkKey) {
      return {
        ok: false,
        status: 503,
        body: {
          ...body,
          status: 'degraded',
          ready: false,
          error: reportedNetwork ? 'runtime_network_mismatch' : 'runtime_network_unverified',
          requested_network: networkKey,
          actual_network: reportedNetwork,
        },
      };
    }
    if (
      response.status === 200 &&
      (body.ready !== true ||
        (body.status !== undefined && body.status !== 'ok') ||
        getServiceProblemDetail(body) !== null)
    ) {
      return {
        ok: false,
        status: 503,
        body: { ...body, error: 'runtime_not_ready', status: 'degraded', ready: false },
      };
    }
    return {
      ok: response.status === 200,
      status: response.status,
      body: response.status === 200 ? body : { ...body, ready: false },
    };
  } catch {
    return {
      ok: false,
      status: 0,
      body: { error: 'runtime_health_unavailable', ready: false, requested_network: networkKey },
    };
  }
}

// The box does not serve /info publicly (nginx 404s it), and the dstack
// app_id/compose_hash are not on-chain. Serve the CONFIGURED enclave identity so the
// status surface stays populated. This is configured metadata, not a live attestation
// read (live attestation verification still requires the enclave directly).
export function buildStaticRuntimeInfo(version: string | null, networkOverride?: string | null) {
  const selected = getSelectedNetwork(networkOverride) as { nitro?: Record<string, unknown> };
  const nitro = selected.nitro || {};
  const appId = trimString(nitro.cvm_id) || null;
  return {
    runtime: {
      status: 'operational',
      mode: 'nitro-enclave',
      network: getSelectedNetworkKey(networkOverride),
      tee_attestation_available: true,
      origin: 'aws-nitro',
    },
    app_id: appId,
    cvm_name: trimString(nitro.cvm_name) || null,
    version: version || null,
    source: 'config',
    dstack: { available: false, reason: 'metadata_served_from_config', app_id: appId },
  };
}
