import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { trimString } from './lib-strings.mjs';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const defaultOracleRoot = path.resolve(moduleDir, '..');

function loadJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function loadOptionalJson(filePath) {
  try {
    return loadJson(filePath);
  } catch {
    return null;
  }
}

function withNetworkSuffix(url, network) {
  const normalized = trimString(url).replace(/\/$/, '');
  if (!normalized) return '';
  if (normalized.endsWith(`/${network}`)) return normalized;
  return `${normalized}/${network}`;
}

function compactObject(input) {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

function resolveSupplementalHashes(network, oracleRoot) {
  if (network === 'mainnet') {
    const deployment = loadOptionalJson(
      path.join(oracleRoot, 'examples', 'deployments', 'mainnet.json')
    );
    return {
      saSessionKeyVerifier:
        trimString(
          deployment?.neo_n3?.sa_subdomains?.['sessionkey.smartwallet.neo']?.contract_hash
        ) || trimString(deployment?.neo_n3?.sa_subdomains?.sessionkey?.contract_hash),
      saAddressMarket:
        trimString(deployment?.neo_n3?.sa_address_market_hash) ||
        trimString(deployment?.neo_n3?.sa_subdomains?.['market.smartwallet.neo']?.contract_hash),
      saPaymaster:
        trimString(deployment?.neo_n3?.sa_paymaster_hash) ||
        trimString(deployment?.neo_n3?.sa_subdomains?.['paymaster.smartwallet.neo']?.contract_hash),
    };
  }

  const validation = loadOptionalJson(
    path.join(oracleRoot, 'examples', 'deployments', 'testnet-cross-stack-validation.latest.json')
  );
  return {
    saSessionKeyVerifier: trimString(validation?.shared_testnet_contracts?.sa_session_key_verifier),
    saAddressMarket: trimString(validation?.shared_testnet_contracts?.sa_address_market),
    saPaymaster: trimString(validation?.shared_testnet_contracts?.sa_paymaster),
  };
}

function buildContracts(network, rawRegistry, supplementalHashes) {
  const contracts = rawRegistry?.neo_n3?.contracts || {};
  const saVerifiers = rawRegistry?.neo_n3?.sa_verifiers || {};

  return compactObject({
    saCore: trimString(contracts.smart_account),
    saWeb3AuthVerifier: trimString(saVerifiers.web3auth),
    saSessionKeyVerifier:
      trimString(saVerifiers.session_key) ||
      trimString(saVerifiers.sessionkey) ||
      trimString(supplementalHashes.saSessionKeyVerifier),
    saSocialRecoveryVerifier: trimString(saVerifiers.social_recovery),
    saAddressMarket:
      trimString(contracts.sa_address_market) || trimString(supplementalHashes.saAddressMarket),
    saPaymaster: trimString(contracts.sa_paymaster) || trimString(supplementalHashes.saPaymaster),
    morpheusOracle: trimString(contracts.morpheus_oracle),
    oracleCallbackConsumer: trimString(contracts.oracle_callback_consumer),
    morpheusDatafeed: trimString(contracts.morpheus_datafeed),
    morpheusNeoDid: trimString(contracts.morpheus_neodid),
    matrixNameService: trimString(contracts.matrix_nameservice),
  });
}

function buildDomains(rawRegistry) {
  const domains = rawRegistry?.neo_n3?.domains || {};
  const saSubdomains = rawRegistry?.neo_n3?.sa_subdomains || {};

  return compactObject({
    sa: trimString(domains.morpheus_sa),
    saAlias: trimString(domains.morpheus_sa_alias),
    saCore: trimString(saSubdomains.core),
    saWeb3AuthVerifier: trimString(saSubdomains.web3auth),
    saSessionKeyVerifier: trimString(saSubdomains.session),
    saSocialRecoveryVerifier: trimString(saSubdomains.recovery),
    saAddressMarket: trimString(saSubdomains.market),
    saPaymaster: trimString(saSubdomains.paymaster),
    oracle: trimString(domains.morpheus_oracle),
    callbackConsumer: trimString(domains.morpheus_callback_consumer),
    datafeed: trimString(domains.morpheus_datafeed),
    neodid: trimString(domains.morpheus_neodid),
  });
}

function buildMorpheusRuntime(network, rawRegistry) {
  const nitro = rawRegistry?.nitro ?? {};
  const publicApiUrl = trimString(nitro.public_api_url);
  const edgeUrl = trimString(nitro.edge_public_url);
  const controlPlaneBaseUrl = trimString(nitro.control_plane_url);
  const runtimeUrls = [publicApiUrl, edgeUrl].filter(Boolean);

  return {
    publicApiUrl,
    publicApiUrls: publicApiUrl ? [publicApiUrl] : [],
    runtimeUrl: publicApiUrl,
    runtimeUrls,
    edgeUrl,
    controlPlaneBaseUrl,
    controlPlaneUrl: withNetworkSuffix(controlPlaneBaseUrl, network),
    oracleCvmId: trimString(nitro.cvm_id),
    oracleCvmName: trimString(nitro.cvm_name),
    oracleAttestationExplorerUrl: trimString(nitro.oracle_attestation_explorer_url),
    datafeedCvmId: trimString(nitro.datafeed_cvm_id),
    datafeedCvmName: trimString(nitro.datafeed_cvm_name),
    datafeedProviders: Array.isArray(nitro.datafeed_providers)
      ? nitro.datafeed_providers
          .map((provider) => trimString(provider).toUpperCase())
          .filter(Boolean)
      : [],
    datafeedAttestationExplorerUrl: trimString(nitro.datafeed_attestation_explorer_url),
    neoDidServiceDid: 'did:morpheus:neo_n3:service:neodid',
  };
}

function buildPublicNetworkEntry(network, rawRegistry, oracleRoot) {
  const supplementalHashes = resolveSupplementalHashes(network, oracleRoot);
  return {
    network,
    rpcUrl: trimString(rawRegistry?.neo_n3?.rpc_url),
    networkMagic: Number(rawRegistry?.neo_n3?.network_magic || 0),
    morpheus: buildMorpheusRuntime(network, rawRegistry),
    contracts: buildContracts(network, rawRegistry, supplementalHashes),
    domains: buildDomains(rawRegistry),
  };
}

export function loadPublicNetworkRegistry({ oracleRoot = defaultOracleRoot } = {}) {
  const out = {};
  for (const network of ['mainnet', 'testnet']) {
    const rawRegistry = loadJson(path.join(oracleRoot, 'config', 'networks', `${network}.json`));
    out[network] = buildPublicNetworkEntry(network, rawRegistry, oracleRoot);
  }
  return out;
}
