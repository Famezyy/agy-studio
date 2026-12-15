/**
 * Shared 16x16 Stroke-Based SVG Icon Registry for AGY Studio Autonomy Profiles & Dock States.
 * Matches the visual grammar of sidebar status icons (`desktop/modules/sidebar-status.mjs`):
 * crisp `viewBox="0 0 16 16"`, `stroke="currentColor"`, `stroke-linecap="round"`, `stroke-linejoin="round"`.
 * - Pure DOM helper (`createAutonomyIconSvg` / `renderAutonomyIconInto`) using `createElementNS` for runtime capsules & popovers.
 * - Static HTML helper (`getAutonomyIconSvgHtml`) for Settings template views.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Each icon descriptor declares `strokeWidth` and an array of minimal SVG primitives:
 *   ['path', { d }] | ['circle', { cx, cy, r, fill?, stroke? }]
 */
export const AUTONOMY_ICON_SPECS = Object.freeze({
  // Solo (专注): Precision focus crosshair reticle + center point
  solo: Object.freeze({
    strokeWidth: '1.5',
    shapes: Object.freeze([
      Object.freeze(['circle', Object.freeze({ cx: '8', cy: '8', r: '4.5' })]),
      Object.freeze(['path', Object.freeze({ d: 'M8 1.6v1.9M8 12.5v1.9M1.6 8h1.9M12.5 8h1.9' })]),
      Object.freeze(['circle', Object.freeze({ cx: '8', cy: '8', r: '1.25', fill: 'currentColor', stroke: 'none' })]),
    ]),
  }),

  // Guarded (护航): Protective escort shield with crisp inner check
  guarded: Object.freeze({
    strokeWidth: '1.45',
    shapes: Object.freeze([
      Object.freeze([
        'path',
        Object.freeze({ d: 'M8 1.7L13.3 3.9v3.9c0 3.35-2.25 5.55-5.3 6.5-3.05-.95-5.3-3.15-5.3-6.5V3.9L8 1.7Z' }),
      ]),
      Object.freeze(['path', Object.freeze({ d: 'M5.75 8.15l1.55 1.55 3.1-3.3' })]),
    ]),
  }),

  // Fleet (舰队): Synchronized 3-node multi-agent delta formation
  fleet: Object.freeze({
    strokeWidth: '1.45',
    shapes: Object.freeze([
      Object.freeze(['circle', Object.freeze({ cx: '8', cy: '3.4', r: '1.85' })]),
      Object.freeze(['circle', Object.freeze({ cx: '3.4', cy: '12', r: '1.85' })]),
      Object.freeze(['circle', Object.freeze({ cx: '12.6', cy: '12', r: '1.85' })]),
      Object.freeze(['path', Object.freeze({ d: 'M7.1 5.05L4.3 10.35M8.9 5.05L11.7 10.35M5.25 12h5.5' })]),
    ]),
  }),

  // Contextual: Review / Reviewing (4-point sparkle)
  review: Object.freeze({
    strokeWidth: '1.45',
    shapes: Object.freeze([
      Object.freeze(['path', Object.freeze({ d: 'M8 1.8L9.65 6.35L14.2 8L9.65 9.65L8 14.2L6.35 9.65L1.8 8L6.35 6.35Z' })]),
    ]),
  }),

  // Contextual: Resume (crisp play triangle)
  resume: Object.freeze({
    strokeWidth: '1.5',
    shapes: Object.freeze([
      Object.freeze(['path', Object.freeze({ d: 'M5.1 3.3L12.7 8L5.1 12.7Z' })]),
    ]),
  }),

  // Contextual: Compact (crisp lightning bolt, avoids Windows emoji fallback)
  compact: Object.freeze({
    strokeWidth: '1.45',
    shapes: Object.freeze([
      Object.freeze(['path', Object.freeze({ d: 'M9.1 1.8L3.9 8.7h4l-.9 5.5 5.2-6.9h-4l.9-5.5Z' })]),
    ]),
  }),

  // Contextual: Milestone Handoff (crisp anchor, avoids Windows emoji fallback)
  handoff: Object.freeze({
    strokeWidth: '1.45',
    shapes: Object.freeze([
      Object.freeze(['circle', Object.freeze({ cx: '8', cy: '3.6', r: '1.45' })]),
      Object.freeze(['path', Object.freeze({ d: 'M8 5.05v8.75M5.2 7.3h5.6M3.4 10.3a4.6 4.6 0 0 0 9.2 0' })]),
    ]),
  }),

  // Contextual: Handed Off Lineage (origin node -> forward continuation arrow)
  handed_off: Object.freeze({
    strokeWidth: '1.5',
    shapes: Object.freeze([
      Object.freeze(['circle', Object.freeze({ cx: '3.6', cy: '4.2', r: '1.6' })]),
      Object.freeze(['path', Object.freeze({ d: 'M3.6 5.8v1.8a3.2 3.2 0 0 0 3.2 3.2h5.6' })]),
      Object.freeze(['path', Object.freeze({ d: 'M10.3 8.6l2.4 2.4-2.4 2.4', 'data-agy-arrow': '1' })]),
    ]),
  }),

  // Contextual: Right chevron for Lineage CTA buttons
  chevron_right: Object.freeze({
    strokeWidth: '1.8',
    shapes: Object.freeze([
      Object.freeze(['path', Object.freeze({ d: 'M6 3.5l4.5 4.5L6 12.5' })]),
    ]),
  }),

  // Contextual: Verify & Land ready / collision branch merge glyph
  verify_land: Object.freeze({
    strokeWidth: '1.5',
    shapes: Object.freeze([
      Object.freeze(['circle', Object.freeze({ cx: '4.5', cy: '3.8', r: '1.5' })]),
      Object.freeze(['circle', Object.freeze({ cx: '4.5', cy: '12.2', r: '1.5' })]),
      Object.freeze(['circle', Object.freeze({ cx: '11.8', cy: '5.2', r: '1.5' })]),
      Object.freeze(['path', Object.freeze({ d: 'M4.5 5.3v5.4M11.8 6.7c0 2.3-2.4 2.6-7.3 2.9' })]),
    ]),
  }),

  // Contextual: Dismiss X icon
  close: Object.freeze({
    strokeWidth: '1.5',
    shapes: Object.freeze([
      Object.freeze(['path', Object.freeze({ d: 'M4.5 4.5l7 7M11.5 4.5l-7 7' })]),
    ]),
  }),
});

export function normalizeAutonomyIconKind(kind) {
  const k = String(kind || '').trim().toLowerCase();
  if (k === 'reviewing') return 'review';
  if (Object.prototype.hasOwnProperty.call(AUTONOMY_ICON_SPECS, k)) return k;
  return 'guarded';
}

export function createAutonomyIconSvg(
  kind,
  { size = 13, className = 'agy-auto-svg', doc = typeof document !== 'undefined' ? document : null } = {}
) {
  if (!doc || typeof doc.createElementNS !== 'function') return null;
  const norm = normalizeAutonomyIconKind(kind);
  const spec = AUTONOMY_ICON_SPECS[norm];
  const svg = doc.createElementNS(SVG_NS, 'svg');
  if (className) svg.setAttribute('class', className);
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', spec.strokeWidth);
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('data-agy-icon', norm);

  for (const [tag, attrs] of spec.shapes) {
    const node = doc.createElementNS(SVG_NS, tag);
    for (const [attr, val] of Object.entries(attrs)) {
      node.setAttribute(attr, val);
    }
    svg.appendChild(node);
  }
  return svg;
}

export function renderAutonomyIconInto(container, kind, opts = {}) {
  if (!container) return false;
  const norm = normalizeAutonomyIconKind(kind);
  const size = opts.size ?? 13;
  const key = `${norm}:${size}`;
  if (container.getAttribute?.('data-icon-key') === key && container.firstElementChild?.tagName?.toLowerCase() === 'svg') {
    return false;
  }
  const doc = opts.doc || container.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const svg = createAutonomyIconSvg(norm, { ...opts, size, doc });
  if (!svg) return false;
  container.setAttribute?.('data-icon-kind', norm);
  container.setAttribute?.('data-icon-key', key);
  container.replaceChildren(svg);
  return true;
}

export function getAutonomyIconSvgHtml(kind, { size = 13, className = 'agy-auto-svg' } = {}) {
  const norm = normalizeAutonomyIconKind(kind);
  const spec = AUTONOMY_ICON_SPECS[norm];
  const clsAttr = className ? ` class="${className}"` : '';
  const body = spec.shapes
    .map(([tag, attrs]) => {
      const attrStr = Object.entries(attrs)
        .map(([k, v]) => `${k}="${v}"`)
        .join(' ');
      return `<${tag} ${attrStr}/>`;
    })
    .join('');
  return `<svg${clsAttr} width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="${spec.strokeWidth}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" data-agy-icon="${norm}">${body}</svg>`;
}
