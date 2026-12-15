export function normalizeHex(value: unknown) {
  const normalized = String(value || '')
    .trim()
    .replace(/^0x/i, '')
    .toLowerCase();
  return /^[0-9a-f]{64}$/.test(normalized) ? normalized : '';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function safeString(value: unknown, maxLength = 4096) {
  const text = String(value ?? '').trim();
  return text && text.length <= maxLength ? text : null;
}

function normalizeFixedHex(value: unknown, hexLength: number) {
  const normalized = String(value || '')
    .trim()
    .replace(/^0x/i, '')
    .toLowerCase();
  return normalized.length === hexLength && /^[0-9a-f]+$/.test(normalized) ? normalized : '';
}

function matchingHash(input: Record<string, unknown>, targets: ReadonlySet<string>) {
  const hash = normalizeHex(input.output_hash);
  if (!hash || !targets.has(hash) || normalizeHex(input.attestation_hash) !== hash) return '';
  const signature = normalizeFixedHex(input.signature, 128);
  const publicKey = normalizeFixedHex(input.public_key, 66);
  return signature && /^(02|03)/.test(publicKey) ? hash : '';
}

// All requested hashes use the same depth-first search and per-row budget.
// Keep the first direct match unless a preferred verification wrapper appears.
export function extractEnvelopesByAttestationHashes(
  input: unknown,
  targets: ReadonlySet<string>,
  depth = 0,
  budget = { remaining: 5000 }
) {
  const matches = new Map<string, Record<string, unknown>>();
  const preferred = new Set<string>();

  function visit(value: unknown, level: number) {
    if (--budget.remaining < 0 || level > 12) return;
    let children: unknown[];
    if (Array.isArray(value)) {
      children = value;
    } else if (isPlainObject(value)) {
      const hash = isPlainObject(value.verification)
        ? matchingHash(value.verification, targets)
        : '';
      if (hash && !preferred.has(hash)) {
        preferred.add(hash);
        matches.set(hash, value);
        if (preferred.size === targets.size) return;
      }
      const direct = matchingHash(value, targets);
      if (direct && !matches.has(direct)) matches.set(direct, value);
      children = Object.values(value);
    } else {
      return;
    }
    for (const child of children) {
      if (budget.remaining <= 0 || preferred.size === targets.size) break;
      visit(child, level + 1);
    }
  }

  if (targets.size) visit(input, depth);
  return matches;
}

export function extractEnvelopeByAttestationHash(
  input: unknown,
  targetHash: string,
  depth = 0,
  budget = { remaining: 5000 }
): Record<string, unknown> | null {
  const hash = normalizeHex(targetHash);
  if (!hash) return null;
  return (
    extractEnvelopesByAttestationHashes(input, new Set([hash]), depth, budget).get(hash) ?? null
  );
}

export function buildVerifierInput(envelope: Record<string, unknown>, fallbackHash: string) {
  const verification = isPlainObject(envelope.verification) ? envelope.verification : {};
  const teeAttestation =
    (isPlainObject(verification.tee_attestation) ? verification.tee_attestation : null) ||
    (isPlainObject(envelope.tee_attestation) ? envelope.tee_attestation : null) ||
    (isPlainObject(envelope.attestation) ? envelope.attestation : null) ||
    null;

  const safeAttestation = teeAttestation
    ? Object.fromEntries(
        ['report_data', 'compose_hash', 'app_id', 'instance_id', 'device_id', 'app_name']
          .map((key) => [key, safeString(teeAttestation[key])])
          .filter(([, value]) => value)
      )
    : null;
  const attestationDocument =
    safeString(envelope.attestation_document, 192 * 1024) ||
    safeString(teeAttestation?.attestation_document, 192 * 1024);
  const outputHash = safeString(verification.output_hash || envelope.output_hash, 128);
  const attestationHash =
    safeString(verification.attestation_hash || envelope.attestation_hash, 128) ||
    `0x${fallbackHash}`;
  // SECURITY (SVC-A-2): the verifier derives the document<->envelope binding
  // from the envelope, so the fulfil lane's digest has to survive this
  // projection or a fulfil-shaped envelope arrives at /api/attestation/verify
  // with no binding at all.
  const fulfillmentDigestHex = normalizeFixedHex(envelope.fulfillment_digest_hex, 64);
  const safeEnvelope = {
    verification: {
      output_hash: outputHash,
      attestation_hash: attestationHash,
      tee_attestation: safeAttestation,
    },
    ...(fulfillmentDigestHex ? { fulfillment_digest_hex: fulfillmentDigestHex } : {}),
    ...(attestationDocument ? { attestation_document: attestationDocument } : {}),
  };

  return {
    envelope: safeEnvelope,
    attestation: safeAttestation,
    expected_output_hash: outputHash,
    expected_attestation_hash: attestationHash,
    expected_compose_hash:
      String((teeAttestation as Record<string, unknown> | null)?.compose_hash || '').trim() || null,
    expected_app_id:
      String((teeAttestation as Record<string, unknown> | null)?.app_id || '').trim() || null,
    expected_instance_id:
      String((teeAttestation as Record<string, unknown> | null)?.instance_id || '').trim() || null,
  };
}
