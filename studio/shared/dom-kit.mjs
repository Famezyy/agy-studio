/**
 * Zero-dependency, isomorphic-safe Pure-DOM primitives for AGY Studio.
 * - Never calls innerHTML, outerHTML, insertAdjacentHTML, or document.write.
 * - No DOM side effects at import time; accepts explicit `doc` or falls back to `document`.
 */

export const SVG_NS = 'http://www.w3.org/2000/svg';

const BOOLEAN_PROPS = new Set([
  'disabled',
  'hidden',
  'checked',
  'selected',
  'readOnly',
  'readonly',
  'multiple',
  'required',
  'open',
]);

function findOwnerDoc(items) {
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item) continue;
    if (Array.isArray(item)) {
      const nested = findOwnerDoc(item);
      if (nested) return nested;
    } else if (typeof item === 'object' && item.ownerDocument && typeof item.ownerDocument.createElement === 'function') {
      return item.ownerDocument;
    }
  }
  return null;
}

export function resolveDoc(doc, children = []) {
  if (doc && typeof doc.createElement === 'function') return doc;
  const childDoc = children.length ? findOwnerDoc(children) : null;
  if (childDoc) return childDoc;
  if (typeof document !== 'undefined' && document && typeof document.createElement === 'function') {
    return document;
  }
  throw new Error('dom-kit: a DOM Document is required');
}

function isAttrMap(val) {
  return (
    val !== null &&
    typeof val === 'object' &&
    !Array.isArray(val) &&
    typeof val.nodeType !== 'number'
  );
}

function applyStyleObject(el, styleObj) {
  if (!el?.style || !styleObj || typeof styleObj !== 'object') return;
  for (const [prop, rawVal] of Object.entries(styleObj)) {
    if (rawVal === null || rawVal === undefined || rawVal === false) continue;
    const val = String(rawVal);
    if (prop.startsWith('--') || prop.includes('-')) {
      el.style.setProperty(prop, val);
    } else {
      el.style[prop] = val;
    }
  }
}

function applyProps(el, attrs, isSvg) {
  if (!attrs) return undefined;
  let deferredValue;
  for (const [key, val] of Object.entries(attrs)) {
    if (key === 'doc') continue;
    if (val === null || val === undefined) continue;

    if (key === 'className' || key === 'class') {
      if (val === false) continue;
      const cls = Array.isArray(val) ? val.filter(Boolean).join(' ') : String(val);
      if (isSvg) el.setAttribute('class', cls);
      else el.className = cls;
      continue;
    }

    if (key === 'dataset' && typeof val === 'object') {
      for (const [dk, dv] of Object.entries(val)) {
        if (dv === null || dv === undefined || dv === false) continue;
        el.dataset[dk] = dv === true ? '' : String(dv);
      }
      continue;
    }

    if (key === 'style') {
      if (typeof val === 'object') applyStyleObject(el, val);
      continue;
    }

    if (/^on[A-Za-z]/.test(key)) {
      if (typeof val === 'function') {
        el.addEventListener(key.slice(2).toLowerCase(), val);
      }
      continue;
    }

    if (key.startsWith('aria-')) {
      el.setAttribute(key, typeof val === 'boolean' ? (val ? 'true' : 'false') : String(val));
      continue;
    }

    if (key === 'spellcheck') {
      el.setAttribute('spellcheck', typeof val === 'boolean' ? (val ? 'true' : 'false') : String(val));
      continue;
    }

    if (!isSvg && BOOLEAN_PROPS.has(key)) {
      if (!val) continue;
      const propName = key === 'readonly' ? 'readOnly' : key;
      const attrName = key === 'readOnly' ? 'readonly' : key;
      el[propName] = true;
      el.setAttribute(attrName, '');
      continue;
    }

    if (!isSvg && key === 'value') {
      if (val === false) continue;
      const strVal = String(val);
      if (el.tagName !== 'SELECT') el.setAttribute('value', strVal);
      deferredValue = strVal;
      continue;
    }

    if (val === false) continue;
    el.setAttribute(key, val === true ? '' : String(val));
  }
  return deferredValue;
}

function makeSafeTextNode(doc, str) {
  const s = String(str ?? '');
  if (typeof doc.createTextNode === 'function') return doc.createTextNode(s);
  return { nodeType: 3, nodeValue: s, textContent: s, children: [] };
}

function appendChildItems(parent, items, doc) {
  for (let i = 0; i < items.length; i++) {
    const child = items[i];
    if (child === null || child === undefined || child === false || child === true) continue;
    if (Array.isArray(child)) {
      appendChildItems(parent, child, doc);
    } else if (typeof child === 'string' || typeof child === 'number') {
      parent.appendChild(makeSafeTextNode(doc, child));
    } else if (typeof child === 'object' && child.nodeType === 11 && Array.isArray(child._fallbackNodes)) {
      appendChildItems(parent, child._fallbackNodes, doc);
    } else if (typeof child === 'object' && typeof child.nodeType === 'number') {
      parent.appendChild(child);
    }
  }
}

export function text(str, doc) {
  const d = resolveDoc(doc);
  return makeSafeTextNode(d, str);
}

export function clear(el) {
  if (!el) return el;
  if (typeof el.replaceChildren === 'function') {
    el.replaceChildren();
  } else {
    while (el.firstChild) el.removeChild(el.firstChild);
  }
  return el;
}

export function setLeafText(el, str) {
  if (!el) return false;
  const next = String(str ?? '');
  const first = el.firstChild;
  if (first && first.nodeType === 3 && el.childNodes && el.childNodes.length === 1) {
    if (first.nodeValue === next) return false;
    first.nodeValue = next;
    return true;
  }
  if (el.textContent === next) {
    if (!first && (!el.children || el.children.length === 0) && el.ownerDocument?.createTextNode && el.appendChild) {
      el.appendChild(el.ownerDocument.createTextNode(next));
    }
    return false;
  }
  if (!first && (!el.children || el.children.length === 0) && el.ownerDocument?.createTextNode && el.appendChild) {
    el.appendChild(el.ownerDocument.createTextNode(next));
    return true;
  }
  el.textContent = next;
  return true;
}

export function h(tag, attrs, ...children) {
  const hasAttrs = isAttrMap(attrs);
  const props = hasAttrs ? attrs : null;
  const kids = hasAttrs || attrs === null || attrs === undefined ? children : [attrs, ...children];
  const d = resolveDoc(props?.doc, kids);
  const el = d.createElement(tag);
  const deferredValue = applyProps(el, props, false);
  appendChildItems(el, kids, d);
  if (deferredValue !== undefined) el.value = deferredValue;
  return el;
}

export function svgEl(tag, attrs, ...children) {
  const hasAttrs = isAttrMap(attrs);
  const props = hasAttrs ? attrs : null;
  const kids = hasAttrs || attrs === null || attrs === undefined ? children : [attrs, ...children];
  const d = resolveDoc(props?.doc, kids);
  const el = typeof d.createElementNS === 'function' ? d.createElementNS(SVG_NS, tag) : d.createElement(tag);
  applyProps(el, props, true);
  appendChildItems(el, kids, d);
  return el;
}

export function fragment(...children) {
  return fragmentWithDoc(null, ...children);
}

export function fragmentWithDoc(doc, ...children) {
  const d = resolveDoc(doc, children);
  if (typeof d.createDocumentFragment !== 'function') {
    const fallbackNodes = [];
    const mockFrag = {
      nodeType: 11,
      _fallbackNodes: fallbackNodes,
      appendChild(n) {
        fallbackNodes.push(n);
        return n;
      },
    };
    appendChildItems(mockFrag, children, d);
    return mockFrag;
  }
  const frag = d.createDocumentFragment();
  appendChildItems(frag, children, d);
  return frag;
}

export function createDomKit(doc) {
  const boundDoc = resolveDoc(doc);
  return {
    doc: boundDoc,
    h: (tag, attrs, ...children) => {
      const hasAttrs = isAttrMap(attrs);
      const props = hasAttrs ? { doc: boundDoc, ...attrs } : { doc: boundDoc };
      const kids = hasAttrs || attrs === null || attrs === undefined ? children : [attrs, ...children];
      return h(tag, props, ...kids);
    },
    svgEl: (tag, attrs, ...children) => {
      const hasAttrs = isAttrMap(attrs);
      const props = hasAttrs ? { doc: boundDoc, ...attrs } : { doc: boundDoc };
      const kids = hasAttrs || attrs === null || attrs === undefined ? children : [attrs, ...children];
      return svgEl(tag, props, ...kids);
    },
    text: (str) => text(str, boundDoc),
    clear,
    setLeafText,
    fragment: (...children) => fragmentWithDoc(boundDoc, ...children),
  };
}

function isSensitiveNode(node) {
  if (!node || node.nodeType !== 1) return false;
  if (String(node.type || '').toLowerCase() === 'password') return true;
  if (typeof node.getAttribute === 'function') {
    if (String(node.getAttribute('type') || '').toLowerCase() === 'password') return true;
    if (node.getAttribute('data-ms-sensitive') !== null) return true;
    if (node.getAttribute('data-ms-ai-input') === 'apiKey') return true;
    if (node.getAttribute('data-ms-codex-input') === 'apiKey') return true;
    if (node.getAttribute('data-ms-remote-input') === 'proxyToken') return true;
  }
  const rawAttrs = node.attributes;
  if (rawAttrs) {
    for (let i = 0; i < rawAttrs.length; i++) {
      const a = rawAttrs[i];
      const name = String(a?.name || '').toLowerCase();
      if (name === 'type' && String(a?.value || '').toLowerCase() === 'password') return true;
      if (name === 'data-ms-sensitive') return true;
      if ((name === 'data-ms-ai-input' || name === 'data-ms-codex-input') && a?.value === 'apiKey') return true;
      if (name === 'data-ms-remote-input' && a?.value === 'proxyToken') return true;
    }
  }
  return false;
}

/**
 * Computes a deterministic structural signature for a DOM node or fragment
 * without serializing via innerHTML/outerHTML.
 * Redacts values of sensitive inputs so credentials never linger in cached signatures.
 */
export function domSignature(node) {
  if (!node) return '';
  if (node.nodeType === 3) return `#T:${node.nodeValue ?? ''}`;
  if (node.nodeType === 11) {
    const parts = [];
    for (let c = node.firstChild; c; c = c.nextSibling) parts.push(domSignature(c));
    return `#F(${parts.join('')})`;
  }
  if (node.nodeType !== 1) return '';
  const sensitive = isSensitiveNode(node);
  const attrs = [];
  const rawAttrs = node.attributes;
  if (rawAttrs) {
    for (let i = 0; i < rawAttrs.length; i++) {
      const a = rawAttrs[i];
      const val = sensitive && String(a.name || '').toLowerCase() === 'value' ? '[redacted]' : a.value;
      attrs.push(`${a.name}=${val}`);
    }
    attrs.sort();
  }
  const stateParts = [];
  if (node.style?.cssText) stateParts.push(`css:${node.style.cssText}`);
  if (typeof node.value === 'string' && (node.tagName === 'INPUT' || node.tagName === 'SELECT' || node.tagName === 'TEXTAREA')) {
    stateParts.push(`val:${sensitive ? '[redacted]' : node.value}`);
  }
  if (node.disabled) stateParts.push('disabled:1');
  if (node.hidden) stateParts.push('hidden:1');
  const childParts = [];
  if (sensitive && node.tagName === 'TEXTAREA') {
    if (node.firstChild) childParts.push('#T:[redacted]');
  } else {
    for (let c = node.firstChild; c; c = c.nextSibling) childParts.push(domSignature(c));
  }
  return `<${node.tagName}${attrs.length ? ` ${attrs.join(' ')}` : ''}${stateParts.length ? ` [${stateParts.join(',')}]` : ''}>${childParts.join('')}</>`;
}
