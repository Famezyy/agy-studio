/**
 * Pure JSDOM unit tests for slim Handoff & Memory Sync UI contracts:
 * Lexical prompt injection, slim anchors-pill (handoff execution, agy:continue-in-new-chat,
 * openHandoffTarget, dismiss), direct-click Autonomy Pill handoff/handed_off states,
 * quota-popover handoff button, and memory-sync.mjs.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('setComposerText handles 40 KB multi-line prompt injection without truncation', async () => {
  const { JSDOM } = await import('jsdom');
  const { createInlineUndoModule } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'user', 'src', 'modules', 'inline-undo.mjs')).href
  );
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>');
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  let mod = null;
  try {
    mod = createInlineUndoModule({ FEAT: {}, L: (zh) => zh, state: {}, hooks: {} });
    const bigLines = [];
    for (let i = 0; i < 400; i += 1) {
      bigLines.push(`Line ${i}: ${'A'.repeat(92)}`);
    }
    const prompt40Kb = bigLines.join('\n');
    assert.ok(prompt40Kb.length > 40_000);

    let renderedOut = '';
    const fakeRoot = {
      clearCalled: false,
      clear() {
        this.clearCalled = true;
      },
      append(p) {
        renderedOut = p.children.map((c) => (c.kind === 'lb' ? '\n' : c.text)).join('');
      },
    };
    function FakePara() {
      this.children = [];
      this.append = (n) => this.children.push(n);
      this.selectEnd = () => {};
    }
    function FakeText(t) {
      this.kind = 'text';
      this.text = t;
    }
    function FakeLb() {
      this.kind = 'lb';
    }
    const fakeEd = {
      _nodes: new Map([
        ['paragraph', { klass: FakePara }],
        ['text', { klass: FakeText }],
        ['linebreak', { klass: FakeLb }],
      ]),
      getEditorState: () => ({ _nodeMap: new Map([['root', { getWritable: () => fakeRoot }]]) }),
      update: (fn) => fn(),
    };
    mod.setComposerText({ inputBoxRef: { current: { lexicalRef: { current: fakeEd } } } }, prompt40Kb);
    assert.equal(fakeRoot.clearCalled, true);
    assert.equal(renderedOut, prompt40Kb);
  } finally {
    mod?.dispose?.();
    globalThis.document = prevDoc;
  }
});

test('JSDOM lifecycle: slim anchors-pill + direct-click Autonomy Pill handoff/handed_off, dismiss, agy:continue-in-new-chat & async rename', async () => {
  const { JSDOM } = await import('jsdom');
  const { createAnchorsPillRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'anchors-pill.mjs')).href
  );
  const { createAutonomyPillRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'autonomy-pill.mjs')).href
  );

  const dom = new JSDOM(
    '<!DOCTYPE html><html data-ag-ux-lang="zh-CN"><body><div class="chat-col"><div id="antigravity.agentSidePanelInputBox"><div data-lexical-editor="true"></div><div class="agy-composer-footer"><div><button type="button">+</button></div></div></div></div></body></html>',
    { url: 'http://localhost/c/conv-old-1' }
  );
  const keys = ['window', 'document', 'location', 'navigator', 'localStorage', 'CustomEvent'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });

  try {
    dom.window.__ag_last_metrics = { cascadeId: 'conv-old-1', metrics: { compactionCount: 0 } };
    const convStore = {
      'conv-old-1': { exists: true, archived: false, title: '认证重构任务', customTitle: '认证重构任务', storeReady: true },
    };
    const opened = [];
    const archived = [];
    const renamed = [];
    const notices = [];
    const rpcCalls = [];
    let statusOverride = {
      ok: true,
      compactionCount: 0,
      handoffRecommended: false,
      handoffReArmed: false,
      handoffLineage: null,
      repoRoot: '/tmp/repo',
    };

    dom.window.__agProjectCall = async (action, payload) => {
      rpcCalls.push({ action, payload });
      if (action === 'anchors.status.get' || action === 'getAnchorsStatus') return statusOverride;
      if (action === 'anchors.handoff.create' || action === 'createMilestoneHandoff') {
        const lineage = {
          directChildren: [{ toCid: 'conv-new-2', title: '认证重构任务 · 续', ts: Date.now() }],
          chain: [{ cid: 'conv-new-2', title: '认证重构任务 · 续', ts: Date.now(), hops: 1 }],
          chainTip: { cid: 'conv-new-2', title: '认证重构任务 · 续' },
          latestCompactionCountAtHandoff: statusOverride.compactionCount,
        };
        statusOverride = {
          ...statusOverride,
          handoffRecommended: false,
          handoffReArmed: false,
          handoffLineage: lineage,
        };
        return {
          ok: true,
          mode: 'prompt_ready',
          handoffPrompt: '## Handoff Brief\nKeep going',
          handoffNonce: 'nonce-abc',
          fallbackTitle: '认证重构任务 · 续',
          repoRoot: '/tmp/repo',
          lineage,
        };
      }
      return { ok: true };
    };

    dom.window.__agClaudeUxBridge = {
      resolveActiveConversationContext: (cid) => ({
        cid,
        projectId: 'proj-1',
        projectName: 'MAGA',
        repoRoot: '/tmp/repo',
        title: convStore[cid]?.title || '',
        activeModelLabel: 'Gemini 4',
      }),
      getConversationInfo: (cid) => convStore[cid] || { exists: false, storeReady: true },
      openConversationFromProject: (cid) => {
        opened.push(cid);
        return true;
      },
      archiveConversation: async (cid, flag) => {
        archived.push({ cid, flag });
        return true;
      },
      renameConversation: async (cid, title) => {
        renamed.push({ cid, title });
        if (!convStore[cid]) convStore[cid] = { exists: true, archived: false, storeReady: true };
        convStore[cid].title = title;
        convStore[cid].customTitle = title;
        return true;
      },
      launchMilestoneHandoffChat: async () => {
        convStore['conv-new-2'] = { exists: true, archived: false, title: '', customTitle: '', storeReady: true };
        return { ok: true, status: 'created', newConversationId: 'conv-new-2' };
      },
      showProjectsFloatingNotice: (msg) => notices.push(msg),
    };

    const studioPrefs = { get: () => ({ autonomyProfile: 'guarded', anchorsMode: 'semi' }), subscribe: () => () => {} };
    let autonomyRt = null;
    const anchorsRt = createAnchorsPillRuntime({ studioPrefs, onStateChange: () => autonomyRt?.sync?.() });
    autonomyRt = createAutonomyPillRuntime({ studioPrefs, handoffController: anchorsRt });

    try {
      // 1. Idle (G=0, not handed off) -> #agy-autonomy-pill is hidden and no menu / lineage bar exists
      anchorsRt.sync();
      await new Promise((r) => setTimeout(r, 20));
      autonomyRt.sync();
      const idlePill = dom.window.document.getElementById('agy-autonomy-pill');
      assert.ok(!idlePill || idlePill.hidden === true, 'idle state hides #agy-autonomy-pill');
      assert.equal(dom.window.document.getElementById('agy-autonomy-menu'), null);
      assert.equal(dom.window.document.getElementById('agy-handoff-lineage-bar'), null);

      // 2. G >= 2 -> shows direct-click handoff pill; dismiss hides for G=2, re-arms at G=3
      dom.window.__ag_last_metrics = { cascadeId: 'conv-old-1', metrics: { compactionCount: 2 } };
      statusOverride = { ...statusOverride, compactionCount: 2, handoffRecommended: true };
      anchorsRt.fetchStatus('conv-old-1', true);
      await new Promise((r) => setTimeout(r, 20));
      autonomyRt.sync();

      const pill = dom.window.document.getElementById('agy-autonomy-pill');
      assert.ok(pill && !pill.hidden);
      assert.equal(pill.getAttribute('data-state'), 'handoff');
      assert.equal(pill.querySelector('.agy-auto-dismiss')?.hidden, false);

      pill.querySelector('.agy-auto-dismiss').click();
      assert.equal(pill.hidden, true, 'dismissing handoff hides pill at G=2');

      dom.window.__ag_last_metrics = { cascadeId: 'conv-old-1', metrics: { compactionCount: 3 } };
      statusOverride = { ...statusOverride, compactionCount: 3, handoffRecommended: true };
      anchorsRt.fetchStatus('conv-old-1', true);
      await new Promise((r) => setTimeout(r, 20));
      autonomyRt.sync();
      assert.equal(pill.hidden, false, 'next compaction generation G=3 re-arms handoff pill');
      assert.equal(pill.getAttribute('data-state'), 'handoff');

      // 3. Direct click executes handoff, records lineage, archives parent, upgrades title, and transitions to handed_off
      pill.querySelector('.agy-auto-main').click();
      await new Promise((r) => setTimeout(r, 35));

      assert.equal(rpcCalls.some((c) => c.action === 'anchors.handoff.create'), true);
      assert.deepEqual(archived, [{ cid: 'conv-old-1', flag: true }]);
      assert.equal(renamed.some((r) => r.cid === 'conv-new-2' && r.title === '认证重构任务 · 续'), true);
      assert.ok(notices.length >= 1);

      autonomyRt.sync();
      assert.equal(pill.hidden, false);
      assert.equal(pill.getAttribute('data-state'), 'handed_off');
      assert.equal(pill.querySelector('.agy-auto-label')?.textContent, '打开新对话');

      // 4. Direct click in handed_off state opens the target chat
      pill.querySelector('.agy-auto-main').click();
      assert.deepEqual(opened, ['conv-new-2']);

      // 5. Custom event `agy:continue-in-new-chat` triggers executeHandoff for target cid
      const createCountBefore = rpcCalls.filter((c) => c.action === 'anchors.handoff.create').length;
      dom.window.dispatchEvent(new dom.window.CustomEvent('agy:continue-in-new-chat', { detail: { cid: 'conv-old-1' } }));
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(
        rpcCalls.filter((c) => c.action === 'anchors.handoff.create').length,
        createCountBefore + 1,
        'agy:continue-in-new-chat event dispatches executeHandoff'
      );
    } finally {
      autonomyRt.dispose();
      anchorsRt.dispose();
    }
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    dom.window.close();
  }
});

test('quota-popover renders [data-ag-qp-handoff] and dispatches agy:continue-in-new-chat with active cid', async () => {
  const { JSDOM } = await import('jsdom');
  const { createQuotaPopoverController } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'user', 'src', 'modules', 'quota-popover.mjs')).href
  );

  const dom = new JSDOM(
    '<!DOCTYPE html><html><body><button id="ag-claude-ctx-ring" type="button"></button></body></html>',
    { url: 'http://localhost/c/cid-qp-1' }
  );
  const keys = ['window', 'document', 'location', 'localStorage', 'CustomEvent'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });

  try {
    const rtState = {
      disposed: false,
      quotaPopoverOpen: false,
      latestCtxState: { cascadeId: 'cid-qp-1', hasData: true, pct: 42, ratioText: '420k / 1M', outText: '' },
      cachedUserTierName: 'Pro',
      cachedQuotaGroups: [{ displayName: 'Gemini', buckets: [{ window: '5h', remainingFraction: 0.8 }] }],
      quotaFetchInFlight: false,
      lastForceQuotaFetchTs: Date.now(),
    };
    const rt = {
      FEAT: { i18n: true, contextRing: true },
      L: (zh, en) => zh || en,
      state: rtState,
      frame: (fn) => fn(),
      later: () => 1,
      cancelLater: () => {},
    };
    const ctl = createQuotaPopoverController(rt, {
      SVG_COMPACT_ICON: '<svg></svg>',
      SVG_COMPACT_DONE: '<svg></svg>',
      getActiveCascadeId: () => 'cid-qp-1',
      getActiveInputBox: () => null,
      isPaneCurrentlyRunning: () => false,
      detectCompactStatus: () => 'ready',
      extractCompactLabels: () => ({ preUsed: '', limitLabel: '', summaryLabel: '', summaryPct: 0 }),
      triggerConversationCompact: () => {},
      discoverQuotaService: () => false,
      fetchQuotaSummary: () => {},
    });

    const dispatched = [];
    dom.window.addEventListener('agy:continue-in-new-chat', (ev) => dispatched.push(ev.detail));

    ctl.openQuotaPopover();
    const pop = dom.window.document.getElementById('ag-claude-quota-popover');
    assert.ok(pop);
    assert.equal(pop.getAttribute('data-open'), 'true');
    const handoffBtn = pop.querySelector('[data-ag-qp-handoff]');
    assert.ok(handoffBtn, 'quota popover must include [data-ag-qp-handoff]');
    assert.equal(handoffBtn.disabled, false);

    handoffBtn.click();
    assert.deepEqual(dispatched, [{ cid: 'cid-qp-1' }]);
    assert.equal(pop.getAttribute('data-open'), 'false', 'clicking handoff closes quota popover');
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    dom.window.close();
  }
});

test('anchors-pill syncs anchors.status.get when anchorsMode is off & conversationMemoryEnabled is true, renders #agy-rule-proposal-bar apply/diff/undo chips, and stops when both are off', async (t) => {
  const { JSDOM } = await import('jsdom');
  const { createAnchorsPillRuntime, RULE_PROPOSAL_BAR_ID } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'anchors-pill.mjs')).href
  );
  const dom = new JSDOM(
    '<!doctype html><html data-ag-ux-lang="en"><body><div class="chat-col"><div id="antigravity.agentSidePanelInputBox"><div data-lexical-editor="true"></div></div></div></body></html>',
    { url: 'http://localhost/c/cid-mem-1' }
  );
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const rpcCalls = [];
    let pendingProposals = [
      {
        proposalId: 'prop-1',
        target: '.agents/rules/reporting.md',
        why: 'Keep user summaries concise',
        diff: '+ - Lead with outcomes.',
      },
    ];
    let recentMemoryNote = {
      noteId: 'note-1',
      topic: 'quirks',
      relPath: '.agents/memory/quirks.md',
      text: 'Trigger glob loads on edit.',
    };
    dom.window.__agProjectCall = async (action, payload) => {
      rpcCalls.push({ action, payload });
      if (action === 'studio.guidelines.save') {
        pendingProposals = [];
        return { ok: true };
      }
      if (action === 'studio.guidelines.undo') {
        recentMemoryNote = null;
        return { ok: true };
      }
      return {
        ok: true,
        compactionCount: 1,
        cid: payload?.cascadeId || '',
        repoRoot: '/tmp/repo',
        pendingProposals: [...pendingProposals],
        recentMemoryNote,
      };
    };
    let curPrefs = { anchorsMode: 'off', conversationMemoryEnabled: true };
    const listeners = new Set();
    const studioPrefs = {
      get: () => curPrefs,
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
    const flush = async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };
    const mainBox = dom.window.document.getElementById('antigravity.agentSidePanelInputBox');
    const rt = createAnchorsPillRuntime({ studioPrefs });
    try {
      // 1. Initial cid + cid switch fire anchors.status.get even when anchorsMode === 'off' and mount #agy-rule-proposal-bar
      rt.write(null, { cid: 'cid-mem-1', running: false, handoffBusy: false, isZh: false, mainBox });
      await flush();
      assert.equal(rpcCalls.filter((c) => c.action === 'anchors.status.get' && c.payload?.cascadeId === 'cid-mem-1').length, 1);

      let bar = dom.window.document.getElementById(RULE_PROPOSAL_BAR_ID);
      assert.ok(bar, '#agy-rule-proposal-bar renders for pending proposal');
      assert.equal(bar.getAttribute('data-kind'), 'proposal');
      bar.querySelector('[data-rpb-act="diff"]').click();
      assert.ok(bar.querySelector('.agy-rpb-diff'), 'clicking Diff reveals diff preview');
      bar.querySelector('[data-rpb-act="apply"]').click();
      await flush();
      assert.ok(rpcCalls.some((c) => c.action === 'studio.guidelines.save' && c.payload?.proposalId === 'prop-1'));

      // After proposal is applied, chip transitions to recentMemoryNote undo chip
      bar = dom.window.document.getElementById(RULE_PROPOSAL_BAR_ID);
      assert.ok(bar && bar.getAttribute('data-kind') === 'memory');
      bar.querySelector('[data-rpb-act="undo"]').click();
      await flush();
      assert.ok(rpcCalls.some((c) => c.action === 'studio.guidelines.undo' && c.payload?.noteId === 'note-1'));
      assert.equal(dom.window.document.getElementById(RULE_PROPOSAL_BAR_ID), null);

      dom.window.history.replaceState({}, '', '/c/cid-mem-2');
      rt.write(null, { cid: 'cid-mem-2', running: false, handoffBusy: false, isZh: false, mainBox });
      await flush();
      assert.equal(rpcCalls.filter((c) => c.action === 'anchors.status.get' && c.payload?.cascadeId === 'cid-mem-2').length, 1);

      // 2. busy -> idle settle schedules 450ms refresh even when anchorsMode === 'off'
      rt.write(null, { cid: 'cid-mem-2', running: true, handoffBusy: true, isZh: false, mainBox });
      rt.write(null, { cid: 'cid-mem-2', running: false, handoffBusy: false, isZh: false, mainBox });
      assert.equal(rpcCalls.filter((c) => c.action === 'anchors.status.get' && c.payload?.cascadeId === 'cid-mem-2').length, 1);
      t.mock.timers.tick(460);
      await flush();
      assert.equal(rpcCalls.filter((c) => c.action === 'anchors.status.get' && c.payload?.cascadeId === 'cid-mem-2').length, 2);

      // 3. Disabling BOTH anchorsMode and conversationMemoryEnabled stops fetches and hides chip bar
      rt.write(null, { cid: 'cid-mem-2', running: true, handoffBusy: true, isZh: false, mainBox });
      rt.write(null, { cid: 'cid-mem-2', running: false, handoffBusy: false, isZh: false, mainBox });
      curPrefs = { anchorsMode: 'off', conversationMemoryEnabled: false };
      for (const fn of listeners) fn(curPrefs, 'patch');
      t.mock.timers.tick(500);
      await flush();
      assert.equal(rpcCalls.filter((c) => c.action === 'anchors.status.get' && c.payload?.cascadeId === 'cid-mem-2').length, 2);

      const countBeforeOff = rpcCalls.length;
      dom.window.history.replaceState({}, '', '/c/cid-mem-3');
      rt.write(null, { cid: 'cid-mem-3', running: false, handoffBusy: false, isZh: false, mainBox });
      t.mock.timers.tick(500);
      await flush();
      assert.equal(rpcCalls.length, countBeforeOff, 'zero anchors.status.get calls while both modes are off');

      // 4. Re-enabling conversationMemoryEnabled immediately fetches active cid
      curPrefs = { anchorsMode: 'off', conversationMemoryEnabled: true };
      for (const fn of listeners) fn(curPrefs, 'patch');
      await flush();
      assert.equal(rpcCalls.filter((c) => c.action === 'anchors.status.get' && c.payload?.cascadeId === 'cid-mem-3').length, 1);
    } finally {
      rt.dispose();
    }
  } finally {
    t.mock.timers.reset();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    dom.window.close();
  }
});
