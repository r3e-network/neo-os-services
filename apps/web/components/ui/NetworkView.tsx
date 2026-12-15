'use client';

import { Suspense, useEffect, type ComponentType } from 'react';
import { useSearchParams } from 'next/navigation';
import { getSelectedNetworkKey, type NetworkKey } from '@/lib/networks';

type Props = { view: ComponentType<{ network: NetworkKey }> };

type ObserverProps = { onChange: (key: NetworkKey) => void };

function ObserveSelection({ onChange }: ObserverProps) {
  const network = getSelectedNetworkKey(useSearchParams().get('network'));
  useEffect(() => onChange(network), [network, onChange]);
  return null;
}

// Keep navigation links in sync on query-only transitions and Back/Forward.
// Only the listener needs a client-side search params boundary.
export function NetworkObserver(props: ObserverProps) {
  return (
    <Suspense fallback={null}>
      <ObserveSelection {...props} />
    </Suspense>
  );
}

function SelectedView({ view: View }: Props) {
  const search = useSearchParams();
  const network = getSelectedNetworkKey(search.get('network'));
  return <View key={network} network={network} />;
}

export function NetworkView(props: Props) {
  return (
    <Suspense fallback={<p role="status">Loading network…</p>}>
      <SelectedView {...props} />
    </Suspense>
  );
}
