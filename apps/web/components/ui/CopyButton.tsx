'use client';

import { useEffect, useRef, useState, type RefObject } from 'react';
import { Copy, Check } from 'lucide-react';

export function CopyButton({
  code,
  source,
  label,
  title = 'Copy code',
}: {
  code: string;
  source: RefObject<HTMLElement | null>;
  label: string;
  title?: string;
}) {
  const [state, setState] = useState<'ready' | 'copying' | 'copied' | 'manual'>('ready');
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (state !== 'copied') return;
    const timer = setTimeout(() => setState('ready'), 2000);
    return () => clearTimeout(timer);
  }, [state]);

  async function copy() {
    setState('copying');
    try {
      await navigator.clipboard.writeText(code);
      setState('copied');
    } catch {
      // A newer payload may have replaced this button while permission was pending.
      if (!button.current || !source.current) return;
      const selection = window.getSelection();
      if (selection) {
        const range = document.createRange();
        range.selectNodeContents(source.current);
        selection.removeAllRanges();
        selection.addRange(range);
        try {
          if (document.execCommand('copy')) {
            selection.removeAllRanges();
            setState('copied');
            return;
          }
        } catch {
          // Leave the actual snippet selected for a manual copy.
        }
      }
      setState('manual');
    }
  }

  return (
    <button
      ref={button}
      type="button"
      disabled={state === 'copying'}
      onClick={copy}
      data-state={state}
      data-copied={state === 'copied'}
      title={state === 'manual' ? 'Copy failed — select and copy manually' : title}
      aria-label={'Copy ' + label}
    >
      {state === 'copied' ? <Check aria-hidden size={15} /> : <Copy aria-hidden size={15} />}
      <span role="status">
        {state === 'copied'
          ? 'Copied'
          : state === 'manual'
            ? 'Copy manually'
            : state === 'copying'
              ? 'Copying…'
              : 'Copy'}
      </span>
    </button>
  );
}
