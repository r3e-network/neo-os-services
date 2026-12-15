'use client';

import { memo, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useCatalogPair, selectPair } from './useCatalogPair';
import { Activity, ArrowRight, ChevronDown, Globe, Search, Zap } from 'lucide-react';
import { FeedPairActions } from '@/components/ui/FeedPairActions';
import { filterCatalogPairs } from '@/lib/feed-catalog-search';
import {
  CANONICAL_FEED_PROVIDER_PREFIX,
  DEFAULT_FEED_SYMBOLS,
  type FeedDescriptor,
} from '@/lib/feed-defaults';
import type { NetworkKey } from '@/lib/networks';
import { BUILTIN_PROVIDER_CATALOG } from '@/lib/provider-catalog';
import styles from './providers.module.css';

export function ProvidersTab({ network }: { network: NetworkKey }) {
  const [searchTerm, setSearchTerm] = useState('');
  const preferredPair = useCatalogPair();
  const search = useRef<HTMLInputElement>(null);
  const { symbols, descriptors } = useMemo(() => filterCatalogPairs(searchTerm), [searchTerm]);
  const selectedPair = symbols.includes(preferredPair) ? preferredPair : symbols[0];
  const descriptor = descriptors.find((item) => item.pair === selectedPair);

  return (
    <div className="fade-up workflow-editor workflow-catalog">
      <header className="workflow-heading">
        <div>
          <h2>Data Catalog</h2>
          <p>Browse price pairs and built-in adapters.</p>
        </div>
        <a
          href="https://twelvedata.com/stocks"
          target="_blank"
          rel="noopener noreferrer"
          className="workbench-resource"
        >
          <Globe size={14} /> Explore TwelveData
        </a>
      </header>
      <section className={styles.catalog} aria-label="Price pairs">
        <div className={styles.toolbar}>
          <h3 className={styles.title}>
            <Activity size={16} aria-hidden />
            <span aria-live="polite">
              Pairs ({symbols.length} of {DEFAULT_FEED_SYMBOLS.length})
            </span>
          </h3>
          <label className={styles.search}>
            <Search size={16} aria-hidden />
            <input
              className="neo-input"
              ref={search}
              value={searchTerm}
              onChange={(event) => setSearchTerm(event.target.value)}
              onBlur={() => {
                if (symbols.length === 1) selectPair(symbols[0]);
              }}
              type="search"
              placeholder="Bitcoin, BTC/USD, FX…"
              aria-label="Search pairs"
            />
          </label>
        </div>
        {selectedPair ? (
          <>
            <div className={styles.selection}>
              <div className={styles.heading}>
                <strong>{descriptor?.label || 'Storage key'}</strong>
                {descriptor && <span>{descriptor.category}</span>}
              </div>
              <code aria-label="Storage key">{selectedPair}</code>
              {descriptor && (
                <>
                  <dl>
                    <div>
                      <dt>TwelveData symbol</dt>
                      <dd>{descriptor.sourceSymbol}</dd>
                    </div>
                    <div>
                      <dt>On-chain unit</dt>
                      <dd>{descriptor.unit}</dd>
                    </div>
                  </dl>
                  <p>{descriptor.meaning}</p>
                  {descriptor.note && <p>{descriptor.note}</p>}
                </>
              )}
              <FeedPairActions key={selectedPair} pair={selectedPair} network={network}>
                <Link
                  data-primary
                  href={`/docs/feed-status?network=${network}&pair=${encodeURIComponent(selectedPair)}`}
                  prefetch={false}
                  onClick={() => selectPair(selectedPair)}
                >
                  Feed status <ArrowRight size={14} aria-hidden />
                </Link>
              </FeedPairActions>
            </div>
            <div className={styles.pairs} role="group" aria-label="Choose a pair">
              {symbols.map((symbol) => (
                <button
                  key={symbol}
                  type="button"
                  title={symbol}
                  aria-pressed={selectedPair === symbol}
                  onClick={() => selectPair(symbol)}
                >
                  {symbol.replace(CANONICAL_FEED_PROVIDER_PREFIX, '')}
                </button>
              ))}
            </div>
          </>
        ) : (
          <div role="status" className={styles.empty}>
            <strong>No matching pairs</strong>
            <span>Try a symbol, asset name or category.</span>
            <button
              type="button"
              className="workflow-retry"
              onClick={() => {
                setSearchTerm('');
                search.current?.focus();
              }}
            >
              Clear search
            </button>
          </div>
        )}
      </section>

      {descriptors.length > 0 && <PairTable descriptors={descriptors} />}
      <CatalogAdapters />
      <section className={styles.guide}>
        <h3>Canonical Storage Key</h3>
        <p>
          Use <code>TWELVEDATA:&lt;PAIR&gt;</code> in contracts and requests. Copy the full key from
          the selected pair above. A provider symbol such as <code>XBR/USD</code> can differ from
          its on-chain key.
        </p>
        <h3>Custom URL Construction</h3>
        <p>
          For other REST APIs, choose <strong>Custom URL</strong> in{' '}
          <strong>Oracle Requests</strong>. Build the payload locally, encrypt secret fields, then
          submit through the on-chain Oracle contract.
        </p>
      </section>
    </div>
  );
}

// The selected pair is always visible. Build the full comparison table only
// when opened and keep it in sync with the same filtered set as the picker.
function PairTable({ descriptors }: { descriptors: FeedDescriptor[] }) {
  const [open, setOpen] = useState(false);
  return (
    <details className={styles.reference} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        Canonical Pair Table ({descriptors.length})
        <ChevronDown size={16} aria-hidden />
      </summary>
      {open && (
        <table>
          <thead>
            <tr>
              <th>Pair</th>
              <th>Meaning</th>
              <th>TwelveData</th>
              <th>Unit</th>
            </tr>
          </thead>
          <tbody>
            {descriptors.map((item) => (
              <tr key={item.pair}>
                <th scope="row">{item.pair}</th>
                <td>{item.meaning}</td>
                <td data-label="TwelveData">{item.sourceSymbol}</td>
                <td data-label="Unit">{item.unit}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </details>
  );
}

const CatalogAdapters = memo(function CatalogAdapters() {
  return (
    <section className={styles.adapters}>
      <h3 className={styles.title}>
        <Zap size={16} aria-hidden /> Built-in Adapters
      </h3>
      {BUILTIN_PROVIDER_CATALOG.map((provider) => (
        <div className={styles.adapter} key={provider.id}>
          <div className={styles.heading}>
            <strong>{provider.id.toUpperCase()}</strong>
            <span>Native</span>
          </div>
          <p>{provider.description}</p>
          <dl>
            <div>
              <dt>Supports</dt>
              <dd>{provider.supports.join(', ')}</dd>
            </div>
            <div>
              <dt>Access</dt>
              <dd>{provider.auth === 'none' ? 'Public' : 'Encrypted Key'}</dd>
            </div>
          </dl>
        </div>
      ))}
    </section>
  );
});
