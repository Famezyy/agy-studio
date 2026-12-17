import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import { createEvidenceFold } from '../../desktop/modules/evidence-fold.mjs';
import { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } from '../../studio/shared/prefs-schema.mjs';
import { renderL2Stream } from '../../desktop/modules/settings/views.mjs';

function withDom(html, fn) {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`);
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevEl = globalThis.Element;
  const prevNode = globalThis.Node;
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  globalThis.Element = dom.window.Element;
  globalThis.Node = dom.window.Node;
  try {
    return fn(dom);
  } finally {
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevEl === undefined) delete globalThis.Element; else globalThis.Element = prevEl;
    if (prevNode === undefined) delete globalThis.Node; else globalThis.Node = prevNode;
    dom.window.close();
  }
}

test('autoFoldEvidence preference defaults true, sanitizes booleans, and renders in Stream settings', () => {
  assert.equal(DEFAULT_STUDIO_PREFS.autoFoldEvidence, true);
  assert.equal(sanitizeStudioPrefs({}).autoFoldEvidence, true);
  assert.equal(sanitizeStudioPrefs({ autoFoldEvidence: false }).autoFoldEvidence, false);
  assert.equal(sanitizeStudioPrefs({ autoFoldEvidence: true }).autoFoldEvidence, true);
  assert.equal(sanitizeStudioPrefs({ autoFoldEvidence: 'nope' }).autoFoldEvidence, true);

  withDom('<div id="host"></div>', (dom) => {
    const L = (zh, en) => `${zh}|${en}`;
    const studioPrefs = { getStepStreamMode: () => 'compact' };
    const card = renderL2Stream(
      { ...DEFAULT_STUDIO_PREFS, autoFoldEvidence: false },
      { modules: {} },
      { studioPrefs, L, doc: dom.window.document }
    );
    dom.window.document.getElementById('host').appendChild(card);
    const sw = dom.window.document.querySelector('[data-ms-kind="studio"][data-ms-key="autoFoldEvidence"]');
    assert.ok(sw, 'autoFoldEvidence switch should render in Stream settings');
    assert.equal(sw.getAttribute('aria-checked'), 'false');
  });
});

test('createEvidenceFold places toggle bar BEFORE evidence section for downward expansion and toggles cleanly', () => {
  const html = `
    <div data-testid="agent-response" id="turn-zh">
      <div data-testid="planner-response-text" id="root-zh">
        <p>✅ 新汇报格式已在 Mac 生效。</p>
        <ul><li>已完成：精简正文。</li><li>还没完成：Windows 未实测。</li></ul>
        <hr>
        <h3>凭据</h3>
        <ul><li>commit abc1234</li><li>npm test: 900 passed</li><li>file link</li></ul>
      </div>
    </div>
    <div data-testid="agent-response" id="turn-en">
      <div data-markdown-root id="root-en">
        <p>Done cleanly.</p>
        <h3>Evidence</h3>
        <p>Line 1\nLine 2</p>
      </div>
    </div>
    <div data-testid="agent-response" id="turn-bold">
      <div data-testid="planner-response-text" id="root-bold">
        <p>Brief answer.</p>
        <p><strong>凭据</strong></p>
        <ul><li>proof item</li></ul>
      </div>
    </div>
    <div data-testid="user-message-content" id="user-msg">
      <div data-markdown-root id="root-user">
        <p>User text</p>
        <h3>Evidence</h3>
        <p>Should never fold user message.</p>
      </div>
    </div>
  `;

  withDom(html, (dom) => {
    const doc = dom.window.document;
    let enabled = true;
    const fold = createEvidenceFold({
      isEnabled: () => enabled,
      L: (zh) => zh,
      hasDomInvalidator: () => true,
    });

    fold.sync();

    // 1. Trailing `---` + `### 凭据` + 3-item list: bar sits BEFORE hr/h3/body so expansion goes downward
    const rootZh = doc.getElementById('root-zh');
    assert.equal(rootZh.getAttribute('data-ag-evidence-folded'), 'true');
    assert.equal(rootZh.getAttribute('data-ag-evidence-collapsed'), 'true');
    const hrZh = rootZh.querySelector('hr');
    const h3Zh = rootZh.querySelector('h3');
    const listsZh = rootZh.querySelectorAll('ul');
    assert.equal(hrZh.getAttribute('data-ag-evidence-chrome'), 'true');
    assert.equal(h3Zh.getAttribute('data-ag-evidence-chrome'), 'true');
    assert.equal(listsZh[0].hasAttribute('data-ag-evidence-tail'), false);
    assert.equal(listsZh[1].getAttribute('data-ag-evidence-tail'), 'true');
    const barZh = rootZh.querySelector('.ag-evidence-fold-bar');
    assert.ok(barZh);
    assert.equal(barZh.getAttribute('data-maga-own'), '1');
    assert.equal(barZh.getAttribute('aria-expanded'), 'false');
    assert.equal(barZh.nextElementSibling, hrZh, 'toggle bar must precede the evidence section for downward expand');
    assert.equal(barZh.textContent, '▸ 凭据 · 3 行');

    // Toggle open: bar remains BEFORE the expanded evidence list, persists across re-sync
    barZh.click();
    assert.equal(rootZh.getAttribute('data-ag-evidence-collapsed'), 'false');
    assert.equal(barZh.getAttribute('aria-expanded'), 'true');
    assert.equal(barZh.nextElementSibling, hrZh);
    assert.equal(barZh.textContent, '▾ 收起凭据');
    fold.sync();
    assert.equal(rootZh.getAttribute('data-ag-evidence-collapsed'), 'false');
    assert.equal(barZh.nextElementSibling, hrZh);

    // Toggle back to collapsed
    barZh.click();
    assert.equal(rootZh.getAttribute('data-ag-evidence-collapsed'), 'true');

    // 2. English `### Evidence` places bar before h3 and counts lines deterministically
    const rootEn = doc.getElementById('root-en');
    assert.equal(rootEn.getAttribute('data-ag-evidence-folded'), 'true');
    const barEn = rootEn.querySelector('.ag-evidence-fold-bar');
    assert.equal(barEn.nextElementSibling, rootEn.querySelector('h3'));
    assert.equal(barEn.textContent, '▸ 凭据 · 2 行');

    // 3. Standalone `<p><strong>凭据</strong></p>` marks heading chrome and body tail cleanly
    const rootBold = doc.getElementById('root-bold');
    assert.equal(rootBold.getAttribute('data-ag-evidence-folded'), 'true');
    assert.equal(rootBold.querySelectorAll('p')[1].getAttribute('data-ag-evidence-chrome'), 'true');
    assert.equal(rootBold.querySelector('ul').getAttribute('data-ag-evidence-tail'), 'true');
    assert.equal(rootBold.querySelector('.ag-evidence-fold-bar').nextElementSibling, rootBold.querySelectorAll('p')[1]);

    // 4. User bubbles are never folded
    const rootUser = doc.getElementById('root-user');
    assert.equal(rootUser.hasAttribute('data-ag-evidence-folded'), false);
    assert.equal(rootUser.querySelector('.ag-evidence-fold-bar'), null);

    // 5. Disabling preference immediately restores all folded roots (both chrome and tail attrs)
    enabled = false;
    fold.sync();
    assert.equal(rootZh.hasAttribute('data-ag-evidence-folded'), false);
    assert.equal(rootZh.hasAttribute('data-ag-evidence-collapsed'), false);
    assert.equal(rootZh.querySelector('[data-ag-evidence-chrome]'), null);
    assert.equal(rootZh.querySelector('[data-ag-evidence-tail]'), null);
    assert.equal(rootZh.querySelector('.ag-evidence-fold-bar'), null);

    fold.dispose();
  });
});

test('Evidence folding prefers standalone headings and counts inline labels with list tails', () => {
  const zh = '<p><strong>凭据</strong>：commit abc</p>';
  const en = '<p> <strong>Evidence:</strong> <code>abc</code></p>';
  const list = '<ul><li>one</li><li>two</li></ul>';
  const cases = [
    ['<h3>凭据与记忆存档</h3>' + list, ['H3'], ['UL'], 2],
    [zh, [], ['P'], 1], [en, [], ['P'], 1],
    ['<hr>' + zh + list, ['HR'], ['P', 'UL'], 3],
    [en + list, [], ['P', 'UL'], 3],
    ['<h3>凭据</h3>' + en, ['H3'], ['P'], 1],
    ['<p><b>Proof</b>:<a href="#">link</a></p><ol><li>one</li></ol>', [], ['P', 'OL'], 2],
  ];
  const html = cases.map(([tail]) =>
    `<div data-testid="agent-response"><div data-markdown-root><p>Summary</p>${tail}</div></div>`).join('');
  withDom(html, () => {
    const fold = createEvidenceFold({ L: zh => zh });
    fold.sync();
    document.querySelectorAll('[data-markdown-root]').forEach((root, i) => {
      const [tail, chrome, body, count] = cases[i];
      const tags = attr => Array.from(root.querySelectorAll(`[data-ag-evidence-${attr}]`), el => el.tagName);
      assert.deepEqual(tags('chrome'), chrome, tail);
      assert.deepEqual(tags('tail'), body, tail);
      const bar = root.querySelector('.ag-evidence-fold-bar');
      assert.equal(bar.previousElementSibling, root.firstElementChild);
      assert.equal(bar.textContent, `▸ 凭据 · ${count} 行`);
    });
    fold.dispose();
  });
});

test('Evidence folding leaves prose, code and non-list inline continuations visible', () => {
  const inline = '<p><strong>Evidence</strong>: commit abc</p>';
  const tails = [
    '<p><strong>注意</strong>：abc</p>', '<p><strong>Evidence</strong> shows abc</p>',
    '<p>See <strong>Evidence</strong>: abc</p>', '<p><i></i><b>Proof</b>: abc</p>',
    '<p><strong>凭据</strong>：  </p>', '<h3>凭据与其他</h3><p>abc</p>',
    '<pre><code><strong>Evidence</strong>: abc</code></pre>',
    ...['<p>more</p>', '<h3>Next</h3>', '<pre>code</pre>', '<blockquote>quote</blockquote>'].map(el => inline + el),
  ];
  const html = tails.map(tail =>
    `<div data-testid="agent-response"><div data-markdown-root><p>Summary</p>${tail}</div></div>`).join('');
  withDom(html, () => {
    const fold = createEvidenceFold();
    fold.sync();
    assert.equal(document.querySelector('.ag-evidence-fold-bar'), null);
    fold.dispose();
  });
});

test('createEvidenceFold preserves scroll anchor on expand and respects streaming, fail-safe, and leak coexistence', () => {
  const html = `
    <div id="scroller" style="overflow-y: auto; height: 200px;">
      <div data-testid="agent-response" id="turn-scroll">
        <div data-testid="planner-response-text" id="root-scroll">
          <p>Short brief.</p>
          <h3>凭据</h3>
          <ul><li>item 1</li><li>item 2</li></ul>
        </div>
      </div>
    </div>
    <div data-testid="agent-response" id="turn-streaming">
      <div data-testid="planner-response-text" id="root-streaming">
        <p>Draft result.</p>
        <h3>Evidence</h3>
        <p>Still streaming proof...</p>
      </div>
    </div>
    <div data-testid="agent-response" id="turn-mid-doc">
      <div data-testid="planner-response-text" id="root-mid-doc">
        <p>Summary.</p>
        <h3>Evidence</h3>
        <p>Some evidence.</p>
        <h3>Next Steps</h3>
        <p>Important later section.</p>
      </div>
    </div>
    <div data-testid="agent-response" id="turn-no-prefix">
      <div data-testid="planner-response-text" id="root-no-prefix">
        <hr>
        <h3>凭据</h3>
        <p>Only evidence with nothing before it.</p>
      </div>
    </div>
    <div data-testid="agent-response" id="turn-empty-tail">
      <div data-testid="planner-response-text" id="root-empty-tail">
        <p>Only a heading at the end.</p>
        <h3>凭据</h3>
      </div>
    </div>
    <div data-testid="agent-response" id="turn-coexist">
      <div data-testid="planner-response-text" id="root-coexist" data-ag-leak-quarantined="true" data-ag-leak-collapsed="true">
        <p>Done.</p>
        <h3>凭据</h3>
        <ul><li>check ok</li></ul>
        <p data-ag-leak-tail="true">&lt;SYSTEM_MESSAGE&gt; leaked</p>
        <button type="button" class="ag-leak-fold-bar" data-maga-own="1">Leak bar</button>
      </div>
    </div>
  `;

  withDom(html, (dom) => {
    const doc = dom.window.document;
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCancelRaf = globalThis.cancelAnimationFrame;
    const rafQueue = [];
    globalThis.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
    globalThis.cancelAnimationFrame = () => {};
    try {
      const scroller = doc.getElementById('scroller');
      Object.defineProperty(scroller, 'scrollHeight', { value: 900, configurable: true });
      Object.defineProperty(scroller, 'clientHeight', { value: 200, configurable: true });
      scroller.scrollTop = 120;

      const fold = createEvidenceFold({ isEnabled: () => true, L: (_zh, en) => en, hasDomInvalidator: () => true });
      const streamingTurn = doc.getElementById('turn-streaming');
      const rootStreaming = doc.getElementById('root-streaming');

      // While turn is in activeLastTurns, never fold
      fold.sync({ activeLastTurns: new Set([streamingTurn]) });
      assert.equal(rootStreaming.hasAttribute('data-ag-evidence-folded'), false);
      assert.equal(rootStreaming.querySelector('.ag-evidence-fold-bar'), null);

      // Once streaming completes, folds cleanly
      fold.sync({ activeLastTurns: new Set() });
      assert.equal(rootStreaming.getAttribute('data-ag-evidence-folded'), 'true');
      assert.equal(rootStreaming.getAttribute('data-ag-evidence-collapsed'), 'true');
      assert.equal(rootStreaming.querySelector('.ag-evidence-fold-bar').textContent, '▸ Evidence · 1 line');

      // Scroll-anchor restoration: if host autoscroll jumps scrollTop on expand, rAF restores beforeScrollTop
      const scrollBar = doc.getElementById('root-scroll').querySelector('.ag-evidence-fold-bar');
      scrollBar.click();
      scroller.scrollTop = 520; // simulate host ResizeObserver bottom-pin autoscroll jump
      while (rafQueue.length) rafQueue.shift()();
      assert.equal(scroller.scrollTop, 120, 'expanding should restore scrollTop when host autoscroll jumps downward');

      // Fail-safe boundaries stay expanded
      assert.equal(doc.getElementById('root-mid-doc').hasAttribute('data-ag-evidence-folded'), false);
      assert.equal(doc.getElementById('root-no-prefix').hasAttribute('data-ag-evidence-folded'), false);
      assert.equal(doc.getElementById('root-empty-tail').hasAttribute('data-ag-evidence-folded'), false);

      // Coexists cleanly with eos-leak-quarantine: skips leak tail, bar sits before h3 while leak bar stays at end
      const rootCoexist = doc.getElementById('root-coexist');
      assert.equal(rootCoexist.getAttribute('data-ag-evidence-folded'), 'true');
      const leakTail = rootCoexist.querySelector('[data-ag-leak-tail="true"]');
      assert.equal(leakTail.hasAttribute('data-ag-evidence-tail'), false);
      const evBar = rootCoexist.querySelector('.ag-evidence-fold-bar');
      const leakBar = rootCoexist.querySelector('.ag-leak-fold-bar');
      assert.ok(evBar && leakBar);
      assert.equal(evBar.nextElementSibling, rootCoexist.querySelector('h3'));
      assert.equal(rootCoexist.lastElementChild, leakBar);

      fold.dispose();
    } finally {
      if (prevRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = prevRaf;
      if (prevCancelRaf === undefined) delete globalThis.cancelAnimationFrame; else globalThis.cancelAnimationFrame = prevCancelRaf;
    }
  });
});

test('createEvidenceFold separates superseded interim prose from final brief in compactMode', () => {
  const html = `
    <div data-testid="agent-response" id="turn-multi">
      <div data-step-index="1"><div data-markdown-root id="interim-1"><p>等待测试中…</p></div></div>
      <div data-step-index="2"><div data-markdown-root id="interim-2"><p>等待审查中…</p></div></div>
      <div data-step-index="3"><div data-markdown-root id="final-brief"><p>✅ 全部完成。</p></div></div>
    </div>
    <div data-testid="agent-response" id="turn-single">
      <div data-markdown-root id="single-root"><p>单段回答。</p></div>
    </div>
  `;

  withDom(html, (dom) => {
    const doc = dom.window.document;
    const turnMulti = doc.getElementById('turn-multi');
    const i1 = doc.getElementById('interim-1');
    const i2 = doc.getElementById('interim-2');
    const fin = doc.getElementById('final-brief');
    const single = doc.getElementById('single-root');

    // Even when autoFoldEvidence is disabled, compactMode still dims superseded interim prose
    const fold = createEvidenceFold({ isEnabled: () => false, L: (zh) => zh });

    // While turn-multi is streaming, mark earlier roots interim but hold off data-ag-final-brief
    fold.sync({ activeLastTurns: new Set([turnMulti]), compactMode: true });
    assert.equal(i1.getAttribute('data-ag-interim-prose'), 'true');
    assert.equal(i2.getAttribute('data-ag-interim-prose'), 'true');
    assert.equal(fin.hasAttribute('data-ag-final-brief'), false);
    assert.equal(single.hasAttribute('data-ag-interim-prose'), false);
    assert.equal(single.hasAttribute('data-ag-final-brief'), false);

    // Once completed, final brief gets visual separation marker
    fold.sync({ activeLastTurns: new Set(), compactMode: true });
    assert.equal(i1.getAttribute('data-ag-interim-prose'), 'true');
    assert.equal(i2.getAttribute('data-ag-interim-prose'), 'true');
    assert.equal(fin.getAttribute('data-ag-final-brief'), 'true');
    assert.equal(fin.hasAttribute('data-ag-interim-prose'), false);

    // Switching compactMode off clears both attributes cleanly
    fold.sync({ activeLastTurns: new Set(), compactMode: false });
    assert.equal(i1.hasAttribute('data-ag-interim-prose'), false);
    assert.equal(i2.hasAttribute('data-ag-interim-prose'), false);
    assert.equal(fin.hasAttribute('data-ag-final-brief'), false);

    fold.dispose();
  });
});

test('createEvidenceFold unwraps freshly-streamed <div class="contents"> wrapper and recovers on unwrap', () => {
  const html = `
    <div data-testid="agent-response" id="turn-wrapped">
      <div data-markdown-root id="root-wrapped">
        <div class="contents" id="wrap-contents">
          <p>⚠️ 关于视觉润色：已本机部署。</p>
          <ul><li>已完成：无框凭据与过程弱化。</li></ul>
        </div>
      </div>
    </div>
  `;

  withDom(html, (dom) => {
    const doc = dom.window.document;
    const root = doc.getElementById('root-wrapped');
    const wrap = doc.getElementById('wrap-contents');
    const fold = createEvidenceFold({ isEnabled: () => true, L: (zh) => zh, hasDomInvalidator: () => true });

    // Initial sync with no evidence yet marks container clean
    fold.sync({ activeLastTurns: new Set() });
    assert.equal(root.hasAttribute('data-ag-evidence-folded'), false);

    // Append trailing `### 凭据` + `<ul>` INSIDE `<div class="contents">` (cache must bust automatically)
    const h3 = doc.createElement('h3');
    h3.textContent = '凭据';
    const ul = doc.createElement('ul');
    const li1 = doc.createElement('li'); li1.textContent = 'commit f7fccae';
    const li2 = doc.createElement('li'); li2.textContent = '1116 passed';
    ul.appendChild(li1);
    ul.appendChild(li2);
    wrap.appendChild(h3);
    wrap.appendChild(ul);

    fold.sync({ activeLastTurns: new Set() });
    assert.equal(root.getAttribute('data-ag-evidence-folded'), 'true');
    assert.equal(root.getAttribute('data-ag-evidence-collapsed'), 'true');
    const bar = root.querySelector('.ag-evidence-fold-bar');
    assert.ok(bar, 'bar should mount inside <div class="contents">');
    assert.equal(bar.parentNode, wrap);
    assert.equal(bar.nextElementSibling, h3);
    assert.equal(bar.textContent, '▸ 凭据 · 2 行');

    // Click toggles downward cleanly
    bar.click();
    assert.equal(root.getAttribute('data-ag-evidence-collapsed'), 'false');
    assert.equal(bar.textContent, '▾ 收起凭据');

    // Simulate React later unwrapping `<div class="contents">` directly into `root`: zero duplicate bars
    while (wrap.firstChild) root.appendChild(wrap.firstChild);
    wrap.remove();
    fold.sync({ activeLastTurns: new Set() });
    assert.equal(root.querySelectorAll('.ag-evidence-fold-bar').length, 1);
    assert.equal(root.querySelector('.ag-evidence-fold-bar').nextElementSibling, h3);

    fold.dispose();
  });
});
