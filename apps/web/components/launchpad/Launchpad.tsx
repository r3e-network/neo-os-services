'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { ArrowRight, Network } from 'lucide-react';
import { ContractAddress } from '@/components/ui/ContractAddress';
import { getDashboardNetworkConfig } from '@/components/dashboard/networkSelection';
import { NetworkView } from '@/components/ui/NetworkView';
import type { NetworkKey } from '@/lib/networks';
import { goalUrl, journeys, selectedJourney, stepHref } from './journeys';
import styles from './launchpad.module.css';

function Guide({ network }: { network: NetworkKey }) {
  const config = getDashboardNetworkConfig(network);
  const journey = selectedJourney(useSearchParams().get('goal'));
  const JourneyIcon = journey.icon;
  return (
    <>
      <header className={styles.header}>
        <h1>Launchpad</h1>
        <span>
          <Network size={15} aria-hidden />
          {config.name}
        </span>
      </header>
      <div className={styles.guides}>
        <div className={styles.goals} role="group" aria-label="Choose your goal">
          {journeys.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={item === journey}
                onClick={() => {
                  if (item !== journey)
                    window.history.replaceState(null, '', goalUrl(window.location.href, item.id));
                }}
              >
                <Icon size={18} aria-hidden />
                {item.title}
              </button>
            );
          })}
        </div>
        <section className={styles.path} aria-labelledby="journey-title">
          <div className={styles.summary} aria-live="polite">
            <JourneyIcon size={140} aria-hidden strokeWidth={1.3} />
            <h2 id="journey-title">{journey.title}</h2>
            <p>{journey.summary}</p>
            <div className={styles.types}>
              <span>{journey.steps.length} steps</span>
              {journey.requestTypes.map((type) => (
                <code key={type}>{type}</code>
              ))}
            </div>
          </div>
          <ol key={journey.id}>
            {journey.steps.map((step, index) => (
              <li key={step.title}>
                <span className={styles.index} aria-hidden>
                  {index + 1}
                </span>
                <div>
                  <h3>{step.title}</h3>
                  <p>{step.description}</p>
                  {step.address && config[step.address] && (
                    <ContractAddress
                      key={config[step.address]}
                      className={styles.address}
                      value={config[step.address]}
                    />
                  )}
                </div>
                <Link href={stepHref(step.path, network, journey)} prefetch={false}>
                  {step.label}
                  <ArrowRight size={15} aria-hidden />
                </Link>
              </li>
            ))}
          </ol>
        </section>
      </div>
    </>
  );
}

export function Launchpad({ embedded = false }: { embedded?: boolean }) {
  return (
    <div className={embedded ? styles.embedded : styles.standalone} data-launchpad="">
      <NetworkView view={Guide} />
    </div>
  );
}
