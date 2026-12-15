import type { NetworkKey } from './networks';

type VerificationInput = {
  attestation: unknown;
  expectedPayload?: unknown;
  expectedOutputHash?: string;
  expectedAttestationHash?: string;
  expectedComposeHash?: string;
  expectedAppId?: string;
  expectedInstanceId?: string;
};

type JsonObject = Record<string, unknown>;
function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isValidLookupHash(value: string) {
  return /^0x[0-9a-fA-F]{64}$/.test(value.trim());
}

async function requestJSON(path: string, signal: AbortSignal, body?: JsonObject) {
  // Bound both the headers and the body read, separately for each step.
  signal.throwIfAborted();
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 12000);
  const cancel = () => deadline.abort();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const response = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: deadline.signal,
      cache: 'no-store',
    });
    const data: unknown = await response.json();
    deadline.signal.throwIfAborted();
    if (!isObject(data)) throw new Error('Invalid response');
    return { data, status: response.status, ok: response.ok };
  } catch (error) {
    signal.throwIfAborted();
    if (deadline.signal.aborted) throw new Error('The request timed out. Try again.');
    if (error instanceof SyntaxError) throw new Error('Invalid service response. Try again.');
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}

function matchesHash(value: unknown, hash: string) {
  return (
    typeof value === 'string' &&
    value.trim().toLowerCase().replace(/^0x/, '') === hash.slice(2).toLowerCase()
  );
}

export async function lookupAttestation(hash: string, network: NetworkKey, signal: AbortSignal) {
  if (!isValidLookupHash(hash)) throw new Error('Enter a 32-byte hash starting with 0x.');
  hash = hash.trim();
  const query = new URLSearchParams({ attestation_hash: hash, network });
  const { data, ok, status } = await requestJSON('/api/attestation/lookup?' + query, signal);
  if (!ok) {
    throw new Error(
      status === 429
        ? 'Lookup limit reached. Try again in a minute.'
        : 'Lookup unavailable. Try again.'
    );
  }
  if (data.network !== network || !matchesHash(data.attestation_hash, hash)) {
    throw new Error('Lookup returned a different network or hash. Try again.');
  }
  const input = data.verifier_input;
  if (data.found === false && data.ok === true && !data.partial && !input) {
    return {
      data,
      message: 'No match in recent logs or feed updates. Check the network and hash.',
      input: null,
    };
  }
  if (data.found !== true || (data.ok !== true && !data.partial)) {
    throw new Error('Lookup incomplete. Try again.');
  }
  if (!input && Array.isArray(data.onchain_feed_matches) && data.onchain_feed_matches.length) {
    const reason = data.partial
      ? 'Operation logs unavailable. Try again.'
      : 'Paste the original envelope to verify it.';
    return { data, message: 'Feed record found without an envelope. ' + reason, input: null };
  }
  if (
    !isObject(input) ||
    !isObject(input.envelope ?? input.attestation) ||
    !matchesHash(input.expected_attestation_hash, hash)
  ) {
    throw new Error('The returned envelope does not match this lookup. Try again.');
  }
  return {
    data,
    message: data.partial ? 'Envelope found. The feed index is unavailable.' : 'Envelope found.',
    input: {
      attestation: input.envelope ?? input.attestation,
      expectedOutputHash: String(input.expected_output_hash || ''),
      expectedAttestationHash: String(input.expected_attestation_hash),
      expectedComposeHash: String(input.expected_compose_hash || ''),
      expectedAppId: String(input.expected_app_id || ''),
      expectedInstanceId: String(input.expected_instance_id || ''),
    },
  };
}

export async function runVerification(params: VerificationInput, signal: AbortSignal) {
  const { data, status, ok } = await requestJSON('/api/attestation/verify', signal, {
    // The route accepts envelope for both worker responses and raw documents.
    // Sending the same document twice can exceed its 256 KiB JSON limit.
    envelope: params.attestation,
    expected_payload: params.expectedPayload,
    expected_output_hash: params.expectedOutputHash || undefined,
    expected_attestation_hash: params.expectedAttestationHash || undefined,
    expected_onchain_attestation_hash: params.expectedAttestationHash || undefined,
    expected_compose_hash: params.expectedComposeHash || undefined,
    expected_app_id: params.expectedAppId || undefined,
    expected_instance_id: params.expectedInstanceId || undefined,
  });
  // A negative verification is a structured report (HTTP 400), not a lookup failure.
  if (status === 413) throw new Error('Request too large. Use less than 256 KiB of JSON.');
  if (!ok && status !== 400)
    throw new Error(
      status === 429
        ? 'Verification limit reached. Try again in a minute.'
        : 'Verification unavailable. Try again.'
    );
  return data;
}
