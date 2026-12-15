export const BUILTIN_FUNCTIONS = [
  {
    name: 'hash.sha256',
    category: 'Hash',
    desc: 'Hashes any JSON-serializable payload with SHA-256.',
    params: 'input: any',
    input: { data: 'example' },
  },
  {
    name: 'hash.keccak256',
    category: 'Hash',
    desc: 'Hashes any JSON-serializable payload with Keccak-256.',
    params: 'input: any',
    input: { data: 'example' },
  },
  {
    name: 'crypto.rsa_verify',
    category: 'Crypto',
    desc: 'Verifies an RSA-SHA256 signature (computationally efficient in TEE).',
    params: 'public_key: string, signature: string, payload: string',
    input: { public_key: '<public key>', signature: '<signature>', payload: '<payload>' },
    template: true,
  },
  {
    name: 'math.modexp',
    category: 'Math',
    desc: 'Performs big integer modular exponentiation.',
    params: 'base: string, exponent: string, modulus: string',
    input: { base: '2', exponent: '10', modulus: '100' },
  },
  {
    name: 'math.polynomial',
    category: 'Math',
    desc: 'Evaluates a polynomial of arbitrary degree.',
    params: 'coefficients: string[], x: string, modulus?: string',
    input: { coefficients: ['1', '0', '1'], x: '2' },
  },
  {
    name: 'matrix.multiply',
    category: 'Linear Algebra',
    desc: 'Multiplies two dense matrices.',
    params: 'left: number[][], right: number[][]',
    input: { left: [[1, 2]], right: [[3], [4]] },
  },
  {
    name: 'vector.cosine_similarity',
    category: 'Linear Algebra',
    desc: 'Computes cosine similarity between two vectors.',
    params: 'left: number[], right: number[]',
    input: { left: [1, 0], right: [0, 1] },
  },
  {
    name: 'merkle.root',
    category: 'Merkle',
    desc: 'Builds a SHA-256 Merkle root from a list of leaves.',
    params: 'leaves: string[]',
    input: { leaves: ['a', 'b', 'c'] },
  },
  {
    name: 'zkp.public_signal_hash',
    category: 'ZKP',
    desc: 'Computes a deterministic digest over public signals.',
    params: 'circuit_id: string, signals: any[]',
    input: { circuit_id: 'example', signals: ['1', '2'] },
  },
  {
    name: 'zkp.proof_digest',
    category: 'ZKP',
    desc: 'Computes a deterministic digest over a proof object and optional verifying key.',
    params: 'proof: any, verifying_key?: any',
    input: { proof: { a: 'example' } },
  },
  {
    name: 'zkp.witness_digest',
    category: 'ZKP',
    desc: 'Computes a digest over witness material before proving.',
    params: 'witness: any, circuit_id?: string',
    input: { witness: { x: '1' }, circuit_id: 'example' },
  },
  {
    name: 'zkp.groth16.verify',
    category: 'ZKP',
    desc: 'Verifies a Groth16 proof against a verifying key and public signals.',
    params: 'verifying_key: any, public_signals: any[], proof: any',
    input: { verifying_key: {}, public_signals: [], proof: {} },
    template: true,
  },
  {
    name: 'zkp.groth16.prove.plan',
    category: 'ZKP',
    desc: 'Returns a planning estimate for Groth16 proving workloads.',
    params: 'constraints: number, witness_count: number',
    input: { constraints: 120000, witness_count: 4096 },
  },
  {
    name: 'zkp.plonk.prove.plan',
    category: 'ZKP',
    desc: 'Returns a planning estimate for PLONK proving workloads.',
    params: 'gates: number',
    input: { gates: 90000 },
  },
  {
    name: 'zkp.zerc20.single_withdraw.verify',
    category: 'ZKP',
    desc: 'Checks zERC20 single-withdraw public inputs and can optionally run Groth16 verification.',
    params: 'public_inputs: object, verifying_key: any, proof: any',
    input: { public_inputs: {}, proof: {}, verifying_key: {} },
    template: true,
  },
  {
    name: 'fhe.batch_plan',
    category: 'FHE',
    desc: 'Builds a ciphertext batching plan.',
    params: 'slot_count: number, ciphertext_count: number',
    input: { slot_count: 4096, ciphertext_count: 8 },
  },
  {
    name: 'fhe.noise_budget_estimate',
    category: 'FHE',
    desc: 'Estimates a rough FHE noise budget.',
    params: 'multiplicative_depth: number, scale_bits: number, modulus_bits: number',
    input: { multiplicative_depth: 4, scale_bits: 40, modulus_bits: 218 },
  },
  {
    name: 'fhe.rotation_plan',
    category: 'FHE',
    desc: 'Returns a rotation and key-switch planning summary.',
    params: 'indices: number[]',
    input: { indices: [1, 3, -2] },
  },
  {
    name: 'privacy.mask',
    category: 'Privacy',
    desc: 'Masks a sensitive string, leaving edges visible.',
    params: 'value: string, unmasked_left: number, unmasked_right: number',
    input: { value: 'example', unmasked_left: 2, unmasked_right: 2 },
  },
  {
    name: 'privacy.add_noise',
    category: 'Privacy',
    desc: 'Adds simulated Laplace noise for differential privacy.',
    params: 'value: number, scale: number',
    input: { value: 100, scale: 1 },
  },
];

type Builtin = (typeof BUILTIN_FUNCTIONS)[number];

export function builtinRequest({ name, input }: Builtin) {
  return JSON.stringify(
    { mode: 'builtin', function: name, input, target_chain: 'neo_n3' },
    null,
    2
  );
}

export function matchingBuiltins(query: string) {
  const terms = query.toLowerCase().trim().split(/\s+/);
  if (!terms[0]) return BUILTIN_FUNCTIONS;
  return BUILTIN_FUNCTIONS.filter(({ name, category, desc, params }) => {
    const fields = [name, category, desc, params].join(' ').toLowerCase();
    return terms.every((term) => fields.includes(term));
  });
}

export const AUTOMATION_PATTERNS = [
  {
    title: 'Price Threshold Trigger',
    desc: 'Queue a normal Oracle callback job when the synchronized on-chain pricefeed crosses a threshold.',
    trigger: 'On-chain PriceFeed',
    steps: [
      '1. Select a synchronized Neo N3 pair and set your threshold',
      '2. The automation scheduler compares the latest on-chain pair against your threshold',
      '3. When the price crosses your threshold, the Oracle charges the current request fee against prepaid credit',
    ],
    config: {
      trigger: {
        type: 'price_threshold',
        feed_chain: 'neo_n3',
        pair: 'TWELVEDATA:NEO-USD',
        comparator: 'cross_above',
        threshold: '300',
        cooldown_ms: 300000,
      },
    },
  },
  {
    title: 'Scheduled Maintenance',
    desc: 'Queue Oracle or compute callbacks on a repeating interval with prepaid fee credit.',
    trigger: 'Interval Scheduler',
    steps: [
      '1. Automation registration is submitted through the Oracle contract',
      '2. The scheduler wakes up at the configured interval and queues a normal request',
      '3. The relayer fulfills the callback with the same signed result envelope used by manual requests',
    ],
    config: {
      trigger: {
        type: 'interval',
        interval_ms: 600000,
        start_at: '<future UTC timestamp in ISO 8601 format>',
      },
      execution: {
        request_type: 'compute',
        payload: {
          mode: 'builtin',
          function: 'math.modexp',
          input: { base: '2', exponent: '10', modulus: '17' },
          target_chain: 'neo_n3',
        },
      },
    },
  },
];

export const SECURITY_CONCEPTS = [
  {
    title: 'Remote Attestation',
    desc: 'Each result can include hardware-backed TEE evidence with app id, compose hash, instance id, and report-data binding.',
  },
  {
    title: 'X25519 Payload Sealing',
    desc: 'Morpheus uses X25519 key exchange plus HKDF-SHA256 and AES-256-GCM to protect user inputs before they leave the browser.',
  },
  {
    title: 'Sealed Transport Keys',
    desc: 'The Oracle transport key is sealed inside the confidential VM and wrapped by a dstack-derived key so restarts do not rotate user-facing encryption metadata.',
  },
  {
    title: 'Policy-Gated Paymaster',
    desc: 'Morpheus Paymaster is a separate sponsorship service with per-network policy ids, gas caps, target/method allowlists, and optional account or dapp allowlists. It is not coupled to any specific ZKP circuit.',
  },
];

export function oracleExample(name: string, hash: string) {
  if (!/^0x[\da-f]{40}$/i.test(hash)) return null;
  return String.raw`// ${name} · registered consumer example
using System.Numerics;
using Neo.SmartContract.Framework;
using Neo.SmartContract.Framework.Attributes;
using Neo.SmartContract.Framework.Native;
using Neo.SmartContract.Framework.Services;

[ContractPermission("${hash}", "request")]
public class MyConsumer : SmartContract
{
    [InitialValue("${hash}", ContractParameterType.Hash160)]
    private static readonly UInt160 OracleHash = default!;

    public static BigInteger RequestNeoPrice(string encryptedParams)
    {
        string payloadJson = "{\"target_chain\":\"neo_n3\","
            + "\"symbol\":\"TWELVEDATA:NEO-USD\","
            + "\"json_path\":\"price\","
            + "\"encrypted_params\":" + (string)StdLib.JsonSerialize(encryptedParams)
            + "}";

        return (BigInteger)Contract.Call(
            OracleHash, "request", CallFlags.All,
            "privacy_oracle", (ByteString)payloadJson,
            Runtime.ExecutingScriptHash, "onOracleResult");
    }

    public static void OnOracleResult(BigInteger requestId, string requestType,
        bool success, ByteString result, string error)
    {
        ExecutionEngine.Assert(Runtime.CallingScriptHash == OracleHash);
        // Add your result handling here.
    }
}`;
}
