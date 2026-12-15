import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StudioOutput } from '@/components/starter/StudioOutput';
import {
  defaultPatch,
  finishSeal,
  formats,
  needsSeal,
  presetSettings,
  studioPayload,
  studioSnippet,
} from '@/components/starter/studio';
import * as neo from '@/lib/neo-snippets';
import { networkRegistry } from '@/lib/networks';

const quote = {
  flow: 'oracle_provider',
  symbol: 'TWELVEDATA:NEO-USD',
  targetChain: 'neo_n3',
  customUrl: 'https://example.test/results',
  jsonPath: '  price  ',
  useScript: false,
  script: '',
  useEncrypted: false,
  encryptedBlob: '',
} as const;
const contracts = networkRegistry.testnet.neo_n3.contracts;
const output = {
  generated: studioPayload(quote),
  oracleContract: contracts.morpheus_oracle,
  callbackHash: contracts.oracle_callback_consumer,
  callbackMethod: 'receiveResult',
};

afterEach(() => vi.restoreAllMocks());

describe('Starter Studio editor', () => {
  it.each([
    ['oracle_quote', 'oracle_provider', false, false],
    ['oracle_private_api', 'oracle_custom', true, false],
    ['oracle_boolean', 'oracle_custom', true, true],
    ['compute_mask', 'compute_builtin', false, false],
    ['compute_modexp', 'compute_encrypted', true, false],
  ] as const)('sets %s in one update', (id, flow, sealed, useScript) => {
    expect(presetSettings(id)).toEqual({ flow, sealed, useScript });
    expect(needsSeal(flow, sealed)).toBe(sealed);
  });
  it('initializes editable reduction fields on the first boolean preset selection', () => {
    const { flow, useScript } = presetSettings('oracle_boolean');
    expect(JSON.parse(defaultPatch(flow, useScript, ''))).toEqual({
      headers: {},
      json_path: '',
      script: '',
      entry_point: 'process',
    });
    expect(JSON.parse(defaultPatch(flow, false, ''))).toEqual({ headers: {}, json_path: '' });
    expect(JSON.parse(defaultPatch(flow, true, '  custom  '))).toMatchObject({ script: 'custom' });
  });
  it('keeps mandatory sealing when a public quote is changed to encrypted compute by hand', () => {
    expect(needsSeal('compute_encrypted', false)).toBe(true);
    expect(studioPayload({ ...quote, flow: 'compute_encrypted' })).toEqual({
      requestType: 'compute',
      payload: { target_chain: 'neo_n3', encrypted_payload: '<sealed confidential patch>' },
    });
    expect(studioPayload({ ...quote, flow: 'compute_builtin' })).toMatchObject({
      requestType: 'compute',
      payload: { mode: 'builtin', function: 'privacy.mask' },
    });
  });
  it.each([
    ['compute_builtin', 'encrypted_payload'],
    ['compute_encrypted', 'encrypted_payload'],
    ['oracle_provider', 'encrypted_payload'],
    ['oracle_custom', 'encrypted_params'],
  ] as const)(
    'uses the correct template field for %s, then the completed result',
    (flow, field) => {
      const draft = { ...quote, flow, useEncrypted: true };
      const { payload } = studioPayload(draft);
      expect(payload[field]).toBe('<sealed confidential patch>');
      expect(payload.input).toBeUndefined();
      expect(payload.script).toBeUndefined();
      expect(studioPayload({ ...draft, encryptedBlob: 'fixture-result' }).payload[field]).toBe(
        'fixture-result'
      );
    }
  );
  it('discards superseded success and failure completions, even for identical metadata', () => {
    const first = { key: 'fixture', pending: true },
      second = { ...first };
    expect(finishSeal(null, first, { blob: 'old' })).toBeNull();
    expect(finishSeal(second, first, { error: 'late' })).toBe(second);
    const current = finishSeal(second, second, { blob: 'current' });
    expect(current).toEqual({ key: 'fixture', pending: false, blob: 'current' });
    expect(finishSeal(current, first, { blob: 'old' })).toBe(current);
    expect(finishSeal(second, second, { error: 'failed' })).toEqual({
      key: 'fixture',
      pending: false,
      error: 'failed',
    });
  });
});

describe('Studio output', () => {
  it('renders one copyable JSON preview with all five formats available and no extra encoding', () => {
    const base64 = vi.spyOn(neo, 'encodeUtf8Base64');
    const rpc = vi.spyOn(neo, 'buildNeoRequestInvoke');
    const callback = vi.spyOn(neo, 'buildCallbackQueryTemplate');
    const csharp = vi.spyOn(neo, 'buildNeoRequestContractCall');
    const html = renderToStaticMarkup(<StudioOutput {...output} />);
    for (const format of formats) expect(html).toContain('>' + format + '</button>');
    expect(html.match(/data-code-block=/g)).toHaveLength(1);
    expect(html).toContain('Copy Payload JSON');
    expect(html).toContain('TWELVEDATA:NEO-USD');
    for (const operation of [base64, rpc, callback, csharp])
      expect(operation).not.toHaveBeenCalled();
  });
  it('keeps the exact same UTF-8 payload for C#, RPC and Base64 and the callback settings for RPC', () => {
    const generated = studioPayload({
      ...quote,
      flow: 'oracle_custom',
      jsonPath: '价格.€',
      useScript: true,
      script: '  "line"  ',
    });
    const props = { ...output, generated };
    const json = studioSnippet('JSON', props).code;
    expect(JSON.parse(json)).toEqual({
      target_chain: 'neo_n3',
      url: quote.customUrl,
      json_path: '价格.€',
      script: '"line"',
      entry_point: 'process',
    });
    const compact = JSON.stringify(JSON.parse(json));
    const base64 = studioSnippet('Base64', props).code;
    expect(Buffer.from(base64, 'base64').toString('utf8')).toBe(compact);
    expect(studioSnippet('C#', props).code).toBe(
      neo.buildNeoRequestContractCall({ requestType: 'oracle', compactPayloadJson: compact })
    );
    expect(JSON.parse(studioSnippet('RPC', props).code).params).toEqual([
      props.oracleContract,
      'request',
      [
        { type: 'String', value: 'oracle' },
        { type: 'ByteArray', value: base64 },
        { type: 'Hash160', value: props.callbackHash },
        { type: 'String', value: props.callbackMethod },
      ],
    ]);
    expect(JSON.parse(studioSnippet('Callback', props).code).params).toEqual([
      props.callbackHash,
      'getCallback',
      [{ type: 'Integer', value: '<requestId>' }],
    ]);
  });
});
