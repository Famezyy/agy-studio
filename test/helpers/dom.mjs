import { JSDOM } from 'jsdom';

// Small tree for Pure-DOM builders. Selectors support tags, IDs, classes and attributes.
class MockNode extends EventTarget {
  childNodes = [];
  parentNode = null;

  constructor(nodeType, ownerDocument) {
    super();
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
  }

  get children() { return this.childNodes.filter(node => node.nodeType === 1); }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes.at(-1) ?? null; }
  get firstElementChild() { return this.children[0] ?? null; }
  get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
  get nextSibling() {
    const nodes = this.parentNode?.childNodes;
    return nodes?.[nodes.indexOf(this) + 1] ?? null;
  }
  get isConnected() { return this.nodeType === 9 || !!this.parentNode?.isConnected; }
  get textContent() {
    return this.nodeType === 3 ? this.nodeValue : this.childNodes.map(node => node.textContent).join('');
  }
  set textContent(value) {
    const text = String(value ?? '');
    if (this.nodeType === 3) this.nodeValue = text;
    else this.replaceChildren(...(text ? [text] : []));
  }

  contains(node) {
    for (let current = node; current; current = current.parentNode) if (current === this) return true;
    return false;
  }
  insertBefore(node, ref) {
    if (node === ref) return node;
    if (node.contains(this) || (ref && ref.parentNode !== this)) throw new Error('Invalid insertion');
    if (node.nodeType === 11) {
      for (const child of [...node.childNodes]) this.insertBefore(child, ref);
    } else {
      node.remove();
      node.parentNode = this;
      this.childNodes.splice(ref ? this.childNodes.indexOf(ref) : this.childNodes.length, 0, node);
    }
    return node;
  }
  appendChild(node) { return this.insertBefore(node, null); }
  append(...items) {
    for (const item of items) this.appendChild(item instanceof MockNode ? item : this.ownerDocument.createTextNode(item));
  }
  removeChild(node) {
    if (node.parentNode !== this) throw new Error('Not a child');
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
    return node;
  }
  remove() { this.parentNode?.removeChild(this); }
  replaceChildren(...items) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes.length = 0;
    this.append(...items);
  }
  querySelectorAll(selector) {
    const matches = [];
    for (const child of this.children) {
      if (child.matches(selector)) matches.push(child);
      matches.push(...child.querySelectorAll(selector));
    }
    return matches;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}

const dataName = key => 'data-' + key.replace(/[A-Z]/g, c => '-' + c.toLowerCase());
const dataKey = name => name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());

class MockElement extends MockNode {
  #attrs = new Map();
  dataset = Object.create(null);
  style = {
    setProperty(key, value) { this[key] = String(value); },
    getPropertyValue(key) { return this[key] ?? ''; },
    removeProperty(key) { delete this[key]; },
  };

  constructor(tag, doc, namespaceURI = 'http://www.w3.org/1999/xhtml') {
    super(1, doc);
    this.namespaceURI = namespaceURI;
    this.tagName = namespaceURI === 'http://www.w3.org/1999/xhtml' ? tag.toUpperCase() : tag;
    const tokens = () => this.className.split(/\s+/).filter(Boolean);
    this.classList = {
      contains: name => tokens().includes(name),
      add: (...names) => { this.className = [...new Set([...tokens(), ...names])].join(' '); },
      remove: (...names) => { this.className = tokens().filter(name => !names.includes(name)).join(' '); },
      toggle: (name, force = !this.classList.contains(name)) => {
        if (force) this.classList.add(name);
        else this.classList.remove(name);
        return !!force;
      },
    };
  }

  get id() { return this.getAttribute('id') ?? ''; }
  set id(value) { this.setAttribute('id', value); }
  get className() { return this.getAttribute('class') ?? ''; }
  set className(value) { this.setAttribute('class', value); }
  get attributes() {
    const attrs = Array.from(this.#attrs, ([name, value]) => ({ name, value }));
    for (const [key, value] of Object.entries(this.dataset)) attrs.push({ name: dataName(key), value });
    return attrs;
  }
  setAttribute(name, value) {
    if (name.startsWith('data-')) this.dataset[dataKey(name)] = String(value);
    else this.#attrs.set(name, String(value));
  }
  getAttribute(name) {
    return (name.startsWith('data-') ? this.dataset[dataKey(name)] : this.#attrs.get(name)) ?? null;
  }
  hasAttribute(name) { return this.getAttribute(name) !== null; }
  removeAttribute(name) {
    if (name.startsWith('data-')) delete this.dataset[dataKey(name)];
    else this.#attrs.delete(name);
  }
  matches(selector) {
    const matchCompound = (el, raw) => {
      if (!el || !raw) return false;
      let rest = raw.trim();
      for (const m of rest.matchAll(/\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]/g)) {
        if (m[2] === undefined ? !el.hasAttribute(m[1]) : el.getAttribute(m[1]) !== m[2]) return false;
      }
      rest = rest.replace(/\[[^\]]*\]/g, '');
      const idMatch = rest.match(/#([\w-]+)/);
      if (idMatch && el.id !== idMatch[1]) return false;
      rest = rest.replace(/#[\w-]+/g, '');
      const [tag, ...classes] = rest.split('.');
      return (!tag || tag === '*' || tag.toLowerCase() === el.tagName.toLowerCase()) &&
        classes.filter(Boolean).every(name => el.classList.contains(name));
    };
    return selector.split(',').some(part => {
      const tokens = part.trim().replace(/\s*>\s*/g, ' > ').split(/\s+/).filter(Boolean);
      if (!tokens.length || !matchCompound(this, tokens[tokens.length - 1])) return false;
      let cur = this;
      for (let i = tokens.length - 2; i >= 0; i--) {
        if (tokens[i] === '>') {
          cur = cur.parentElement;
          i--;
          if (!cur || !matchCompound(cur, tokens[i])) return false;
        } else {
          let anc = cur.parentElement;
          while (anc && !matchCompound(anc, tokens[i])) anc = anc.parentElement;
          if (!anc) return false;
          cur = anc;
        }
      }
      return true;
    });
  }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
  click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
  focus() { this.ownerDocument.activeElement = this; }
  blur() { this.ownerDocument.activeElement = this.ownerDocument.body; }
}

export function createMockElement(tag = 'div', doc = createMockDocument()) {
  return new MockElement(tag, doc);
}

export function createMockDocument() {
  const doc = new MockNode(9, null);
  doc.createElement = tag => createMockElement(tag, doc);
  doc.createElementNS = (ns, tag) => new MockElement(tag, doc, ns);
  doc.createTextNode = value => Object.assign(new MockNode(3, doc), { nodeValue: String(value) });
  doc.createDocumentFragment = () => new MockNode(11, doc);
  doc.getElementById = id => doc.querySelector('#' + id);
  doc.documentElement = doc.appendChild(doc.createElement('html'));
  doc.head = doc.documentElement.appendChild(doc.createElement('head'));
  doc.body = doc.documentElement.appendChild(doc.createElement('body'));
  doc.activeElement = doc.body;
  doc.defaultView = Object.assign(new EventTarget(), {
    document: doc, Node: MockNode, HTMLElement: MockElement, Element: MockElement, Event, CustomEvent,
  });
  return doc;
}

/** Accept a mock or a caller-supplied window. Restore accessor descriptors as well as values. */
export function withDomGlobals(t, overrides = {}) {
  const document = overrides.document ?? overrides.window?.document ?? createMockDocument();
  const window = overrides.window ?? document.defaultView;
  const globals = { window, document };
  for (const key of ['Node', 'Element', 'HTMLElement', 'Event', 'CustomEvent', 'location', 'localStorage']) {
    if (Object.hasOwn(overrides, key)) continue;
    try {
      if (window?.[key] !== undefined) globals[key] = window[key];
    } catch (error) {
      // Opaque origins deny access to localStorage.
      if (key !== 'localStorage' || error.name !== 'SecurityError') throw error;
    }
  }
  Object.assign(globals, overrides);
  const saved = new Map();
  t.after(() => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  for (const [key, value] of Object.entries(globals)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    saved.set(key, descriptor);
  }
  return globals;
}

/** Use a fresh window for each test. Restore Node's own globals, including accessors. */
export function mountPwa(t, html = '<div id="root"></div>', options = {}, overrides = {}) {
  const dom = new JSDOM(html, { url: 'http://localhost/', ...options });
  const { window } = dom;
  window.matchMedia ??= media => ({ media, matches: false, addEventListener() {}, removeEventListener() {} });
  withDomGlobals(t, { window, CSS: { supports: () => true }, ...overrides });
  t.after(() => window.close());
  return dom;
}

export function query(root, selector) {
  return root.querySelector(selector);
}

export function queryAll(root, selector) {
  return root.querySelectorAll(selector);
}

/** Browser websocket with synchronous delivery under the test's control. */
export class TestSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = TestSocket.OPEN;
  listeners = new Map();
  sent = [];

  constructor(url) { this.url = url; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  emit(type, event = {}) {
    for (const fn of [...(this.listeners.get(type) || [])]) fn(event);
  }
  emitJson(message) { this.emit('message', { data: JSON.stringify(message) }); }
  send(raw) {
    const msg = JSON.parse(raw);
    this.sent.push(msg);
    this.respond?.(msg);
  }
  close(code = 1000, reason = 'closed') {
    if (this.readyState === TestSocket.CLOSED) return;
    this.readyState = TestSocket.CLOSED;
    this.emit('close', { code, reason });
  }
}

/** Attach the timeline to the document so focus, scroll and disclosure state are observable. */
export function mountTimeline(t, heading = 'h2', extra = '') {
  const { window: { document } } = mountPwa(t,
    `<${heading} id="t"></${heading}><div id="s"></div><div id="tl"></div>${extra}`);
  return {
    detailTitle: document.getElementById('t'),
    detailSub: document.getElementById('s'),
    timeline: document.getElementById('tl'),
  };
}
