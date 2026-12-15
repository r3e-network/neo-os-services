'use client';

import { memo, useState } from 'react';
import { CodeBlock } from '@/components/ui/CodeBlock';
import { formats, studioSnippet, type Format, type OutputProps } from './studio';
import styles from './studio.module.css';

export const StudioOutput = memo(function StudioOutput(props: OutputProps) {
  const [format, setFormat] = useState<Format>('JSON');
  const snippet = studioSnippet(format, props);
  return (
    <div>
      <div className={styles.formats} role="group" aria-label="Output format">
        {formats.map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={format === option}
            onClick={() => setFormat(option)}
          >
            {option}
          </button>
        ))}
      </div>
      <CodeBlock {...snippet} />
      {format === 'C#' && (
        <p className={styles.hint}>
          This contract example uses its own onOracleResult callback. Choose RPC to use the wallet
          callback settings.
        </p>
      )}
      {format === 'Callback' && (
        <p className={styles.hint}>
          Replace &lt;requestId&gt; with the ID from the transaction. The consumer must support
          getCallback.
        </p>
      )}
    </div>
  );
});
