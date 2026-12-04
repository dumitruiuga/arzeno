import React, { useEffect, useRef, useState } from 'react';
import { ReasoningMode } from '../types';
import { useI18n } from './i18n';
import { IconAlert, IconBrain, IconCheck, IconChevronDown } from './Icons';

const LEVELS: Array<{ value: ReasoningMode; label: string; recommended?: boolean; slow?: boolean }> = [
  { value: 'auto', label: 'settings.reasoningAuto' },
  { value: 'off', label: 'settings.reasoningOff' },
  { value: 'low', label: 'settings.reasoningLow', recommended: true },
  { value: 'medium', label: 'settings.reasoningMedium' },
  { value: 'high', label: 'settings.reasoningHigh', slow: true }
];

/** The reasoning-level pill in the composer bar, with a popover listing the levels. */
export const ReasoningPicker: React.FC<{ value: ReasoningMode; disabled?: boolean; onChange: (value: ReasoningMode) => void }> = ({ value, disabled, onChange }) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const current = LEVELS.find((level) => level.value === value) || LEVELS[0];
  const shortLabel = value === 'auto' ? t('settings.reasoning') : t(current.label);

  return (
    <div className="reasoning-picker" ref={rootRef}>
      <button
        type="button"
        className={`pill-select reasoning-pill${value !== 'auto' ? ' reasoning-pill-set' : ''}`}
        onClick={() => setOpen((isOpen) => !isOpen)}
        disabled={disabled}
        title={`${t('settings.reasoning')}: ${t(current.label)}`}
        aria-label={`${t('settings.reasoning')}: ${t(current.label)}`}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <IconBrain size={13} />
        <span>{shortLabel}</span>
        <IconChevronDown size={12} />
      </button>
      {open && (
        <div className="reasoning-popover" role="menu" aria-label={t('settings.reasoning')}>
          <p className="reasoning-popover-hint">{t('settings.reasoningHint')}</p>
          {LEVELS.map((level, index) => (
            <React.Fragment key={level.value}>
              {index === 1 && <div className="reasoning-popover-sep" role="separator" />}
              <button
                type="button"
                role="menuitemradio"
                aria-checked={level.value === value}
                className="reasoning-option"
                onClick={() => { onChange(level.value); setOpen(false); }}
              >
                <span>{t(level.label)}</span>
                {level.recommended && <span className="reasoning-badge">{t('settings.reasoningRecommended')}</span>}
                {level.slow && <span className="reasoning-badge reasoning-badge-warn"><IconAlert size={11} />{t('settings.reasoningSlow')}</span>}
                {level.value === value && <IconCheck size={15} className="reasoning-check" />}
              </button>
            </React.Fragment>
          ))}
          <p className="reasoning-popover-note">{t('settings.reasoningNote')}</p>
        </div>
      )}
    </div>
  );
};
