// The frame of the new setup screen: panel left of the picture on a wide
// screen, under it on a tall one. The picture is never behind the panel.
//
// Next to the old screen, off until chosen, and remembered per machine.
import React, { useEffect, useState } from 'react';
import { INK } from './setupKit.jsx';

const KEY = 'setup_ui_v2';
export const readSetupV2 = () => { try { return window.localStorage.getItem(KEY) === '1'; } catch (e) { return false; } };
export const writeSetupV2 = (on) => { try { window.localStorage.setItem(KEY, on ? '1' : '0'); } catch (e) { /* this session only */ } };

export const TALL_QUERY = '(orientation: portrait)';
export function useTall() {
  const [tall, setTall] = useState(() => window.matchMedia(TALL_QUERY).matches);
  useEffect(() => {
    const m = window.matchMedia(TALL_QUERY), on = () => setTall(m.matches);
    m.addEventListener('change', on); on();
    return () => m.removeEventListener('change', on);
  }, []);
  return tall;
}

// The two children keep their places whichever screen is on, so changing over
// does not rebuild the canvas and lose the zoom. Out of the flow: the badges
// that follow it in the page have no position of their own and sit at the top.
export function SetupFrame({ v2, picture, children }) {
  const tall = useTall();
  return <div style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', ...(v2 ? { display: 'flex', flexDirection: tall ? 'column' : 'row-reverse' } : {}) }}>
    <div key="picture" className={v2 ? 'overlayCon' : 'HXF'} style={v2 ? { flex: 1, minWidth: 0, minHeight: 0 }
      // Out of the flow: the old menu has no `top` and lands below whatever is in it.
      : { position: 'absolute', top: 0, left: 0, width: '100%' }}>{picture}</div>
    {children}
  </div>;
}

export function SetupPanel({ title, sub, onBack, footer, children }) {
  const tall = useTall(), [folded, setFolded] = useState(false);
  const shut = tall && folded;
  const icon = { width: 48, height: 44, border: 0, borderRadius: 6, background: 'none', color: '#fff', display: 'grid', placeItems: 'center', cursor: 'pointer', flex: 'none' };
  const svg = (d) => <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true"><path d={d} /></svg>;
  return <div data-testid="setup-panel" style={{ width: tall ? '100%' : 320, height: tall ? (shut ? 52 : '46%') : '100%', flex: 'none', display: 'flex', flexDirection: 'column', background: '#f7f8f9', color: INK, fontSize: 15, textAlign: 'left', boxShadow: '0 0 0 1px #aeb4ba', zIndex: 1 }}>
    <div style={{ height: 52, flex: 'none', display: 'flex', alignItems: 'center', gap: 6, padding: '0 6px', background: INK, color: '#fff' }}>
      {onBack && <button type="button" aria-label="返回" data-testid="setup-back" onClick={onBack} style={icon}>{svg('M12.5 3.5 6 10l6.5 6.5')}</button>}
      <div style={{ flex: 1, minWidth: 0, paddingLeft: onBack ? 0 : 8 }}>
        <div style={{ fontWeight: 700, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{title}</div>
        {sub && <div style={{ fontSize: 12, color: '#c3cad1' }}>{sub}</div>}
      </div>
      {tall && <button type="button" data-testid="setup-fold" aria-label={shut ? '展開設定' : '收起設定，放大影像'} onClick={() => setFolded(!folded)} style={icon}>{svg(shut ? 'M4 12.5 10 6.5 16 12.5' : 'M4 7.5 10 13.5 16 7.5')}</button>}
    </div>
    {/* Hidden, not removed: folding must not drop a half-typed value. */}
    <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: shut ? 'none' : 'block' }}>{children}</div>
    {footer && !shut && <div style={{ flex: 'none', display: 'grid', gridAutoFlow: 'column', gridAutoColumns: '1fr', gap: 8, padding: 10, borderTop: '1px solid #cdd3d9', background: '#eef0f2' }}>{footer}</div>}
  </div>;
}
