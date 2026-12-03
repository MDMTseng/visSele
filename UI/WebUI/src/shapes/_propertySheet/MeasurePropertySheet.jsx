// Property sheet for a `measure` shape — direct React component, sibling of
// LinePropertySheet/ArcPropertySheet/SearchPointPropertySheet.
//
// Measure has 5 subtypes (distance, angle, radius, circle_info, calc) and
// a long shared field list (value + USL/LSL/UCL/LCL ± back-side copies,
// importance/width/quality_essential/orientation_essential/NGasNA/NAasNG,
// value_A/B/X/Y calibration, ref_baseLine + 3 ref slots). Limit-coupling
// onChange handlers from shapes/measure/index.js are reused so byte-identical
// def serialization is preserved — we just dispatch them inline at commit.
//
// Calc subtype: the bespoke `calc_f` editor (postfix-expression builder)
// remains as Measure_Calc_Editor in DefConfUI.js; we embed it directly here
// instead of redoing it as primitives.
import { B } from './bounds';
import React from 'react';
import { useSelector } from 'react-redux';
import { SHAPE_TYPE } from 'REDUX_STORE_SRC/actions/UIAct';
import { fields as measureFields, scaffoldMeasureSubtype, SUBTYPE_STASH_KEY } from '../measure';
import { ANGLE_RANGES } from '../measure/angle';
import { BACK_SIDE_LIMITS_ENABLED } from 'UTIL/backSideLimits';
import { Measure_Calc_Editor } from 'JSSRCROOT/DefConfUI';
import {
  Row, Section, NumberField, TextField, SwitchField, DropdownField,
  RefSlot, StepButton, NumberTweakActions, translate,
} from './primitives.jsx';

const SUBTYPES = Object.values(SHAPE_TYPE.measure_subtype).filter(v => v !== 'NA');
const CIRCLE_INFO_TYPES = Object.values(SHAPE_TYPE._circle_info_type);

// Resolve a field's onChange (from the measure module's `fields` decl) and
// apply it after writing the new value. Mirrors what DefConfUI's jsonChange
// would do via applyFieldChange — keeps coupling (value→UCL/LCL/USL/LSL etc.)
// working from the per-shape component too.
function commitField(shape, key, newVal, onUpdate) {
  const next = { ...shape, [key]: newVal };
  const field = measureFields[key];
  if (field && typeof field.onChange === 'function') {
    field.onChange(next, shape[key]);
  }
  onUpdate(next);
}

const wrap360 = (v) => ((Number(v) % 360) + 360) % 360;

// SETTING A NUMBER SHOULD NOT REQUIRE A KEYBOARD.
//
// Target and limits are the numbers an operator changes most, on a machine
// where typing is the slowest and least reliable thing they can do. Two buttons
// remove nearly all of it:
//
//   目標   ← the value just measured, rounded to 0.01. Rounding is the point:
//          a target of 2.3175 is a reading, not a specification.
//   規格/管制上下限  ← the target, as a starting point. From there +0.1 / +0.01
//          walks it out, which is how a tolerance is actually chosen.
//
// They sit in the same popover as the existing +/- steps, so they cost no
// vertical space in a 200px column, and each offers itself only when it has
// something to give -- no CHECK yet, no measured value, no button.
function TargetActions({ measured, value, onCommit, tweak }) {
  const has = Number.isFinite(measured);
  return <>
    {has && <StepButton title={'用量測值 ' + measured.toFixed(4)}
      onClick={() => onCommit(Math.round(measured * 100) / 100)}>
      ←{(Math.round(measured * 100) / 100).toFixed(2)}
    </StepButton>}
    <NumberTweakActions value={value} onCommit={onCommit}
      mul={tweak && tweak.mul} add={tweak && tweak.add} />
  </>;
}

function LimitActions({ target, value, onCommit, tweak }) {
  const has = Number.isFinite(target);
  return <>
    {has && <StepButton title={'跟隨目標 ' + target}
      onClick={() => onCommit(target)}>←目標</StepButton>}
    <NumberTweakActions value={value} onCommit={onCommit}
      mul={tweak && tweak.mul} add={tweak && tweak.add} />
  </>;
}

export function MeasurePropertySheet({
  shape, shapeList, onUpdate, onTracePick, dict, dictTheme = 'measure', measured,
}) {
  const t = (key) => translate(dict, dictTheme, key);
  const set = (key) => (v) => commitField(shape, key, v, onUpdate);

  const limitTweak  = { add: [0.1, 0.01] };
  const sizeTweak   = { mul: [1.5], add: [0.1] };
  const angleActs   = (key, currentVal) => <>
    <StepButton onClick={() => commitField(shape, key, wrap360((currentVal||0)+30), onUpdate)}>+30</StepButton>
    <StepButton onClick={() => commitField(shape, key, wrap360((currentVal||0)-30), onUpdate)}>−30</StepButton>
    <StepButton onClick={() => commitField(shape, key, wrap360((currentVal||0)+5), onUpdate)}>+5</StepButton>
    <StepButton onClick={() => commitField(shape, key, wrap360((currentVal||0)-5), onUpdate)}>−5</StepButton>
    <StepButton onClick={() => commitField(shape, key, 0, onUpdate)}>0</StepButton>
  </>;

  const isCalc       = shape.subtype === SHAPE_TYPE.measure_subtype.calc;
  const isCircleInfo = shape.subtype === SHAPE_TYPE.measure_subtype.circle_info;
  const isAngle      = shape.subtype === SHAPE_TYPE.measure_subtype.angle;
  const ANGLE_MODES  = ['signed', 'quadrant'];
  const angleModeLabel = (m) => (m === 'signed' ? '向量(新)' : '夾角(象限,舊)');
  const rangeLabel = (k) => { const r = ANGLE_RANGES.find((x) => x.key === k); return r ? r.label : k; };
  const rangeHint = (k) => { const r = ANGLE_RANGES.find((x) => x.key === k); return r ? r.hint : ''; };
  const refCount     = isCalc ? 0 : 3;
  // Subtypes this measure has been before, whose settings are waiting under
  // subtype_bk. Listed so the operator can see the switch is reversible.
  const stashedSubtypes = Object.keys(shape[SUBTYPE_STASH_KEY] || {})
    .filter((v) => v !== shape.subtype);

  return <div>
    <Row label={t('type')}><span style={{ fontSize: 12 }}>{t('measure')}</span></Row>
    <TextField label={t('name')} value={shape.name}
      onCommit={(name) => onUpdate({ ...shape, name })} />
    {/* A subtype change has to bring the new subtype's own fields with it --
        calc without calc_f throws on the next render. scaffoldMeasureSubtype
        adds only what is missing; the operator's label point and limits stay. */}
    <DropdownField label={t('subtype')} value={shape.subtype}
      options={SUBTYPES} optionLabel={(v) => t('opt_' + v)}
      onChange={(subtype) => {
        const next = scaffoldMeasureSubtype(shape, subtype);
        if (next) onUpdate(next);
      }} />
    {/* A dropdown that silently discards hand-picked refs is a trap. It no
        longer does -- but the operator has to be TOLD that, at the moment of
        the change, or they will still redo the work by hand. */}
    {stashedSubtypes.length > 0 && <Row label="">
      <span style={{ fontSize: 11, color: '#888' }}>
        已保留 {stashedSubtypes.map((v) => t('opt_' + v)).join('、')} 的設定,切回去會自動還原
      </span></Row>}

    {/* Angle mode. 'signed' is the parallelism / squareness measure: the
        rotation from line A (ref 0, the reference) to line B minus the
        nominal, wrapped into -90..+90, CCW positive. No intersection, no
        quadrant, so two parallel lines read exactly 0 and the label point
        only places the overlay. Absent = the classic quadrant angle. */}
    {isAngle && <Section label="角度模式">
      <DropdownField label="模式" value={shape.angle_mode || 'quadrant'}
        options={ANGLE_MODES} optionLabel={angleModeLabel}
        onChange={(m) => onUpdate({ ...shape, angle_mode: m === 'signed' ? 'signed' : undefined,
                                    ...(m === 'signed' && shape.nominal_deg === undefined ? { nominal_deg: 0 } : {}) })} />
      {shape.angle_mode === 'signed' && <>
        <DropdownField label="範圍" value={shape.angle_range || 'signed90'}
          options={ANGLE_RANGES.map((r) => r.key)} optionLabel={rangeLabel}
          onChange={(k) => onUpdate({ ...shape, angle_range: k })} />
        <Row label=""><span style={{ fontSize: 11, color: '#888' }}>{rangeHint(shape.angle_range || 'signed90')}</span></Row>
        <NumberField label="標稱" unit="º" step={1} value={shape.nominal_deg ?? 0}
          onCommit={(v) => onUpdate({ ...shape, nominal_deg: Number(v) || 0 })}
          quickActions={<>
            <StepButton onClick={() => onUpdate({ ...shape, nominal_deg: 0 })}>0 平行</StepButton>
            <StepButton onClick={() => onUpdate({ ...shape, nominal_deg: 90 })}>90 垂直</StepButton>
          </>} />
        <Row label=""><span style={{ fontSize: 11, color: '#888' }}>
          以兩條線的方向向量算,線 A = 參照 0,逆時針為正,先減標稱再折到所選範圍;標籤點只決定畫在哪。</span></Row>
      </>}
    </Section>}

    {/* Target + control/spec limits */}
    <Section label={t('target')}>
      {shape.angleDeg !== undefined &&
        <NumberField {...B.angleDeg} label={t('angleDeg')} value={shape.angleDeg}
          onCommit={(v) => commitField(shape, 'angleDeg', wrap360(v), onUpdate)}
          quickActions={angleActs('angleDeg', shape.angleDeg)} />}
      <NumberField {...B.limit} label={t('value')} value={shape.value}
        onCommit={set('value')}
        quickActions={<TargetActions measured={measured} value={shape.value}
          onCommit={set('value')} tweak={limitTweak} />} />
      <NumberField {...B.limit} label={t('USL')} value={shape.USL}
        onCommit={set('USL')}
        quickActions={<LimitActions target={shape.value} value={shape.USL}
          onCommit={set('USL')} tweak={limitTweak} />} />
      <NumberField {...B.limit} label={t('LSL')} value={shape.LSL}
        onCommit={set('LSL')}
        quickActions={<LimitActions target={shape.value} value={shape.LSL}
          onCommit={set('LSL')} tweak={limitTweak} />} />
      <NumberField {...B.limit} label={t('UCL')} value={shape.UCL}
        onCommit={set('UCL')}
        quickActions={<LimitActions target={shape.value} value={shape.UCL}
          onCommit={set('UCL')} tweak={limitTweak} />} />
      <NumberField {...B.limit} label={t('LCL')} value={shape.LCL}
        onCommit={set('LCL')}
        quickActions={<LimitActions target={shape.value} value={shape.LCL}
          onCommit={set('LCL')} tweak={limitTweak} />} />
    </Section>

    {/* Back-side limit set (toggle + nested copy) */}
    {/* Back-side limits are disabled (UTIL/backSideLimits.js). The switch is
        hidden rather than merely ignored: leaving a control that configures
        nothing is how someone spends an afternoon setting numbers the machine
        will not use -- which is most of what the audit found. A def that
        already carries _b values keeps them; they are stripped from the wire
        def, so the core stops applying them too. */}
    {BACK_SIDE_LIMITS_ENABLED && <SwitchField label={t('back_value_setup')}
      checked={!!shape.back_value_setup}
      onChange={(v) => commitField(shape, 'back_value_setup', v, onUpdate)} />}
    {BACK_SIDE_LIMITS_ENABLED && shape.back_value_setup && <Section label={t('back')}>
      <NumberField {...B.limit} label={t('value_b')} value={shape.value_b}
        onCommit={set('value_b')} tweak={limitTweak} />
      <NumberField {...B.limit} label={t('USL_b')} value={shape.USL_b}
        onCommit={set('USL_b')} tweak={limitTweak} />
      <NumberField {...B.limit} label={t('LSL_b')} value={shape.LSL_b}
        onCommit={set('LSL_b')} tweak={limitTweak} />
      <NumberField {...B.limit} label={t('UCL_b')} value={shape.UCL_b}
        onCommit={set('UCL_b')} tweak={limitTweak} />
      <NumberField {...B.limit} label={t('LCL_b')} value={shape.LCL_b}
        onCommit={set('LCL_b')} tweak={limitTweak} />
    </Section>}

    {/* Behavior */}
    <Section label={t('behavior')}>
      <NumberField {...B.importance} label={t('importance')} value={shape.importance}
        onCommit={set('importance')} tweak={{ add: [1] }} />
      {/* <NumberField label={t('width')} value={shape.width}
        onCommit={set('width')} tweak={sizeTweak} /> */}
      <SwitchField label={t('quality_essential')}
        checked={shape.quality_essential !== false}
        onChange={(v) => commitField(shape, 'quality_essential', v, onUpdate)} />
      <SwitchField label={t('orientation_essential')}
        checked={!!shape.orientation_essential}
        onChange={(v) => commitField(shape, 'orientation_essential', v, onUpdate)} />
      <SwitchField label={t('NGasNA')} checked={!!shape.NGasNA}
        onChange={(v) => commitField(shape, 'NGasNA', v, onUpdate)} />
      <SwitchField label={t('NAasNG')} checked={!!shape.NAasNG}
        onChange={(v) => commitField(shape, 'NAasNG', v, onUpdate)} />
    </Section>

    {/* Calibration mapping value_A/B → value_X/Y */}
    <Section label={t('value_mapping')}>
      <NumberField {...B.mapping} label={t('value_A')} value={shape.value_A} onCommit={set('value_A')} tweak={sizeTweak} />
      <NumberField {...B.mapping} label={t('value_B')} value={shape.value_B} onCommit={set('value_B')} tweak={sizeTweak} />
      <NumberField {...B.mapping} label={t('value_X')} value={shape.value_X} onCommit={set('value_X')} tweak={sizeTweak} />
      <NumberField {...B.mapping} label={t('value_Y')} value={shape.value_Y} onCommit={set('value_Y')} tweak={sizeTweak} />
    </Section>

    {/* circle_info subtype: which scalar to extract */}
    {isCircleInfo && <DropdownField label={t('info_type')}
      value={shape.info_type}
      options={CIRCLE_INFO_TYPES} optionLabel={(v) => t('opt_' + v)}
      onChange={(info_type) => onUpdate({ ...shape, info_type })} />}

    {/* References */}
    <Section label={t('ref_baseLine') || 'ref_baseLine'}>
      <Row label={t('baseLine') || '0'}>
        <RefSlot emptyLabel={t('pick_ref')} refEntry={shape.ref_baseLine} shapeList={shapeList}
          onPick={() => onTracePick && onTracePick(['ref_baseLine'])} />
      </Row>
    </Section>

    {refCount > 0 && <Section label={t('ref') || 'ref'}>
      {Array.from({ length: refCount }).map((_, i) => (
        <Row key={i} label={String(i)}>
          <RefSlot emptyLabel={t('pick_ref')} refEntry={shape.ref && shape.ref[i]} shapeList={shapeList}
            onPick={() => onTracePick && onTracePick(['ref', String(i)])} />
        </Row>
      ))}
    </Section>}

    {/* calc subtype: postfix-expression builder. Delegates to the legacy
        Measure_Calc_Editor (DefConfUI export) — bespoke widget that's not
        worth re-implementing as primitives yet. */}
    {isCalc && <CalcFEditor shape={shape} shapeList={shapeList}
      onUpdate={onUpdate} onTracePick={onTracePick} calcLabel={t('calc_f')} />}
  </div>;
}

// Wraps Measure_Calc_Editor in a JsonEditBlock-style { target, onChange,
// renderContext } adapter so the legacy component drops in unchanged.
function CalcFEditor({ shape, shapeList, onUpdate, onTracePick, calcLabel }) {
  // measure_list: every other measure (Measure_Calc_Editor filters internally
  // for loop avoidance via refChainHasLoop, but we pre-filter by type at least).
  const measure_list = (shapeList || []).filter(s => s.type === SHAPE_TYPE.measure);
  const target = { obj: shape, keyTrace: ['calc_f'] };
  const onChange = (_tar, _type, evt) => {
    // Measure_Calc_Editor's onChange signature: (target, "input", { target: { value: { exp, post_exp } } })
    const next = evt && evt.target && evt.target.value;
    if (!next) return;
    onUpdate({ ...shape, calc_f: next });
  };
  return <Section label={calcLabel}>
    <Measure_Calc_Editor target={target} onChange={onChange} className=""
      renderContext={{
        measure_list,
        ref_keyTrace_callback: (kt) => onTracePick && onTracePick(kt),
        ref: shape.ref || [],
      }} />
  </Section>;
}
