'use client';

import { Suspense, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { ExternalLink, Fingerprint, Search } from 'lucide-react';
import { CodeBlock } from '@/components/ui/CodeBlock';
import {
  DEFAULT_NEODID_AA_DID,
  DEFAULT_NEODID_SERVICE_DID,
  DEFAULT_NEODID_VAULT_DID,
} from '@/lib/neodid-did-common';
import { resolverUrl, startResolution, type DidFormat, type Resolution } from './resolver';
import styles from './resolver.module.css';

const examples = [
  { label: 'Service DID', value: DEFAULT_NEODID_SERVICE_DID },
  { label: 'Vault DID', value: DEFAULT_NEODID_VAULT_DID },
  { label: 'AA DID', value: DEFAULT_NEODID_AA_DID },
].filter((item) => item.value);

const formats = [
  {
    value: 'resolution',
    label: 'Resolution Object',
    contentType: 'application/ld+json;profile="https://w3id.org/did-resolution"',
  },
  { value: 'document', label: 'DID Document', contentType: 'application/did+ld+json' },
] as const;

function ResolverClient() {
  const params = useSearchParams();
  const activeDid = params.get('did')?.trim() || DEFAULT_NEODID_SERVICE_DID;
  const activeFormat: DidFormat = params.get('format') === 'document' ? 'document' : 'resolution';
  const [did, setDid] = useState(activeDid);
  const [format, setFormat] = useState<DidFormat>(activeFormat);
  const [refresh, setRefresh] = useState(0);
  // A → B → A is a new read even when B hasn't returned. Keep replies
  // attached to a particular navigation or refresh, not just the DID string.
  const request = useMemo(
    () => ({ did: activeDid, format: activeFormat, refresh }),
    [activeDid, activeFormat, refresh]
  );
  const [reply, setReply] = useState<{ request: typeof request; result: Resolution } | null>(null);
  const result = reply?.request === request ? reply.result : null;

  // The URL is the committed query. Editing the text stays local until
  // submission. This effect owns both user requests and browser navigation.
  useEffect(() => {
    setDid(request.did);
    setFormat(request.format);
    return startResolution(request.did, request.format, (result) => setReply({ request, result }));
  }, [request]);

  const trimmed = did.trim();
  const matches = trimmed === activeDid && format === activeFormat;
  const shown = matches ? result : null;
  const loading = matches && !result;

  function resolve(nextDid: string, nextFormat: DidFormat) {
    const value = nextDid.trim();
    if (!value) return;
    setDid(value);
    setFormat(nextFormat);
    if (value === activeDid && nextFormat === activeFormat) {
      if (result) setRefresh((n) => n + 1);
      return;
    }
    // This client-only page has no server data keyed by search params.
    // Keep unrelated navigation parameters without sending them to the API.
    const url = new URL(window.location.href);
    url.searchParams.set('did', value);
    if (nextFormat === 'document') url.searchParams.set('format', 'document');
    else url.searchParams.delete('format');
    window.history.replaceState(null, '', url);
  }

  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <div className={styles.mark}>
          <Fingerprint size={18} aria-hidden /> W3C DID RESOLUTION
        </div>
        <h1>NeoDID Resolver</h1>
        <p>
          Inspect a public DID document or include its resolution metadata. Private identity claims
          stay off-chain.
        </p>
      </header>
      <form
        aria-label="Resolve DID"
        className={styles.panel}
        onSubmit={(event) => {
          event.preventDefault();
          resolve(trimmed, format);
        }}
      >
        <div className={styles.examples}>
          <label htmlFor="resolver-did">DID</label>
          {examples.map((example) => (
            <button
              key={example.value}
              type="button"
              disabled={loading && example.value === trimmed}
              onClick={() => resolve(example.value, format)}
            >
              {example.label}
            </button>
          ))}
        </div>
        <div className={styles.field}>
          <input
            id="resolver-did"
            value={did}
            onChange={(event) => setDid(event.target.value)}
            spellCheck={false}
            autoCapitalize="none"
            autoComplete="off"
            aria-describedby="resolver-scope"
            placeholder={DEFAULT_NEODID_SERVICE_DID}
          />
          <button type="submit" className="btn btn-primary" disabled={!trimmed || loading}>
            <Search size={16} aria-hidden />
            {loading ? 'Resolving…' : shown && !shown.ok ? 'Retry' : 'Resolve'}
          </button>
        </div>
        <div className={styles.tools}>
          <div role="group" aria-label="Response format" className={styles.formats}>
            {formats.map((item) => (
              <button
                type="button"
                key={item.value}
                aria-pressed={format === item.value}
                onClick={() => {
                  if (format === item.value) return;
                  // Changing the view must never submit an unfinished identifier.
                  if (trimmed === activeDid) resolve(trimmed, item.value);
                  else setFormat(item.value);
                }}
              >
                {item.label}
              </button>
            ))}
          </div>
          {trimmed && (
            <a href={resolverUrl(trimmed, format)} target="_blank" rel="noopener noreferrer">
              Raw API <ExternalLink size={15} aria-hidden />
            </a>
          )}
        </div>
        <p id="resolver-scope" className={styles.scope}>
          The resolver uses this Services deployment’s network. The menu selection does not change
          it. Only the DID and format are sent.
        </p>
      </form>
      <section className={styles.result} aria-label="Resolver response" aria-busy={loading}>
        {shown?.ok ? (
          <CodeBlock
            language="json"
            title={formats[activeFormat === 'document' ? 1 : 0].contentType}
            code={JSON.stringify(shown.body, null, 2)}
          />
        ) : shown ? (
          <p className={styles.error} role="alert">
            {shown.message}
          </p>
        ) : (
          <p role="status">
            {loading
              ? 'Resolving the DID…'
              : trimmed
                ? 'Select Resolve to look up this DID.'
                : 'Enter a DID or choose an example.'}
          </p>
        )}
      </section>
      <nav aria-label="NeoDID documentation" className={styles.docs}>
        <Link href="/docs/neodid" prefetch={false}>
          NeoDID Docs <ExternalLink size={15} aria-hidden />
        </Link>
        <Link href="/docs/r/NEODID_DID_METHOD" prefetch={false}>
          DID Method Spec <ExternalLink size={15} aria-hidden />
        </Link>
      </nav>
    </main>
  );
}

export default function NeoDidResolverPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-main" />}>
      <ResolverClient />
    </Suspense>
  );
}
