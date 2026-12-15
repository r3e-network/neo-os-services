'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Boxes, ArrowRight, ArrowDown, ArrowUp } from 'lucide-react';
import type { NetworkKey } from '@/lib/networks';
import { NetworkView } from '@/components/ui/NetworkView';
import {
  useOracleReadiness,
  type OracleWorkspace,
} from '@/components/dashboard/useOracleReadiness';
import { StudioOutput } from './StudioOutput';
import {
  defaultPatch,
  finishSeal,
  flows,
  needsSeal,
  presetSettings,
  studioPayload,
  type StudioFlow,
  type Sealing,
} from './studio';
import styles from './studio.module.css';
import { encryptJsonWithOraclePublicKey } from '@/lib/browser-encryption';
import { getDashboardNetworkConfig } from '@/components/dashboard/networkSelection';
import { getReadinessAccent } from '@/components/dashboard/oracleReadiness';
import { PresetBar, type PresetId } from './PresetBar';
import { RequestTypePanel } from './RequestTypePanel';
import { SealedBlobPanel } from './SealedBlobPanel';
import { EncryptionErrorBanner } from './EncryptionErrorBanner';
import { SnippetIssuesBanner } from './SnippetIssuesBanner';
import { KeyMetaPanels } from './KeyMetaPanels';
import { ZeroCodeTestModePanel } from './ZeroCodeTestModePanel';
import { CallbackReadbackPanel } from './CallbackReadbackPanel';
import { NeoLineManualEntryPanel } from './NeoLineManualEntryPanel';
import { NeoN3CallArgumentsPanel } from './NeoN3CallArgumentsPanel';
const neoGasHash = '0xd2a4cff31913016155e38e474a2c06d08be276cf';

function isHash160(value: string) {
  return /^0x[0-9a-fA-F]{40}$/.test(value.trim());
}

function isNeoMethodName(value: string) {
  return /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(value.trim());
}

type StarterStudioProps = { workspace: OracleWorkspace; embedded?: boolean };

// The embedded form shares the dashboard's fee request across tab changes.
// Standalone docs remount the form when the selected network changes.
export function StarterStudio(props: Partial<StarterStudioProps>) {
  if (props.workspace) return <StudioForm workspace={props.workspace} embedded={props.embedded} />;
  return <NetworkView view={StandaloneStudio} />;
}

function StandaloneStudio({ network }: { network: NetworkKey }) {
  const workspace = useOracleReadiness(network, 'studio');
  const initialFlow =
    useSearchParams().get('workflow') === 'compute' ? 'compute_encrypted' : 'oracle_provider';
  return <StudioForm key={initialFlow} workspace={workspace} initialFlow={initialFlow} />;
}

function StudioForm({
  embedded = false,
  workspace,
  initialFlow = 'oracle_provider',
}: StarterStudioProps & { initialFlow?: 'oracle_provider' | 'compute_encrypted' }) {
  const {
    network: selectedNetworkKey,
    oracleState,
    oracleStateStatus,
    retry,
    oracleKeyMeta,
    oracleKeyStatus,
    retryMetadata,
    setStudioNeedsMetadata,
  } = workspace;
  const selectedNetworkConfig = getDashboardNetworkConfig(selectedNetworkKey);
  const universalConsumer = selectedNetworkConfig.callbackConsumer;
  const [flow, setFlow] = useState<StudioFlow>(initialFlow);
  const settings = useRef<HTMLHeadingElement>(null);
  const output = useRef<HTMLHeadingElement>(null);
  const [symbol, setSymbol] = useState('TWELVEDATA:NEO-USD');
  const [customUrl, setCustomUrl] = useState('');
  const [jsonPath, setJsonPath] = useState('price');
  const [targetChain, setTargetChain] = useState('neo_n3');
  const [sealRequested, setSealRequested] = useState(true);
  const useEncrypted = needsSeal(flow, sealRequested);
  const [useScript, setUseScript] = useState(false);
  const [script, setScript] = useState('');
  const [manualCallbackHash, setManualCallbackHash] = useState(
    selectedNetworkConfig.callbackConsumer
  );
  const [manualCallbackMethod, setManualCallbackMethod] = useState('onOracleResult');
  const [editedPatch, setEditedPatch] = useState<string | null>(null);
  const confidentialJson = useMemo(
    () => editedPatch ?? defaultPatch(flow, useScript, script),
    [editedPatch, flow, useScript, script]
  );
  const [sealing, setSealing] = useState<Sealing | null>(null);
  const key = oracleKeyStatus.level === 'ready' ? oracleKeyMeta?.public_key : null;
  const current = sealing?.key === key && useEncrypted ? sealing : null;
  const encryptedBlob = current?.blob || '';
  const isEncrypting = current?.pending === true;
  const encryptionError = current?.error;

  useEffect(() => {
    if (useEncrypted) return;
    // The shared Workbench reader may still serve other tabs. Restore its
    // Studio default on unmount, and leave the fee reader untouched.
    setStudioNeedsMetadata(false);
    return () => setStudioNeedsMetadata(true);
  }, [useEncrypted, setStudioNeedsMetadata]);

  useEffect(() => {
    setSealing((active) => (active?.key === key ? active : null));
  }, [key]);

  function changeFlow(next: StudioFlow) {
    setFlow(next);
    setEditedPatch(null);
    setSealing(null);
  }

  function applyPreset(preset: PresetId) {
    const next = presetSettings(preset);
    changeFlow(next.flow);
    setTargetChain('neo_n3');
    setSealRequested(next.sealed);
    setUseScript(next.useScript);
    setScript('');
    if (next.flow === 'oracle_provider') {
      setSymbol('TWELVEDATA:NEO-USD');
      setJsonPath('price');
    } else if (next.flow === 'oracle_custom') {
      setCustomUrl('');
      setJsonPath('');
    }
  }

  async function encryptPatch() {
    if (!key || isEncrypting) return;
    const request: Sealing = { key, pending: true };
    setSealing(request);
    try {
      const blob = await encryptJsonWithOraclePublicKey(key, confidentialJson);
      setSealing((active) => finishSeal(active, request, { blob }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setSealing((active) => finishSeal(active, request, { error: message }));
    }
  }

  const generated = useMemo(
    () =>
      studioPayload({
        customUrl,
        encryptedBlob,
        flow,
        jsonPath,
        script,
        symbol,
        targetChain,
        useEncrypted,
        useScript,
      }),
    [customUrl, encryptedBlob, flow, jsonPath, script, symbol, targetChain, useEncrypted, useScript]
  );

  const normalizedCallbackHash = manualCallbackHash.trim();
  const normalizedCallbackMethod = manualCallbackMethod.trim();
  const callbackHashForSnippet = isHash160(normalizedCallbackHash)
    ? normalizedCallbackHash
    : '<valid 0x-prefixed Hash160 callback contract>';
  const callbackMethodForSnippet = isNeoMethodName(normalizedCallbackMethod)
    ? normalizedCallbackMethod
    : '<validCallbackMethod>';
  const snippetIssues = useMemo(() => {
    const issues: string[] = [];
    if (!isHash160(normalizedCallbackHash)) {
      issues.push(
        'Enter a 0x-prefixed 20-byte callback contract hash before using wallet or RPC snippets.'
      );
    }
    if (!isNeoMethodName(normalizedCallbackMethod)) {
      issues.push('Enter a callback method name using letters, numbers, or underscores.');
    }
    if (useEncrypted && oracleKeyStatus.level !== 'ready') {
      issues.push('Wait for a verified public key before using encrypted snippets.');
    } else if (useEncrypted && !encryptedBlob) {
      issues.push('Encrypt the confidential patch before submitting an encrypted flow.');
    }
    if (oracleStateStatus.level !== 'ready') {
      issues.push(`${oracleStateStatus.label}: ${oracleStateStatus.detail}`);
    }
    return issues;
  }, [
    encryptedBlob,
    normalizedCallbackHash,
    normalizedCallbackMethod,
    oracleKeyStatus,
    oracleStateStatus,
    useEncrypted,
  ]);

  const oracleContract = oracleState?.contract || selectedNetworkConfig.oracleContract;
  const oracleDomain = oracleState?.domain || selectedNetworkConfig.oracleDomain;
  const requestFeeDisplay = oracleState?.request_fee_display || 'unverified';
  const readinessMessages = [oracleStateStatus, ...(useEncrypted ? [oracleKeyStatus] : [])].filter(
    (status) => status.level !== 'ready'
  );
  const readinessAccent = getReadinessAccent(readinessMessages);
  const retryFee = oracleStateStatus.level === 'blocked' || oracleStateStatus.level === 'warning';
  const retryKey = useEncrypted && oracleKeyStatus.level === 'blocked';
  return (
    <div data-studio="" className={[embedded ? 'fade-up' : 'fade-in', styles.studio].join(' ')}>
      {!embedded && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '1rem' }}>
            <Boxes size={14} color="var(--neo-green)" />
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
              INTERACTIVE STARTER STUDIO
            </span>
          </div>
          <h1>Starter Studio</h1>
        </>
      )}

      {embedded ? (
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-end',
            borderBottom: '1px solid var(--border-dim)',
            paddingBottom: '1rem',
            marginBottom: '2rem',
          }}
        >
          <div>
            <h2
              style={{
                fontSize: '2rem',
                fontWeight: 900,
                letterSpacing: 0,
                marginBottom: '0.5rem',
              }}
            >
              Starter Studio
            </h2>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.95rem' }}>
              Choose a user flow, encrypt locally if needed, then generate payload JSON and Neo N3
              request snippets instantly.
            </p>
          </div>
        </div>
      ) : (
        <p
          className="lead"
          style={{
            fontSize: '1.1rem',
            color: 'var(--text-primary)',
            marginBottom: '2.5rem',
            lineHeight: 1.6,
          }}
        >
          Choose a preset, edit the fields and preview a Neo N3 request. This tool does not submit
          transactions.
        </p>
      )}

      {readinessMessages.length > 0 && (
        <div
          role="status"
          className="card-industrial"
          style={{
            padding: '1.25rem 1.5rem',
            borderLeft: `4px solid ${readinessAccent}`,
            marginBottom: '1.5rem',
          }}
        >
          <div style={{ display: 'grid', gap: '0.75rem' }}>
            {readinessMessages.map((status) => (
              <p
                key={status.label}
                style={{ margin: 0, color: 'var(--text-secondary)', lineHeight: 1.7 }}
              >
                <strong style={{ color: 'var(--text-primary)' }}>{status.label}:</strong>{' '}
                {status.detail}
              </p>
            ))}
            {(retryFee || retryKey) && (
              <button
                type="button"
                className="btn btn-secondary"
                style={{ justifySelf: 'start' }}
                onClick={() => {
                  if (retryFee) retry();
                  if (retryKey) retryMetadata();
                }}
              >
                Retry status
              </button>
            )}
          </div>
        </div>
      )}

      <div className="card-industrial" style={{ padding: '1rem 1.25rem', marginBottom: '1.5rem' }}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            gap: '1rem',
            flexWrap: 'wrap',
          }}
        >
          <span style={{ color: 'var(--text-secondary)' }}>
            Network: <code>{selectedNetworkConfig.name}</code>
          </span>
          <span style={{ color: 'var(--text-secondary)' }}>
            Oracle: <code>{oracleDomain || oracleContract || 'unverified'}</code>
          </span>
          <div role="status" style={{ color: 'var(--text-secondary)' }}>
            Fee: <code>{requestFeeDisplay}</code>
            {oracleState?.observed_at && (
              <div className="workflow-fee-check">
                <time dateTime={oracleState.observed_at} title={oracleState.observed_at}>
                  Checked {oracleState.observed_at.slice(11, 19)} UTC
                </time>
                <button type="button" className="workflow-retry" onClick={retry}>
                  Refresh fee
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      <PresetBar onApplyPreset={applyPreset} />
      <button type="button" className={styles.jump} onClick={() => output.current?.focus()}>
        <ArrowDown size={16} aria-hidden /> View output
      </button>

      <div
        className="grid"
        style={{
          gap: '2rem',
          alignItems: 'start',
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 24rem), 1fr))',
          overflowWrap: 'anywhere',
        }}
      >
        <div className={'card-industrial ' + styles.panel}>
          <h3 tabIndex={-1} ref={settings}>
            1. Configure Flow
          </h3>

          <div style={{ display: 'grid', gap: '1rem' }}>
            <label>
              <div
                style={{
                  marginBottom: '0.35rem',
                  color: 'var(--text-secondary)',
                  fontSize: '0.85rem',
                }}
              >
                Flow
              </div>
              <select
                className="neo-select"
                value={flow}
                onChange={(event) => changeFlow(event.target.value as StudioFlow)}
              >
                {Object.entries(flows).map(([id, label]) => (
                  <option value={id} key={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>

            <label>
              <div
                style={{
                  marginBottom: '0.35rem',
                  color: 'var(--text-secondary)',
                  fontSize: '0.85rem',
                }}
              >
                Target Chain
              </div>
              <select
                className="neo-select"
                value={targetChain}
                onChange={(event) => setTargetChain(event.target.value)}
              >
                <option value="neo_n3">Neo N3</option>
              </select>
            </label>

            {flow === 'oracle_provider' && (
              <>
                <label>
                  <div
                    style={{
                      marginBottom: '0.35rem',
                      color: 'var(--text-secondary)',
                      fontSize: '0.85rem',
                    }}
                  >
                    Source
                  </div>
                  <div
                    className="badge-outline"
                    style={{
                      minHeight: '44px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    Provider inferred from pair prefix
                  </div>
                </label>
                <label>
                  <div
                    style={{
                      marginBottom: '0.35rem',
                      color: 'var(--text-secondary)',
                      fontSize: '0.85rem',
                    }}
                  >
                    Canonical Pair Key
                  </div>
                  <input
                    className="neo-input"
                    value={symbol}
                    onChange={(event) => {
                      setSealing(null);
                      setSymbol(event.target.value);
                    }}
                  />
                </label>
              </>
            )}

            {flow === 'oracle_custom' && (
              <label>
                <div
                  style={{
                    marginBottom: '0.35rem',
                    color: 'var(--text-secondary)',
                    fontSize: '0.85rem',
                  }}
                >
                  Custom URL
                </div>
                <input
                  className="neo-input"
                  value={customUrl}
                  onChange={(event) => {
                    setSealing(null);
                    setCustomUrl(event.target.value);
                  }}
                />
              </label>
            )}

            {(flow === 'oracle_provider' || flow === 'oracle_custom') && !useEncrypted && (
              <>
                <label>
                  <div
                    style={{
                      marginBottom: '0.35rem',
                      color: 'var(--text-secondary)',
                      fontSize: '0.85rem',
                    }}
                  >
                    JSON Path
                  </div>
                  <input
                    className="neo-input"
                    value={jsonPath}
                    onChange={(event) => setJsonPath(event.target.value)}
                  />
                </label>
                <label
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '10px',
                    color: 'var(--text-secondary)',
                    fontSize: '0.9rem',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={useScript}
                    onChange={(event) => setUseScript(event.target.checked)}
                  />
                  Enable custom JS reduction
                </label>
                {useScript && (
                  <textarea
                    className="code-editor"
                    aria-label="Reduction script"
                    value={script}
                    onChange={(event) => setScript(event.target.value)}
                    style={{ minHeight: '140px' }}
                  />
                )}
                {useScript && (
                  <div
                    style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', lineHeight: 1.6 }}
                  >
                    If the inline script is too large for the on-chain payload, move it into a Neo
                    N3 contract getter and place a <code>script_ref</code> object into the
                    confidential JSON patch instead.
                  </div>
                )}
              </>
            )}

            <label
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
                color: 'var(--text-secondary)',
                fontSize: '0.9rem',
              }}
            >
              <input
                type="checkbox"
                checked={useEncrypted}
                disabled={flow === 'compute_encrypted'}
                onChange={(event) => {
                  setSealing(null);
                  setSealRequested(event.target.checked);
                }}
              />
              Seal sensitive fields before submission
            </label>
            {flow === 'compute_encrypted' && (
              <p className={styles.hint}>
                This preset requires a sealed payload. Fill in the base, exponent and modulus in the
                JSON patch.
              </p>
            )}
            {useEncrypted && useScript && flow === 'oracle_custom' && (
              <p className={styles.hint}>
                Add the process function to the script field in the JSON patch for your boolean
                check.
              </p>
            )}

            <label>
              <div
                style={{
                  marginBottom: '0.35rem',
                  color: 'var(--text-secondary)',
                  fontSize: '0.85rem',
                }}
              >
                Direct Wallet Callback Hash
              </div>
              <textarea
                className={'neo-input ' + styles.hash}
                rows={2}
                spellCheck={false}
                autoCapitalize="none"
                value={manualCallbackHash}
                onChange={(event) => setManualCallbackHash(event.target.value)}
                aria-invalid={!isHash160(normalizedCallbackHash)}
                style={
                  !isHash160(normalizedCallbackHash)
                    ? { borderColor: 'rgba(239, 68, 68, 0.65)' }
                    : undefined
                }
              />
            </label>

            <label>
              <div
                style={{
                  marginBottom: '0.35rem',
                  color: 'var(--text-secondary)',
                  fontSize: '0.85rem',
                }}
              >
                Direct Wallet Callback Method
              </div>
              <input
                className="neo-input"
                value={manualCallbackMethod}
                onChange={(event) => setManualCallbackMethod(event.target.value)}
                aria-invalid={!isNeoMethodName(normalizedCallbackMethod)}
                style={
                  !isNeoMethodName(normalizedCallbackMethod)
                    ? { borderColor: 'rgba(239, 68, 68, 0.65)' }
                    : undefined
                }
              />
            </label>

            {useEncrypted && (
              <>
                <KeyMetaPanels oracleKeyMeta={oracleKeyMeta} keyStatus={oracleKeyStatus} />

                <label>
                  <div
                    style={{
                      marginBottom: '0.35rem',
                      color: 'var(--text-secondary)',
                      fontSize: '0.85rem',
                    }}
                  >
                    Confidential JSON Patch
                  </div>
                  <textarea
                    className="code-editor"
                    value={confidentialJson}
                    onChange={(event) => {
                      setSealing(null);
                      setEditedPatch(event.target.value);
                    }}
                    style={{ minHeight: '180px' }}
                  />
                </label>

                <div
                  style={{
                    display: 'flex',
                    gap: '0.75rem',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                  }}
                >
                  <button
                    className="btn-ata"
                    onClick={() => void encryptPatch()}
                    disabled={isEncrypting || !key}
                    title={oracleKeyStatus.level !== 'ready' ? oracleKeyStatus.detail : undefined}
                    style={{ justifyContent: 'center' }}
                  >
                    {isEncrypting ? 'Encrypting...' : 'Encrypt Patch Locally'}
                  </button>
                </div>

                {encryptionError && <EncryptionErrorBanner message={encryptionError} />}

                {encryptedBlob && <SealedBlobPanel blob={encryptedBlob} />}
              </>
            )}
          </div>
        </div>

        <div className={'card-industrial ' + styles.panel} data-studio-output="">
          <h3 tabIndex={-1} ref={output}>
            2. Preview output
          </h3>
          <div className={styles.output}>
            {snippetIssues.length > 0 && <SnippetIssuesBanner issues={snippetIssues} />}
            <RequestTypePanel requestType={generated.requestType} />
            <StudioOutput
              generated={generated}
              oracleContract={oracleContract}
              callbackHash={callbackHashForSnippet}
              callbackMethod={callbackMethodForSnippet}
            />
            <button type="button" className={styles.jump} onClick={() => settings.current?.focus()}>
              <ArrowUp size={16} aria-hidden /> Edit settings
            </button>
            <details className={styles.notes}>
              <summary>Wallet entry and call arguments</summary>
              <NeoLineManualEntryPanel
                oracleHash={oracleContract}
                requestType={generated.requestType}
                callbackHash={callbackHashForSnippet}
                callbackMethod={callbackMethodForSnippet}
              />

              <NeoN3CallArgumentsPanel
                requestType={generated.requestType}
                callbackHash={callbackHashForSnippet}
                callbackMethod={callbackMethodForSnippet}
                requestFeeDisplay={requestFeeDisplay}
              />
            </details>
            <details className={styles.notes}>
              <summary>Test mode and callback readback</summary>
              <ZeroCodeTestModePanel
                universalConsumer={universalConsumer}
                oracleHash={oracleContract}
                environmentLabel={selectedNetworkConfig.label}
                neoGasHash={neoGasHash}
              />

              <CallbackReadbackPanel
                network={selectedNetworkKey}
                requestType={generated.requestType}
                oracleHash={oracleContract}
                universalConsumer={universalConsumer}
              />
            </details>
          </div>
        </div>
      </div>

      {!embedded && (
        <div className="grid grid-2" style={{ gap: '1.5rem', marginTop: '2.5rem' }}>
          <Link
            href={`/docs/templates?network=${selectedNetworkKey}`}
            className="card-industrial"
            style={{ padding: '1.75rem', textDecoration: 'none' }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontWeight: 800, fontSize: '1rem', color: 'var(--text-primary)' }}>
                Static Templates
              </span>
              <ArrowRight size={18} color="var(--neo-green)" />
            </div>
            <p style={{ color: 'var(--text-secondary)', marginTop: '0.85rem', marginBottom: 0 }}>
              Go back to the copy-ready template library if you just want canned payloads.
            </p>
          </Link>
          <Link
            href={`/explorer?network=${selectedNetworkKey}${flow.startsWith('compute_') ? '&workflow=compute' : ''}`}
            className="card-industrial"
            style={{ padding: '1.75rem', textDecoration: 'none' }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontWeight: 800, fontSize: '1rem', color: 'var(--text-primary)' }}>
                Open Workbench
              </span>
              <ArrowRight size={18} color="var(--neo-green)" />
            </div>
            <p style={{ color: 'var(--text-secondary)', marginTop: '0.85rem', marginBottom: 0 }}>
              Use the live Oracle Requests and Private Compute workspaces after you choose a flow
              here.
            </p>
          </Link>
        </div>
      )}
    </div>
  );
}
