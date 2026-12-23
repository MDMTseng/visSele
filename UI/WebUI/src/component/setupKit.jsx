// Building blocks of the new setup panel. Everything a finger has to hit is at
// least 44 px high; colours are set here because the panel sits inside the app's
// dark theme, whose text colour is white.
import React, { useState } from 'react';
import { useNumberDraft } from '../shapes/_propertySheet/primitives.jsx';

export const INK = '#1d2329', DIM = '#59636d', RULE = '#dde1e5', EDGE = '#b5bdc5', BLUE = '#2f74d0';
export const LEVEL = { ok: ['#23703a', '良好', '✓'], warn: ['#a35200', '勉強', '!'], bad: ['#b3261e', '有問題', '✕'] };
export const CARD = { background: '#fff', borderBottom: `1px solid ${RULE}`, padding: '12px 14px' };
const BTN = { height: 46, border: `1px solid ${EDGE}`, borderRadius: 6, background: '#fff', color: INK, fontSize: 15, padding: '0 12px', cursor: 'pointer' };

export function Btn({ primary, danger, style, disabled, ...rest }) {
  return <button type="button" disabled={disabled} {...rest} style={{ ...BTN,
    ...(primary ? { background: BLUE, borderColor: BLUE, color: '#fff', fontWeight: 700 } : {}),
    ...(danger ? { borderColor: '#d9a5a1', color: LEVEL.bad[0] } : {}), ...(disabled ? { opacity: 0.5, cursor: 'default' } : {}), ...style }} />;
}

// One of a few, all visible.
export function Seg({ label, value, options, onChange, testid }) {
  return <div>
    <div style={{ paddingBottom: 6 }}>{label}</div>
    <div data-testid={testid} style={{ display: 'grid', gridTemplateColumns: `repeat(${options.length}, minmax(0,1fr))`, border: `1px solid ${EDGE}`, borderRadius: 6, overflow: 'hidden' }}>
      {options.map(([v, text]) => <button key={String(v)} type="button" aria-pressed={v === value} onClick={() => v !== value && onChange(v)}
        style={{ height: 44, border: 0, padding: '0 4px', fontSize: 15, cursor: 'pointer', background: v === value ? INK : '#fff', color: v === value ? '#fff' : INK }}>{text}</button>)}
    </div>
  </div>;
}

// About a tenth of the value, rounded to 1, 2 or 5: one press is a visible
// change on a 0.05 mm window and on a 5 mm one.
export function stepFor(v, int) {
  if (int) return 1;
  const a = Math.abs(Number(v)) / 10;
  if (!(a > 0)) return 0.01;
  const p = 10 ** Math.floor(Math.log10(a)), m = a / p;
  return Math.max(0.0001, (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p);
}

export function Num({ label, unit, value, onCommit, min, max, int, by, extra, testid }) {
  const { inputProps, clamp } = useNumberDraft({ value, onCommit, min, max, int });
  const cur = Number(value) || 0, d = by || stepFor(cur, int);
  const nudge = (k) => onCommit(clamp(cur + k * d));
  const side = { width: 44, height: 42, border: 0, background: '#eef0f2', color: INK, fontSize: 22, lineHeight: '40px', padding: 0, cursor: 'pointer', flex: 'none' };
  return <div data-testid={testid} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
    <span style={{ flex: '1 1 84px', minWidth: 0 }}>{label}{unit && <span style={{ color: DIM, fontSize: 13 }}> {unit}</span>}</span>
    {extra}
    <span style={{ display: 'flex', alignItems: 'center', border: `1px solid ${EDGE}`, borderRadius: 6, overflow: 'hidden', background: '#fff', flex: 'none' }}>
      <button type="button" aria-label={`減少${label}`} onClick={() => nudge(-1)} style={side}>−</button>
      <input {...inputProps} inputMode="decimal" aria-label={label}
        style={{ width: 72, height: 42, border: 0, textAlign: 'center', fontSize: 16, color: INK, background: '#fff', padding: 0, outlineOffset: -2 }} />
      <button type="button" aria-label={`增加${label}`} onClick={() => nudge(1)} style={side}>+</button>
    </span>
  </div>;
}

export function Check({ label, checked, onChange, testid }) {
  return <label data-testid={testid} style={{ display: 'flex', alignItems: 'center', minHeight: 44, gap: 10, cursor: 'pointer' }}>
    <span style={{ flex: 1 }}>{label}</span>
    <input type="checkbox" checked={!!checked} onChange={(e) => onChange(e.target.checked)} style={{ width: 24, height: 24, accentColor: BLUE }} />
  </label>;
}

// Closed it still says what is set inside.
export function Fold({ title, sum, children, testid }) {
  const [open, setOpen] = useState(false);
  return <div style={{ background: '#fff', borderBottom: `1px solid ${RULE}` }}>
    <button type="button" data-testid={testid} aria-expanded={open} onClick={() => setOpen(!open)}
      style={{ width: '100%', minHeight: 50, border: 0, background: 'none', color: INK, fontSize: 15, display: 'flex', alignItems: 'center', gap: 8, padding: '0 14px', textAlign: 'left', cursor: 'pointer' }}>
      <span style={{ flex: 'none' }}>{title}</span>
      <span style={{ flex: 1, minWidth: 0, textAlign: 'right', fontSize: 14, color: DIM, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{sum}</span>
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke={DIM} strokeWidth="2" aria-hidden="true"><path d={open ? 'M2.5 5 7 9.5 11.5 5' : 'M5 2.5 9.5 7 5 11.5'} /></svg>
    </button>
    {open && <div style={{ padding: '2px 14px 14px', display: 'flex', flexDirection: 'column', gap: 12 }}>{children}</div>}
  </div>;
}
