'use client';

import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';

export function ContractAddress({ value, className }: { value: string; className: string }) {
  const [state, setState] = useState<'ready' | 'copied' | 'manual'>('ready');
  useEffect(() => {
    if (state !== 'copied') return;
    const timer = setTimeout(() => setState('ready'), 2000);
    return () => clearTimeout(timer);
  }, [state]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setState('copied');
    } catch {
      setState('manual');
    }
  }

  return (
    <div className={className}>
      <code>{value}</code>
      <button type="button" onClick={copy} aria-label={'Copy address ' + value}>
        {state === 'copied' ? <Check size={14} /> : <Copy size={14} />}
        <span role="status">
          {state === 'copied' ? 'Copied' : state === 'manual' ? 'Select manually' : 'Copy'}
        </span>
      </button>
    </div>
  );
}
