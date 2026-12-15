'use client';

import styles from './studio.module.css';

export type PresetId =
  | 'oracle_quote'
  | 'oracle_private_api'
  | 'oracle_boolean'
  | 'compute_mask'
  | 'compute_modexp';

type PresetBarProps = {
  onApplyPreset: (preset: PresetId) => void;
};

const presets: { id: PresetId; label: string }[] = [
  { id: 'oracle_quote', label: 'Public Quote' },
  { id: 'oracle_private_api', label: 'Private API' },
  { id: 'oracle_boolean', label: 'Boolean Check' },
  { id: 'compute_mask', label: 'privacy.mask' },
  { id: 'compute_modexp', label: 'Encrypted modexp' },
];

export function PresetBar({ onApplyPreset }: PresetBarProps) {
  return (
    <div role="group" className={styles.presets} aria-label="Request presets">
      {presets.map(({ id, label }) => (
        <button
          key={id}
          type="button"
          aria-label={'Preset: ' + label}
          onClick={() => onApplyPreset(id)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
