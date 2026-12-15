'use client';

import { useRef } from 'react';
import { CopyButton } from '@/components/ui/CopyButton';
import styles from './studio.module.css';

export function SealedBlobPanel({ blob }: { blob: string }) {
  const source = useRef<HTMLElement>(null);
  return (
    <div className={styles.sealed}>
      <div>
        <strong>Sealed blob</strong>
        <CopyButton
          key={blob}
          code={blob}
          source={source}
          label="ciphertext"
          title="Copy ciphertext"
        />
      </div>
      <code ref={source}>{blob}</code>
    </div>
  );
}
