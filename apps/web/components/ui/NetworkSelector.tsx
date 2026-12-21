'use client';

import { useState, useRef, useEffect } from 'react';
import { ChevronDown, Check } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { networkRegistry, type NetworkKey } from '@/lib/networks';
import { networkChange } from '@/lib/network-navigation';

const networks = [
  { key: 'mainnet' as const, label: 'Mainnet', color: 'var(--neo-green)' },
  { key: 'testnet' as const, label: 'Testnet', color: 'var(--warning)' },
];

type Props = { selectedKey: NetworkKey; onSelect?: () => void; onOpen?: () => void };

export function NetworkSelector({ selectedKey, onSelect, onOpen }: Props) {
  const router = useRouter();
  const [isOpen, setIsOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isOpen]);

  const handleNetworkSelect = (key: NetworkKey) => {
    setIsOpen(false);
    dropdownRef.current?.querySelector('button')?.focus();
    onSelect?.();
    const change = networkChange(window.location.href, key);
    if (!change) return;
    const { url, clientOnly } = change;
    if (clientOnly) window.history.pushState(null, '', url);
    else router.push(url.pathname + url.search + url.hash, { scroll: false });
  };

  const selectedNetwork = networks.find((n) => n.key === selectedKey);
  const isMainnet = selectedKey === 'mainnet';

  return (
    <div
      ref={dropdownRef}
      className="network-picker"
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
          setIsOpen(false);
        }
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && isOpen) {
          setIsOpen(false);
          dropdownRef.current?.querySelector('button')?.focus();
        }
      }}
    >
      <button
        type="button"
        aria-expanded={isOpen}
        aria-label={`Network: ${selectedNetwork?.label ?? selectedKey}`}
        onClick={() => {
          if (!isOpen) onOpen?.();
          setIsOpen(!isOpen);
        }}
        style={{
          display: 'inline-flex',
          minHeight: 44,
          alignItems: 'center',
          gap: '8px',
          padding: '0.5rem 0.75rem',
          background: isMainnet ? 'var(--neo-green-dim)' : 'rgba(245, 158, 11, 0.1)',
          border: `1px solid ${isMainnet ? 'rgba(22, 199, 132, 0.28)' : 'rgba(245, 158, 11, 0.3)'}`,
          borderRadius: '12px',
          color: isMainnet ? '#05684a' : '#865100',
          fontSize: '0.75rem',
          fontWeight: 700,
          fontFamily: 'var(--font-mono)',
          cursor: 'pointer',
          transition: 'all 0.2s',
        }}
      >
        <span
          style={{
            width: '6px',
            height: '6px',
            borderRadius: '50%',
            background: isMainnet ? 'var(--neo-green)' : 'var(--warning)',
          }}
        />
        {selectedNetwork?.label || selectedKey.toUpperCase()}
        <ChevronDown size={14} />
      </button>

      {isOpen && (
        <div
          className="network-picker-menu"
          style={{
            position: 'absolute',
            top: '100%',
            marginTop: '8px',
            background: 'var(--bg-card)',
            border: '1px solid var(--border-dim)',
            borderRadius: '12px',
            width: 'min(14rem, calc(100vw - 2rem))',
            zIndex: 1000,
            maxHeight: 'calc(100dvh - 80px)',
            overflowY: 'auto',
            boxShadow: 'var(--ns-shadow-lg)',
          }}
        >
          <div
            style={{
              padding: '0.5rem 0',
              borderBottom: '1px solid var(--border-dim)',
            }}
          >
            <div
              style={{
                padding: '0.5rem 1rem',
                fontSize: '0.65rem',
                fontWeight: 700,
                color: 'var(--text-muted)',
                fontFamily: 'var(--font-mono)',
                textTransform: 'uppercase',
                letterSpacing: 0,
              }}
            >
              Select Network
            </div>
          </div>
          {networks.map((network) => (
            <button
              key={network.key}
              type="button"
              aria-pressed={selectedKey === network.key}
              onClick={() => handleNetworkSelect(network.key)}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                width: '100%',
                padding: '0.75rem 1rem',
                background: selectedKey === network.key ? 'rgba(83, 58, 253, 0.07)' : 'transparent',
                border: 'none',
                color:
                  selectedKey === network.key ? 'var(--text-primary)' : 'var(--text-secondary)',
                fontSize: '0.85rem',
                cursor: 'pointer',
                textAlign: 'left',
                transition: 'background 0.2s',
              }}
              onMouseEnter={(e) => {
                if (selectedKey !== network.key) {
                  e.currentTarget.style.background = 'rgba(83, 58, 253, 0.06)';
                }
              }}
              onMouseLeave={(e) => {
                if (selectedKey !== network.key) {
                  e.currentTarget.style.background = 'transparent';
                }
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <span
                  style={{
                    width: '8px',
                    height: '8px',
                    borderRadius: '50%',
                    background: network.color,
                  }}
                />
                <div>
                  <div style={{ fontWeight: 600 }}>{network.label}</div>
                  <div
                    style={{
                      fontSize: '0.7rem',
                      color: 'var(--text-muted)',
                      fontFamily: 'var(--font-mono)',
                    }}
                  >
                    Magic {networkRegistry[network.key].neo_n3.network_magic}
                  </div>
                </div>
              </div>
              {selectedKey === network.key && <Check size={16} color="var(--neo-green)" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
