'use client';

import type { RuntimeStatus } from '@/components/dashboard/oracleReadiness';

import type { OracleKeyMeta } from '@/lib/dashboard-types';

type KeyMetaPanelsProps = {
  oracleKeyMeta: OracleKeyMeta | null;
  keyStatus?: RuntimeStatus;
};

export function KeyMetaPanels({ oracleKeyMeta, keyStatus }: KeyMetaPanelsProps) {
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%, 9rem), 1fr))',
        gap: '0.5rem',
      }}
    >
      <div
        style={{
          padding: '0.7rem',
          background: 'var(--bg-panel)',
          border: '1px solid var(--border-dim)',
          borderRadius: 'var(--ns-radius-md)',
        }}
      >
        <div
          style={{
            fontSize: '0.65rem',
            color: 'var(--text-secondary)',
            fontWeight: 800,
            marginBottom: '0.35rem',
            fontFamily: 'var(--font-mono)',
          }}
        >
          ALGORITHM
        </div>
        <div
          style={{
            fontSize: '0.78rem',
            color: 'var(--text-primary)',
            fontFamily: 'var(--font-mono)',
            wordBreak: 'break-word',
          }}
        >
          {oracleKeyMeta?.algorithm || 'X25519-HKDF-SHA256-AES-256-GCM'}
        </div>
      </div>
      <div
        style={{
          padding: '0.7rem',
          background: 'var(--bg-panel)',
          border: '1px solid var(--border-dim)',
          borderRadius: 'var(--ns-radius-md)',
        }}
      >
        <div
          style={{
            fontSize: '0.65rem',
            color: 'var(--text-secondary)',
            fontWeight: 800,
            marginBottom: '0.35rem',
            fontFamily: 'var(--font-mono)',
          }}
        >
          KEY SOURCE
        </div>
        <div
          style={{
            fontSize: '0.78rem',
            color: 'var(--text-primary)',
            fontFamily: 'var(--font-mono)',
          }}
        >
          {oracleKeyMeta?.key_source ||
            (keyStatus?.level === 'loading' ? 'Checking…' : 'Unavailable')}
        </div>
      </div>
    </div>
  );
}
