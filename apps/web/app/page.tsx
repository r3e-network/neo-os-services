import Link from 'next/link';
import { Activity, ArrowRight, BookOpen, CheckCircle2, KeyRound, Rocket } from 'lucide-react';

import { Dashboard, WorkbenchLink } from '@/components/dashboard';
import { ContractAddress } from '@/components/ui/ContractAddress';
import { getSelectedNetwork, getSelectedNetworkKey } from '@/lib/networks';

const validationItems = [
  'Local encryption before payload submission',
  'On-chain Oracle.request package generation',
  'NEP-21 wallet submission after network verification',
  'Callback readback and verifier templates',
];

type HomePageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

function firstSearchValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function getNetworkSummary(networkOverride?: string) {
  const key = getSelectedNetworkKey(networkOverride);
  const network = getSelectedNetwork(key);

  return {
    key,
    name: network.network === 'mainnet' ? 'Neo N3 Mainnet' : 'Neo N3 Testnet',
    oracle: network.neo_n3?.contracts?.morpheus_oracle || '',
  };
}

export default async function HomePage({ searchParams }: HomePageProps) {
  const resolvedSearchParams = (await searchParams) ?? {};
  const network = getNetworkSummary(firstSearchValue(resolvedSearchParams.network));
  const networkQuery = `?network=${network.key}`;

  return (
    <div className="workbench-home">
      <section className="workbench-focus-band">
        <div className="container">
          <div className="workbench-focus-grid">
            <div className="workbench-hero-copy">
              <div className="workbench-title">
                <img src="/brand/neo-mascot.svg" alt="" aria-hidden width={84} height={84} />
                <h1>NeoOS Oracle Workbench</h1>
              </div>
              <p>
                Prepare oracle requests, build private compute payloads and explore price feeds on
                Neo N3.
              </p>
              <nav className="workbench-hero-actions" aria-label="Primary workbench actions">
                <WorkbenchLink />
                <Link href={`/launchpad${networkQuery}`} prefetch={false}>
                  <Rocket size={16} aria-hidden /> Launchpad
                </Link>
                <Link href={`/docs/api-reference${networkQuery}`} prefetch={false}>
                  <BookOpen size={16} aria-hidden /> API Reference
                </Link>
              </nav>
            </div>

            <aside className="workbench-status-panel" aria-label="Deployment reference">
              <div className="workbench-status-header">
                <strong>{network.name}</strong>
                <span className="workbench-status-pill" data-configured={Boolean(network.oracle)}>
                  <Activity size={13} aria-hidden />
                  {network.oracle ? 'Configured' : 'Not configured'}
                </span>
              </div>
              <div>
                <span className="workbench-contract-label">Oracle contract</span>
                {network.oracle ? (
                  <ContractAddress
                    key={network.key}
                    className="workbench-contract-strip"
                    value={network.oracle}
                  />
                ) : (
                  <p>Not configured</p>
                )}
              </div>
              <details className="workbench-reference-details">
                <summary>Deployment reference</summary>
                <div className="workbench-validation-list">
                  {validationItems.map((item) => (
                    <div key={item} className="workbench-validation-row">
                      <CheckCircle2 size={16} />
                      <span>{item}</span>
                    </div>
                  ))}
                </div>
                <Link href={`/docs/networks${networkQuery}`} prefetch={false}>
                  Networks &amp; Contracts <ArrowRight size={14} aria-hidden />
                </Link>
              </details>
            </aside>
          </div>
        </div>
      </section>

      <section
        id="oracle-workbench"
        className="workbench-dashboard-section"
        aria-label="NeoOS Oracle Workbench"
        tabIndex={-1}
      >
        <div className="container">
          <Dashboard key={network.key} network={network.key} />
        </div>
      </section>

      <section className="workbench-support-section">
        <div className="container workbench-support-grid">
          <Link
            href={`/verifier${networkQuery}`}
            prefetch={false}
            className="workbench-support-link"
          >
            <KeyRound size={18} />
            <span>
              <strong>Verifier</strong>
              <small>Check result envelopes and attestation hashes.</small>
            </span>
          </Link>
          <Link href={`/status${networkQuery}`} prefetch={false} className="workbench-support-link">
            <Activity size={18} />
            <span>
              <strong>Runtime Status</strong>
              <small>Inspect public health and runtime catalog metadata.</small>
            </span>
          </Link>
          <Link
            href={`/launchpad${networkQuery}`}
            prefetch={false}
            className="workbench-support-link"
          >
            <ArrowRight size={18} />
            <span>
              <strong>Launchpad</strong>
              <small>Start from curated oracle, compute, and NeoDID flows.</small>
            </span>
          </Link>
        </div>
      </section>
    </div>
  );
}
