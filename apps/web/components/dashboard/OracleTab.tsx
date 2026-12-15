'use client';

import { useEffect, useMemo, useRef, useState } from 'react';

import type { GeneratedRequestPackage, WalletSubmitResult } from '@/lib/dashboard-types';
import { encryptJsonWithOraclePublicKey } from '@/lib/browser-encryption';
import { invokeMorpheusOracleRequest } from '@/lib/nep21';
import {
  buildCallbackQueryTemplate,
  buildNeoRequestContractCall,
  buildNeoRequestInvoke,
  copyText,
  encodeUtf8Base64,
} from '@/lib/neo-snippets';

import { OracleSettings } from './OracleSettings';
import { OracleRequestForm } from './OracleRequestForm';
import { OracleResponseViewer } from './OracleResponseViewer';
import type { OracleWorkspace } from './useOracleReadiness';
import { WorkflowHeader } from './WorkflowHeader';
import { getDashboardNetworkConfig } from './networkSelection';
import { derivePackageReadiness, getReadinessAccent } from './oracleReadiness';

interface OracleTabProps extends OracleWorkspace {
  setOutput: (output: string, isPackage?: boolean) => void;
  clearPackageOutput: () => void;
}
export function OracleTab({
  network,
  oracleState,
  oracleStateStatus,
  retry,
  oracleKeyMeta,
  oracleKeyStatus,
  retryMetadata,
  setOutput,
  clearPackageOutput,
}: OracleTabProps) {
  function invalidatePackage() {
    clearPackageOutput();
    setGeneratedRequest(null);
  }
  const selectedNetworkConfig = getDashboardNetworkConfig(network);
  const defaultCallbackHash = selectedNetworkConfig.callbackConsumer;
  const [requestMode, setRequestMode] = useState('provider');
  const [oracleUrl, setOracleUrl] = useState('');
  const [providerSymbol, setProviderSymbol] = useState('TWELVEDATA:NEO-USD');
  const [httpMethod, setHttpMethod] = useState('GET');
  const [oracleEncryptedParams, setOracleEncryptedParams] = useState('');
  const [oracleConfidentialJson, setOracleConfidentialJson] = useState(
    '{\n "json_path": "price"\n}'
  );
  const [oracleScript, setOracleScript] = useState('');
  const [oracleScriptRefJson, setOracleScriptRefJson] = useState('');
  const [oracleJsonPath, setOracleJsonPath] = useState('price');
  const [useCustomScript, setUseCustomScript] = useState(false);
  const [oracleTargetChain, setOracleTargetChain] = useState('neo_n3');
  const [walletCallbackHash, setWalletCallbackHash] = useState(
    selectedNetworkConfig.callbackConsumer
  );
  const [walletCallbackMethod, setWalletCallbackMethod] = useState('onOracleResult');
  const [isEncrypting, setIsEncrypting] = useState(false);
  const [generatedRequest, setGeneratedRequest] = useState<GeneratedRequestPackage | null>(null);
  const [copiedItem, setCopiedItem] = useState<string | null>(null);
  const [isWalletSubmitting, setIsWalletSubmitting] = useState(false);
  const copyResetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const patchVersion = useRef(0);
  function invalidatePatch() {
    patchVersion.current += 1;
  }
  useEffect(() => {
    return () => {
      invalidatePatch();
      if (copyResetTimer.current) clearTimeout(copyResetTimer.current);
    };
  }, [network]);

  function changeRequestMode(mode: string) {
    invalidatePatch();
    setRequestMode(mode);
    setOracleJsonPath(mode === 'provider' ? 'price' : '');
    setOracleConfidentialJson(
      mode === 'provider'
        ? '{\n "json_path": "price"\n}'
        : '{\n "headers": {},\n "json_path": ""\n}'
    );
    setOracleEncryptedParams('');
    setOracleScript('');
    setOracleScriptRefJson('');
    setUseCustomScript(false);
    invalidatePackage();
  }

  function applyOraclePreset(
    preset: 'public_quote' | 'private_api' | 'boolean_check' | 'hidden_builtin'
  ) {
    const provider = preset === 'public_quote' || preset === 'hidden_builtin';
    changeRequestMode(provider ? 'provider' : 'url');
    setOracleUrl('');
    setHttpMethod('GET');
    setOracleTargetChain('neo_n3');
    setProviderSymbol(preset === 'hidden_builtin' ? 'TWELVEDATA:BTC-USD' : 'TWELVEDATA:NEO-USD');
    if (preset === 'boolean_check') {
      setUseCustomScript(true);
      setOracleConfidentialJson(
        '{\n "headers": {},\n "json_path": "",\n "script": "",\n "entry_point": "process"\n}'
      );
    } else if (preset === 'hidden_builtin') {
      setOracleConfidentialJson('{\n "json_path": "price",\n "target_chain": "neo_n3"\n}');
    }
    const messages = {
      public_quote: `Public Quote · Built-in provider quote for ${selectedNetworkConfig.name}.`,
      private_api: 'Private API · Encrypt the confidential JSON patch locally before submitting.',
      boolean_check: 'Boolean Check · Add a script that returns a boolean to the callback.',
      hidden_builtin: 'Hidden Built-in Params · Encrypt the patch to keep helper fields private.',
    };
    setOutput(`>> Loaded preset: ${messages[preset]}`);
  }

  async function encryptConfidentialPatch() {
    if (!oracleKeyMeta?.public_key) return;
    const version = patchVersion.current;
    setIsEncrypting(true);
    try {
      const ciphertext = await encryptJsonWithOraclePublicKey(
        oracleKeyMeta.public_key,
        oracleConfidentialJson
      );
      if (version !== patchVersion.current) return;
      invalidatePackage();
      setOracleEncryptedParams(ciphertext);
      setOutput(
        '>> Confidential patch encrypted locally.\n>> Submit the generated payload through the on-chain Oracle contract.\n>> No live worker execution was triggered by this page.'
      );
    } catch (err: unknown) {
      if (version !== patchVersion.current) return;
      setOutput(`!! Encryption Error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsEncrypting(false);
    }
  }

  function buildOraclePayload() {
    const payload: Record<string, unknown> = {
      target_chain: oracleTargetChain,
    };

    if (requestMode === 'provider') {
      payload.symbol = providerSymbol;
    } else {
      payload.url = oracleUrl;
      if ((httpMethod || 'GET').toUpperCase() !== 'GET') {
        payload.method = httpMethod.toUpperCase();
      }
    }

    if (oracleJsonPath.trim()) {
      payload.json_path = oracleJsonPath.trim();
    }
    if (useCustomScript && oracleScriptRefJson.trim()) {
      const scriptRef = JSON.parse(oracleScriptRefJson);
      if (!scriptRef || typeof scriptRef !== 'object' || Array.isArray(scriptRef)) {
        throw new Error('Expected a script_ref object');
      }
      payload.script_ref = scriptRef;
    } else if (useCustomScript && oracleScript.trim()) {
      payload.script = oracleScript.trim();
    }
    if (oracleEncryptedParams.trim()) {
      payload.encrypted_params = oracleEncryptedParams.trim();
    }

    return payload;
  }

  function generateOnchainPackage() {
    const requestType = requestMode === 'provider' ? 'privacy_oracle' : 'oracle';
    let payload: Record<string, unknown>;
    try {
      payload = buildOraclePayload();
    } catch {
      invalidatePackage();
      setOutput('!! Enter a valid script_ref JSON object or clear it to use the inline script.');
      return;
    }
    const payloadJson = JSON.stringify(payload);

    const neoN3Snippet = buildNeoRequestContractCall({
      requestType,
      compactPayloadJson: payloadJson,
    });

    setGeneratedRequest({
      requestType,
      payload,
      payloadJson,
      neoN3Snippet,
    });

    setOutput(
      [
        '>> Oracle request package generated.',
        `>> Request type: ${requestType}`,
        `>> Oracle readiness: ${oracleStateStatus.label}`,
        `>> Neo N3 request fee: ${oracleState?.request_fee_display || 'unverified'}`,
        `>> Oracle contract: ${oracleState?.contract || selectedNetworkConfig.oracleContract}`,
        '>> Submit this payload through the on-chain Oracle contract. Do not call /oracle/smart-fetch directly from user flows.',
        '',
        payloadJson,
      ].join('\n'),
      true
    );
  }

  async function handleCopy(id: string, value: string) {
    try {
      await copyText(value);
      setCopiedItem(id);
    } catch {
      setOutput('Copy failed. Check browser clipboard permissions and try again.');
    }
    if (copyResetTimer.current) clearTimeout(copyResetTimer.current);
    copyResetTimer.current = setTimeout(() => setCopiedItem(null), 1500);
  }

  async function submitGeneratedWithWallet() {
    if (!generatedRequest) return;
    if (!oracleSubmitReady) {
      setOutput(`!! NEP-21 wallet submit blocked: ${oracleStateStatus.detail}`);
      return;
    }
    if (Boolean(generatedRequest.payload?.encrypted_params) && oracleKeyStatus.level !== 'ready') {
      setOutput(`!! NEP-21 wallet submit blocked: ${oracleKeyStatus.detail}`);
      return;
    }
    setIsWalletSubmitting(true);
    setOutput('>> Waiting for NEP-21 wallet approval...');
    try {
      const result = (await invokeMorpheusOracleRequest({
        oracleHash: oracleState?.contract || selectedNetworkConfig.oracleContract,
        requestType: generatedRequest.requestType,
        payloadBase64,
        callbackHash: walletCallbackHash,
        callbackMethod: walletCallbackMethod,
        expectedNetworkMagic: selectedNetworkConfig.networkMagic,
        expectedNetworkLabel: selectedNetworkConfig.name,
      })) as WalletSubmitResult;
      setOutput(
        [
          '>> NEP-21 wallet submitted Oracle request.',
          `>> Transaction: ${result.txid || JSON.stringify(result)}`,
          '>> Read the emitted requestId, then query the callback readback template.',
        ].join('\n')
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      setOutput(`!! NEP-21 wallet submit failed: ${message}`);
    } finally {
      setIsWalletSubmitting(false);
    }
  }

  const keySummary = useMemo(
    () => ({
      algorithm: oracleKeyMeta?.algorithm || 'X25519-HKDF-SHA256-AES-256-GCM',
      source:
        oracleKeyMeta?.key_source ||
        (oracleKeyStatus.level === 'loading' ? 'Checking…' : 'Unavailable'),
    }),
    [oracleKeyMeta, oracleKeyStatus.level]
  );

  const oracleSubmitReady = oracleStateStatus.level === 'ready' && Boolean(oracleState?.contract);
  const protectedKeyReady = oracleKeyStatus.level === 'ready';
  // A payload that carries encrypted_params depends on the protected runtime
  // public key. If that runtime is unavailable, the sealed params cannot be
  // honored, so wallet submission must be blocked even when on-chain state is ready.
  const payloadNeedsProtectedRuntime = Boolean(generatedRequest?.payload?.encrypted_params);
  const walletSubmitReady =
    oracleSubmitReady && (!payloadNeedsProtectedRuntime || protectedKeyReady);
  const packageReadiness = derivePackageReadiness({
    oracleSubmitReady,
    protectedKeyReady,
    oracleStateStatus,
    oracleKeyStatus,
  });
  const oracleStatusAccent =
    oracleStateStatus.level === 'ready'
      ? 'var(--neo-green)'
      : oracleStateStatus.level === 'loading'
        ? 'var(--accent-blue)'
        : 'var(--warning)';
  const readinessMessages = [oracleStateStatus, oracleKeyStatus].filter(
    (status) => status.level !== 'ready'
  );
  const readinessAccent = getReadinessAccent(readinessMessages, oracleStatusAccent);

  const payloadBase64 = generatedRequest ? encodeUtf8Base64(generatedRequest.payloadJson) : '';
  const neoRpcInvoke = generatedRequest
    ? buildNeoRequestInvoke({
        oracleContract: oracleState?.contract || selectedNetworkConfig.oracleContract,
        requestType: generatedRequest.requestType,
        payloadBase64,
        callbackHash: walletCallbackHash,
        callbackMethod: walletCallbackMethod,
      })
    : '';
  const callbackQueryTemplate = buildCallbackQueryTemplate(walletCallbackHash);

  return (
    <div className="fade-up workflow-editor" onChangeCapture={invalidatePackage}>
      <WorkflowHeader
        title="Oracle Requests"
        description="Build an Oracle request and prepare its Neo N3 callback."
        state={oracleState}
        status={oracleStateStatus}
        accent={oracleStatusAccent}
        retry={retry}
      />
      {readinessMessages.length > 0 && (
        <div
          role="status"
          className="card-industrial"
          style={{ padding: '1.25rem 1.5rem', borderLeft: `4px solid ${readinessAccent}` }}
        >
          <div style={{ display: 'grid', gap: '0.75rem' }}>
            {readinessMessages.map((status) => (
              <p
                key={status.label}
                style={{ margin: 0, color: 'var(--text-secondary)', lineHeight: 1.7 }}
              >
                <strong style={{ color: 'var(--text-primary)' }}>{status.label}:</strong>{' '}
                {status.detail}
                {status === oracleKeyStatus && status.level === 'blocked' && (
                  <button type="button" className="workflow-retry" onClick={retryMetadata}>
                    Retry key
                  </button>
                )}
              </p>
            ))}
          </div>
        </div>
      )}

      <details className="workflow-notes">
        <summary>Local encryption and callback setup</summary>
        <p style={{ margin: 0, color: 'var(--text-secondary)', lineHeight: 1.7 }}>
          Local encryption happens in the browser when the protected runtime key is available. The
          generated payload is intended for on-chain submission through{' '}
          <code>
            {oracleState?.domain ||
              selectedNetworkConfig.oracleDomain ||
              'configured oracle contract'}
          </code>
          . You can also move <code>json_path</code> or <code>script</code> into the encrypted JSON
          if you want those fields hidden from the public transaction.
        </p>
        <p style={{ margin: 0, color: 'var(--text-secondary)', lineHeight: 1.7 }}>
          Direct test path: set callback hash to <code>{defaultCallbackHash}</code>, keep callback
          method as <code>onOracleResult</code>, pre-fund the Oracle credit, submit with NEP-21,
          then read back with <code>getCallback(requestId)</code>.
        </p>
      </details>

      <OracleSettings onApplyPreset={applyOraclePreset} />

      <OracleRequestForm
        oracleConfidentialJson={oracleConfidentialJson}
        setOracleConfidentialJson={(value) => {
          invalidatePatch();
          setOracleConfidentialJson(value);
          setOracleEncryptedParams('');
        }}
        keySummary={keySummary}
        isEncrypting={isEncrypting}
        oracleKeyMeta={oracleKeyMeta}
        oracleEncryptedParams={oracleEncryptedParams}
        setOracleEncryptedParams={(value) => {
          invalidatePatch();
          invalidatePackage();
          setOracleEncryptedParams(value);
        }}
        onEncryptPatch={encryptConfidentialPatch}
        requestMode={requestMode}
        setRequestMode={changeRequestMode}
        oracleTargetChain={oracleTargetChain}
        setOracleTargetChain={setOracleTargetChain}
        providerSymbol={providerSymbol}
        setProviderSymbol={setProviderSymbol}
        oracleUrl={oracleUrl}
        setOracleUrl={setOracleUrl}
        httpMethod={httpMethod}
        setHttpMethod={setHttpMethod}
        oracleJsonPath={oracleJsonPath}
        setOracleJsonPath={setOracleJsonPath}
        walletCallbackHash={walletCallbackHash}
        setWalletCallbackHash={setWalletCallbackHash}
        walletCallbackMethod={walletCallbackMethod}
        setWalletCallbackMethod={setWalletCallbackMethod}
        useCustomScript={useCustomScript}
        setUseCustomScript={(enabled) => {
          setUseCustomScript(enabled);
          if (enabled && requestMode === 'provider' && !oracleScript && !oracleScriptRefJson) {
            setOracleScript(
              'function process(data, context, helpers) {\n return Number(data.price) > 0;\n}'
            );
          }
        }}
        oracleScript={oracleScript}
        setOracleScript={setOracleScript}
        oracleScriptRefJson={oracleScriptRefJson}
        setOracleScriptRefJson={setOracleScriptRefJson}
        onGeneratePackage={generateOnchainPackage}
      />

      {generatedRequest && (
        <OracleResponseViewer
          generatedRequest={generatedRequest}
          oracleState={oracleState}
          walletCallbackHash={walletCallbackHash}
          walletCallbackMethod={walletCallbackMethod}
          oracleContract={selectedNetworkConfig.oracleContract}
          payloadBase64={payloadBase64}
          neoRpcInvoke={neoRpcInvoke}
          callbackQueryTemplate={callbackQueryTemplate}
          copiedItem={copiedItem}
          onCopy={handleCopy}
          isWalletSubmitting={isWalletSubmitting}
          onSubmitWithWallet={submitGeneratedWithWallet}
          canSubmitWithWallet={walletSubmitReady}
          readinessLabel={packageReadiness.label}
          readinessDetail={packageReadiness.detail}
          readinessTone={packageReadiness.tone}
        />
      )}
    </div>
  );
}
