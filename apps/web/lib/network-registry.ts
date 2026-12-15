import { networkRegistry, type NetworkKey } from './networks';

type Network = (typeof networkRegistry)[NetworkKey];
type RegistryValue = string | number | null | undefined;
type Unavailable = 'unassigned' | 'unpublished' | 'deployment-specific';

export function registryValue(input: RegistryValue, fallback: Unavailable = 'unassigned') {
  const value = String(input ?? '').trim();
  const available =
    !!value && !['unassigned', 'unpublished', 'deployment-specific'].includes(value);
  return { text: value || fallback, available };
}

function entry(
  label: string,
  read: (network: Network) => RegistryValue,
  testnetFallback?: Unavailable
) {
  const mainnet = registryValue(read(networkRegistry.mainnet));
  const testnet = registryValue(read(networkRegistry.testnet), testnetFallback);
  return {
    label,
    mainnet,
    testnet,
    search: [label, mainnet.text, testnet.text].join(' ').toLowerCase(),
  };
}

export type RegistryEntry = ReturnType<typeof entry>;

// Keep each pair together when matching an address or endpoint on just one network.
const sections = [
  {
    title: 'Contracts',
    entries: [
      entry('MorpheusOracle', (n) => n.neo_n3.contracts.morpheus_oracle),
      entry('MorpheusDataFeed', (n) => n.neo_n3.contracts.morpheus_datafeed),
      entry('NeoDIDRegistry', (n) => n.neo_n3.contracts.morpheus_neodid, 'unpublished'),
      entry(
        'OracleCallbackConsumer (optional)',
        (n) => n.neo_n3.contracts.oracle_callback_consumer
      ),
      entry('Example consumer', (n) => n.neo_n3.examples.oracle_callback_consumer),
      entry('Feed reader example', (n) => n.neo_n3.examples.feed_reader),
    ],
  },
  {
    title: 'Endpoints',
    entries: [
      entry('Neo N3 RPC', (n) => n.neo_n3.rpc_url),
      entry('Neo N3 network magic', (n) => n.neo_n3.network_magic),
      entry('Oracle Runtime URL', (n) => n.nitro.public_api_url),
      entry('Edge Runtime URL', (n) => n.nitro.edge_public_url),
      entry('Control Plane URL', (n) => n.nitro.control_plane_url),
    ],
  },
  {
    title: 'Attestation',
    entries: [
      entry('Oracle CVM ID', (n) => n.nitro.cvm_id),
      entry('Oracle CVM Name', (n) => n.nitro.cvm_name),
      entry('Oracle Attestation Explorer', (n) => n.nitro.oracle_attestation_explorer_url),
      entry('Datafeed CVM ID', (n) => n.nitro.datafeed_cvm_id),
      entry('Datafeed CVM Name', (n) => n.nitro.datafeed_cvm_name),
      entry('Datafeed Attestation Explorer', (n) => n.nitro.datafeed_attestation_explorer_url),
    ],
  },
  {
    title: 'Account integration',
    entries: [
      entry('AbstractAccount', (n) => n.neo_n3.contracts.abstract_account),
      entry('AA runtime label', (n) => n.neo_n3.aa_runtime.display_name),
      entry('AA ABI generation', (n) => n.neo_n3.aa_runtime.abi_generation),
      entry('AA Web3AuthVerifier', (n) => n.neo_n3.aa_verifiers.web3auth, 'deployment-specific'),
      entry(
        'AA RecoveryVerifier',
        (n) => n.neo_n3.aa_verifiers.social_recovery,
        'deployment-specific'
      ),
    ],
  },
  {
    title: 'Domains',
    entries: [
      entry('Oracle NNS', (n) => n.neo_n3.domains.morpheus_oracle),
      entry('DataFeed NNS', (n) => n.neo_n3.domains.morpheus_datafeed),
      entry('NeoDID NNS', (n) => n.neo_n3.domains.morpheus_neodid),
      entry('AA NNS', (n) => n.neo_n3.domains.morpheus_aa),
      entry('AA Alias NNS', (n) => n.neo_n3.domains.morpheus_aa_alias),
      entry('AA Core NNS', (n) => n.neo_n3.aa_subdomains.core),
      entry('AA Web3Auth NNS', (n) => n.neo_n3.aa_subdomains.web3auth),
      entry('AA Recovery NNS', (n) => n.neo_n3.aa_subdomains.recovery),
      entry('AA Tee NNS', (n) => n.neo_n3.aa_subdomains.tee),
      entry('AA Session NNS', (n) => n.neo_n3.aa_subdomains.session),
      entry('AA MultiSig NNS', (n) => n.neo_n3.aa_subdomains.multisig),
    ],
  },
];

export const registrySize = sections.reduce((sum, section) => sum + section.entries.length, 0);

export function searchRegistry(query: string) {
  const term = query.trim().toLowerCase();
  if (!term) return sections;
  const words = term.split(/\s+/);
  return sections
    .map(({ title, entries }) => ({
      title,
      entries: entries.filter(({ search }) => words.every((word) => search.includes(word))),
    }))
    .filter(({ entries }) => entries.length);
}
