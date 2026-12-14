// Range controls preview horizontal drags while leaving vertical scrolling alone.
import { el } from './ui-helpers.mjs';

export function createScrollSafeRange({ min, max, value, ariaLabel, normalize, onLive, onCommit }) {
  let curVal = String(normalize(value));
  let tActive = false;
  let tAxis = '';
  let tStartX = 0;
  let tStartY = 0;
  let tStartScroll = 0;
  let tMovedVal = null;
  let tGuardUntil = 0;

  const mapTouchX = (sl, clientX) => {
    const rect = sl.getBoundingClientRect?.();
    if (rect && rect.width > 0) {
      const pad = Math.min(10, rect.width * 0.1);
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left - pad) / Math.max(1, rect.width - pad * 2)));
      return normalize(min + ratio * (max - min));
    }
    return normalize(sl.value);
  };

  let sl = null;
  const finishTouch = (ev) => {
    if (!tActive) return;
    const committed = ev?.type !== 'touchcancel' && tAxis === 'x' && tMovedVal !== null;
    const hadLive = tMovedVal !== null;
    const finalVal = tMovedVal;
    tActive = false;
    tAxis = '';
    tMovedVal = null;
    tGuardUntil = Date.now() + 350;
    if (committed) {
      curVal = String(finalVal);
      if (sl) sl.value = curVal;
      onCommit?.(finalVal);
    } else {
      if (sl) sl.value = curVal;
      if (hadLive) onLive?.(normalize(curVal));
    }
  };

  sl = el('input', {
    type: 'range',
    className: 'rc-range',
    min: String(min),
    max: String(max),
    step: '1',
    value: curVal,
    'aria-label': ariaLabel,
    onClick: (ev) => ev?.stopPropagation?.(),
    onPointerDown: (ev) => {
      if (ev?.pointerType === 'touch') {
        tActive = true;
        tAxis = '';
        tMovedVal = null;
        sl.value = curVal;
      }
    },
    onPointerCancel: (ev) => {
      if (ev?.pointerType === 'touch') finishTouch({ type: 'touchcancel' });
    },
    onInput: (ev) => {
      ev?.stopPropagation?.();
      if (tActive || Date.now() < tGuardUntil) {
        if (tAxis !== 'x') sl.value = curVal;
        return;
      }
      const v = normalize(ev?.target?.value);
      curVal = String(v);
      onLive?.(v);
    },
    onChange: (ev) => {
      ev?.stopPropagation?.();
      if (tActive || Date.now() < tGuardUntil) {
        if (tAxis !== 'x') sl.value = curVal;
        return;
      }
      const v = normalize(ev?.target?.value);
      curVal = String(v);
      onCommit?.(v);
    },
  });

  sl.addEventListener(
    'touchstart',
    (ev) => {
      const t = ev.touches?.[0];
      if (!t) return;
      tActive = true;
      tAxis = '';
      tMovedVal = null;
      tStartX = t.clientX;
      tStartY = t.clientY;
      tStartScroll = sl.closest?.('.rc-more-body')?.scrollTop || 0;
      sl.value = curVal;
    },
    { passive: true }
  );

  sl.addEventListener(
    'touchmove',
    (ev) => {
      if (!tActive) return;
      const t = ev.touches?.[0];
      if (!t) return;
      const dx = Math.abs(t.clientX - tStartX);
      const dy = Math.abs(t.clientY - tStartY);
      const ds = Math.abs((sl.closest?.('.rc-more-body')?.scrollTop || 0) - tStartScroll);
      if (!tAxis) {
        if (ds > 2 || (dy > 6 && dy >= dx * 0.85)) {
          tAxis = 'y';
        } else if (dx >= 8 && dx > dy * 1.35) {
          tAxis = 'x';
        }
      }
      if (tAxis === 'x') {
        if (ev.cancelable) ev.preventDefault();
        const v = mapTouchX(sl, t.clientX);
        sl.value = String(v);
        if (v !== tMovedVal) {
          tMovedVal = v;
          onLive?.(v);
        }
      } else {
        sl.value = curVal;
      }
    },
    { passive: false }
  );

  sl.addEventListener('touchend', finishTouch, { passive: true });
  sl.addEventListener('touchcancel', finishTouch, { passive: true });
  return sl;
}

export function buildRangeSliderBlock(o) {
  if (!o.onSelect) return null;
  const u = o.unit || '';
  const fmt = typeof o.formatValue === 'function' ? o.formatValue : (v) => `${v}${u}`;
  const cur = o.normalize(o.value);
  const vp = el('span', { className: 'rc-range-val', text: fmt(cur) });
  const sl = createScrollSafeRange({
    min: o.min,
    max: o.max,
    value: cur,
    ariaLabel: o.ariaLabel || o.title,
    normalize: o.normalize,
    onLive: (v) => {
      vp.textContent = fmt(v);
      o.onSelect(v, { commit: false });
    },
    onCommit: (v) => {
      vp.textContent = fmt(v);
      o.onSelect(v, { commit: true });
    },
  });
  return el(
    'div',
    { className: 'rc-more-seg-block' },
    el('div', { className: 'rc-range-head' }, el('span', { className: 'rc-more-row-title', text: o.title }), vp),
    el('div', { className: 'rc-range-row' }, el('span', { className: 'rc-range-end', text: o.lowLabel || '' }), sl, el('span', { className: 'rc-range-end', text: o.highLabel || '' }))
  );
}
