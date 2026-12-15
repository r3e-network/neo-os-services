'use client';

import { Check, Copy, ExternalLink } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import type { NetworkKey } from '@/lib/networks';
import styles from './feed-pair-actions.module.css';

export function FeedPairActions({
  pair,
  network,
  children,
}: {
  pair: string;
  network: NetworkKey;
  children?: ReactNode;
}) {
  const [copied, setCopied] = useState<'idle' | 'pending' | 'done' | 'failed'>('idle');
  useEffect(() => {
    if (copied !== 'done') return;
    const timer = setTimeout(() => setCopied('idle'), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  async function copyPair() {
    setCopied('pending');
    try {
      await navigator.clipboard.writeText(pair);
      setCopied('done');
    } catch {
      setCopied('failed');
    }
  }
  return (
    <div className={styles.actions}>
      {children}
      <button type="button" onClick={copyPair} disabled={copied === 'pending'} aria-live="polite">
        {copied === 'done' ? <Check size={15} /> : <Copy size={15} />}
        {copied === 'done' ? 'Copied' : copied === 'pending' ? 'Copying…' : 'Copy pair'}
      </button>
      <a
        href={`/api/feeds/${encodeURIComponent(pair)}?network=${network}`}
        target="_blank"
        rel="noopener noreferrer"
      >
        Quote JSON <ExternalLink size={14} aria-hidden="true" />
      </a>
      {copied === 'failed' && (
        <span role="status">
          Copy manually: <code>{pair}</code>
        </span>
      )}
    </div>
  );
}
