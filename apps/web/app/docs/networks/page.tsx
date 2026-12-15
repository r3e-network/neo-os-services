'use client';

import { memo, Suspense, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { ExternalLink, Globe, Search, X } from 'lucide-react';
import { CopyButton } from '@/components/ui/CopyButton';
import { getSelectedNetworkKey, type NetworkKey } from '@/lib/networks';
import { registrySize, searchRegistry, type RegistryEntry } from '@/lib/network-registry';
import styles from './networks.module.css';

const names = { mainnet: 'Mainnet', testnet: 'Testnet' };

function RegistryValue({ entry, network }: { entry: RegistryEntry; network: NetworkKey }) {
  const source = useRef<HTMLSpanElement>(null);
  const { available, text } = entry[network];
  const label = names[network] + ' ' + entry.label;
  const value = <span ref={source}>{text}</span>;
  return (
    <dl data-network={network}>
      <dt>{names[network]}</dt>
      <dd className={/^(?:0x)?[a-f0-9]{40}$/i.test(text) ? styles.hash : undefined}>
        {available && (
          <CopyButton code={text} source={source} label={label} title={'Copy ' + label} />
        )}
        {!available ? (
          <span className={styles.missing}>{text}</span>
        ) : /^https?:\/\//i.test(text) ? (
          <a href={text} target="_blank" rel="noreferrer">
            {value} <ExternalLink aria-hidden size={13} />
          </a>
        ) : (
          value
        )}
      </dd>
    </dl>
  );
}

const RegistryRow = memo(function RegistryRow({ entry }: { entry: RegistryEntry }) {
  return (
    <div className={styles.row} data-entry={entry.label}>
      <h3>{entry.label}</h3>
      <RegistryValue entry={entry} network="mainnet" />
      <RegistryValue entry={entry} network="testnet" />
    </div>
  );
});

function Notes({ network }: { network: NetworkKey }) {
  return (
    <details className={styles.notes}>
      <summary>Configuration sources and deployment notes</summary>
      <p>
        This registry uses <code>config/networks/mainnet.json</code> and{' '}
        <code>config/networks/testnet.json</code>. The Oracle and DataFeed CVMs are shared across
        networks. The runtime selects a network by configuration and URL path, using{' '}
        <code>/mainnet/*</code> or <code>/testnet/*</code>. The launchers are{' '}
        <code>nitro.request-hub.toml</code> and <code>nitro.feed-hub.toml</code>.
      </p>
      <ul>
        <li>
          The shared kernel inbox is the primary result path. <code>OracleCallbackConsumer</code> is
          an optional external adapter. Example consumer and Feed reader example support validation
          and demo probes.
        </li>
        <li>
          The AA runtime label is the product name. Deployment logs also record raw manifest
          suffixes. Mainnet verifiers and hooks use <code>smartwallet.neo</code> subdomains.{' '}
          <code>aa.morpheus.neo</code> remains a compatibility alias. The testnet core has a
          published hash and no NNS alias.
        </li>
        <li>
          The public NeoDID service DID is <code>did:morpheus:neo_n3:service:neodid</code>. The
          testnet NeoDID registry is unpublished in this configuration.
        </li>
        <li>
          Confidential payloads use <code>X25519-HKDF-SHA256-AES-256-GCM</code>. Check the current
          request fee in the <a href={'/explorer?network=' + network}>{names[network]} Workbench</a>
          .
        </li>
      </ul>
    </details>
  );
}

function Registry() {
  // Both networks stay visible. Switching the active network keeps the user's comparison in place.
  const network = getSelectedNetworkKey(useSearchParams().get('network'));
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const results = searchRegistry(query);
  const count = results.reduce((sum, section) => sum + section.entries.length, 0);
  return (
    <div className={styles.page} data-selected={network}>
      <div className={styles.eyebrow}>
        <Globe aria-hidden size={16} /> Neo N3
        <span>{names[network]} selected</span>
      </div>
      <h1>Networks &amp; Contracts</h1>
      <p>Compare published contract addresses, endpoints and names across both networks.</p>
      <div className={styles.search}>
        <Search aria-hidden size={18} />
        <input
          type="search"
          aria-label="Search network registry"
          placeholder="Search by name, hash or URL"
          value={query}
          ref={input}
          onChange={(event) => setQuery(event.target.value)}
        />
        {query && (
          <button
            type="button"
            aria-label="Clear search"
            onClick={() => {
              setQuery('');
              input.current?.focus();
            }}
          >
            <X size={17} aria-hidden />
          </button>
        )}
      </div>
      <div className={styles.count} role="status">
        {count} of {registrySize} entries
      </div>
      {!count && (
        <div className={styles.empty}>
          <strong>No matching entries</strong>
          <p>Try a shorter address or clear the search to see all entries.</p>
        </div>
      )}
      {results.map(({ title, entries }) => (
        <section key={title} aria-label={title}>
          <h2>{title}</h2>
          <div className={styles.list}>
            {entries.map((entry) => (
              <RegistryRow key={entry.label} entry={entry} />
            ))}
          </div>
        </section>
      ))}
      <Notes network={network} />
    </div>
  );
}

export default function DocsNetworks() {
  return (
    <Suspense fallback={<p role="status">Loading network…</p>}>
      <Registry />
    </Suspense>
  );
}
