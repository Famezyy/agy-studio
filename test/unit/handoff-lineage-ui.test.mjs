/**
 * Pure JSDOM unit tests for Handoff & Lineage UI components:
 * Autonomy Pill, composer-top lineage bar, Lineage Charter card, anchors-pill, and Lexical prompt injection.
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

test('JSDOM lifecycle: Autonomy Pill handed_off state, composer-top lineage bar jump/dismiss/hide & async rename flow', async () => {
  const { JSDOM } = await import('jsdom');
  const { createAnchorsPillRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'anchors-pill.mjs')).href
  );
  const { createAutonomyPillRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'autonomy-pill.mjs')).href
  );
  const { createHandoffLineageBarRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'handoff-lineage-bar.mjs')).href
  );

  const dom = new JSDOM(
    '<!DOCTYPE html><html data-ag-ux-lang="zh-CN"><body><div class="chat-col"><div id="antigravity.agentSidePanelInputBox"><div data-lexical-editor="true"></div><div class="agy-composer-footer"><div><button type="button">+</button></div></div></div></div></body></html>',
    { url: 'http://localhost/c/conv-old-1' }
  );
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevLsDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'localStorage', { value: dom.window.localStorage, configurable: true, writable: true });

  try {
    dom.window.__ag_last_metrics = { cascadeId: 'conv-old-1', metrics: { compactionCount: 3 } };
    const convStore = {
      'conv-old-1': { exists: true, archived: false, title: '认证重构任务', customTitle: '认证重构任务' },
    };
    const opened = [];
    const renamed = [];
    const rpcCalls = [];
    let nextLaunchRes = { ok: true, status: 'created', newConversationId: 'conv-new-2' };
    let statusOverride = {
      ok: true,
      compactionCount: 3,
      handoffRecommended: true,
      handoffReArmed: false,
      handoffLineage: null,
      handoffSummaryMeta: { hasCheckpoint: true, postTurnCount: 14, approxKb: 28 },
      repoRoot: '/tmp/repo',
    };

    dom.window.__agProjectCall = async (action, payload) => {
      rpcCalls.push({ action, payload });
      if (action === 'anchors.status.get' || action === 'getAnchorsStatus') return statusOverride;
      if (action === 'anchors.handoff.create' || action === 'createMilestoneHandoff') {
        return {
          ok: true,
          mode: 'prompt_ready',
          handoffNonce: 'aa11bb22',
          fallbackTitle: '认证重构任务 · 续',
          handoffPrompt: '# Prompt',
          repoRoot: '/tmp/repo',
        };
      }
      if (action === 'anchors.lineage.record' || action === 'recordHandoffLineage') {
        const lin = {
          directChildren: [{ toCid: payload.toCid, title: payload.title, ts: 100, nonce: payload.nonce, compactionCount: 3 }],
          chain: [{ cid: payload.toCid, title: payload.title, ts: 100, nonce: payload.nonce, compactionCount: 3, hops: 1 }],
          chainTip: { cid: payload.toCid, title: payload.title, ts: 100, nonce: payload.nonce, compactionCount: 3, hops: 1 },
          latestCompactionCountAtHandoff: 3,
        };
        statusOverride = { ...statusOverride, handoffLineage: lin, handoffRecommended: false };
        return { ok: true, lineage: lin };
      }
      if (action === 'anchors.handoffTitle.generate' || action === 'generateHandoffTitle') {
        return { ok: true, source: 'ai', title: '精简认证测试并上线' };
      }
      return { ok: false };
    };

    dom.window.__agClaudeUxBridge = {
      resolveActiveConversationContext: (cid) => ({
        cid,
        projectId: 'p1',
        projectName: 'AGY',
        repoRoot: '/tmp/repo',
        composerDraft: '',
        title: convStore[cid]?.title || '',
      }),
      launchMilestoneHandoffChat: async () => nextLaunchRes,
      openConversationFromProject: (cid) => opened.push(cid),
      showProjectsFloatingNotice: () => {},
      renameConversation: async (cid, title) => {
        renamed.push({ cid, title });
        if (!convStore[cid]) convStore[cid] = { exists: true, archived: false, title: '', customTitle: '' };
        convStore[cid].title = title;
        convStore[cid].customTitle = title;
        return true;
      },
      getConversationInfo: (cid) => {
        const rec = convStore[cid];
        if (!rec) return { storeReady: true, exists: false, archived: false, title: '', customTitle: '' };
        return { storeReady: true, ...rec };
      },
    };

    const prefsStub = { get: () => ({ autonomyProfile: 'guarded', anchorsMode: 'semi' }) };
    let autoRt = null;
    let barRt = null;
    const anchorsRt = createAnchorsPillRuntime({
      studioPrefs: prefsStub,
      onStateChange: () => {
        autoRt?.sync?.();
        barRt?.sync?.();
      },
    });
    barRt = createHandoffLineageBarRuntime({ handoffController: anchorsRt });
    autoRt = createAutonomyPillRuntime({ studioPrefs: prefsStub, handoffController: anchorsRt });

    try {
      anchorsRt.sync();
      await new Promise((r) => setTimeout(r, 20));
      autoRt.sync();
      barRt.sync();

      const pill = dom.window.document.getElementById('agy-autonomy-pill');
      assert.equal(pill.getAttribute('data-state'), 'handoff');
      assert.equal(dom.window.document.getElementById('agy-handoff-lineage-bar'), null);

      // Open popover -> verify <textarea maxlength=2000>, aligned placeholder & trust meta
      pill.getBoundingClientRect = () => ({ left: 40, top: 600, right: 160, bottom: 628, width: 120, height: 28 });
      pill.querySelector('.agy-auto-main').click();
      const menu = dom.window.document.getElementById('agy-autonomy-menu');
      const ta = menu.querySelector('textarea.agy-am-textarea');
      assert.ok(ta, 'expected multi-line textarea inside handoff card');
      assert.equal(ta.maxLength, 2000);
      assert.match(ta.placeholder, /留空则自动接续未完成的下一步|blank continues the next unfinished step/);
      assert.match(menu.querySelector('.agy-am-trust-meta')?.textContent || '', /~28 KB.*CHECKPOINT ✓.*14/);

      // Uncertain launch MUST NOT record lineage or rename
      nextLaunchRes = { ok: false, status: 'uncertain' };
      menu.querySelector('[data-agy-auto-action="handoff-launch"]').click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(rpcCalls.some((c) => c.action === 'anchors.lineage.record' || c.action === 'recordHandoffLineage'), false);
      assert.equal(renamed.length, 0);

      // Confirmed created launch -> records lineage, renames fallback, then refines AI title
      convStore['conv-new-2'] = { exists: true, archived: false, title: 'auto summary', customTitle: '' };
      nextLaunchRes = { ok: true, status: 'created', newConversationId: 'conv-new-2' };
      menu.querySelector('[data-agy-auto-action="handoff-launch"]').click();
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(rpcCalls.some((c) => c.action === 'anchors.lineage.record' || c.action === 'recordHandoffLineage'), true);
      assert.ok(renamed.some((r) => r.cid === 'conv-new-2' && r.title === '认证重构任务 · 续'));
      assert.ok(renamed.some((r) => r.cid === 'conv-new-2' && r.title === '精简认证测试并上线'));

      // Old chat pill calmed to handed_off & composer-top lineage bar visible with direct jump
      assert.equal(pill.getAttribute('data-state'), 'handed_off');
      assert.equal(pill.getAttribute('data-tone'), 'lineage');
      assert.equal(pill.querySelector('.agy-auto-label')?.textContent, '已交接');
      assert.equal(pill.querySelector('.agy-auto-tight')?.textContent, '交接');
      const mainBox = dom.window.document.getElementById('antigravity.agentSidePanelInputBox');
      const bar = dom.window.document.getElementById('agy-handoff-lineage-bar');
      assert.ok(bar && !bar.hidden);
      assert.equal(bar.getAttribute('data-maga-own'), '1');
      assert.equal(bar.getAttribute('data-agy-mount'), 'outside');
      assert.equal(mainBox.getAttribute('data-agy-lineage'), '1');
      assert.match(bar.querySelector('.agy-hlb-tag')?.textContent || '', /旧会话|Handed off/);
      assert.equal(bar.querySelector('.agy-hlb-target')?.textContent, '精简认证测试并上线');
      assert.equal(/[「」]/.test(bar.querySelector('.agy-hlb-text')?.textContent || ''), false);
      assert.ok(bar.querySelector('.agy-hlb-jump svg.agy-hlb-chev'));
      assert.ok(bar.querySelector('.agy-hlb-dismiss svg.agy-hlb-x'));
      bar.querySelector('.agy-hlb-jump').click();
      assert.deepEqual(opened, ['conv-new-2']);

      // Re-opening popover shows handed-off banner + non-blocking second handoff input
      pill.querySelector('.agy-auto-main').click();
      assert.ok(menu.querySelector('.agy-am-handed-banner'));
      assert.ok(menu.querySelector('.agy-am-handed-banner .agy-am-btn.is-lineage'));
      assert.ok(menu.querySelector('.agy-am-handed-sub'));

      // Dismiss strip persists, clears composer tint immediately & hides bar after 120ms fade
      bar.querySelector('.agy-hlb-dismiss').click();
      assert.equal(bar.getAttribute('data-dismissing'), '1');
      assert.equal(mainBox.hasAttribute('data-agy-lineage'), false);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(bar.hidden, true);
      assert.equal(bar.hasAttribute('data-dismissing'), false);

      // Deleted/archived target hides bar & clears handed_off even if strip wasn't dismissed
      convStore['conv-new-2'].archived = true;
      autoRt.sync();
      barRt.sync();
      assert.equal(pill.getAttribute('data-state'), 'handoff');
      assert.equal(bar.hidden, true);
      assert.equal(mainBox.hasAttribute('data-agy-lineage'), false);

      // Live again + compactionCount rises -> re-arms back to handoff
      convStore['conv-new-2'].archived = false;
      dom.window.__ag_last_metrics = { cascadeId: 'conv-old-1', metrics: { compactionCount: 4 } };
      autoRt.sync();
      assert.equal(pill.getAttribute('data-state'), 'handoff');

      // Manual custom-title protection: if user renames new chat before async AI title lands, AI rename aborts
      let resolveDelayedAi = null;
      const origCall = dom.window.__agProjectCall;
      dom.window.__agProjectCall = async (action, payload) => {
        if (action === 'anchors.handoffTitle.generate' || action === 'generateHandoffTitle') {
          return new Promise((resolve) => {
            resolveDelayedAi = () => resolve({ ok: true, source: 'ai', title: 'Should Not Clobber' });
          });
        }
        return origCall(action, payload);
      };
      convStore['conv-new-3'] = { exists: true, archived: false, title: '', customTitle: '' };
      nextLaunchRes = { ok: true, status: 'created', newConversationId: 'conv-new-3' };
      pill.querySelector('.agy-auto-main').click();
      menu.querySelector('[data-agy-auto-action="handoff-launch"]').click();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(convStore['conv-new-3'].customTitle, '认证重构任务 · 续');
      // User manually edits title before Flash resolves
      convStore['conv-new-3'].customTitle = '用户手改标题';
      convStore['conv-new-3'].title = '用户手改标题';
      resolveDelayedAi?.();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(convStore['conv-new-3'].customTitle, '用户手改标题');
    } finally {
      autoRt.dispose();
      barRt.dispose();
      anchorsRt.dispose();
    }
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    if (prevLsDesc) Object.defineProperty(globalThis, 'localStorage', prevLsDesc);
  }
});

test('Live Lineage v4 UI: zero-pixel empty Hop-0 bar, non-zero hard-fact chips, Autonomy inspect, Repo Pitfall Radar & v4 resolve/dismiss', async () => {
  const { JSDOM } = await import('jsdom');
  const [{ createAnchorsPillRuntime }, { createAutonomyPillRuntime }, { createHandoffLineageBarRuntime }] = await Promise.all([
    import(pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'anchors-pill.mjs')).href),
    import(pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'autonomy-pill.mjs')).href),
    import(pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'handoff-lineage-bar.mjs')).href),
  ]);

  const dom = new JSDOM(
    '<!DOCTYPE html><html data-ag-ux-lang="zh-CN"><body><div class="chat-col"><div id="antigravity.agentSidePanelInputBox"><div data-lexical-editor="true"></div><div class="agy-composer-footer"><div><button type="button">+</button></div></div></div></div></body></html>',
    { url: 'http://localhost/c/hop-empty-0' }
  );
  const [prevWin, prevDoc, prevLoc] = [globalThis.window, globalThis.document, globalThis.location];
  const prevLsDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  Object.defineProperty(globalThis, 'localStorage', { value: dom.window.localStorage, configurable: true, writable: true });

  try {
    let rev = 1;
    let pitfalls = [{ id: 'pit:wal1', kind: 'verified_dead_end', tried: 'Raw sqlite open', whyFailed: 'SQLITE_BUSY on WAL', ageHours: 2, sourceCid: 'peer1234abcd', escorted: false }];
    const viewState = {
      rootCid: 'hop-ui-0', cid: 'hop-ui-1', revision: 1, hopIndex: 1,
      hopNodes: [{ hopIndex: 0, cid: 'hop-ui-0', title: '初始会话', isCurrent: false }, { hopIndex: 1, cid: 'hop-ui-1', title: '当前会话', isCurrent: true }],
      rootGoal: 'Build v4 escort bar', effectiveGoal: 'Build v4 escort bar', phase: 'EXECUTING', activeWorktreeRoot: '/tmp/wt-live',
      workspaceTruth: { branch: 'feat/lineage-v4', topLevel: '/tmp/wt-live', headSha: 'a1b2c3d4', dirtyCount: 0, isWorktree: true },
      latestReceipt: { id: 'rcpt:cp2:1', kind: 'reanchor_injected', compactionNumber: 2, count: 1, items: [{ id: 'v4:veto:1', kind: 'user_veto', statement: '严禁使用 :has() 选择器', evidenceRef: '#S3' }] },
      v4Items: [
        { id: 'v4:veto:1', kind: 'user_veto', statement: '严禁使用 :has() 选择器', evidenceRef: '#S3' },
        { id: 'v4:dead:1', kind: 'verified_dead_end', statement: '旧版内联表单条会导致每轮界面杂乱', tried: 'Old inline CRUD bar', whyFailed: 'Form clutter on every turn', reopenIf: 'explicit editor mode', evidenceRef: '#S5' },
      ],
    };
    const makeSummary = () => ({
      rootCid: 'hop-ui-0', cid: 'hop-ui-1', revision: rev, hopIndex: 1, hopCount: 2, hasSignal: true, rootGoal: viewState.effectiveGoal,
      vetoCount: viewState.v4Items.filter((i) => i.kind === 'user_veto').length,
      deadEndCount: viewState.v4Items.filter((i) => i.kind === 'verified_dead_end').length,
      quantAnchorCount: viewState.v4Items.filter((i) => i.kind === 'quant_anchor').length,
      latestReceipt: viewState.latestReceipt, phase: viewState.phase,
    });

    const mutations = [];
    dom.window.__ag_last_metrics = { cascadeId: 'hop-empty-0', metrics: { compactionCount: 0 } };
    dom.window.__agProjectCall = async (action, payload) => {
      if (action === 'anchors.status.get' || action === 'getAnchorsStatus') {
        if (payload?.cascadeId === 'hop-empty-0') {
          return { ok: true, compactionCount: 0, handoffRecommended: false, handoffLineage: null, charterSummary: { revision: 0, hasSignal: false, vetoCount: 0, deadEndCount: 0, quantAnchorCount: 0 }, repoPitfalls: [], repoRoot: '/tmp/repo' };
        }
        return {
          ok: true, compactionCount: 2, handoffRecommended: true,
          handoffLineage: { ancestors: [{ cid: 'hop-ui-0', title: '初始会话', hopIndex: 0 }], hopIndex: 1, rootCid: 'hop-ui-0' },
          charterSummary: makeSummary(), repoPitfalls: pitfalls, workspaceTruth: viewState.workspaceTruth, repoRoot: '/tmp/repo',
        };
      }
      if (action === 'anchors.charter.get' || action === 'getLineageCharter') {
        return { ok: true, summary: makeSummary(), view: { ...viewState, repoPitfalls: pitfalls, revision: rev }, repoPitfalls: pitfalls };
      }
      if (action === 'anchors.charter.update' || action === 'updateLineageCharter') {
        mutations.push(payload);
        if (payload.op === 'escort_repo_pitfalls') {
          pitfalls = pitfalls.map((p) => ({ ...p, escorted: true }));
          return { ok: true, count: pitfalls.length, escortedCount: pitfalls.length, summary: makeSummary(), view: { ...viewState, repoPitfalls: pitfalls }, repoPitfalls: pitfalls };
        }
        if (payload.op === 'resolve_v4_item' || payload.op === 'dismiss_v4_item') {
          viewState.v4Items = viewState.v4Items.filter((i) => i.id !== payload.id);
        }
        return { ok: true, revision: rev, summary: makeSummary(), view: { ...viewState, repoPitfalls: pitfalls }, repoPitfalls: pitfalls };
      }
      return { ok: false };
    };
    dom.window.__agClaudeUxBridge = {
      resolveActiveConversationContext: (cid) => ({ cid, projectId: 'p1', projectName: 'MAGA', repoRoot: '/tmp/repo', title: '当前会话' }),
      getConversationInfo: () => ({ storeReady: true, exists: true, archived: false, title: '初始会话' }),
    };

    const prefsStub = { get: () => ({ autonomyProfile: 'guarded', anchorsMode: 'semi' }) };
    let autoRt = null;
    let barRt = null;
    const anchorsRt = createAnchorsPillRuntime({ studioPrefs: prefsStub, onStateChange: () => { autoRt?.sync?.(); barRt?.sync?.(); } });
    barRt = createHandoffLineageBarRuntime({ handoffController: anchorsRt });
    autoRt = createAutonomyPillRuntime({ studioPrefs: prefsStub, handoffController: anchorsRt });

    try {
      // 1. Empty Hop-0 chat renders 0 pixels (bar stays unmounted/hidden)
      anchorsRt.sync();
      await new Promise((r) => setTimeout(r, 25));
      barRt.sync();
      const emptyBar = dom.window.document.getElementById('agy-handoff-lineage-bar');
      assert.equal(Boolean(emptyBar && !emptyBar.hidden), false);
      assert.equal(dom.window.document.getElementById('antigravity.agentSidePanelInputBox').hasAttribute('data-agy-lineage'), false);

      // 2. Switch to Hop-1 with Escort Receipt, hard-fact counts & Repo Pitfall Radar
      dom.window.history.pushState({}, '', '/c/hop-ui-1');
      dom.window.__ag_last_metrics = { cascadeId: 'hop-ui-1', metrics: { compactionCount: 2 } };
      anchorsRt.sync();
      await new Promise((r) => setTimeout(r, 25));
      autoRt.sync();
      barRt.sync();

      const bar = dom.window.document.getElementById('agy-handoff-lineage-bar');
      assert.equal(bar.hidden, false);
      assert.equal(bar.getAttribute('data-lineage-mode'), 'ancestor');
      assert.equal(bar.getAttribute('data-agy-charter'), '1');
      assert.equal(bar.querySelector('.agy-hlb-target')?.textContent, '初始会话');
      assert.equal((bar.textContent || '').includes('Build v4 escort bar'), false);
      assert.equal(bar.querySelector('.agy-hlb-receipt-chip')?.textContent, '⚡ 压缩 #2 已续接 1 项');
      assert.equal(bar.querySelector('.agy-hlb-chip-agree')?.textContent, '1 约定');
      assert.equal(bar.querySelector('.agy-hlb-chip-dead')?.textContent, '1 已排除');
      assert.equal(bar.querySelector('.agy-hlb-chip-ms')?.hidden, true);
      assert.equal(bar.querySelector('.agy-hlb-radar-bar')?.hidden, true);
      assert.equal(bar.querySelector('.agy-hlb-radar-pill')?.hidden, false);
      assert.equal(bar.querySelector('.agy-hlb-radar-pill')?.textContent, '同仓避坑 1');

      // 3. Open Autonomy popover -> verify v4 preview & click Inspect expands drawer (zero CRUD inputs)
      const pill = dom.window.document.getElementById('agy-autonomy-pill');
      pill.getBoundingClientRect = () => ({ left: 40, top: 600, right: 160, bottom: 628, width: 120, height: 28 });
      pill.querySelector('.agy-auto-main').click();
      const menu = dom.window.document.getElementById('agy-autonomy-menu');
      assert.match(menu.querySelector('.agy-am-cp-stats')?.textContent || '', /1 约定 · 1 已排除 · ⚡ 压缩 #2 已续接 1 项/);
      const inspectBtn = menu.querySelector('[data-agy-auto-action="handoff-inspect-charter"]');
      assert.ok(inspectBtn);
      inspectBtn.click();
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(menu.hasAttribute('data-open'), false);
      assert.equal(bar.getAttribute('data-expanded'), '1');
      const drawer = bar.querySelector('.agy-hlb-drawer');
      assert.equal(drawer.hidden, false);
      assert.equal(drawer.querySelector('.agy-hlb-sec-goal')?.hidden, true);
      assert.equal(drawer.querySelectorAll('input, textarea').length, 0);
      assert.match(drawer.textContent, /严禁使用 :has\(\) 选择器/);
      assert.match(drawer.textContent, /旧版内联表单条会导致每轮界面杂乱/);
      assert.match(drawer.textContent, /⎇ feat\/lineage-v4/);

      // 4. One-click Repo Pitfall Radar escort + v4 resolve_v4_item & dismiss_v4_item actions
      drawer.querySelector('.agy-hlb-sec-pitfalls .agy-hlb-radar-btn')?.click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(mutations.some((m) => m.op === 'escort_repo_pitfalls'), true);
      assert.equal(bar.querySelector('.agy-hlb-radar-pill')?.hidden, true);
      assert.match(drawer.querySelector('.agy-hlb-sec-pitfalls')?.textContent || '', /已带入 ✓/);

      drawer.querySelector('.agy-hlb-sec-anchors .agy-hlb-v4-act.is-resolve')?.click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(mutations.some((m) => m.op === 'resolve_v4_item' && m.id === 'v4:veto:1'), true);

      drawer.querySelector('.agy-hlb-sec-anchors .agy-hlb-v4-act.is-dismiss')?.click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(mutations.some((m) => m.op === 'dismiss_v4_item' && m.id === 'v4:dead:1'), true);
      assert.equal(drawer.querySelector('.agy-hlb-sec-anchors')?.hidden, true);
    } finally {
      autoRt.dispose();
      barRt.dispose();
      anchorsRt.dispose();
    }
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    if (prevLsDesc) Object.defineProperty(globalThis, 'localStorage', prevLsDesc);
    else delete globalThis.localStorage;
    dom.window.close();
  }
});

test('Live Lineage v4 Card UI renders hide-empty Escort Receipt, Verified Session Anchors, Workspace Truth & local refresh', async () => {
  const { JSDOM } = await import('jsdom');
  const { createLineageCharterCardView } = await import(pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'lineage-charter-card.mjs')).href);
  const dom = new JSDOM('<!DOCTYPE html><body></body>');
  const [prevWin, prevDoc] = [globalThis.window, globalThis.document];
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;

  try {
    const ops = [];
    const card = createLineageCharterCardView({ onMutate: async (patch) => { ops.push(patch); return true; } });
    dom.window.document.body.appendChild(card.el);
    card.render({
      cid: 'ui-v4-1', expanded: true, loading: false, isZh: true,
      view: {
        rootCid: 'ui-v4-0', cid: 'ui-v4-1', revision: 0, hopIndex: 1,
        hopNodes: [{ hopIndex: 0, cid: 'ui-v4-0', title: 'Root', isCurrent: false }, { hopIndex: 1, cid: 'ui-v4-1', title: 'Now', isCurrent: true }],
        effectiveGoal: '保持 S1.5 冻结并推进 S2',
        latestReceipt: { id: 'rcpt:cp3:1', kind: 'reanchor_injected', compactionNumber: 3, count: 1, items: [{ id: 'v4:veto:s15', kind: 'user_veto', statement: '严禁修改 S1.5 冻结权重', evidenceRef: '#S8' }] },
        v4Items: [
          { id: 'v4:veto:s15', kind: 'user_veto', statement: '严禁修改 S1.5 冻结权重', evidenceRef: '#S8' },
          { id: 'v4:dead:bs', kind: 'verified_dead_end', statement: '全局批量 512 在 8x80GB 上显存溢出', tried: 'GBS=512', whyFailed: 'OOM on 8x80GB', reopenIf: '启用 activation offload', evidenceRef: '#S12' },
          { id: 'v4:qa:lr', kind: 'quant_anchor', statement: '学习率锁定为 1e-5', metricOrKey: 'lr', value: '1e-5', evidenceRef: '#S14' },
        ],
        repoPitfalls: [],
        workspaceTruth: { branch: 'feat/s2', topLevel: '/tmp/wt-s2', headSha: 'deadbeef', dirtyCount: 2, isWorktree: true },
      },
    });

    assert.equal(card.el.querySelector('.agy-hlb-distill-pill'), null);
    assert.equal(card.el.querySelector('.agy-hlb-sec-goal')?.hidden, true);
    assert.equal(card.el.querySelectorAll('input, textarea').length, 0);
    assert.equal(card.el.querySelector('.agy-hlb-sec-receipt')?.hidden, false);
    assert.equal(card.el.querySelector('.agy-hlb-receipt-title')?.textContent, '⚡ 压缩 #3 已续接 1 项原生摘要遗漏');
    assert.equal(card.el.querySelector('.agy-hlb-sec-pitfalls')?.hidden, true);
    assert.equal(card.el.querySelectorAll('.agy-hlb-sec-anchors .agy-hlb-v4-item').length, 3);
    assert.match(card.el.querySelector('.agy-hlb-sec-anchors')?.textContent || '', /全局批量 512 在 8x80GB 上显存溢出/);
    assert.match(card.el.querySelector('.agy-hlb-sec-anchors')?.textContent || '', /重开条件.*启用 activation offload/);
    assert.match(card.el.querySelector('.agy-hlb-sec-anchors')?.textContent || '', /lr = 1e-5/);
    assert.match(card.el.querySelector('.agy-hlb-truth-row')?.textContent || '', /⎇ feat\/s2/);
    assert.match(card.el.querySelector('.agy-hlb-truth-row')?.textContent || '', /2 项未提交/);

    card.el.querySelector('.agy-hlb-sec-receipt .agy-hlb-v4-act.is-dismiss')?.click();
    card.el.querySelector('.agy-hlb-sec-anchors .agy-hlb-v4-act.is-resolve')?.click();
    card.el.querySelector('.agy-hlb-redistill-btn')?.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(ops, [{ op: 'dismiss_v4_item', id: 'v4:veto:s15' }, { op: 'resolve_v4_item', id: 'v4:veto:s15' }, { op: 'redistill' }]);

    // Empty view hides all 5 content sections and shows single quiet empty note
    card.render({ cid: 'ui-v4-1', expanded: true, loading: false, isZh: true, view: { rootCid: 'ui-v4-1', cid: 'ui-v4-1', effectiveGoal: '', rootGoal: '', v4Items: [], hopNodes: [] } });
    for (const cls of ['.agy-hlb-sec-goal', '.agy-hlb-sec-receipt', '.agy-hlb-sec-anchors', '.agy-hlb-sec-pitfalls', '.agy-hlb-sec-hops']) {
      assert.equal(card.el.querySelector(cls)?.hidden, true);
    }
    assert.equal(card.el.querySelector('.agy-hlb-empty')?.hidden, false);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    dom.window.close();
  }
});

test('Live Lineage v4 Card UI renders Repo Pitfall Radar (escort/dismiss), invalidates viewSig on quant_anchor edits & blocks legacy regex/schema-1 leakage', async () => {
  const { JSDOM } = await import('jsdom');
  const { createLineageCharterCardView, getHardFactCounts } = await import(pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'lineage-charter-card.mjs')).href);
  const { createHandoffLineageBarRuntime } = await import(pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'handoff-lineage-bar.mjs')).href);
  const dom = new JSDOM('<!DOCTYPE html><body><div class="chat-col"><div id="antigravity.agentSidePanelInputBox"></div></div></body>');
  const [prevWin, prevDoc] = [globalThis.window, globalThis.document];
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;

  try {
    // Pure-v4 getHardFactCounts ignores legacy regex guardrailCount/tombstoneCount/pinnedTargetCount on both v4 and schema-1 payloads
    assert.deepEqual(getHardFactCounts({ schema: 4, v4ItemCount: 0, storageKey: 'cid--wt', guardrailCount: 3, tombstoneCount: 2, pinnedTargetCount: 1 }), { vetoCount: 0, deadEndCount: 0, quantCount: 0, total: 0 });
    assert.deepEqual(getHardFactCounts({ schema: 4, v4Counts: { user_veto: 1, verified_dead_end: 2, quant_anchor: 3 }, guardrailCount: 9 }), { vetoCount: 1, deadEndCount: 2, quantCount: 3, total: 6 });
    assert.deepEqual(getHardFactCounts({ schema: 1, guardrailCount: 2, tombstoneCount: 1, pinnedTargetCount: 1 }), { vetoCount: 0, deadEndCount: 0, quantCount: 0, total: 0 });

    const ops = [];
    const card = createLineageCharterCardView({ onMutate: async (patch) => { ops.push(patch); return true; } });
    dom.window.document.body.appendChild(card.el);
    const baseView = { rootCid: 'ui-radar-0', cid: 'ui-radar-1', schema: 4, revision: 1, hopIndex: 0, hopNodes: [], rootGoal: '', effectiveGoal: '', v4Items: [], repoPitfalls: [] };

    card.render({ cid: 'ui-radar-1', expanded: true, loading: false, isZh: false, view: baseView });
    assert.equal(card.el.querySelector('.agy-hlb-sec-pitfalls')?.hidden, true);
    assert.equal(card.el.querySelector('.agy-hlb-sec-anchors')?.hidden, true);

    card.render({
      cid: 'ui-radar-1', expanded: true, loading: false, isZh: false,
      view: {
        ...baseView,
        v4Items: [{ id: 'v4:qa:1', kind: 'quant_anchor', metricOrKey: 'video_gain', value: '>=2.0', evidenceRef: '#S4' }],
        repoPitfalls: [
          { id: 'pit:1', tried: 'pip install flash-attn', whyFailed: 'ABI mismatch', ageHours: 3, sourceCid: 'chat1111aaaa', escorted: false },
          { id: 'pit:2', tried: 'git push --tags', whyFailed: 'blocked by pre-push hook', ageHours: 1, sourceCid: 'chat2222bbbb', escorted: true },
        ],
      },
    });
    const secPit = card.el.querySelector('.agy-hlb-sec-pitfalls');
    assert.equal(secPit.hidden, false);
    const pitRows = [...secPit.querySelectorAll('.agy-hlb-v4-item')];
    assert.equal(pitRows.length, 2);
    assert.match(pitRows[0].textContent || '', /pip install flash-attn → ABI mismatch/);
    assert.match(pitRows[1].textContent || '', /Active ✓/);

    pitRows[0].querySelector('.agy-hlb-radar-btn')?.click();
    secPit.querySelector('.agy-hlb-sec-hdr .agy-hlb-radar-btn')?.click();
    pitRows[1].querySelector('.agy-hlb-v4-act.is-dismiss')?.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(ops, [{ op: 'escort_repo_pitfalls', ids: ['pit:1'], id: 'pit:1' }, { op: 'escort_repo_pitfalls' }, { op: 'dismiss_repo_pitfall', id: 'pit:2' }]);

    // Updating quant_anchor value (same count/revision) invalidates viewSig and re-renders
    card.render({ cid: 'ui-radar-1', expanded: true, loading: false, isZh: false, view: { ...baseView, v4Items: [{ id: 'v4:qa:1', kind: 'quant_anchor', metricOrKey: 'video_gain', value: '>=2.5', evidenceRef: '#S4' }] } });
    assert.equal(card.el.querySelector('.agy-hlb-sec-anchors .agy-hlb-v4-main')?.textContent, 'video gain = >=2.5');
    assert.equal(secPit.hidden, true);

    // 1. Hop-0 schema:4 doc with v4Items: [] + old regex guardrails & raw Turn 1 rootGoal hides secGoal/secAnchors and renders clean empty note (ZH & EN)
    const noisyV4View = { ...baseView, rootGoal: '接下来我想关注的一个点...', effectiveGoal: '接下来我想关注的一个点...', guardrails: [{ id: 'g:old', rule: '旧正则误抓约束' }], tombstones: [{ id: 't:old', text: '旧死路' }], workspaceTruth: { branch: 'main', dirtyCount: 0 } };
    card.render({ cid: 'ui-radar-1', expanded: true, loading: false, isZh: true, view: noisyV4View });
    assert.equal(card.el.querySelector('.agy-hlb-sec-goal')?.hidden, true);
    assert.equal(card.el.querySelector('.agy-hlb-sec-anchors')?.hidden, true);
    assert.equal((card.el.textContent || '').includes('接下来我想关注的一个点'), false);
    assert.equal((card.el.textContent || '').includes('旧正则误抓约束'), false);
    assert.equal(card.el.querySelector('.agy-hlb-empty')?.hidden, false);
    assert.equal(card.el.querySelector('.agy-hlb-empty')?.textContent, '本会话暂无任务谱系记录 — 遇到阶段进展、关键约定、已排除方案或核心指标时会自动捕获');
    card.render({ cid: 'ui-radar-1', expanded: true, loading: false, isZh: false, view: noisyV4View });
    assert.equal(card.el.querySelector('.agy-hlb-empty')?.textContent, 'No task lineage records yet — captured automatically on milestones, key agreements, ruled-out approaches, or locked metrics');
    // Explicit userGoalOverride still renders in secGoal
    card.render({ cid: 'ui-radar-1', expanded: true, loading: false, isZh: true, view: { ...noisyV4View, userGoalOverride: '显式锁定目标' } });
    assert.equal(card.el.querySelector('.agy-hlb-sec-goal')?.hidden, false);
    assert.equal(card.el.querySelector('.agy-hlb-goal-text')?.textContent, '显式锁定目标');

    // 2. Bar SNR: Hop-0 never renders raw Turn 1 rootGoal; radar-only Hop-0 with rootGoal collapses cleanly into 1-line radar strip
    const mainBox = dom.window.document.getElementById('antigravity.agentSidePanelInputBox');
    let barSignal = null;
    const barRt = createHandoffLineageBarRuntime({ handoffController: { getSignal: () => barSignal, fetchCharterView: () => Promise.resolve(), dismissStrip: () => {} } });
    try {
      // 3a. Manually opened empty Hop-0 schema:4 with old guardrailCount & raw rootGoal
      barSignal = { enabled: true, cid: 'hop0-snr', handedOff: false, handoffTarget: null, ancestors: [], charterForceVisible: true, charterSummary: { schema: 4, v4ItemCount: 0, vetoCount: 0, deadEndCount: 0, quantAnchorCount: 0, guardrailCount: 4, rootGoal: '接下来我想关注的一个点...', hasSignal: false }, charterView: noisyV4View, repoPitfalls: [] };
      barRt.write(null, { cid: 'hop0-snr', isZh: true, mainBox, handoff: barSignal });
      const barEl = dom.window.document.getElementById('agy-handoff-lineage-bar');
      assert.equal(barEl.getAttribute('data-lineage-mode'), 'charter');
      assert.equal(barEl.querySelector('.agy-hlb-tag')?.textContent, '任务谱系');
      assert.equal(barEl.querySelector('.agy-hlb-prefix')?.hidden, true);
      assert.equal(barEl.querySelector('.agy-hlb-target')?.textContent, '暂无任务谱系记录');
      assert.equal(barEl.querySelector('.agy-hlb-chip-agree')?.hidden, true);
      assert.equal((barEl.textContent || '').includes('接下来我想关注的一个点'), false);
      barEl.querySelector('.agy-hlb-expand')?.click();
      assert.equal(barEl.querySelector('.agy-hlb-drawer .agy-hlb-empty')?.textContent, '本会话暂无任务谱系记录 — 遇到阶段进展、关键约定、已排除方案或核心指标时会自动捕获');
      assert.equal(barEl.querySelector('.agy-hlb-drawer .agy-hlb-sec-anchors')?.hidden, true);

      // 3b. Hop-0 with verified hard-fact counts hides prefix/target (compact chips only); DISCUSS_PENDING shows alignment copy
      barSignal = { ...barSignal, cid: 'hop0-v4', charterSummary: { schema: 4, v4ItemCount: 1, vetoCount: 1, deadEndCount: 0, quantAnchorCount: 0, rootGoal: '接下来我想关注的一个点...', hasSignal: true } };
      barRt.write(null, { cid: 'hop0-v4', isZh: true, mainBox, handoff: barSignal });
      assert.equal(barEl.querySelector('.agy-hlb-target')?.hidden, true);
      assert.equal(barEl.querySelector('.agy-hlb-text')?.classList.contains('is-compact'), true);
      assert.equal(barEl.querySelector('.agy-hlb-chip-agree')?.textContent, '1 约定');
      barSignal = { ...barSignal, cid: 'hop0-disc', charterSummary: { schema: 4, v4ItemCount: 0, vetoCount: 0, deadEndCount: 0, quantAnchorCount: 0, phase: 'DISCUSS_PENDING', rootGoal: '接下来我想关注的一个点...', hasSignal: true } };
      barRt.write(null, { cid: 'hop0-disc', isZh: true, mainBox, handoff: barSignal });
      assert.equal(barEl.querySelector('.agy-hlb-target')?.textContent, '等待讨论确认方案');

      // 3c. Radar-only Hop-0 with raw rootGoal + old guardrailCount still collapses cleanly into 1-line radar strip
      barSignal = { enabled: true, cid: 'hop0-radar', handedOff: false, handoffTarget: null, ancestors: [], charterForceVisible: false, charterSummary: { schema: 4, v4ItemCount: 0, vetoCount: 0, deadEndCount: 0, quantAnchorCount: 0, guardrailCount: 3, rootGoal: '接下来我想关注的一个点...', hasSignal: false }, repoPitfalls: [{ id: 'pit:r1', tried: 'bad flag', whyFailed: 'crash', escorted: false }] };
      barRt.write(null, { cid: 'hop0-radar', isZh: true, mainBox, handoff: barSignal });
      assert.equal(barEl.querySelector('.agy-hlb-top')?.hidden, true);
      assert.equal(barEl.querySelector('.agy-hlb-radar-bar')?.hidden, false);
      assert.equal(barEl.querySelector('.agy-hlb-dismiss')?.parentElement, barEl.querySelector('.agy-hlb-radar-actions'));
      assert.equal((barEl.textContent || '').includes('接下来我想关注的一个点'), false);
    } finally {
      barRt.dispose();
    }
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    dom.window.close();
  }
});

test('anchors-pill fetches getAnchorsStatus on route switch and mounts #agy-handoff-lineage-bar even while timer-waiting/busy', async () => {
  const { JSDOM } = await import('jsdom');
  const { createAnchorsPillRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'anchors-pill.mjs')).href
  );
  const { createHandoffLineageBarRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'handoff-lineage-bar.mjs')).href
  );

  const cid = 'hop-timer-bar-5';
  const dom = new JSDOM(
    `<!DOCTYPE html><html data-ag-ux-lang="zh-CN"><body>
      <div id="root"><div id="sb-host"></div></div>
      <div data-testid="conversation-view">
        <div data-testid="idle-status-text">Waiting for timer</div>
      </div>
      <div class="chat-col">
        <div id="antigravity.agentSidePanelInputBox">
          <div data-lexical-editor="true"></div>
          <div class="agy-composer-footer"><div><button type="button">+</button></div></div>
        </div>
      </div>
    </body></html>`,
    { url: `http://localhost/c/${cid}` }
  );
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevLsDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  Object.defineProperty(globalThis, 'localStorage', { value: dom.window.localStorage, configurable: true, writable: true });

  try {
    const idleNode = dom.window.document.querySelector('[data-testid="idle-status-text"]');
    Object.defineProperty(idleNode, 'offsetParent', {
      value: dom.window.document.body,
      configurable: true,
    });
    const mockStore = {
      getState: () => ({
        trajectorySummaries: {
          summaries: {
            [cid]: {
              status: 1,
              notFullyIdle: true,
              backgroundTaskCount: 1,
              hasRunningSubagents: false,
              hasActiveChildren: false,
              waitingSteps: [],
            },
          },
        },
      }),
    };
    dom.window.document.getElementById('sb-host').__reactFiber$mock = {
      memoizedProps: { store: mockStore },
      return: null,
    };

    let fetchCalls = 0;
    dom.window.__agProjectCall = async (action, payload) => {
      if ((action === 'anchors.status.get' || action === 'getAnchorsStatus') && payload?.cascadeId === cid) {
        fetchCalls += 1;
        return {
          ok: true,
          compactionCount: 4,
          handoffRecommended: true,
          handoffLineage: {
            ancestors: [{ cid: 'hop-timer-bar-0', title: 'Root Cron Task', hopIndex: 0 }],
            hopIndex: 1,
            rootCid: 'hop-timer-bar-0',
          },
          charterSummary: {
            schema: 4,
            rootCid: 'hop-timer-bar-0',
            cid,
            revision: 0,
            hopIndex: 1,
            hopCount: 2,
            rootGoal: 'Keep monitoring with cron',
            v4ItemCount: 1,
            vetoCount: 1,
            deadEndCount: 0,
            quantAnchorCount: 0,
            hasSignal: true,
            phase: 'EXECUTING',
          },
          repoRoot: '/tmp/repo',
        };
      }
      return { ok: false };
    };
    dom.window.__agClaudeUxBridge = {
      resolveActiveConversationContext: (id) => ({ cid: id, repoRoot: '/tmp/repo', title: 'Timer Hop' }),
      getConversationInfo: () => ({ storeReady: true, exists: true, archived: false, title: 'Root Cron Task' }),
    };

    const prefsStub = { get: () => ({ autonomyProfile: 'fleet', anchorsMode: 'semi' }) };
    let barRt = null;
    const anchorsRt = createAnchorsPillRuntime({
      studioPrefs: prefsStub,
      onStateChange: () => barRt?.sync?.(),
    });
    barRt = createHandoffLineageBarRuntime({ handoffController: anchorsRt });

    try {
      anchorsRt.sync();
      await new Promise((r) => setTimeout(r, 30));
      barRt.sync();

      assert.equal(fetchCalls, 1, 'fetches getAnchorsStatus immediately on route switch despite timer wait');
      const bar = dom.window.document.getElementById('agy-handoff-lineage-bar');
      assert.ok(bar);
      assert.equal(bar.hidden, false);
      assert.equal(bar.getAttribute('data-lineage-mode'), 'ancestor');
      assert.match(bar.textContent || '', /Root Cron Task/);
      assert.equal((bar.textContent || '').includes('Keep monitoring with cron'), false);
    } finally {
      barRt.dispose();
      anchorsRt.dispose();
    }
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    if (prevLsDesc) Object.defineProperty(globalThis, 'localStorage', prevLsDesc);
    else delete globalThis.localStorage;
    dom.window.close();
  }
});

test('Switching back to dismissed expanded multi-hop charter never flashes charter bar; non-dismissed lineage bar stays warm via SWR & dismiss notifies step-plan stacking', async () => {
  const { JSDOM } = await import('jsdom');
  const { createAnchorsPillRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'anchors-pill.mjs')).href
  );
  const { createHandoffLineageBarRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'handoff-lineage-bar.mjs')).href
  );

  const cidA = 'hop-dismissed-7';
  const cidB = 'hop-other-1';
  const dom = new JSDOM(
    `<!DOCTYPE html><html data-ag-ux-lang="zh-CN"><body>
      <div class="chat-col">
        <div id="antigravity.agentSidePanelInputBox">
          <div data-lexical-editor="true"></div>
          <div class="agy-composer-footer"><div><button type="button">+</button></div></div>
        </div>
      </div>
    </body></html>`,
    { url: `http://localhost/c/${cidA}` }
  );
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevLsDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  Object.defineProperty(globalThis, 'localStorage', { value: dom.window.localStorage, configurable: true, writable: true });

  try {
    let resolvePendingStatusA = null;
    let delayNextStatusA = false;
    const statusPayloadA = {
      ok: true,
      compactionCount: 3,
      handoffRecommended: true,
      handoffLineage: {
        ancestors: [{ cid: 'hop-dismissed-6', title: 'Parent Hop 6', hopIndex: 6 }],
        hopIndex: 7,
        rootCid: 'hop-dismissed-0',
      },
      charterSummary: {
        schema: 4,
        rootCid: 'hop-dismissed-0',
        cid: cidA,
        revision: 2,
        hopIndex: 7,
        hopCount: 8,
        rootGoal: 'Keep multi-hop charter hidden after dismiss',
        v4ItemCount: 1,
        vetoCount: 1,
        deadEndCount: 0,
        quantAnchorCount: 0,
        hasSignal: true,
        phase: 'EXECUTING',
        hasUserEdits: true,
      },
      repoRoot: '/tmp/repo',
    };

    dom.window.__agProjectCall = (action, payload) => {
      if (action === 'anchors.status.get' || action === 'getAnchorsStatus') {
        if (payload?.cascadeId === cidA) {
          if (delayNextStatusA) {
            return new Promise((resolve) => {
              resolvePendingStatusA = () => resolve(statusPayloadA);
            });
          }
          return Promise.resolve(statusPayloadA);
        }
        return Promise.resolve({ ok: true, compactionCount: 0, handoffLineage: null, repoRoot: '/tmp/repo' });
      }
      if (action === 'anchors.charter.get' || action === 'getLineageCharter') {
        return Promise.resolve({
          ok: true,
          summary: statusPayloadA.charterSummary,
          view: {
            rootCid: 'hop-dismissed-0',
            cid: cidA,
            revision: 2,
            hopIndex: 7,
            hopNodes: [
              { hopIndex: 6, cid: 'hop-dismissed-6', title: 'Parent Hop 6', isCurrent: false },
              { hopIndex: 7, cid: cidA, title: 'Current Hop 7', isCurrent: true },
            ],
            schema: 4,
            rootGoal: 'Keep multi-hop charter hidden after dismiss',
            effectiveGoal: 'Keep multi-hop charter hidden after dismiss',
            phase: 'EXECUTING',
            v4Items: [{ id: 'v4:veto:1', kind: 'user_veto', statement: 'Keep bar dismissed', evidenceRef: '#S1' }],
            repoPitfalls: [],
            chainArtifacts: [],
          },
        });
      }
      return Promise.resolve({ ok: false });
    };
    dom.window.__agClaudeUxBridge = {
      resolveActiveConversationContext: (id) => ({ cid: id, repoRoot: '/tmp/repo', title: 'Hop' }),
      getConversationInfo: () => ({ storeReady: true, exists: true, archived: false, title: 'Parent Hop 6' }),
    };

    const prefsStub = { get: () => ({ autonomyProfile: 'guarded', anchorsMode: 'semi' }) };
    let visNotifications = 0;
    let barRt = null;
    const anchorsRt = createAnchorsPillRuntime({
      studioPrefs: prefsStub,
      onStateChange: () => barRt?.sync?.(),
    });
    barRt = createHandoffLineageBarRuntime({
      handoffController: anchorsRt,
      onVisibilityChange: () => {
        visNotifications += 1;
      },
    });

    try {
      // 1. Open Hop-7, expand Live Lineage Charter drawer, then dismiss it via ×
      anchorsRt.sync();
      await new Promise((r) => setTimeout(r, 25));
      barRt.sync();
      const bar = dom.window.document.getElementById('agy-handoff-lineage-bar');
      assert.ok(bar && !bar.hidden);
      assert.equal(bar.getAttribute('data-lineage-mode'), 'ancestor');

      bar.querySelector('.agy-hlb-expand').click();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(bar.getAttribute('data-expanded'), '1');
      assert.equal(bar.querySelector('.agy-hlb-drawer').hidden, false);

      const visBeforeDismiss = visNotifications;
      bar.querySelector('.agy-hlb-dismiss').click();
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(bar.hidden, true);
      assert.ok(visNotifications > visBeforeDismiss, 'dismiss notifies stacking listeners after hiding');

      // 2. Switch to chat B, then switch back to chat A while getAnchorsStatus is still pending:
      //    charter bar MUST stay hidden (no 任务宪章 flash, no drawer re-expansion).
      dom.window.history.replaceState({}, '', `/c/${cidB}`);
      anchorsRt.sync();
      barRt.sync();
      await new Promise((r) => setTimeout(r, 15));

      delayNextStatusA = true;
      dom.window.history.replaceState({}, '', `/c/${cidA}`);
      anchorsRt.sync();
      barRt.sync();
      assert.equal(bar.hidden, true, 'must NOT flash charter bar while status RPC is pending');
      assert.equal(bar.querySelector('.agy-hlb-drawer').hidden, true, 'drawer must stay hidden after prior dismiss');

      resolvePendingStatusA?.();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(bar.hidden, true, 'remains hidden once ancestor status resolves');

      // 3. For a non-dismissed lineage chat (cidC), SWR keeps the bar visible without hide-then-pop-in flash on A->B->A
      const cidC = 'hop-active-2';
      dom.window.__agProjectCall = (action, payload) => {
        if ((action === 'anchors.status.get' || action === 'getAnchorsStatus') && payload?.cascadeId === cidC) {
          if (delayNextStatusA) {
            return new Promise((resolve) => {
              resolvePendingStatusA = () =>
                resolve({
                  ok: true,
                  compactionCount: 2,
                  handoffLineage: { ancestors: [{ cid: 'hop-active-1', title: 'Hop 1', hopIndex: 1 }], hopIndex: 2 },
                  charterSummary: { schema: 4, rootGoal: 'Active SWR goal', v4ItemCount: 0, vetoCount: 0, deadEndCount: 0, quantAnchorCount: 0, hopCount: 3, hasSignal: true },
                  repoRoot: '/tmp/repo',
                });
            });
          }
          return Promise.resolve({
            ok: true,
            compactionCount: 2,
            handoffLineage: { ancestors: [{ cid: 'hop-active-1', title: 'Hop 1', hopIndex: 1 }], hopIndex: 2 },
            charterSummary: { schema: 4, rootGoal: 'Active SWR goal', v4ItemCount: 0, vetoCount: 0, deadEndCount: 0, quantAnchorCount: 0, hopCount: 3, hasSignal: true },
            repoRoot: '/tmp/repo',
          });
        }
        return Promise.resolve({ ok: true, compactionCount: 0, handoffLineage: null, repoRoot: '/tmp/repo' });
      };

      delayNextStatusA = false;
      dom.window.history.replaceState({}, '', `/c/${cidC}`);
      anchorsRt.sync();
      await new Promise((r) => setTimeout(r, 25));
      barRt.sync();
      assert.equal(bar.hidden, false);

      dom.window.history.replaceState({}, '', `/c/${cidB}`);
      anchorsRt.sync();
      barRt.sync();
      assert.equal(bar.hidden, true);

      delayNextStatusA = true;
      dom.window.history.replaceState({}, '', `/c/${cidC}`);
      anchorsRt.sync();
      barRt.sync();
      assert.equal(bar.hidden, false, 'SWR keeps visited lineage bar immediately visible without hiding while revalidating');
      resolvePendingStatusA?.();
    } finally {
      barRt.dispose();
      anchorsRt.dispose();
    }
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    if (prevLsDesc) Object.defineProperty(globalThis, 'localStorage', prevLsDesc);
    else delete globalThis.localStorage;
    dom.window.close();
  }
});

test('memory-sync.mjs fires anchors.status.get on cid switch & busy->idle settle even when anchorsMode is off, and stops when conversationMemoryEnabled is false', async (t) => {
  const { JSDOM } = await import('jsdom');
  const { createMemorySyncRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'memory-sync.mjs')).href
  );
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/c/cid-mem-1' });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const rpcCalls = [];
    dom.window.__agProjectCall = async (action, payload) => {
      rpcCalls.push({ action, payload });
      return { ok: true, compactionCount: 1, cid: payload?.cascadeId || '' };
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
    const updates = [];
    const flush = async () => {
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    };
    const rt = createMemorySyncRuntime({ studioPrefs, onStatusUpdate: (cid, data) => updates.push({ cid, data }) });
    try {
      // 1. Initial cid + cid switch fire anchors.status.get even when anchorsMode === 'off'
      rt.write(null, { cid: 'cid-mem-1', running: false, handoffBusy: false });
      await flush();
      assert.equal(rpcCalls.filter((c) => c.action === 'anchors.status.get' && c.payload?.cascadeId === 'cid-mem-1').length, 1);

      dom.window.history.replaceState({}, '', '/c/cid-mem-2');
      rt.write(null, { cid: 'cid-mem-2', running: false, handoffBusy: false });
      await flush();
      assert.equal(rpcCalls.filter((c) => c.action === 'anchors.status.get' && c.payload?.cascadeId === 'cid-mem-2').length, 1);

      // 2. busy -> idle settle schedules 450ms refresh even when anchorsMode === 'off'
      rt.write(null, { cid: 'cid-mem-2', running: true, handoffBusy: true });
      rt.write(null, { cid: 'cid-mem-2', running: false, handoffBusy: false });
      assert.equal(rpcCalls.filter((c) => c.payload?.cascadeId === 'cid-mem-2').length, 1, 'settle waits 450ms before firing');
      t.mock.timers.tick(460);
      await flush();
      assert.equal(rpcCalls.filter((c) => c.action === 'anchors.status.get' && c.payload?.cascadeId === 'cid-mem-2').length, 2);
      assert.ok(updates.some((u) => u.cid === 'cid-mem-2' && u.data?.ok === true));

      // 3. Disabling conversationMemoryEnabled stops cid-switch & busy->idle fetches and cancels pending settle timer
      rt.write(null, { cid: 'cid-mem-2', running: true, handoffBusy: true });
      rt.write(null, { cid: 'cid-mem-2', running: false, handoffBusy: false });
      curPrefs = { anchorsMode: 'semi', conversationMemoryEnabled: false };
      for (const fn of listeners) fn(curPrefs, 'patch');
      t.mock.timers.tick(500);
      await flush();
      assert.equal(rpcCalls.filter((c) => c.payload?.cascadeId === 'cid-mem-2').length, 2, 'disabling clears pending settle timer');

      const countBeforeOff = rpcCalls.length;
      dom.window.history.replaceState({}, '', '/c/cid-mem-3');
      rt.write(null, { cid: 'cid-mem-3', running: false, handoffBusy: false });
      rt.write(null, { cid: 'cid-mem-3', running: true, handoffBusy: true });
      rt.write(null, { cid: 'cid-mem-3', running: false, handoffBusy: false });
      t.mock.timers.tick(500);
      await flush();
      assert.equal(rpcCalls.length, countBeforeOff, 'zero anchors.status.get calls while conversationMemoryEnabled is false');

      // 4. Re-enabling conversationMemoryEnabled immediately fetches uncached active cid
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
