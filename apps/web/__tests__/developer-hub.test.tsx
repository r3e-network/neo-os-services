import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import DocsApiReference from '../app/docs/api-reference/page';
import { DeveloperHub } from '../components/dashboard/DeveloperHub';
import { getDashboardNetworkConfig } from '../components/dashboard/networkSelection';
import {
  BUILTIN_FUNCTIONS,
  builtinRequest,
  matchingBuiltins,
  oracleExample,
} from '../lib/docs-data';

describe('Developer Hub', () => {
  it.each(['mainnet', 'testnet'] as const)(
    'mounts just the %s Oracle reference on entry',
    (network) => {
      const { name, oracleContract } = getDashboardNetworkConfig(network);
      const html = renderToStaticMarkup(<DeveloperHub network={network} />);
      expect(html).toContain('aria-label="Copy ' + name + ' · C#"');
      expect(html).toContain(oracleContract);
      expect(html).toContain('aria-label="Developer references"');
      expect(html).toContain('aria-pressed="true"');
      expect(html.match(/<pre /g)).toHaveLength(1);
      expect(html).not.toContain('hash.sha256');
      expect(html).not.toContain('Price Threshold Trigger');
      expect(html).not.toContain('Remote Attestation');
    }
  );

  it.each(['mainnet', 'testnet'] as const)(
    'publishes matching Oracle and compute examples in the %s API reference',
    async (network) => {
      const page = await DocsApiReference({ searchParams: Promise.resolve({ network }) });
      const html = renderToStaticMarkup(page);
      const { name } = getDashboardNetworkConfig(network);
      expect(html).toContain('aria-label="Copy ' + name + ' Oracle"');
      expect(html).toContain('POST /api/compute/execute');
      expect(html).not.toContain('await morpheus.');
      expect(html.match(/<details/g)).toHaveLength(BUILTIN_FUNCTIONS.length);
      for (const fn of BUILTIN_FUNCTIONS) {
        expect(html).toContain('&quot;function&quot;: &quot;' + fn.name + '&quot;');
      }
    }
  );

  it('uses the selected address and preserves the C# payload escapes and the callback ABI', () => {
    const address = '0x' + '12'.repeat(20);
    const code = oracleExample('Future deployment', address);
    expect(code).toContain('[ContractPermission("' + address + '", "request")]');
    expect(code).toContain('[InitialValue("' + address + '", ContractParameterType.Hash160)]');
    expect(code).toContain(String.raw`"{\"target_chain\":\"neo_n3\","`);
    expect(code).toContain(String.raw`"\"symbol\":\"TWELVEDATA:NEO-USD\","`);
    expect(code).toContain(
      String.raw`"\"encrypted_params\":" + (string)StdLib.JsonSerialize(encryptedParams)`
    );
    expect(code).toContain('Runtime.ExecutingScriptHash, "onOracleResult"');
    expect(code).toContain(
      'public static void OnOracleResult(BigInteger requestId, string requestType,'
    );
  });

  it.each(['', '0x123', '0x' + 'z'.repeat(40)])(
    'does not invent a contract if the configured hash is invalid (%s)',
    (hash) => {
      expect(oracleExample('Missing', hash)).toBeNull();
    }
  );

  it('provides exactly one JSON request per function in the pinned shared interface', () => {
    // The shared index has unrelated untyped JS imports. Read only the published union.
    const source = readFileSync(
      new URL('../vendor/neo-shared/src/index.ts', import.meta.url),
      'utf8'
    );
    const type = source.match(/export type ComputeBuiltinFunction\s*=([^;]+);/)?.[1] || '';
    const names = Array.from(type.matchAll(/['"]([^'"]+)['"]/g), (m) => m[1]);
    expect(names.length).toBeGreaterThan(0);
    expect(BUILTIN_FUNCTIONS.map((fn) => fn.name).sort()).toEqual(names.sort());
    for (const fn of BUILTIN_FUNCTIONS) {
      const body = JSON.parse(builtinRequest(fn));
      expect(body).toEqual({
        mode: 'builtin',
        function: fn.name,
        target_chain: 'neo_n3',
        input: fn.input,
      });
      expect(Object.keys(body.input).length).toBeGreaterThan(0);
      expect(matchingBuiltins(fn.name)).toContain(fn);
    }
  });

  it('finds by name, category, description and parameter while preserving catalog order', () => {
    const names = (query: string) => matchingBuiltins(query).map((fn) => fn.name);
    expect(names('  PrIvAcY  noise ')).toEqual(['privacy.add_noise']);
    expect(names('linear algebra')).toEqual(['matrix.multiply', 'vector.cosine_similarity']);
    expect(names('slot_count')).toEqual(['fhe.batch_plan']);
    expect(names('zkp verifying_key groth16.verify')).toEqual(['zkp.groth16.verify']);
    expect(names('laplace')).toEqual(['privacy.add_noise']);
    expect(names('no such builtin')).toEqual([]);
    expect(matchingBuiltins('  ')).toBe(BUILTIN_FUNCTIONS);
  });

  it('flags request templates whose objects or signatures must be supplied', () => {
    expect(BUILTIN_FUNCTIONS.filter((fn) => fn.template).map((fn) => fn.name)).toEqual([
      'crypto.rsa_verify',
      'zkp.groth16.verify',
      'zkp.zerc20.single_withdraw.verify',
    ]);
  });
});
