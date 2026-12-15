'use client';

import { useEffect, useState } from 'react';
import type { NetworkKey } from '@/lib/networks';
import {
  createWorkspaceRead,
  feeCheck,
  metadataCheck,
  type Check,
  type Observation,
} from './oracleWorkspaceReads';

type Workflow = 'oracle' | 'compute' | 'studio' | null;

function useWorkspaceRead<T>(network: NetworkKey, workflow: Workflow, check: Check<T>) {
  const [snapshot, setSnapshot] = useState<Observation<T>>();
  const [reader] = useState(() => createWorkspaceRead(check, setSnapshot));
  const enabled = workflow !== null;

  useEffect(() => {
    if (!enabled) return;
    const visibility = () => (document.hidden ? reader.stop() : void reader.start(network));
    document.addEventListener('visibilitychange', visibility);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      reader.stop();
    };
  }, [network, enabled, reader]);

  // A change between interested editors can reuse a pending read, but a
  // prior failure or an expired response must be checked again.
  useEffect(() => {
    if (workflow && !document.hidden) void reader.start(network);
  }, [network, workflow, reader]);

  const current = enabled && snapshot?.network === network ? snapshot : null;
  return {
    value: current?.value ?? null,
    status: current?.status ?? check.loading,
    retry: () => {
      if (enabled && !document.hidden) void reader.start(network, true);
    },
  };
}

export function useOracleReadiness(network: NetworkKey, workflow: Workflow) {
  const fee = useWorkspaceRead(network, workflow, feeCheck);
  const [studioNeedsMetadata, setStudioNeedsMetadata] = useState(true);
  const metadata = useWorkspaceRead(
    network,
    workflow === 'compute' || (workflow === 'studio' && !studioNeedsMetadata) ? null : workflow,
    metadataCheck
  );
  return {
    network,
    oracleState: fee.value,
    oracleStateStatus: fee.status,
    retry: fee.retry,
    oracleKeyMeta: metadata.value,
    oracleKeyStatus: metadata.status,
    retryMetadata: metadata.retry,
    setStudioNeedsMetadata,
  };
}
export type OracleWorkspace = ReturnType<typeof useOracleReadiness>;
