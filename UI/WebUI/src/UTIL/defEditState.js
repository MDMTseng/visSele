// Two questions about the def in the editor, each answered in ONE place:
//   * has the operator changed anything that would be lost?
//   * which 製程 limit rows still belong to a measurement?
import { defFileGeneration, GetObjElement } from 'UTIL/MISC_Util';
import { SHAPE_TYPE } from 'REDUX_STORE_SRC/actions/UIAct';

const marginKey = (edit_info) =>
  JSON.stringify(GetObjElement(edit_info, ['__decorator', 'control_margin_info']) || {});

// What this def looks like when nobody has touched it.
//
// NOT the hash in the file. Loading fills in fields an older build did not
// write, so regenerating an untouched recipe gives another hash than the one on
// disk -- 373 of 391 production recipes did -- and a warning that always fires
// is one people learn to dismiss. So the baseline is the regenerated def.
//
// The 製程 limit rows are compared separately: they live in __decorator, which
// is outside the hash by design, and they decide how parts are graded.
export function cleanMark(edit_info, sha1) {
  return {
    __clean_sha1: sha1 !== undefined ? sha1 : defFileGeneration(edit_info).featureSet_sha1,
    __clean_margin: marginKey(edit_info),
  };
}

// `generated` is passed by callers that already hold defFileGeneration's result.
export function defIsDirty(edit_info, generated) {
  // A retake is a new object that no file holds yet.
  if (edit_info.__img_fresh_capture) return true;
  // No def is loaded (first start, or the file was refused): only shapes drawn
  // since then can be lost.
  if (!edit_info.DefFileHash && edit_info.__clean_sha1 === undefined)
    return ((edit_info._obj && edit_info._obj.shapeList) || []).length > 0;
  const now = (generated || defFileGeneration(edit_info)).featureSet_sha1;
  if (edit_info.__clean_sha1 === undefined) return now !== edit_info.DefFileHash;
  return now !== edit_info.__clean_sha1 || marginKey(edit_info) !== edit_info.__clean_margin;
}

// Rows are keyed by shape id, and a new shape takes (largest id + 1). A row left
// behind by a deleted measurement is therefore picked up by the next one added
// after a reload, which is then graded against somebody else's limits.
//
// Tags are kept even when they end up empty: the 製程 itself still exists.
// Returns the same object when there is nothing to remove.
export function pruneCtrlMargin(control_margin_info, shapeList) {
  if (!control_margin_info || !Array.isArray(shapeList))
    return { info: control_margin_info, removed: [] };
  const ids = new Set(shapeList
    .filter((s) => s && s.type === SHAPE_TYPE.measure).map((s) => s.id));
  const removed = [];
  const info = {};
  for (const tag of Object.keys(control_margin_info)) {
    const rows = control_margin_info[tag];
    if (!Array.isArray(rows)) { info[tag] = rows; continue; }
    info[tag] = rows.filter((r) => {
      if (r && ids.has(r.id)) return true;
      removed.push({ tag, row: r });
      return false;
    });
  }
  return removed.length ? { info, removed } : { info: control_margin_info, removed };
}
