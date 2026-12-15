import { ResolverScope } from '@/components/ui/ResolverScope';
import { Code2 } from 'lucide-react';
import styles from './compute.module.css';
import { BUILTIN_FUNCTIONS, builtinRequest, oracleExample } from '@/lib/docs-data';
import {
  getNetworkPageConfig,
  type NetworkPageProps,
} from '@/components/dashboard/networkSelection';
import { CodeBlock } from '@/components/ui/CodeBlock';

// Public HTTP edge surface served by the Vercel app. Each row mirrors the
// values declared in the matching route handler (scope / maxRequests / window)
// so this table cannot silently drift from the enforced limits.
const PUBLIC_HTTP_ROUTES = [
  {
    method: 'POST',
    path: '/api/oracle/query',
    rateLimit: '30 / minute / IP',
    desc: 'Off-chain provider fetch + TEE-signed result preview (provider-aware payload resolution).',
  },
  {
    method: 'POST',
    path: '/api/oracle/smart-fetch',
    rateLimit: '20 / minute / IP',
    desc: 'Heuristic provider selection variant of /api/oracle/query.',
  },
  {
    method: 'POST',
    path: '/api/compute/execute',
    rateLimit: '20 / minute / IP',
    desc: 'Requires runtime authorization. Run a builtin or custom-JS compute function inside the enclave. Requires target_chain to be neo_n3 when supplied.',
  },
  {
    method: 'GET',
    path: '/api/feeds/[symbol]',
    rateLimit: 'unmetered (read)',
    desc: 'Latest on-chain quote for one symbol. Select mainnet or testnet with ?network. Legacy provider parameters do not change the source.',
  },
  {
    method: 'GET',
    path: '/api/feeds/status',
    rateLimit: '30 / minute / IP',
    desc: 'Per-pair freshness, age and update limits. Use ?view=status for the compact monitoring response.',
  },
  {
    method: 'GET',
    path: '/api/onchain/aggregate',
    rateLimit: 'unmetered (read)',
    desc: 'Dashboard snapshot with quotes for ?pairs=NEO-USD,GAS-USD. The limit parameter controls only the record list (1–200, default 50). Use view=monitor for independent Oracle fee and feed checks, quotes and runtime status. Check onchainState.partial and each section before use. The monitor omits raw records, provider lists and network configuration.',
  },
];

export default async function DocsApiReference(props: NetworkPageProps) {
  const network = await getNetworkPageConfig(props);
  const oracleDomain = network.oracleDomain || 'unassigned';
  const example = oracleExample(network.name, network.oracleContract);

  return (
    <div className="fade-in">
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '1rem' }}>
        <Code2 size={14} color="var(--neo-green)" />
        <span
          style={{
            fontSize: '0.7rem',
            fontWeight: 800,
            color: 'var(--text-muted)',
            textTransform: 'uppercase',
            letterSpacing: 0,
            fontFamily: 'var(--font-mono)',
          }}
        >
          DEVELOPER REFERENCE
        </span>
      </div>
      <h1>API Reference</h1>

      <p
        className="lead"
        style={{ fontSize: '1.15rem', color: 'var(--text-primary)', marginBottom: '2.5rem' }}
      >
        Integrate a Neo N3 contract, resolve a NeoDID, or look up a compute request body and HTTP
        endpoint.
      </p>

      <h2>1. Smart Contract Interface (Neo N3 C#)</h2>
      {example ? (
        <>
          <p>
            This example calls the Oracle on {network.name} at <code>{network.oracleContract}</code>
            {oracleDomain !== 'unassigned' && (
              <>
                {' '}
                (NeoNS <code>{oracleDomain}</code>)
              </>
            )}
            . Register the consumer for callbacks and fund its Oracle credit before use.
          </p>
          <CodeBlock
            language="csharp"
            title={network.name + ' Oracle'}
            code={example}
            maxHeight="24rem"
            collapsible
          />
        </>
      ) : (
        <p>No Oracle contract is configured for {network.name}.</p>
      )}

      <h2>2. NeoDID Resolution</h2>
      <p>
        NeoDID now also exposes a W3C DID resolution route for public service discovery and subject
        namespaces:
      </p>

      <div
        style={{
          padding: '0',
          overflow: 'hidden',
          marginBottom: '2.5rem',
          background: 'var(--bg-panel)',
          border: '1px solid var(--border-dim)',
          borderRadius: 'var(--ns-radius-sm)',
        }}
      >
        <div
          style={{
            padding: '1rem 1.5rem',
            borderBottom: '1px solid var(--border-dim)',
            display: 'flex',
            alignItems: 'center',
          }}
        >
          <span
            style={{
              fontSize: '0.8rem',
              fontWeight: 800,
              fontFamily: 'var(--font-mono)',
              color: 'var(--text-primary)',
              textTransform: 'uppercase',
              letterSpacing: 0,
            }}
          >
            GET /api/neodid/resolve
          </span>
        </div>
        <div style={{ padding: '1.5rem', background: 'var(--bg-code)', overflowX: 'auto' }}>
          <pre style={{ margin: 0, border: 'none', background: 'transparent' }}>
            <code
              style={{
                fontFamily: 'var(--font-mono)',
                fontSize: '0.8rem',
                lineHeight: 1.6,
                color: 'var(--text-primary)',
              }}
            >{`GET /api/neodid/resolve?did=did:morpheus:neo_n3:service:neodid
Accept: application/ld+json;profile="https://w3id.org/did-resolution"

GET /api/neodid/resolve?did=did:morpheus:neo_n3:vault:6d0656f6dd91469db1c90cc1e574380613f43738&format=document
Accept: application/did+ld+json`}</code>
          </pre>
        </div>
      </div>

      <ResolverScope />
      <p>
        The resolver exposes the public service DID document, TEE verifier JWK, registry anchors,
        and subject namespaces without leaking provider UIDs or nullifiers.
      </p>

      <h2>3. Built-in compute requests</h2>
      <p>
        These JSON examples are request bodies for authorized callers of{' '}
        <code>POST /api/compute/execute</code>. Replace placeholder inputs before use. Custom JS
        compute receives <code>input</code> and <code>helpers</code>; Oracle custom JS receives{' '}
        <code>data</code>, <code>context</code>, and <code>helpers</code>.
      </p>

      <div className={styles.examples}>
        {BUILTIN_FUNCTIONS.map((fn) => (
          <details key={fn.name}>
            <summary>
              <code>{fn.name}</code> <span>{fn.category}</span>
            </summary>
            <p>{fn.desc}</p>
            <p>
              Input · <code>{fn.params}</code>
            </p>
            {fn.template && <p>Template only. Replace the example inputs with your own values.</p>}
            <pre>
              <code>{builtinRequest(fn)}</code>
            </pre>
          </details>
        ))}
      </div>

      <h2>4. Public HTTP API</h2>
      <p>
        The Vercel edge app exposes a small set of public JSON endpoints in front of the enclave.
        All bodies are JSON. POST routes are IP rate-limited; on overflow they return{' '}
        <code>429</code> with <code>{`{ error: "Too many requests", retryAfter }`}</code>. Every
        rate-limited response carries <code>X-RateLimit-Limit</code>,{' '}
        <code>X-RateLimit-Remaining</code>, <code>X-RateLimit-Reset</code> (ISO-8601), and{' '}
        <code>Retry-After</code> (seconds) headers.
      </p>

      <div style={{ overflowX: 'auto', margin: '1.5rem 0' }}>
        <table
          style={{
            width: '100%',
            borderCollapse: 'collapse',
            fontSize: '0.8rem',
            fontFamily: 'var(--font-mono)',
          }}
        >
          <thead>
            <tr style={{ textAlign: 'left', borderBottom: '1px solid var(--border-dim)' }}>
              <th style={{ padding: '0.5rem 0.75rem', color: 'var(--text-muted)' }}>Method</th>
              <th style={{ padding: '0.5rem 0.75rem', color: 'var(--text-muted)' }}>Path</th>
              <th style={{ padding: '0.5rem 0.75rem', color: 'var(--text-muted)' }}>Rate limit</th>
              <th style={{ padding: '0.5rem 0.75rem', color: 'var(--text-muted)' }}>Description</th>
            </tr>
          </thead>
          <tbody>
            {PUBLIC_HTTP_ROUTES.map((route) => (
              <tr
                key={route.path}
                style={{ borderBottom: '1px solid var(--border-dim)', verticalAlign: 'top' }}
              >
                <td style={{ padding: '0.5rem 0.75rem', color: 'var(--accent-purple)' }}>
                  {route.method}
                </td>
                <td style={{ padding: '0.5rem 0.75rem', color: 'var(--neo-green)' }}>
                  {route.path}
                </td>
                <td style={{ padding: '0.5rem 0.75rem', color: 'var(--text-secondary)' }}>
                  {route.rateLimit}
                </td>
                <td
                  style={{
                    padding: '0.5rem 0.75rem',
                    color: 'var(--text-secondary)',
                    fontFamily: 'var(--font-sans)',
                  }}
                >
                  {route.desc}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h3>Reading prices</h3>
      <p>
        Use <code>quotes[&quot;TWELVEDATA:NEO-USD&quot;]</code> in the aggregate response, even when
        the pair falls outside the first page. Only use its numeric <code>price</code> when
        <code> status</code> is <code>ok</code>. A stale quote keeps its display value for
        reference. In the detailed feed status response, check <code>fresh</code> before using
        <code> live.price</code>. Stale rows return <code>null</code> for that field. A missing or
        invalid price counts as unsynced. Check <code>live.error</code> for the reason.
      </p>
      <h3>Degraded / fallback shapes</h3>
      <p>
        When a usable on-chain quote is unavailable, <code>GET /api/feeds/[symbol]</code> responds
        with HTTP <code>200</code> and a degraded envelope (so callers can distinguish &quot;no
        quote&quot; from a request error). The upstream status is also surfaced in the{' '}
        <code>x-morpheus-upstream-status</code> header. Invalid input returns HTTP <code>400</code>{' '}
        with <code>{`{ error: "..." }`}</code>.
      </p>

      <CodeBlock
        language="json"
        title="GET /api/feeds/NEO-USD (degraded)"
        code={`{
  "status": "unavailable",
  "degraded": true,
  "symbol": "NEO-USD",
  "provider": "twelvedata",
  "error": "feed_quote_unavailable",
  "upstream_status": 503
}`}
      />

      <h3>Staleness</h3>
      <p>
        A successful response carries <code>age_seconds</code> and <code>stale_after_seconds</code>{' '}
        so a caller can apply its own, tighter budget. When the on-chain record is older than its
        budget the route returns <code>status: &quot;stale&quot;</code> with{' '}
        <code>cache-control: no-store</code> and <code>x-morpheus-feed-stale: 1</code>. The stale
        envelope deliberately carries{' '}
        <strong>
          no top-level <code>price</code>
        </strong>{' '}
        — the last known numbers are nested under <code>stale_record</code>, so a client that reads{' '}
        <code>price</code> without checking <code>status</code> cannot silently act on an outdated
        quote.
      </p>

      <CodeBlock
        language="json"
        title="GET /api/feeds/NEO-USD (stale)"
        code={`{
  "status": "stale",
  "degraded": true,
  "symbol": "NEO-USD",
  "error": "feed_quote_stale",
  "error_code": "FEED_QUOTE_STALE",
  "upstream_status": 503,
  "age_seconds": 1652577,
  "stale_after_seconds": 2700,
  "timestamp_iso": "2026-07-29T00:46:31.000Z",
  "stale_record": { "price": 2.287, "round_id": "42" }
}`}
      />
    </div>
  );
}
