'use client';

import { BookOpen, Network } from 'lucide-react';
import { NetworkView } from '@/components/ui/NetworkView';
import type { NetworkKey } from '@/lib/networks';
import { Dashboard } from '../../components/dashboard';

export default function ExplorerPage() {
  return <NetworkView view={Workbench} />;
}

function Workbench({ network }: { network: NetworkKey }) {
  return (
    <div className="container oracle-tool-page" style={{ padding: 'calc(72px + 1.25rem) 0 3rem' }}>
      <header className="workbench-heading">
        <h1>Workbench</h1>
        <nav aria-label="Workbench resources">
          <a href={`/docs/networks?network=${network}`}>
            <Network size={15} /> Networks &amp; Contracts
          </a>
          <a href={`/docs/api-reference?network=${network}`}>
            <BookOpen size={15} /> API Reference
          </a>
        </nav>
      </header>
      <Dashboard network={network} />
    </div>
  );
}
