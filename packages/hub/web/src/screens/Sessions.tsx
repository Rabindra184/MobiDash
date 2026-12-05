// Pieces shared by the list screens: the page title, sticky table headers and filter pills.

import { useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';

import { IconChevDown } from '../primitives';

/**
 * The page title (24/32, 600) for screens whose body is a bounded, inner-scrolling list, where
 * Account's scrolling `Page` wrapper does not fit.
 */
export const PageTitle = ({ children }: { children: ReactNode }) => (
  <h1
    style={{
      margin: 0,
      flex: 'none',
      fontSize: 24,
      lineHeight: '32px',
      fontWeight: 600,
      letterSpacing: '-0.96px',
      color: 'var(--text-primary)',
    }}
  >
    {children}
  </h1>
);

/** A sticky header cell needs its own surface, or rows scroll visibly beneath it. */
export const stickyTh: CSSProperties = {
  position: 'sticky',
  top: 0,
  zIndex: 1,
  background: 'var(--surface-raised)',
  // Collapsed borders scroll away with a sticky cell, so the header rule is drawn inside it.
  borderBottom: 0,
  boxShadow: 'inset 0 -1px 0 var(--line)',
};

export type FilterPillOption = [string, string];

export interface FilterPillProps {
  label: string;
  value: string;
  setValue?: (v: string) => void;
  options: FilterPillOption[];
  disabled?: boolean;
  /** Tooltip; with `disabled`, say why the filter is unavailable. */
  title?: string;
}

export const FilterPill = ({
  label,
  value,
  setValue,
  options,
  disabled,
  title,
}: FilterPillProps) => {
  const [open, setOpen] = useState(false);
  const current = options.find((o) => o[0] === value) || options[0];
  // The first option is the unfiltered one; anything else is drawn as an active filter.
  const neutral = value === options[0]?.[0];
  return (
    <div style={{ position: 'relative', maxWidth: '100%', minWidth: 0 }} title={title}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        disabled={disabled}
        style={{
          maxWidth: '100%',
          whiteSpace: 'nowrap',
          opacity: disabled ? 0.4 : undefined,
          cursor: disabled ? 'not-allowed' : undefined,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          height: 32,
          padding: '0 10px',
          borderRadius: 6,
          background: neutral ? 'var(--surface-raised)' : 'var(--surface-inset)',
          border: `1px solid ${neutral ? 'var(--line-control)' : 'var(--line-control-strong)'}`,
          color: 'var(--text-secondary)',
          fontSize: 14,
        }}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span style={{ color: 'var(--text-muted)', flexShrink: 0 }}>
          {label.charAt(0).toUpperCase() + label.slice(1)}
        </span>
        <span
          title={disabled ? undefined : current?.[1]}
          style={{
            color: 'var(--text-primary)',
            fontWeight: 500,
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {current?.[1]}
        </span>
        <IconChevDown size={14} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
      </button>
      {open && setValue && !disabled && (
        <div
          role="listbox"
          onMouseLeave={() => setOpen(false)}
          style={{
            position: 'absolute',
            top: '100%',
            left: 0,
            marginTop: 4,
            background: 'var(--surface-raised)',
            border: '1px solid var(--line-menu)',
            borderRadius: 12,
            padding: 4,
            minWidth: 180,
            zIndex: 10,
            boxShadow: 'var(--shadow-menu)',
          }}
        >
          {options.map(([k, lbl]) => (
            <button
              key={k}
              onClick={() => {
                setValue(k);
                setOpen(false);
              }}
              aria-selected={value === k}
              role="option"
              style={{
                display: 'block',
                width: '100%',
                textAlign: 'left',
                padding: '6px 8px',
                fontSize: 14,
                borderRadius: 6,
                color: value === k ? 'var(--text-primary)' : 'var(--text-secondary)',
                fontWeight: value === k ? 500 : 400,
                background: value === k ? 'var(--surface-inset)' : 'transparent',
              }}
            >
              {lbl}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
