'use client';

import dynamic from 'next/dynamic';
import { useSearchParams } from 'next/navigation';
import { jumpToWorkbench, workflowUrl, type DashboardTabId } from '@/lib/network-navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { LucideIcon } from 'lucide-react';
import {
  ArrowRight,
  BookOpen,
  Box,
  CheckCircle2,
  ChevronRight,
  Copy,
  Cpu,
  Database,
  Globe,
  KeyRound,
  Terminal,
  Trash2,
} from 'lucide-react';

import { useOracleReadiness } from './dashboard/useOracleReadiness';
import type { NetworkKey } from '@/lib/networks';

type CopyState = 'idle' | 'copied' | 'failed';

type WorkflowTab = {
  id: DashboardTabId;
  label: string;
  description: string;
  status: string;
  action: string;
  icon: LucideIcon;
};

const WORKFLOW_TABS: WorkflowTab[] = [
  {
    id: 'oracle',
    action: 'Compose Request',
    label: 'Oracle Requests',
    description: 'Encrypt private fields and generate on-chain Oracle.request packages.',
    status: 'NEP-21 requests',
    icon: Box,
  },
  {
    id: 'compute',
    action: 'Open Compute',
    label: 'Private Compute',
    description: 'Author JS/WASM compute payloads and prepare callback verification templates.',
    status: 'TEE payloads',
    icon: Cpu,
  },
  {
    id: 'providers',
    action: 'Browse Pairs',
    label: 'Data Catalog',
    description: 'Provider adapters, canonical feed keys, pair semantics, and storage units.',
    status: 'Feed catalog',
    icon: Database,
  },
  {
    id: 'studio',
    action: 'Open Studio',
    label: 'Starter Studio',
    description: 'Guided templates for oracle, compute, NeoDID, and developer onboarding.',
    status: 'Templates',
    icon: KeyRound,
  },
  {
    id: 'devhub',
    action: 'View Examples',
    label: 'Developer Hub',
    description: 'Reference snippets, API entry points, contract flow notes, and handoff material.',
    status: 'Docs',
    icon: BookOpen,
  },
  {
    id: 'overview',
    action: 'View Runtime',
    label: 'Runtime Status',
    description: 'Runtime health, on-chain state, feed synchronization, and attestation anchors.',
    status: 'Reference',
    icon: Globe,
  },
];

const TabFallback = () => (
  <div className="dashboard-loading-panel" role="status" aria-live="polite">
    <div className="status-dot" />
    <p>Loading workspace...</p>
  </div>
);

const OverviewTab = dynamic(
  () => import('./dashboard/OverviewTab').then((mod) => mod.OverviewTab),
  { loading: () => <TabFallback /> }
);
const OracleTab = dynamic(() => import('./dashboard/OracleTab').then((mod) => mod.OracleTab), {
  loading: () => <TabFallback />,
});
const ComputeTab = dynamic(() => import('./dashboard/ComputeTab').then((mod) => mod.ComputeTab), {
  loading: () => <TabFallback />,
});
const ProvidersTab = dynamic(
  () => import('./dashboard/ProvidersTab').then((mod) => mod.ProvidersTab),
  { loading: () => <TabFallback /> }
);
const DeveloperHub = dynamic(
  () => import('./dashboard/DeveloperHub').then((mod) => mod.DeveloperHub),
  { loading: () => <TabFallback /> }
);
const StarterStudio = dynamic(
  () => import('./starter/StarterStudio').then((mod) => mod.StarterStudio),
  { loading: () => <TabFallback /> }
);

function useActiveWorkflow() {
  const selected = useSearchParams().get('workflow');
  return WORKFLOW_TABS.find((tab) => tab.id === selected) ?? WORKFLOW_TABS[0];
}

// A local fragment retains the active editor, its unsaved input and the
// selected network. No route navigation or repeated Oracle checks are needed.
export function WorkbenchLink() {
  const workflow = useActiveWorkflow();
  return (
    <a href="#oracle-workbench" className="workbench-primary-action" onClick={jumpToWorkbench}>
      {workflow.action} <ArrowRight size={16} aria-hidden />
    </a>
  );
}

export function Dashboard({ network }: { network: NetworkKey }) {
  // Derive the workflow on the first render, before any Oracle checks can
  // run. Only a known tab ID crosses network boundaries, never form data.
  const activeWorkflow = useActiveWorkflow();
  const activeTab = activeWorkflow.id;
  const oracleWorkflow =
    activeTab === 'oracle' || activeTab === 'compute' || activeTab === 'studio' ? activeTab : null;
  const readiness = useOracleReadiness(network, oracleWorkflow);
  const [output, setRunOutput] = useState('');
  const packageVisible = useRef(false);
  const [copyState, setCopyState] = useState<CopyState>('idle');
  // Keep the monitor's polling effect independent of output and clipboard updates.
  const setOutput = useCallback((value: string, isPackage = false) => {
    packageVisible.current = isPackage;
    setCopyState('idle');
    setRunOutput(value);
  }, []);
  function clearPackageOutput() {
    if (packageVisible.current) setOutput('');
  }
  function selectWorkflow(id: string) {
    const next = WORKFLOW_TABS.find((tab) => tab.id === id);
    if (!next || next.id === activeTab) return;
    clearPackageOutput();
    window.history.replaceState(null, '', workflowUrl(window.location.href, next.id));
  }

  const copyResetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyResetTimer.current) clearTimeout(copyResetTimer.current);
    };
  }, []);

  const handleCopy = async () => {
    if (!output) return;
    try {
      await navigator.clipboard.writeText(output);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
    if (copyResetTimer.current) clearTimeout(copyResetTimer.current);
    copyResetTimer.current = setTimeout(() => setCopyState('idle'), 2000);
  };

  const outputMessage = output || activeWorkflow.description;

  return (
    <div className="dashboard-shell fade-in" data-workflow={activeTab}>
      <aside className="dashboard-sidebar" aria-label="Workbench workflows">
        <label className="dashboard-workflow-picker">
          Workflow
          <select value={activeTab} onChange={(event) => selectWorkflow(event.target.value)}>
            {WORKFLOW_TABS.map((tab) => (
              <option key={tab.id} value={tab.id}>
                {tab.label}
              </option>
            ))}
          </select>
        </label>
        <div className="dashboard-sidebar-header">
          <strong>Workflows</strong>
        </div>
        <nav className="dashboard-tab-list">
          {WORKFLOW_TABS.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                className={`dashboard-tab-button${isActive ? ' dashboard-tab-button--active' : ''}`}
                aria-current={isActive ? 'page' : undefined}
                onClick={() => selectWorkflow(tab.id)}
              >
                <Icon size={17} />
                <span>
                  <strong>{tab.label}</strong>
                  <small>{tab.status}</small>
                </span>
                {isActive && <ChevronRight size={15} aria-hidden="true" />}
              </button>
            );
          })}
        </nav>
      </aside>

      <div className="dashboard-main" aria-label={`${activeWorkflow.label} workspace`}>
        <div className="fade-in">
          {activeTab === 'overview' && <OverviewTab network={network} setOutput={setOutput} />}
          {activeTab === 'providers' && <ProvidersTab network={network} />}
          {activeTab === 'oracle' && (
            <OracleTab
              {...readiness}
              setOutput={setOutput}
              clearPackageOutput={clearPackageOutput}
            />
          )}
          {activeTab === 'compute' && (
            <ComputeTab
              {...readiness}
              setOutput={setOutput}
              clearPackageOutput={clearPackageOutput}
            />
          )}
          {activeTab === 'studio' && <StarterStudio embedded workspace={readiness} />}
          {activeTab === 'devhub' && <DeveloperHub network={network} />}
        </div>
      </div>

      <aside className="dashboard-right-rail" aria-label="Run status and output">
        <section className="dashboard-rail-card">
          <div className="dashboard-rail-title">
            <CheckCircle2 size={15} />
            Workspace
          </div>
          <div className="dashboard-summary-list">
            <div>
              <span>Active workflow</span>
              <strong>{activeWorkflow.label}</strong>
            </div>
            <div>
              <span>Network</span>
              <strong>{network === 'mainnet' ? 'Neo N3 Mainnet' : 'Neo N3 Testnet'}</strong>
            </div>
            <div>
              <span>Oracle status</span>
              <strong>
                {oracleWorkflow ? readiness.oracleStateStatus.label : 'Check in Oracle Requests'}
              </strong>
            </div>
          </div>
        </section>

        <section className="dashboard-output-card">
          <div className="dashboard-output-header">
            <div>
              <Terminal size={14} />
              <span>Run Output</span>
            </div>
            <div className="dashboard-output-actions">
              <button
                type="button"
                aria-label="Copy run output"
                title="Copy run output"
                onClick={handleCopy}
                disabled={!output}
              >
                {copyState === 'copied' ? <CheckCircle2 size={14} /> : <Copy size={14} />}
              </button>
              <button
                type="button"
                aria-label="Clear run output"
                title="Clear run output"
                onClick={() => setOutput('')}
                disabled={!output}
              >
                <Trash2 size={14} />
              </button>
            </div>
          </div>
          <pre className={copyState === 'failed' ? 'dashboard-output-error' : undefined}>
            {copyState === 'failed'
              ? 'Unable to copy output. Check browser clipboard permissions.\n\n'
              : ''}
            {outputMessage}
          </pre>
        </section>
      </aside>
    </div>
  );
}
