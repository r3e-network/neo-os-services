import {
  buildCallbackQueryTemplate,
  buildNeoRequestContractCall,
  buildNeoRequestInvoke,
  encodeUtf8Base64,
} from '@/lib/neo-snippets';
import type { PresetId } from './PresetBar';

export const flows = {
  oracle_provider: 'Oracle pair',
  oracle_custom: 'Custom URL',
  compute_builtin: 'Compute · privacy.mask',
  compute_encrypted: 'Compute · math.modexp',
};
export type StudioFlow = keyof typeof flows;
export const formats = ['JSON', 'C#', 'Base64', 'RPC', 'Callback'] as const;
export type Format = (typeof formats)[number];

export function presetSettings(preset: PresetId) {
  const flow: StudioFlow =
    preset === 'oracle_quote'
      ? 'oracle_provider'
      : preset === 'compute_mask'
        ? 'compute_builtin'
        : preset === 'compute_modexp'
          ? 'compute_encrypted'
          : 'oracle_custom';
  return {
    flow,
    useScript: preset === 'oracle_boolean',
    sealed: preset !== 'oracle_quote' && preset !== 'compute_mask',
  };
}

export function needsSeal(flow: StudioFlow, requested: boolean) {
  return requested || flow === 'compute_encrypted';
}

export function defaultPatch(flow: StudioFlow, useScript: boolean, script: string) {
  const reduction = useScript ? { script: script.trim(), entry_point: 'process' } : {};
  if (flow === 'oracle_provider')
    return JSON.stringify({ json_path: 'price', ...reduction }, null, 2);
  if (flow === 'oracle_custom')
    return JSON.stringify({ headers: {}, json_path: '', ...reduction }, null, 2);
  const mask = flow === 'compute_builtin';
  return JSON.stringify(
    {
      mode: 'builtin',
      function: mask ? 'privacy.mask' : 'math.modexp',
      input: mask
        ? { value: '', unmasked_left: 0, unmasked_right: 0 }
        : { base: '', exponent: '', modulus: '' },
      target_chain: 'neo_n3',
    },
    null,
    2
  );
}

type Draft = {
  flow: StudioFlow;
  symbol: string;
  customUrl: string;
  targetChain: string;
  jsonPath: string;
  useScript: boolean;
  script: string;
  useEncrypted: boolean;
  encryptedBlob: string;
};

export function studioPayload(draft: Draft) {
  const {
    flow,
    symbol,
    customUrl,
    targetChain,
    jsonPath,
    useScript,
    script,
    useEncrypted,
    encryptedBlob,
  } = draft;
  const payload: Record<string, unknown> = { target_chain: targetChain };
  const sealed = needsSeal(flow, useEncrypted);
  const compute = flow === 'compute_builtin' || flow === 'compute_encrypted';
  if (flow === 'oracle_provider') payload.symbol = symbol;
  if (flow === 'oracle_custom') payload.url = customUrl;
  if (sealed) {
    // Until the current patch has been sealed, show an explicit template.
    // A JSON draft is never a valid ciphertext.
    const field = flow === 'oracle_custom' ? 'encrypted_params' : 'encrypted_payload';
    payload[field] = encryptedBlob || '<sealed confidential patch>';
  } else if (compute) {
    payload.mode = 'builtin';
    payload.function = 'privacy.mask';
    payload.input = { value: '13812345678', unmasked_left: 3, unmasked_right: 4 };
  } else {
    if (jsonPath.trim()) payload.json_path = jsonPath.trim();
    if (useScript && script.trim()) {
      payload.script = script.trim();
      payload.entry_point = 'process';
    }
  }
  return { requestType: compute ? 'compute' : sealed ? 'privacy_oracle' : 'oracle', payload };
}

export type OutputProps = {
  generated: ReturnType<typeof studioPayload>;
  oracleContract: string;
  callbackHash: string;
  callbackMethod: string;
};

export function studioSnippet(
  format: Format,
  { generated, oracleContract, callbackHash, callbackMethod }: OutputProps
) {
  if (format === 'Callback')
    return {
      language: 'json',
      title: 'Callback Query Template',
      code: buildCallbackQueryTemplate(callbackHash),
    };
  const { payload, requestType } = generated;
  if (format === 'JSON')
    return { language: 'json', title: 'Payload JSON', code: JSON.stringify(payload, null, 2) };
  const compactPayloadJson = JSON.stringify(payload);
  if (format === 'C#')
    return {
      language: 'csharp',
      title: 'Neo N3 Request Snippet',
      code: buildNeoRequestContractCall({ requestType, compactPayloadJson }),
    };
  const payloadBase64 = encodeUtf8Base64(compactPayloadJson);
  if (format === 'Base64')
    return { language: 'text', title: 'Payload ByteArray (Base64 UTF-8)', code: payloadBase64 };
  return {
    language: 'json',
    title: 'Neo N3 RPC invokeFunction Params',
    code: buildNeoRequestInvoke({
      oracleContract,
      requestType,
      payloadBase64,
      callbackHash,
      callbackMethod,
    }),
  };
}

export type Sealing = { key: string; pending: boolean; blob?: string; error?: string };

// Only the request that is still in the editor may publish its result.
export function finishSeal(
  active: Sealing | null,
  request: Sealing,
  result: { blob: string } | { error: string }
) {
  return active === request ? { key: request.key, pending: false, ...result } : active;
}
