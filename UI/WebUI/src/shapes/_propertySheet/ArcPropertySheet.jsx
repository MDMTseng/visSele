// Property sheet for an `arc` shape — direct React component, sibling of
// LinePropertySheet. See LinePropertySheet for the contract + rationale.
//
// Arc-specific bits vs line:
//   - `direction` switch (stored as ±1, not bool — coerce in the handler).
//   - caliper width auto-default = arc length / count (not chord length).
import { caliperConfigProblem, CALIPER_MIN_COUNT_ARC } from '../_caliperFields';
import { ARC_POLARITY, EDGE_MIN_STRENGTH } from '../_caliperSeed';
import { EdgeProfileView } from './EdgeProfileView.jsx';
import { EdgeProfileFields } from './EdgeProfileFields.jsx';
import { B } from './bounds';
import React, { useEffect } from 'react';
import { arcSweep } from 'UTIL/MathTools';
import {
  Row, Section, NumberField, TextField, SwitchField, DropdownField,
  translate,
} from './primitives.jsx';

const EDGE_METHODS    = ['strongest', 'first', 'last', 'middle', 'nth'];
const EDGE_POLARITIES = ['any', 'rising', 'falling'];

// Arc length pt1→pt3 in def-mm. Used to seed caliper width on first
// flip to caliper mode so the boxes tile cleanly along the arc.
function arcLengthOf(shape) {
  // arcSweep, not a pt1->pt3 span. This was a third copy of a calculation that
  // never looked at pt2, and so returned the COMPLEMENT of the arc whenever it
  // was drawn the other way round.
  if (!(shape.pt1 && shape.pt2 && shape.pt3)) return 0;
  return arcSweep(shape.pt1, shape.pt2, shape.pt3).length;
}

function defaultCaliperWidth(shape, count) {
  const L = arcLengthOf(shape);
  return (L > 0 && count > 0) ? L / count : 0.1;
}

export function ArcPropertySheet({ shape, onUpdate, dict, dictTheme = 'arc', lockCaliper = false, onProbeEdges, mmpp = 0}) {
  const update = (patch) => onUpdate({ ...shape, ...patch });
  const updateSub = (key, patch) => onUpdate({
    ...shape,
    [key]: { ...(shape[key] || {}), ...patch },
  });

  const flipLocating = (next) => {
    const patch = { locating: next };
    if (next === 'caliper') {
      const count = 10;
      if (!shape.caliper) patch.caliper = {
        count, width: defaultCaliperWidth(shape, count),
        min_inliers: 5, max_error: 0.1,
      };
      if (!shape.edge) patch.edge = {
        // ARC_POLARITY: see arc.js -- falling costs -0.11mm on an inner radius.
        method: 'strongest', polarity: ARC_POLARITY, nth: 0, min_strength: EDGE_MIN_STRENGTH,
      };
    }
    update(patch);
  };

  // Edge-profile probe. The payload belongs to THIS shape and to the caliper
  // geometry currently on screen, so it is dropped whenever either moves --
  // stale evidence under a live slider is worse than no evidence.
  const [edgeProfile, setEdgeProfile] = React.useState(null);
  const [probeBusy, setProbeBusy]     = React.useState(false);
  const [probeNote, setProbeNote]     = React.useState(null);
  const calGeom = JSON.stringify([shape.id, shape.locating, shape.caliper]);
  useEffect(() => { setEdgeProfile(null); setProbeNote(null); }, [calGeom]);
  const runProbe = () => {
    if (!onProbeEdges) return;
    setProbeBusy(true); setProbeNote(null);
    onProbeEdges(shape)
      .then((p) => { setEdgeProfile(p); })
      .catch((e) => { setEdgeProfile(null); setProbeNote(String(e && e.message || e)); })
      .finally(() => setProbeBusy(false));
  };

  const t = (key) => translate(dict, dictTheme, key);
  const defaultTweak = { mul: [1.5], add: [0.1] };
  // 填滿: width = the spacing between neighbouring calipers, so the boxes
  // touch and the whole edge is covered. Anchors run from one end to the
  // other (i/(count-1), same as the core), so the spacing is L/(count-1);
  // one caliper gets the whole length.
  const fillWidth = () => {
    const L = arcLengthOf(shape);
    const n = Number(shape.caliper?.count) || 1;
    if (!(L > 0)) return NaN;
    return parseFloat((n > 1 ? L / (n - 1) : L).toFixed(4));
  };
  const widthTweak = { ...defaultTweak, extra: [{ label: t('fill'), title: t('fill_hint'), value: fillWidth }] };

  // shape_based defs are caliper-only: force caliper on open, hide the selector.
  useEffect(() => {
    if (lockCaliper && shape.locating !== 'caliper') flipLocating('caliper');
    // eslint-disable-next-line
  }, [lockCaliper, shape.id]);
  const isCaliper = lockCaliper || shape.locating === 'caliper';

  return <div>
    <Row label={t('type')}><span style={{ fontSize: 12 }}>{t('arc')}</span></Row>
    <TextField label={t('name')} value={shape.name}
      onCommit={(name) => update({ name })} />
    <NumberField {...B.margin} label={t('margin')} value={shape.margin}
      onCommit={(margin) => update({ margin })}
      tweak={defaultTweak} />
    {/* direction is stored as ±1; checked = -1, unchecked = +1 */}
    <SwitchField label={t('direction')}
      checked={shape.direction === -1}
      onChange={(v) => update({ direction: v ? -1 : 1 })} />
    {!lockCaliper &&
      <DropdownField label={t('locating')} value={shape.locating || 'contour'}
        options={['contour', 'caliper']} optionLabel={(v) => t('opt_' + v)} onChange={flipLocating} />}
    <DropdownField label={t('fit_mode')} value={shape.fit_mode || 'ls'}
      options={['ls', 'outer', 'inner']} optionLabel={(v) => t('opt_' + v)}
      onChange={(fit_mode) => update({ fit_mode })} />

    {isCaliper && <>
      <Section label={t('caliper')}>
        <NumberField {...B.count_arc} label={t('count')} value={shape.caliper?.count}
          onCommit={(count) => updateSub('caliper', { count })}
          tweak={{ add: [1] }} />
        <NumberField {...B.cal_width} label={t('width')} value={shape.caliper?.width}
          onCommit={(width) => updateSub('caliper', { width })}
          tweak={widthTweak} />
        <NumberField {...B.min_inliers} max={shape.caliper?.count}
          label={t('min_inliers')} value={shape.caliper?.min_inliers}
          onCommit={(min_inliers) => updateSub('caliper', { min_inliers })}
          tweak={{ add: [1] }} />
        <NumberField {...B.max_error} label={t('max_error')} value={shape.caliper?.max_error}
          onCommit={(max_error) => updateSub('caliper', { max_error })}
          tweak={defaultTweak} />
        {/* Same as the line sheet: said beside the fields that cause it,
            because the overlay draws green inlier crosses on a shape this
            configuration can never let succeed. */}
        {caliperConfigProblem(shape.caliper, CALIPER_MIN_COUNT_ARC) && (
          <div style={{ gridColumn: '1 / -1', color: '#c33', fontSize: 12,
                        lineHeight: 1.5, padding: '2px 0' }}>
            ⚠ {caliperConfigProblem(shape.caliper, CALIPER_MIN_COUNT_ARC)}
          </div>
        )}
      </Section>
      <Section label={t('edge')}>
        <DropdownField label={t('method')} value={shape.edge?.method}
          options={EDGE_METHODS} optionLabel={(v) => t('opt_' + v)}
          onChange={(method) => updateSub('edge', { method })} />
        <DropdownField label={t('polarity')} value={shape.edge?.polarity}
          options={EDGE_POLARITIES} optionLabel={(v) => t('opt_' + v)}
          onChange={(polarity) => updateSub('edge', { polarity })} />
        {shape.edge?.method === 'nth' &&
          <NumberField {...B.nth} label={t('nth')} value={shape.edge?.nth}
            onCommit={(nth) => updateSub('edge', { nth })}
            tweak={{ add: [1] }} />}
        <NumberField {...B.min_strength} label={t('min_strength')} value={shape.edge?.min_strength}
          onCommit={(min_strength) => updateSub('edge', { min_strength })}
          tweak={defaultTweak} />
        <EdgeProfileFields edge={shape.edge} t={t} onChange={(patch) => updateSub('edge', patch)} />
        {onProbeEdges && <EdgeProfileView
          profile={edgeProfile} busy={probeBusy} note={probeNote}
          shape={shape} mmpp={mmpp} onApply={(patch) => onUpdate({ ...shape, ...patch })}
          minStrength={shape.edge?.min_strength}
          polarity={shape.edge?.polarity}
          onChange={(min_strength) => updateSub('edge', { min_strength })}
          onProbe={runProbe} />}
      </Section>
    </>}
  </div>;
}
