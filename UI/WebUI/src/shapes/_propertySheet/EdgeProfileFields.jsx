// The three knobs that turn the across-edge profile into a gradient, shared by
// the line and arc sheets: smooth it, choose how far apart the two samples that
// are subtracted sit, and choose how the hump becomes one position.
//
// They are for soft edges. An edge blurred over many pixels answers a one-step
// difference with a low plateau whose maximum is wherever the noise puts it.
import React from 'react';
import { NumberField, StepButton } from './primitives.jsx';
import { B } from './bounds';
import { EDGE_SPAN_MIN, EDGE_SPAN_CENTROID, effectiveCentroid } from '../_edgeAuto.js';

const HINT = { gridColumn: '1 / -1', fontSize: 11.5, lineHeight: 1.4, padding: '2px 0' };

export function EdgeProfileFields({ edge = {}, t, onChange }) {
  const sigma = Number(edge.sigma) || 0;
  const span = Math.max(EDGE_SPAN_MIN, Number(edge.span) || 0);
  const wide = span > EDGE_SPAN_MIN;
  const on = sigma > 0 || wide || Number(edge.centroid) > 0;
  return <>
    <NumberField {...B.sigma} label={t('sigma_px')} value={sigma}
      onCommit={(v) => onChange({ sigma: v })} tweak={{ add: [1] }} />
    <NumberField {...B.span} label={t('span_px')} value={span}
      onCommit={(v) => onChange({ span: v })} tweak={{ add: [1] }} />
    <NumberField {...B.centroid} label={t('centroid_share')} value={effectiveCentroid(edge)}
      onCommit={(v) => onChange({ centroid: v })} tweak={{ add: [0.05] }} />
    <div style={{ ...HINT, color: '#888' }}>
      邊很糊時把跳格調到接近糊的寬度。質心門檻 0 = 只看最強點{wide && `；跳格大於 ${EDGE_SPAN_MIN} 又沒設時用 ${EDGE_SPAN_CENTROID}`}。
    </div>
    {wide && <div style={{ ...HINT, color: '#c62828' }}>
      跳格會改變強度的大小，請按「重新檢查」再按「自動」重設門檻。
    </div>}
    {on && <div style={{ gridColumn: '1 / -1' }}>
      <StepButton onClick={() => onChange({ sigma: 0, span: EDGE_SPAN_MIN, centroid: 0 })}>還原預設</StepButton>
    </div>}
  </>;
}
