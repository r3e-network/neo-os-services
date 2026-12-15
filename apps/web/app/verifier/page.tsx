'use client';

import { Suspense, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { ClipboardList, FileSearch, ShieldCheck, FileText } from 'lucide-react';
import { Card } from '@/components/ui/Card';
import { Skeleton } from '@/components/ui/Skeleton';
import { EmptyStateArt } from '@/components/illustrations';
import { getSelectedNetworkKey, type NetworkKey } from '@/lib/networks';
import {
  isValidLookupHash,
  lookupAttestation,
  runVerification,
} from '@/lib/attestation-verifier-client';
import styles from './verifier.module.css';

/** What /api/attestation/verify says about the enclave image behind a document. */
interface MeasurementReport {
  verdict: 'reproducible-match' | 'measured-but-unreproducible' | 'mismatch';
  detail: string;
}

const MEASUREMENT_LABELS: Record<MeasurementReport['verdict'], { label: string; color: string }> = {
  'reproducible-match': { label: 'Reproducible match', color: 'var(--neo-green)' },
  'measured-but-unreproducible': {
    label: 'Measured but unreproducible',
    color: 'var(--warning)',
  },
  mismatch: { label: 'Mismatch', color: 'var(--error)' },
};

function readMeasurement(body: unknown): MeasurementReport | null {
  const measurement = (body as { measurement?: unknown } | null)?.measurement;
  if (!measurement || typeof measurement !== 'object') return null;
  const { verdict, detail } = measurement as { verdict?: unknown; detail?: unknown };
  if (typeof verdict !== 'string' || !Object.hasOwn(MEASUREMENT_LABELS, verdict)) return null;
  return {
    verdict: verdict as MeasurementReport['verdict'],
    detail: typeof detail === 'string' ? detail : '',
  };
}

function VerifierSelection() {
  const search = useSearchParams();
  const network = getSelectedNetworkKey(search.get('network'));
  const hash = search.get('attestation_hash')?.trim() || '';
  // A different URL selection owns a fresh form, including during Back/Forward.
  return (
    <VerifierPageClient key={network + ':' + hash} network={network} initialLookupHash={hash} />
  );
}

function VerifierPageClient({
  network,
  initialLookupHash,
}: {
  network: NetworkKey;
  initialLookupHash: string;
}) {
  const [attestationJson, setAttestationJson] = useState('{}');
  const [expectedPayloadJson, setExpectedPayloadJson] = useState('');
  const [expectedOutputHash, setExpectedOutputHash] = useState('');
  const [expectedAttestationHash, setExpectedAttestationHash] = useState('');
  const [expectedComposeHash, setExpectedComposeHash] = useState('');
  const [expectedAppId, setExpectedAppId] = useState('');
  const [expectedInstanceId, setExpectedInstanceId] = useState('');
  const [result, setResult] = useState<string>('');
  const [report, setReport] = useState<Record<string, unknown> | null>(null);
  const measurement = readMeasurement(report);
  const [isVerifying, setIsVerifying] = useState(false);
  const [lookupHash, setLookupHash] = useState(initialLookupHash);
  const [isLookingUp, setIsLookingUp] = useState(Boolean(initialLookupHash));
  const [status, setStatus] = useState('');
  const [attempt, retry] = useState(0);
  const manualRequest = useRef<AbortController | null>(null);
  const busy = isLookingUp || isVerifying;
  const loadingSelection = isLookingUp && lookupHash.trim() === initialLookupHash;
  const networkLabel = network === 'mainnet' ? 'Mainnet' : 'Testnet';

  useEffect(() => () => manualRequest.current?.abort(), []);

  useEffect(() => {
    if (!initialLookupHash) return;
    const request = new AbortController();
    const { signal } = request;
    async function run() {
      // Let a discarded StrictMode mount cancel before dispatch.
      await Promise.resolve();
      if (signal.aborted) return;
      setIsLookingUp(true);
      setReport(null);
      setStatus('Searching recent records…');
      setResult('');
      setAttestationJson('{}');
      setExpectedPayloadJson('');
      setExpectedOutputHash('');
      setExpectedAttestationHash(isValidLookupHash(initialLookupHash) ? initialLookupHash : '');
      setExpectedComposeHash('');
      setExpectedAppId('');
      setExpectedInstanceId('');
      try {
        const { data, input, message } = await lookupAttestation(
          initialLookupHash,
          network,
          signal
        );
        if (signal.aborted) return;
        if (!input) {
          setStatus(message);
          setResult(JSON.stringify(data, null, 2));
          return;
        }
        setAttestationJson(JSON.stringify(input.attestation, null, 2));
        setExpectedOutputHash(input.expectedOutputHash);
        setExpectedAttestationHash(input.expectedAttestationHash);
        setExpectedComposeHash(input.expectedComposeHash);
        setExpectedAppId(input.expectedAppId);
        setExpectedInstanceId(input.expectedInstanceId);
        setStatus(message + ' Verifying…');
        const verification = await runVerification(input, signal);
        if (signal.aborted) return;
        setStatus(message);
        setReport(verification);
        setResult(JSON.stringify({ lookup: data, verification }, null, 2));
      } catch (error) {
        if (signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        setStatus(message);
        setResult(JSON.stringify({ error: message }, null, 2));
      } finally {
        if (!signal.aborted) setIsLookingUp(false);
      }
    }
    void run();
    return () => request.abort();
  }, [network, initialLookupHash, attempt]);

  async function verifyManually() {
    const request = new AbortController();
    manualRequest.current = request;
    setResult('');
    setStatus('');
    setIsVerifying(true);
    setReport(null);
    try {
      let parsedAttestation: unknown;
      let parsedPayload: unknown;
      try {
        parsedAttestation = JSON.parse(attestationJson);
      } catch {
        throw new Error('Invalid JSON in Attestation field — check syntax');
      }
      if (expectedPayloadJson.trim()) {
        try {
          parsedPayload = JSON.parse(expectedPayloadJson);
        } catch {
          throw new Error('Invalid JSON in Expected Payload field — check syntax');
        }
      }
      const body = await runVerification(
        {
          attestation: parsedAttestation,
          expectedPayload: parsedPayload,
          expectedOutputHash,
          expectedAttestationHash,
          expectedComposeHash,
          expectedAppId,
          expectedInstanceId,
        },
        request.signal
      );
      if (request.signal.aborted) return;
      setReport(body);
      setResult(JSON.stringify(body, null, 2));
    } catch (error) {
      if (request.signal.aborted) return;
      setResult(
        JSON.stringify(
          {
            error: error instanceof Error ? error.message : String(error),
          },
          null,
          2
        )
      );
    } finally {
      manualRequest.current = null;
      if (!request.signal.aborted) setIsVerifying(false);
    }
  }

  function submitLookup() {
    const hash = lookupHash.trim();
    if (hash === initialLookupHash) {
      retry((n) => n + 1);
      return;
    }
    const url = new URL(window.location.href);
    url.searchParams.set('network', network);
    url.searchParams.set('attestation_hash', hash);
    window.history.replaceState(null, '', url);
  }

  return (
    <>
      <div
        className="container oracle-tool-page"
        style={{ padding: 'calc(72px + 1.25rem) 0 3rem' }}
      >
        <Card
          className="oracle-tool-hero-card"
          style={{ marginBottom: '1.25rem', borderLeft: '4px solid var(--neo-green)' }}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'flex-start',
              gap: '2rem',
            }}
          >
            <div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  marginBottom: '0.75rem',
                }}
              >
                <ShieldCheck size={16} color="var(--neo-green)" />
                <span
                  style={{
                    fontSize: '0.7rem',
                    fontWeight: 800,
                    color: 'var(--neo-green)',
                    letterSpacing: 0,
                    fontFamily: 'var(--font-mono)',
                    textTransform: 'uppercase',
                  }}
                >
                  TEE Verification
                </span>
              </div>
              <h1
                style={{
                  fontSize: '2rem',
                  fontWeight: 900,
                  letterSpacing: 0,
                  marginBottom: '0.5rem',
                }}
              >
                Attestation Verifier
              </h1>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem' }}>
                Paste a worker response, on-chain callback envelope, or raw TEE attestation JSON and
                verify hash binding, report-data prefix, compose hash, app id, instance id, and the
                Nitro enclave measurement.
              </p>
            </div>
            <ShieldCheck size={48} color="var(--neo-green)" />
          </div>
        </Card>

        <Card className="oracle-tool-card" style={{ marginBottom: '1rem' }}>
          <div className={styles.lookup}>
            <div className={styles.heading}>
              <label htmlFor="lookup-hash">
                <FileSearch size={18} aria-hidden />
                Attestation lookup
              </label>
              <span>{networkLabel}</span>
            </div>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                submitLookup();
              }}
            >
              <input
                id="lookup-hash"
                className="neo-input"
                value={lookupHash}
                onChange={(event) => setLookupHash(event.target.value)}
                placeholder="0x attestation hash"
                aria-label="Attestation hash"
                autoComplete="off"
                spellCheck={false}
                required
                pattern="\s*0x[0-9a-fA-F]{64}\s*"
                title="Enter a 32-byte hash starting with 0x."
              />
              <button
                className="btn-ata"
                type="submit"
                disabled={isVerifying || loadingSelection || !lookupHash.trim()}
              >
                {loadingSelection ? 'Querying...' : 'Lookup'}
              </button>
            </form>
            <div className={styles.status} role="status" data-testid="lookup-status">
              {status ? (
                <span>
                  {isValidLookupHash(initialLookupHash) && (
                    <code>
                      {initialLookupHash.slice(0, 8)}…{initialLookupHash.slice(-6)}
                    </code>
                  )}{' '}
                  {status}
                </span>
              ) : (
                !result &&
                !busy && (
                  <span>
                    Enter a 32-byte hash to look up the latest 100 logs and 200 feed updates.
                  </span>
                )
              )}
              {isVerifying && <span>Verifying your input…</span>}
              {report && (
                <strong
                  className={report.full_attestation_ok === false ? styles.warning : undefined}
                >
                  {report.full_attestation_ok === false
                    ? 'Full verification failed'
                    : 'Verification report available'}
                </strong>
              )}
              {result && <a href="#verification-result">View details</a>}
            </div>
          </div>
        </Card>

        <fieldset
          className={`grid grid-2 oracle-tool-grid ${styles.inputs}`}
          style={{ gap: '1rem', marginBottom: '1rem' }}
          disabled={busy}
          aria-label="Verification inputs"
          onChange={() => {
            setReport(null);
            setStatus('');
            setResult('');
          }}
        >
          <Card className="oracle-tool-card">
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: '1rem',
              }}
            >
              <div>
                <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 800 }}>
                  Worker / Callback / Attestation JSON
                </h3>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.8rem' }}>
                  Paste a full worker response or raw tee_attestation object.
                </p>
              </div>
              <ClipboardList size={20} color="var(--neo-green)" />
            </div>
            <textarea
              className="code-editor"
              aria-label="Worker response or attestation JSON"
              value={attestationJson}
              onChange={(event) => setAttestationJson(event.target.value)}
              style={{ minHeight: '300px' }}
              placeholder='{ "verification": { "attestation_hash": "...", "tee_attestation": { ... } } }'
            />
          </Card>

          <Card className="oracle-tool-card">
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: '1rem',
              }}
            >
              <div>
                <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 800 }}>
                  Verification Inputs
                </h3>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.8rem' }}>
                  Optional expectations for stronger verification.
                </p>
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              <div>
                <label
                  htmlFor="expected-payload"
                  className="form-label"
                  style={{
                    display: 'block',
                    marginBottom: '0.35rem',
                    fontSize: '0.75rem',
                    color: 'var(--text-secondary)',
                    fontFamily: 'var(--font-mono)',
                  }}
                >
                  Expected Payload
                </label>
                <textarea
                  id="expected-payload"
                  className="code-editor"
                  value={expectedPayloadJson}
                  onChange={(event) => setExpectedPayloadJson(event.target.value)}
                  style={{ minHeight: '80px' }}
                  placeholder='{ "result": true }'
                />
              </div>
              <div>
                <label
                  htmlFor="expected-output-hash"
                  className="form-label"
                  style={{
                    display: 'block',
                    marginBottom: '0.35rem',
                    fontSize: '0.75rem',
                    color: 'var(--text-secondary)',
                    fontFamily: 'var(--font-mono)',
                  }}
                >
                  Expected Output Hash
                </label>
                <input
                  id="expected-output-hash"
                  className="neo-input"
                  value={expectedOutputHash}
                  onChange={(event) => setExpectedOutputHash(event.target.value)}
                  placeholder="0x..."
                />
              </div>
              <div>
                <label
                  htmlFor="expected-attestation-hash"
                  className="form-label"
                  style={{
                    display: 'block',
                    marginBottom: '0.35rem',
                    fontSize: '0.75rem',
                    color: 'var(--text-secondary)',
                    fontFamily: 'var(--font-mono)',
                  }}
                >
                  Expected Attestation Hash
                </label>
                <input
                  id="expected-attestation-hash"
                  className="neo-input"
                  value={expectedAttestationHash}
                  onChange={(event) => setExpectedAttestationHash(event.target.value)}
                  placeholder="0x..."
                />
              </div>
              <div>
                <label
                  htmlFor="expected-compose-hash"
                  className="form-label"
                  style={{
                    display: 'block',
                    marginBottom: '0.35rem',
                    fontSize: '0.75rem',
                    color: 'var(--text-secondary)',
                    fontFamily: 'var(--font-mono)',
                  }}
                >
                  Expected Compose Hash
                </label>
                <input
                  id="expected-compose-hash"
                  className="neo-input"
                  value={expectedComposeHash}
                  onChange={(event) => setExpectedComposeHash(event.target.value)}
                  placeholder="0x..."
                />
              </div>
              <div>
                <label
                  htmlFor="expected-app-id"
                  className="form-label"
                  style={{
                    display: 'block',
                    marginBottom: '0.35rem',
                    fontSize: '0.75rem',
                    color: 'var(--text-secondary)',
                    fontFamily: 'var(--font-mono)',
                  }}
                >
                  Expected App ID
                </label>
                <input
                  id="expected-app-id"
                  className="neo-input"
                  value={expectedAppId}
                  onChange={(event) => setExpectedAppId(event.target.value)}
                  placeholder="morpheus-v1"
                />
              </div>
              <div>
                <label
                  htmlFor="expected-instance-id"
                  className="form-label"
                  style={{
                    display: 'block',
                    marginBottom: '0.35rem',
                    fontSize: '0.75rem',
                    color: 'var(--text-secondary)',
                    fontFamily: 'var(--font-mono)',
                  }}
                >
                  Expected Instance ID
                </label>
                <input
                  id="expected-instance-id"
                  className="neo-input"
                  value={expectedInstanceId}
                  onChange={(event) => setExpectedInstanceId(event.target.value)}
                  placeholder="instance-001"
                />
              </div>

              <button className="btn-ata" disabled={busy} onClick={verifyManually}>
                {isVerifying ? 'Verifying...' : 'Run Verification'}
              </button>
            </div>
          </Card>
        </fieldset>

        <Card className="oracle-tool-card">
          <div
            id="verification-result"
            className={styles.report}
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: '1rem',
            }}
          >
            <div>
              <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 800 }}>Verification Result</h3>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.8rem' }}>
                Hash binding for output_hash, attestation_hash, and report_data. A Nitro attestation
                document is also checked against the AWS Nitro root, and its PCRs against the newest
                committed release that anybody can rebuild from source.
              </p>
            </div>
            <FileText size={20} color="var(--text-secondary)" />
          </div>
          {measurement ? (
            <p
              data-testid="measurement-verdict"
              style={{
                margin: '0 0 1rem',
                padding: '0.75rem 1rem',
                borderLeft: `3px solid ${MEASUREMENT_LABELS[measurement.verdict].color}`,
                background: 'var(--bg-panel)',
                fontSize: '0.85rem',
              }}
            >
              <strong style={{ color: MEASUREMENT_LABELS[measurement.verdict].color }}>
                Measurement: {MEASUREMENT_LABELS[measurement.verdict].label}.
              </strong>{' '}
              {measurement.detail}
            </p>
          ) : null}
          {result ? (
            <pre
              aria-live="polite"
              style={{
                background: 'var(--bg-panel)',
                border: '1px solid var(--border-dim)',
                borderRadius: 'var(--ns-radius-sm)',
                padding: '1rem',
                fontSize: '0.8rem',
                fontFamily: 'var(--font-mono)',
                color: 'var(--text-primary)',
                overflow: 'auto',
                maxHeight: '400px',
                whiteSpace: 'pre-wrap',
              }}
            >
              {result}
            </pre>
          ) : (
            <div
              aria-live="polite"
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                textAlign: 'center',
                padding: '2rem 1.5rem',
                background: 'var(--bg-panel)',
                border: '1px solid var(--border-dim)',
                borderRadius: 'var(--ns-radius-sm)',
                color: 'var(--text-muted)',
              }}
            >
              <EmptyStateArt size={172} title="Awaiting verification input" />
              <p
                style={{
                  fontSize: '0.85rem',
                  marginTop: '0.75rem',
                  fontFamily: 'var(--font-mono)',
                }}
              >
                {busy ? 'Checking attestation…' : 'Awaiting verification input...'}
              </p>
            </div>
          )}
        </Card>
      </div>
    </>
  );
}

export default function VerifierPage() {
  return (
    <Suspense
      fallback={
        <div className="container" style={{ padding: 'calc(72px + 2rem) 0' }}>
          <Skeleton height="200px" style={{ marginBottom: '1.5rem' }} />
          <div className="grid grid-2" style={{ gap: '1.5rem' }}>
            <Skeleton height="400px" />
            <Skeleton height="400px" />
          </div>
        </div>
      }
    >
      <VerifierSelection />
    </Suspense>
  );
}
