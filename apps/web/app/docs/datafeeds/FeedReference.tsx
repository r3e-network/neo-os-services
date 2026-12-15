'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useRef, useState } from 'react';
import { getDashboardNetworkConfig } from '@/components/dashboard/networkSelection';
import { CodeBlock } from '@/components/ui/CodeBlock';
import { CopyButton } from '@/components/ui/CopyButton';
import { FeedPairActions } from '@/components/ui/FeedPairActions';
import { filterCatalogPairs } from '@/lib/feed-catalog-search';
import { getAllFeedDescriptors } from '@/lib/feed-defaults';
import { escapeForCSharp } from '@/lib/neo-snippets';
import { getSelectedNetworkKey } from '@/lib/networks';
import styles from './feed-reference.module.css';

const catalog = getAllFeedDescriptors();

export function readExample(pair: string, hash: string, rpc: boolean) {
  if (rpc)
    return JSON.stringify(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'invokefunction',
        params: [hash, 'getLatest', [{ type: 'String', value: pair }]],
      },
      null,
      2
    );

  return `// Pass the configured DataFeed hash from trusted contract code:
// ${hash}
private static BigInteger ReadPrice(UInt160 feedHash, BigInteger maxAgeSeconds)
{
    var record = (object[])Contract.Call(
        feedHash, "getLatest", CallFlags.ReadOnly,
        "${escapeForCSharp(pair)}");
    var timestamp = (BigInteger)record[3];
    BigInteger age = (BigInteger)Runtime.Time / 1000 - timestamp;
    ExecutionEngine.Assert(timestamp > 0 && age >= 0 && age <= maxAgeSeconds,
        "Feed unavailable or stale");
    return (BigInteger)record[2];
}`;
}

// Only the address, links and example depend on the URL. The catalog is
// prerendered and keeps the user's search and selection across network changes.
function NetworkRead({ pair }: { pair: string }) {
  const key = getSelectedNetworkKey(useSearchParams().get('network'));
  const { name, datafeedContract: hash, datafeedDomain } = getDashboardNetworkConfig(key);
  const [rpc, setRpc] = useState(false);
  const source = useRef<HTMLElement>(null);
  if (!hash) return <p role="status">No DataFeed contract is configured for {name}.</p>;
  return (
    <>
      <div className={styles.deployment}>
        <strong>{name} contract</strong>
        <CopyButton
          key={hash}
          code={hash}
          source={source}
          label="contract hash"
          title="Copy contract hash"
        />
        <code ref={source}>{hash}</code>
        {datafeedDomain && <span>NeoNS · {datafeedDomain}</span>}
      </div>
      <FeedPairActions key={pair} pair={pair} network={key}>
        <Link
          prefetch={false}
          data-primary
          href={`/docs/feed-status?network=${key}&pair=${encodeURIComponent(pair)}`}
        >
          Feed status
        </Link>
      </FeedPairActions>
      <div className={styles.examples}>
        <strong>Read example</strong>
        <div role="group" aria-label="Example format">
          <button type="button" aria-pressed={!rpc} onClick={() => setRpc(false)}>
            C#
          </button>
          <button type="button" aria-pressed={rpc} onClick={() => setRpc(true)}>
            JSON-RPC
          </button>
        </div>
      </div>
      <CodeBlock
        code={readExample(pair, hash, rpc)}
        language={rpc ? 'json' : 'csharp'}
        title={pair}
      />
    </>
  );
}

export function FeedReference() {
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState(catalog[0]?.pair);
  const search = useRef<HTMLInputElement>(null);
  const rows = query ? filterCatalogPairs(query).descriptors : catalog;
  const current = rows.find((row) => row.pair === chosen) ?? rows[0];

  return (
    <section data-feed-reference="" className={styles.reference} aria-label="Feed reference">
      <div className={styles.controls}>
        <label>
          <span>
            Find a pair{' '}
            <span role="status">
              {rows.length} of {catalog.length}
            </span>
          </span>
          <input
            type="search"
            placeholder="Bitcoin, FX or C_1"
            ref={search}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        {current && (
          <label>
            Storage key
            <select value={current.pair} onChange={(e) => setChosen(e.target.value)}>
              {rows.map((row) => (
                <option key={row.pair}>{row.pair}</option>
              ))}
            </select>
          </label>
        )}
      </div>
      {!current ? (
        <div className={styles.empty}>
          <span>No matching pairs. Try a name, key or provider symbol.</span>
          <button
            type="button"
            onClick={() => {
              setQuery('');
              search.current?.focus();
            }}
          >
            Clear search
          </button>
        </div>
      ) : (
        <>
          <div className={styles.detail}>
            <div>
              <strong>{current.label}</strong>
              <span>{current.category}</span>
            </div>
            {current.meaning}
            <dl>
              <div>
                <dt>TwelveData</dt>
                <dd>{current.sourceSymbol}</dd>
              </div>
              <div>
                <dt>Unit</dt>
                <dd>{current.unit}</dd>
              </div>
            </dl>
            {current.note && <small>{current.note}</small>}
          </div>
          <Suspense fallback={<p role="status">Loading network…</p>}>
            <NetworkRead pair={current.pair} />
          </Suspense>
        </>
      )}
    </section>
  );
}
