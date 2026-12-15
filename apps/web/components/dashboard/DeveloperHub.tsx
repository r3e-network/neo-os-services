'use client';

import { useRef, useState } from 'react';
import { ChevronDown, Code2, Workflow, BookOpen, Terminal, Search } from 'lucide-react';
import {
  oracleExample,
  builtinRequest,
  matchingBuiltins,
  AUTOMATION_PATTERNS,
  BUILTIN_FUNCTIONS,
  SECURITY_CONCEPTS,
} from '@/lib/docs-data';
import type { NetworkKey } from '@/lib/networks';
import { CopyButton } from '../ui/CopyButton';
import { getDashboardNetworkConfig } from './networkSelection';
import styles from './developer-hub.module.css';

const sections = [
  { label: 'Oracle', icon: Code2 },
  { label: 'Compute', icon: Terminal },
  { label: 'Automation', icon: Workflow },
  { label: 'Trust', icon: BookOpen },
] as const;

function Snippet({ label, code }: { label: string; code: string }) {
  const source = useRef<HTMLElement>(null);
  return (
    <div className={styles.snippet}>
      <div className={styles.toolbar}>
        <strong>{label}</strong>
        <CopyButton key={code} code={code} label={label} source={source} />
      </div>
      <pre tabIndex={0} aria-label={label}>
        <code ref={source}>{code}</code>
      </pre>
    </div>
  );
}

function ComputeReference() {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const matches = matchingBuiltins(query);

  // Allow manual collapse, but open a unique search match on the first keystroke that narrows it down.
  const expanded = open ?? (matches.length === 1 ? matches[0].name : null);

  function search(value: string) {
    setQuery(value);
    setOpen(null);
  }

  return (
    <section>
      <h3>Built-in compute</h3>
      <p>
        JSON bodies for authorized calls to <code>/api/compute/execute</code>.
      </p>
      <div className={styles.search}>
        <Search size={17} aria-hidden />
        <input
          ref={input}
          type="search"
          aria-label="Search functions, categories or parameters"
          placeholder="Function or parameter"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        {query && (
          <button
            type="button"
            aria-label="Clear search"
            onClick={() => {
              search('');
              input.current?.focus();
            }}
          >
            Clear
          </button>
        )}
      </div>
      <small role="status">
        {matches.length} of {BUILTIN_FUNCTIONS.length} functions
      </small>
      {!matches.length && (
        <p>
          No functions found. Try a name like <code>hash</code> or a parameter like{' '}
          <code>modulus</code>.
        </p>
      )}
      {matches.map((fn) => (
        <article key={fn.name} className={styles.row}>
          <button
            type="button"
            aria-expanded={expanded === fn.name}
            onClick={() => setOpen(expanded === fn.name ? '' : fn.name)}
          >
            <code>{fn.name}</code>
            <span>{fn.category}</span>
            <ChevronDown aria-hidden size={16} />
          </button>
          {expanded === fn.name && (
            <div className={styles.detail}>
              <p>{fn.desc}</p>
              <p>
                Input · <code>{fn.params}</code>
              </p>
              {fn.template && (
                <p>Template only. Replace the example inputs with your own values.</p>
              )}
              <Snippet label={fn.name + ' JSON'} code={builtinRequest(fn)} />
            </div>
          )}
        </article>
      ))}
    </section>
  );
}

export function DeveloperHub({ network }: { network: NetworkKey }) {
  const [active, setActive] = useState<(typeof sections)[number]['label']>('Oracle');
  const { name, oracleContract } = getDashboardNetworkConfig(network);
  const example = active === 'Oracle' ? oracleExample(name, oracleContract) : null;
  return (
    <div className={styles.hub}>
      <div className={styles.navigation} role="group" aria-label="Developer references">
        {sections.map(({ label, icon: Icon }) => (
          <button
            type="button"
            key={label}
            aria-pressed={active === label}
            onClick={() => setActive(label)}
          >
            <Icon size={16} aria-hidden />
            {label}
          </button>
        ))}
      </div>
      {active === 'Oracle' && (
        <section>
          <h3>Oracle integration</h3>
          <p>
            Request the NEO price with a sealed payload. Register the consumer for callbacks and
            fund its Oracle credit before use.
          </p>
          {example ? (
            <Snippet label={name + ' · C#'} code={example} />
          ) : (
            <p role="status">No Oracle contract is configured for {name}.</p>
          )}
        </section>
      )}
      {active === 'Compute' && <ComputeReference />}
      {active === 'Automation' && (
        <section>
          <h3>Automation blueprints</h3>
          <p>
            These JSON fragments illustrate the workflow. Set the trigger values and complete the
            execution details before use.
          </p>
          {AUTOMATION_PATTERNS.map((p) => (
            <article key={p.title} className={styles.card}>
              <h4>{p.title}</h4>
              <p>{p.desc}</p>
              {p.steps.map((step) => (
                <p key={step}>{step}</p>
              ))}
              <Snippet label={p.trigger + ' JSON'} code={JSON.stringify(p.config, null, 2)} />
            </article>
          ))}
        </section>
      )}
      {active === 'Trust' && (
        <section>
          <h3>Trust model</h3>
          {SECURITY_CONCEPTS.map((c) => (
            <article key={c.title} className={styles.card}>
              <h4>{c.title}</h4>
              <p>{c.desc}</p>
            </article>
          ))}
        </section>
      )}
    </div>
  );
}
