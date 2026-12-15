import { resolveRequestNetwork } from '@/lib/request-network';
import { authorizeProjectAccess } from '@/lib/registry-access';
import { recordOperationLog } from '@/lib/operation-logs';
import { badRequest } from '@/lib/api-helpers';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// Audit P2 fix: provider configs carry provider data-source API keys. The
// response may only echo a masked preview, and operation logs must never
// receive the full config blob (the generic key-name redactor in
// operation-logs.ts cannot be trusted to catch every provider-specific
// field name, e.g. `config.token` or `config.bearer`).
const MASKED_CONFIG_KEYS = /(key|token|secret|password|credential|bearer|authorization)/i;

function maskConfigForDisplay(config: Record<string, unknown>): Record<string, unknown> {
  const masked: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(config)) {
    masked[k] =
      MASKED_CONFIG_KEYS.test(k) && typeof v === 'string' && v.length > 0 ? `***${v.slice(-4)}` : v;
  }
  return masked;
}

function summarizeConfigsForLog(configs: Array<Record<string, unknown>> = []) {
  return configs.map((entry) => ({
    provider_id: entry.provider_id,
    enabled: entry.enabled,
    config_keys: isPlainObject(entry.config) ? Object.keys(entry.config) : [],
  }));
}

// A refused network label is logged like the route's other refusals. The
// operation log files the row under this deployment's network and keeps the
// raw label in the request payload.
async function recordUnsupportedNetwork(
  method: string,
  requestPayload: Record<string, unknown>,
  error: string
) {
  await recordOperationLog({
    route: '/api/provider-configs',
    method,
    category: 'provider_config',
    requestPayload,
    responsePayload: { error },
    httpStatus: 400,
    error,
  });
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const projectSlug = (url.searchParams.get('project_slug') || 'morpheus').trim();
  const requestedNetwork = resolveRequestNetwork(url.searchParams.get('network'));
  if (!requestedNetwork.ok) {
    await recordUnsupportedNetwork(
      'GET',
      { project_slug: projectSlug, network: url.searchParams.get('network') },
      requestedNetwork.error
    );
    return requestedNetwork.response;
  }
  const network = requestedNetwork.network;

  const headers = { 'cache-control': 'private, no-store' };
  const log = (httpStatus: number, responsePayload: Record<string, unknown>, error?: string) =>
    recordOperationLog({
      route: '/api/provider-configs',
      method: 'GET',
      category: 'provider_config',
      requestPayload: { project_slug: projectSlug, network },
      responsePayload,
      httpStatus,
      error,
    });
  const fail = async (status: number, error: string) => {
    await log(status, { error }, error);
    return status === 499
      ? new Response(null, { status, headers })
      : Response.json({ error }, { status, headers });
  };
  const closed = () => fail(499, 'Client disconnected');
  if (request.signal.aborted) return closed();

  // Only an owner or provider_config operator may read this project's configs.
  const access = await authorizeProjectAccess(request, projectSlug, network, 'provider_config');
  if (!access.ok) {
    await log(access.response.status, { error: 'unauthorized' }, 'unauthorized');
    return access.response;
  }
  if (request.signal.aborted) return closed();
  const { projectId, supabase } = access;

  // This signal belongs to the private read, never to a shared project
  // lookup, an audit write or another request's provider configuration.
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]);
  const query = supabase
    .from('morpheus_provider_configs')
    .select('provider_id, enabled, config, created_at, updated_at')
    .eq('project_id', projectId)
    .eq('network', network)
    .order('provider_id')
    .abortSignal(signal);
  let result;
  try {
    result = await query;
    signal.throwIfAborted();
  } catch (error) {
    if (request.signal.aborted) return closed();
    if (signal.aborted) return fail(504, 'Provider configuration read timed out');
    throw error;
  }
  if (result.error) return fail(500, result.error.message);
  // PostgREST can normalize an empty upstream response to data: null
  // without an error. Only an actual array can establish an empty project.
  if (
    !Array.isArray(result.data) ||
    !result.data.every(
      (entry) =>
        isPlainObject(entry) &&
        typeof entry.provider_id === 'string' &&
        typeof entry.enabled === 'boolean' &&
        isPlainObject(entry.config)
    )
  ) {
    return fail(502, 'Invalid provider configuration response');
  }
  const configs = result.data.map((entry: Record<string, unknown>) => ({
    ...entry,
    config: isPlainObject(entry.config) ? maskConfigForDisplay(entry.config) : entry.config,
  }));
  await log(200, {
    project_slug: projectSlug,
    network,
    configs: summarizeConfigsForLog(configs),
  });
  return Response.json({ project_slug: projectSlug, network, configs }, { headers });
}

export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  if (!isPlainObject(body)) {
    // Body is not a plain object (JSON parse failed or non-object root), so
    // there is no config/provider_id to summarize here.
    await recordOperationLog({
      route: '/api/provider-configs',
      method: 'POST',
      category: 'provider_config',
      requestPayload: {},
      responsePayload: { error: 'invalid JSON body' },
      httpStatus: 400,
      error: 'invalid JSON body',
    });
    return badRequest('invalid JSON body');
  }

  const projectSlug = String(body.project_slug || 'morpheus').trim();
  const requestedLabel = String(body.network || body.morpheus_network || '');
  const requestedNetwork = resolveRequestNetwork(requestedLabel);
  if (!requestedNetwork.ok) {
    await recordUnsupportedNetwork(
      'POST',
      { project_slug: projectSlug, network: requestedLabel },
      requestedNetwork.error
    );
    return requestedNetwork.response;
  }
  const network = requestedNetwork.network;

  // SECURITY (S12): project owner (JWT) or operator (provider_config admin key).
  const access = await authorizeProjectAccess(request, projectSlug, network, 'provider_config');
  if (!access.ok) {
    await recordOperationLog({
      route: '/api/provider-configs',
      method: 'POST',
      category: 'provider_config',
      requestPayload: { project_slug: projectSlug, network },
      responsePayload: { error: 'unauthorized' },
      httpStatus: 401,
      error: 'unauthorized',
    });
    return access.response;
  }
  const { projectId, supabase } = access;

  const providerId = String(body.provider_id || '').trim();
  const enabled = body.enabled !== false;
  const config = body.config === undefined ? {} : body.config;
  if (!projectSlug) {
    await recordOperationLog({
      route: '/api/provider-configs',
      method: 'POST',
      category: 'provider_config',
      requestPayload: {
        ...body,
        config: isPlainObject(config)
          ? summarizeConfigsForLog([{ provider_id: providerId, enabled, config }])
          : body.config,
      },
      responsePayload: { error: 'project_slug required' },
      httpStatus: 400,
      error: 'project_slug required',
    });
    return badRequest('project_slug required');
  }
  if (!providerId) {
    await recordOperationLog({
      route: '/api/provider-configs',
      method: 'POST',
      category: 'provider_config',
      requestPayload: {
        ...body,
        config: isPlainObject(config)
          ? summarizeConfigsForLog([{ provider_id: providerId, enabled, config }])
          : body.config,
      },
      responsePayload: { error: 'provider_id required' },
      httpStatus: 400,
      error: 'provider_id required',
    });
    return badRequest('provider_id required');
  }
  if (!isPlainObject(config)) {
    await recordOperationLog({
      route: '/api/provider-configs',
      method: 'POST',
      category: 'provider_config',
      requestPayload: {
        ...body,
        config: isPlainObject(config)
          ? summarizeConfigsForLog([{ provider_id: providerId, enabled, config }])
          : body.config,
      },
      responsePayload: { error: 'config must be a JSON object' },
      httpStatus: 400,
      error: 'config must be a JSON object',
    });
    return badRequest('config must be a JSON object');
  }

  const payload = {
    project_id: projectId,
    network,
    provider_id: providerId,
    enabled,
    config,
    updated_at: new Date().toISOString(),
  };

  const providerConfigs = supabase.from('morpheus_provider_configs') as any;
  const { data, error } = await providerConfigs
    .upsert(payload, { onConflict: 'project_id,provider_id' })
    .select('provider_id, enabled, config, updated_at')
    .single();

  if (error) {
    await recordOperationLog({
      route: '/api/provider-configs',
      method: 'POST',
      category: 'provider_config',
      requestPayload: {
        ...body,
        config: isPlainObject(config)
          ? summarizeConfigsForLog([{ provider_id: providerId, enabled, config }])
          : body.config,
      },
      responsePayload: { error: error.message },
      httpStatus: 500,
      error: error.message,
    });
    return badRequest(error.message, 500);
  }
  const responseConfig =
    data && isPlainObject((data as Record<string, unknown>).config)
      ? {
          ...(data as Record<string, unknown>),
          config: maskConfigForDisplay(
            (data as Record<string, unknown>).config as Record<string, unknown>
          ),
        }
      : data;
  const responseBody = { ok: true, network, config: responseConfig };
  await recordOperationLog({
    route: '/api/provider-configs',
    method: 'POST',
    category: 'provider_config',
    requestPayload: {
      ...body,
      config: isPlainObject(config)
        ? summarizeConfigsForLog([{ provider_id: providerId, enabled, config }])
        : body.config,
    },
    responsePayload: responseBody,
    httpStatus: 200,
  });
  return Response.json(responseBody);
}

export async function DELETE(request: Request) {
  const url = new URL(request.url);
  const projectSlug = (url.searchParams.get('project_slug') || 'morpheus').trim();
  const providerId = (url.searchParams.get('provider_id') || '').trim();
  const requestedNetwork = resolveRequestNetwork(url.searchParams.get('network'));
  if (!requestedNetwork.ok) {
    await recordUnsupportedNetwork(
      'DELETE',
      {
        project_slug: projectSlug,
        provider_id: providerId,
        network: url.searchParams.get('network'),
      },
      requestedNetwork.error
    );
    return requestedNetwork.response;
  }
  const network = requestedNetwork.network;

  // SECURITY (S12): project owner (JWT) or operator (provider_config admin key).
  const access = await authorizeProjectAccess(request, projectSlug, network, 'provider_config');
  if (!access.ok) {
    await recordOperationLog({
      route: '/api/provider-configs',
      method: 'DELETE',
      category: 'provider_config',
      requestPayload: { project_slug: projectSlug, provider_id: providerId, network },
      responsePayload: { error: 'unauthorized' },
      httpStatus: 401,
      error: 'unauthorized',
    });
    return access.response;
  }
  const { projectId, supabase } = access;

  if (!providerId) {
    await recordOperationLog({
      route: '/api/provider-configs',
      method: 'DELETE',
      category: 'provider_config',
      requestPayload: { project_slug: projectSlug, provider_id: providerId, network },
      responsePayload: { error: 'provider_id required' },
      httpStatus: 400,
      error: 'provider_id required',
    });
    return badRequest('provider_id required');
  }

  const { error } = await supabase
    .from('morpheus_provider_configs')
    .delete()
    .eq('project_id', projectId)
    .eq('network', network)
    .eq('provider_id', providerId);

  if (error) {
    await recordOperationLog({
      route: '/api/provider-configs',
      method: 'DELETE',
      category: 'provider_config',
      requestPayload: { project_slug: projectSlug, provider_id: providerId, network },
      responsePayload: { error: error.message },
      httpStatus: 500,
      error: error.message,
    });
    return badRequest(error.message, 500);
  }
  await recordOperationLog({
    route: '/api/provider-configs',
    method: 'DELETE',
    category: 'provider_config',
    requestPayload: { project_slug: projectSlug, provider_id: providerId, network },
    responsePayload: { ok: true, network },
    httpStatus: 200,
  });
  return Response.json({ ok: true, network });
}
