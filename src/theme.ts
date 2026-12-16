import type { CSSProperties } from 'react';
import { C, FONT } from './constants';

const control: CSSProperties = {
  boxSizing: 'border-box',
  minHeight: 34,
  border: `1px solid ${C.border}`,
  borderRadius: 6,
  fontFamily: FONT,
  fontSize: 13,
};

export const settingsBox: CSSProperties = {
  background: C.card,
  border: control.border,
  borderRadius: 8,
  padding: '10px 12px',
  minWidth: 0,
};

export const field: CSSProperties = {
  ...control,
  background: C.bg,
  color: C.text,
  colorScheme: 'dark',
  padding: '5px 8px',
};

export const courtNumberField: CSSProperties = { ...field, width: 66, textAlign: 'center' };

export const secondaryButton: CSSProperties = {
  ...control,
  background: C.bg,
  color: C.text,
  padding: '6px 12px',
  fontWeight: 600,
  cursor: 'pointer',
};

export const primaryButton: CSSProperties = {
  ...secondaryButton,
  background: C.accentDim,
  borderColor: C.accentDim,
  color: '#fff',
};

export const disabledControl: CSSProperties = { opacity: 0.5, cursor: 'not-allowed' };
