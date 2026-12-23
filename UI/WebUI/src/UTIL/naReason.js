// The core's NA reasons, in the operator's language. The core writes them in
// English because they also go to the log; anything unrecognised is shown as it
// came, never dropped.
const RULES = [
  [/^(line|circle) fit failed: (\d+) calipers placed, (\d+) found an edge, (\d+) kept, (\d+) needed$/,
    (m) => (Number(m[3]) < Number(m[5])
      ? `放了 ${m[2]} 支卡尺，只有 ${m[3]} 支找到邊，需要 ${m[5]} 支`
      : `${m[3]} 支卡尺找到邊，但只有 ${m[4]} 支排得成一條線，需要 ${m[5]} 支（容許殘差太小，或抓到別的邊）`)],
  [/^circle fit failed: (\d+) calipers placed, (\d+) found an edge, (\d+) needed$/,
    (m) => (Number(m[2]) < Number(m[3])
      ? `放了 ${m[1]} 支卡尺，只有 ${m[2]} 支找到邊，需要 ${m[3]} 支`
      : `${m[2]} 支卡尺找到邊，但排不成一個圓（需要 ${m[3]} 支）`)],
  [/^no edge over min_strength in the search band$/, () => '搜尋範圍內沒有超過強度門檻的邊'],
  [/^edge\.nth=(\d+): fewer than (\d+) edges/, (m) => `要取第 ${m[2]} 個邊，但範圍內沒有這麼多`],
  [/^edge\.min_strength unset$/, () => '沒有設定強度門檻'],
  [/^lines are parallel$/, () => '兩條線平行，沒有交點'],
  [/^scan window off-frame/, () => '搜尋範圍超出畫面'],
  [/^circle fit failed: contour mode/, () => '輪廓上找不到圓'],
  [/^no contour section for this arc/, () => '這段弧附近沒有輪廓'],
];
export function naReasonText(reason) {
  if (!reason) return '';
  for (const [re, f] of RULES) { const m = re.exec(reason); if (m) return f(m); }
  return reason;
}
