import { CheckCircle2, Cpu, Fingerprint, Layers3, Shield, type LucideIcon } from 'lucide-react';
import type { NetworkKey } from '@/lib/networks';

type Step = {
  title: string;
  description: string;
  path: string;
  label: string;
  address?: 'oracleContract' | 'callbackConsumer';
};

type Journey = {
  id: string;
  title: string;
  summary: string;
  icon: LucideIcon;
  requestTypes: string[];
  steps: Step[];
};

const verify: Step = {
  title: 'Verify the result',
  description: 'Compare the returned envelope with the output and attestation hashes.',
  path: '/verifier',
  label: 'Open Verifier',
};

const readback: Step = {
  title: 'Read the result',
  description:
    'Read the kernel inbox or call getCallback(requestId) on the optional example adapter.',
  address: 'callbackConsumer',
  path: '/docs/quickstart',
  label: 'Quickstart',
};

export const journeys: Journey[] = [
  {
    id: 'oracle',
    title: 'Privacy Oracle',
    icon: Shield,
    summary: 'Fetch data from an external API and return the result to your Neo contract.',
    requestTypes: ['privacy_oracle', 'oracle'],
    steps: [
      {
        title: 'Choose a starter',
        description: 'Find a sample payload for a public quote or a private API.',
        path: '/docs/templates',
        label: 'Starter Templates',
      },
      {
        title: 'Build and encrypt',
        description: 'Select the response fields and seal private parameters locally.',
        path: '/docs/studio',
        label: 'Starter Studio',
      },
      {
        title: 'Prepare the on-chain request',
        description:
          'Review the fee and generate the invocation for this network’s Oracle contract.',
        address: 'oracleContract',
        path: '/explorer',
        label: 'Open Workbench',
      },
      readback,
      verify,
    ],
  },
  {
    id: 'compute',
    title: 'Privacy Compute',
    icon: Cpu,
    summary: 'Run a built-in function or custom JavaScript or WASM inside the enclave.',
    requestTypes: ['compute'],
    steps: [
      {
        title: 'Choose a function',
        description: 'Compare built-in operations with custom scripts for your inputs.',
        path: '/docs/use-cases',
        label: 'Use Cases',
      },
      {
        title: 'Build a compute payload',
        description: 'Start with encrypted modular arithmetic or select another function.',
        path: '/docs/studio',
        label: 'Starter Studio',
      },
      {
        title: 'Prepare the on-chain request',
        description:
          'Open Private Compute to review the package for this network’s Oracle contract.',
        address: 'oracleContract',
        path: '/explorer',
        label: 'Open Workbench',
      },
      readback,
      verify,
    ],
  },
  {
    id: 'zero_code',
    title: 'Zero-Code Test',
    icon: Layers3,
    summary: 'Try a request with the example callback adapter before deploying your own contract.',
    requestTypes: ['privacy_oracle', 'compute'],
    steps: [
      {
        title: 'Pick a preset',
        description: 'Try a public quote, a private API, a boolean check or a compute example.',
        path: '/docs/studio',
        label: 'Starter Studio',
      },
      {
        title: 'Choose where to read the result',
        description: 'Use the kernel inbox or configure onOracleResult on the example adapter.',
        address: 'callbackConsumer',
        path: '/docs/templates',
        label: 'Templates',
      },
      {
        title: 'Check the fee credit',
        description: 'Review the current request fee before funding your Neo N3 Oracle credit.',
        path: '/docs/quickstart',
        label: 'Quickstart',
      },
      {
        title: 'Prepare the request',
        description: 'Review the generated parameters for NeoLine or JSON-RPC.',
        path: '/explorer',
        label: 'Open Workbench',
      },
      verify,
    ],
  },
  {
    id: 'verify',
    title: 'Verify a Result',
    icon: CheckCircle2,
    summary: 'Compare your callback or worker response with the attestation report.',
    requestTypes: [],
    steps: [
      {
        title: 'Collect the envelope',
        description: 'Save the callback result bytes or the worker response JSON.',
        path: '/docs/quickstart',
        label: 'Quickstart',
      },
      {
        title: 'Look up the attestation',
        description: 'Search this network by hash or paste the response into the verifier.',
        path: '/verifier',
        label: 'Open Verifier',
      },
      {
        title: 'Compare the hashes',
        description: 'Check output_hash, attestation_hash and the report_data prefix.',
        path: '/docs/verifier',
        label: 'Attestation Spec',
      },
      {
        title: 'Confirm the deployment',
        description:
          'Compare the app ID and compose hash with the published network configuration.',
        path: '/docs/networks',
        label: 'Networks',
      },
      {
        title: 'Record the result',
        description:
          'Save the request ID, transaction hash and verification report in your application.',
        path: '/docs/api-reference',
        label: 'API Reference',
      },
    ],
  },
  {
    id: 'neodid',
    title: 'NeoDID',
    icon: Fingerprint,
    summary: 'Explore identity binding, public DID documents and action or recovery tickets.',
    requestTypes: ['neodid_bind', 'neodid_action_ticket', 'neodid_recovery_ticket'],
    steps: [
      {
        title: 'Read the model',
        description: 'Learn how the registry, nullifiers and DID method work together.',
        path: '/docs/neodid',
        label: 'NeoDID Docs',
      },
      {
        title: 'Inspect a DID',
        description: 'Resolve the public DID document for a service or subject.',
        path: '/launchpad/neodid-resolver',
        label: 'Open Resolver',
      },
      {
        title: 'Choose a flow',
        description: 'Compare identity binding, action tickets and recovery tickets.',
        path: '/docs/use-cases',
        label: 'Use Cases',
      },
      {
        title: 'Locate the identity workspace',
        description: 'The live Web3Auth studio has moved. Review the available options.',
        path: '/launchpad/neodid-live',
        label: 'Studio Notice',
      },
      {
        title: 'Prepare the on-chain request',
        description: 'Choose the NeoDID request type that matches your flow.',
        path: '/docs/neodid',
        label: 'Oracle Flow',
      },
      {
        title: 'Register or consume',
        description: 'Review how applications store binding commitments and consume tickets.',
        path: '/docs/r/AA_SOCIAL_RECOVERY',
        label: 'Recovery Spec',
      },
    ],
  },
];

export function selectedJourney(goal: string | null) {
  return journeys.find((item) => item.id === goal) ?? journeys[0];
}

export function goalUrl(href: string, goal: string) {
  const url = new URL(href);
  const selection = selectedJourney(goal);
  if (selection === journeys[0]) url.searchParams.delete('goal');
  else url.searchParams.set('goal', selection.id);
  return url;
}

export function stepHref(path: string, network: NetworkKey, journey: Journey) {
  const query = new URLSearchParams({ network });
  if (journey.id === 'compute' && (path === '/explorer' || path === '/docs/studio'))
    query.set('workflow', 'compute');
  return path + '?' + query;
}
