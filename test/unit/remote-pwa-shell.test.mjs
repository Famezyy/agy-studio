/**
 * AGY Studio Remote Control — Pure JSDOM PWA Shell, MathML/Markdown, Dual-Form UI & Workspace Builder Unit Tests
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PWA_DIR = path.join(REPO, 'remote', 'pwa');

function collectCssFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...collectCssFilesRecursive(abs));
    else if (ent.isFile() && ent.name.endsWith('.css')) out.push(abs);
  }
  return out;
}

function readAllPwaCss() {
  return collectCssFilesRecursive(path.join(PWA_DIR, 'src'))
    .sort()
    .map((p) => fs.readFileSync(p, 'utf8'))
    .join('\n');
}

async function withMathDom(fn) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.document = dom.window.document;
  try {
    const mdMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'timeline-markdown.mjs')).href);
    const tlMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'timeline-view.mjs')).href);
    const mathMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'math-render.mjs')).href);
    await fn({ dom, mdMod, tlMod, mathMod });
  } finally {
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
    dom.window.close();
  }
}

test('Phase 2 PWA shell regressions: Markdown Zero-XSS & stale IDLE stream suppression', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.document = dom.window.document;

  try {
    const timelineMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'timeline-view.mjs')).href);
    const mdNode = timelineMod.renderSafeMarkdown([
      '### 总结',
      '- **重点**：查看 [app.mjs](file:///Users/demo/app.mjs#L10) 与 [Docs](https://example.com/docs)',
      '- XSS: [bad](javascript:alert(1)) <script>alert(2)</script> `inline()`',
      '```js',
      'const x = 1;',
      '```',
    ].join('\n'));

    assert.equal(mdNode.querySelector('script'), null, 'Zero-XSS: never create <script> elements');
    assert.ok(mdNode.querySelector('.rc-md-h[data-level="3"]'));
    assert.equal(mdNode.querySelector('.rc-md-file')?.textContent, 'app.mjs');
    const extLink = mdNode.querySelector('a.rc-md-link');
    assert.equal(extLink?.getAttribute('href'), 'https://example.com/docs');
    assert.equal(extLink?.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(mdNode.querySelector('a[href^="javascript:"]'), null, 'javascript: links must be blocked');
    assert.equal(mdNode.querySelector('code.rc-md-code')?.textContent, 'inline()');
    assert.equal(mdNode.querySelector('pre.rc-pre')?.textContent, 'const x = 1;');

    // IDLE conversation must NOT render orange .rc-stream-card even if stale stream entry exists
    const cid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
    const doc = dom.window.document;
    const refs = {
      detailTitle: doc.createElement('h2'),
      detailSub: doc.createElement('div'),
      timeline: doc.createElement('div'),
    };
    const state = {
      selectedId: cid,
      identity: { role: 'observe' },
      hostAttached: true,
      wsStatus: 'connected',
      conversations: [{ id: cid, title: 'Completed Chat', status: 'IDLE', waitingSteps: [] }],
      snapshots: new Map([
        [cid, { cascadeId: cid, status: 'IDLE', steps: [{ idx: 1, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'Done' }], waitingSteps: [] }],
      ]),
      streams: new Map([[cid, { stepIdx: 1, text: 'Stale leftover text', thinkingText: '', status: 'DONE' }]]),
      studioOverview: null,
      snapshotLoading: false,
      snapshotError: '',
      approvingHash: '',
    };
    timelineMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onApprove: () => {} });
    assert.equal(refs.timeline.querySelector('.rc-stream-card'), null, 'IDLE snapshot must suppress .rc-stream-card');

    // RUNNING conversation DOES render .rc-stream-card
    state.snapshots.get(cid).status = 'RUNNING';
    state.streams.get(cid).status = 'RUNNING';
    timelineMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onApprove: () => {} });
    assert.ok(refs.timeline.querySelector('.rc-stream-card'), 'RUNNING snapshot should render .rc-stream-card');

    // No literal "null" text in detailSub when wtMeta.branch is absent
    assert.equal(refs.detailSub.textContent.includes('null'), false, 'detailSub must not contain literal "null"');

    // Nested inline Markdown inside **bold**
    const nestedMd = timelineMod.renderSafeMarkdown('回归测试（**隔离工作树 `8d1b3f0` 内查看 [sw.js](file:///tmp/sw.js)**）');
    const strongEl = nestedMd.querySelector('strong');
    assert.ok(strongEl, 'expected <strong> element for bold span');
    assert.equal(strongEl.querySelector('code.rc-md-code')?.textContent, '8d1b3f0');
    assert.equal(strongEl.querySelector('code.rc-md-file')?.textContent, 'sw.js');
    assert.equal(strongEl.textContent.includes('`'), false, 'nested inline code must not leave raw backticks inside <strong>');

    // renderOpusGateBanner & renderResumeBanner must not emit literal "null"
    const studioPanelMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'studio-panel.mjs')).href);
    const opusContainer = doc.createElement('div');
    studioPanelMod.renderOpusGateBanner(opusContainer, {
      opusGate: { proposal: { id: 'p-1', kind: 'plan', recommendedTier: 'high', summary: 'Plan finalized' } },
      canWrite: false,
    });
    assert.equal(opusContainer.textContent.includes('null'), false, 'Opus Gate banner must not contain literal "null"');

    const resumeContainer = doc.createElement('div');
    studioPanelMod.renderResumeBanner(resumeContainer, {
      resumeState: { interrupted: true, active: false, lastIdx: 7, reason: 'interrupted' },
      canWrite: true,
      online: true,
      needTurboConfirm: false,
    });
    assert.equal(resumeContainer.textContent.includes('null'), false, 'Resume banner must not contain literal "null"');
  } finally {
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
    dom.window.close();
  }
});

test('Phase 2 Dual-Form UI regressions: layout mode, Overview panel, code copy & step data-role', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.document = dom.window.document;

  try {
    const helpersMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'ui-helpers.mjs')).href);
    const overviewMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'overview-panel.mjs')).href);
    const timelineMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'timeline-view.mjs')).href);

    // 1. resolveLayoutMode & formatResetCountdown (relative durations + Unix epoch sec/ms)
    assert.equal(helpersMod.resolveLayoutMode('auto', 1280), 'desktop');
    assert.equal(helpersMod.resolveLayoutMode('auto', 390), 'mobile');
    assert.equal(helpersMod.resolveLayoutMode('desktop', 390), 'desktop');
    assert.equal(helpersMod.resolveLayoutMode('mobile', 1440), 'mobile');
    assert.equal(helpersMod.formatResetCountdown(2700), '45m');
    assert.equal(helpersMod.formatResetCountdown(12000), '3h 20m');
    assert.equal(helpersMod.formatResetCountdown(0), '');
    const fixedNowMs = 1_795_783_509_000;
    const fixedNowSec = Math.floor(fixedNowMs / 1000);
    assert.equal(helpersMod.formatResetCountdown(fixedNowSec + 1080, fixedNowMs), '18m');
    assert.equal(helpersMod.formatResetCountdown(fixedNowSec + 5 * 86400 + 3600, fixedNowMs), '5d 1h');
    assert.equal(helpersMod.formatResetCountdown((fixedNowSec + 7200) * 1000, fixedNowMs), '2h');
    assert.equal(helpersMod.formatResetCountdown(fixedNowSec - 10, fixedNowMs), '');

    // 2. renderOverviewPanel (must use CSSOM style.width, never setAttribute('style', ...) blocked by strict CSP)
    const ovRoot = dom.window.document.createElement('aside');
    let filteredPid = '';
    const origSetAttr = dom.window.Element.prototype.setAttribute;
    let inlineStyleAttrCalls = 0;
    dom.window.Element.prototype.setAttribute = function patchedSetAttr(name, val) {
      if (String(name).toLowerCase() === 'style') inlineStyleAttrCalls += 1;
      return origSetAttr.call(this, name, val);
    };
    try {
      overviewMod.renderOverviewPanel(ovRoot, {
        overview: {
          quota: {
            tierName: 'Ultra',
            claude: { fiveHourRemainingPct: 92, weeklyRemainingPct: 79, fiveHourResetSec: 3600, weeklyResetSec: 172800 },
            gemini: { fiveHourRemainingPct: 80, weeklyRemainingPct: 90, fiveHourResetSec: 1800, weeklyResetSec: 86400 },
          },
          todayUsage: {
            date: '2026-11-26',
            requests: 120,
            totalTokens: 1_500_000,
            uncached: 150_000,
            cacheRead: 850_000,
            output: 500_000,
          },
          projects: [
            { id: 'proj-maga', name: 'MAGA', shortPath: '~/Developer/MAGA', worktrees: [{ branch: 'main', isMain: true }] },
          ],
          worktreeByCid: {
            'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1': { branch: 'feat/remote-dual-ui', repoName: 'MAGA', projectId: 'proj-maga' },
          },
          activeCascade: {
            cascadeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
            opusGate: { proposal: { id: 'p-1' } },
            autoCompact: { pending: null },
          },
        },
        selectedConvo: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', title: 'Dual UI Test', status: 'IDLE', stepCount: 12 },
        snapshot: { cascadeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', status: 'IDLE', source: 'cdp', steps: [{ idx: 1 }] },
        selectedProjectId: '',
        onSelectProject: (pid) => {
          filteredPid = pid;
        },
      });
    } finally {
      dom.window.Element.prototype.setAttribute = origSetAttr;
    }
    assert.equal(inlineStyleAttrCalls, 0, 'renderOverviewPanel must never call setAttribute("style", ...) under strict CSP');
    const meterFills = Array.from(ovRoot.querySelectorAll('.rc-meter-fill'));
    assert.equal(meterFills.length, 4);
    assert.deepEqual(
      meterFills.map((n) => n.style.width),
      ['92%', '79%', '80%', '90%']
    );
    assert.deepEqual(
      Array.from(ovRoot.querySelectorAll('.rc-usage-seg')).map((n) => n.style.width),
      ['57%', '10%', '33%']
    );
    assert.match(ovRoot.textContent, /80% · 30m/);
    assert.match(ovRoot.textContent, /1\.5M tok/);
    assert.match(ovRoot.textContent, /缓存 85%/);
    assert.match(ovRoot.textContent, /feat\/remote-dual-ui/);
    assert.equal(ovRoot.textContent.includes('null'), false, 'Overview panel must never emit literal "null"');
    const projBtn = Array.from(ovRoot.querySelectorAll('button')).find((b) => b.textContent === '筛选');
    assert.ok(projBtn, 'expected project filter button in Overview panel');
    projBtn.click();
    assert.equal(filteredPid, 'proj-maga');

    // 3. Fenced code block wrapper with copy button + untouched pre.rc-pre textContent
    const codeMd = timelineMod.renderSafeMarkdown('```ts\nconst answer = 42;\n```');
    assert.ok(codeMd.querySelector('.rc-code-block'));
    assert.equal(codeMd.querySelector('.rc-code-head .rc-code-lang')?.textContent, 'ts');
    assert.ok(codeMd.querySelector('.rc-code-head .rc-code-copy'));
    assert.equal(codeMd.querySelector('pre.rc-pre')?.textContent, 'const answer = 42;');

    // 4. renderStepCard data-role attribute
    const userCard = timelineMod.renderStepCard({ idx: 1, type: 'USER_INPUT', status: 'DONE', text: 'Hi' });
    const botCard = timelineMod.renderStepCard({ idx: 2, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'Hello' });
    const toolCard = timelineMod.renderStepCard({ idx: 3, type: 'GENERIC', status: 'DONE', toolCalls: [] });
    assert.equal(userCard.getAttribute('data-role'), 'user');
    assert.equal(botCard.getAttribute('data-role'), 'assistant');
    assert.equal(toolCard.getAttribute('data-role'), 'tool');

    // 5. Dual-UI polish regressions: Overview sync on host_status/onStatus, auto-refresh & read-only dock CSS
    const appSrc =
      fs.readFileSync(path.join(PWA_DIR, 'src', 'app.mjs'), 'utf8') +
      '\n' +
      fs.readFileSync(path.join(PWA_DIR, 'src', 'tap-session.mjs'), 'utf8');
    const cssSrc = readAllPwaCss();
    assert.match(appSrc, /if\s*\(kind\s*===\s*'host_status'\)[\s\S]*?renderStudioPanels\(\)/);
    assert.match(appSrc, /if\s*\(!wasAttached\s*&&\s*state\.hostAttached\)\s*\{\s*refreshAllData\(\);/);
    assert.match(appSrc, /onStatus:[\s\S]*?renderStudioPanels\(\)/);
    assert.ok(cssSrc.includes('.rc-composer-card[data-writable="false"]'));
    assert.ok(cssSrc.includes('.rc-group-subagent'));
    assert.ok(cssSrc.includes('.rc-app[data-layout-mode="mobile"][data-mobile-view="detail"] .rc-topbar'));
    assert.ok(cssSrc.includes('.rc-readonly-banner[data-writable="true"]'));
    assert.ok(cssSrc.includes('.rc-app[data-layout-mode="mobile"] .rc-footer-left'));

    // 6. Mobile overflow menu Pure-DOM rendering & callbacks
    const studioPanelMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'studio-panel.mjs')).href);
    const menuEl = dom.window.document.createElement('div');
    let menuActions = [];
    studioPanelMod.renderMobileMoreMenu(menuEl, {
      open: true,
      hostLine: 'CDP 在线 (cdp)',
      role: 'steer',
      presetLabel: 'Review-Driven',
      layoutLabel: '视图: 自动',
      onCycleLayout: () => menuActions.push('layout'),
      onOpenOverview: () => menuActions.push('overview'),
      onRefreshAll: () => menuActions.push('refresh'),
      onUnpair: () => menuActions.push('unpair'),
    });
    assert.equal(menuEl.classList.contains('rc-hidden'), false);
    assert.match(menuEl.textContent, /CDP 在线 \(cdp\)/);
    assert.match(menuEl.textContent, /STEER/);
    menuEl.querySelector('[data-more-section="appearance"]')?.click();
    for (const btn of menuEl.querySelectorAll('.rc-more-item')) btn.click();
    menuEl.querySelector('.rc-more-back-btn')?.click();
    menuEl.querySelector('[data-more-section="session"]')?.click();
    for (const btn of menuEl.querySelectorAll('.rc-more-item')) btn.click();
    assert.deepEqual(menuActions, ['layout', 'overview', 'refresh', 'unpair']);
    studioPanelMod.renderMobileMoreMenu(menuEl, { open: false });
    assert.equal(menuEl.classList.contains('rc-hidden'), true);
  } finally {
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
    dom.window.close();
  }
});

test('Phase 2 modularization: workspace-shell DOM builder and convo-actions guards', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
    url: 'http://127.0.0.1/',
  });
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });

  try {
    const shellMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'workspace-shell.mjs')).href);
    const actionsMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'convo-actions.mjs')).href);

    const rootEl = dom.window.document.getElementById('app');
    const selectedProjects = [];
    const switchedTabs = [];
    const state = {
      layoutPref: 'auto',
      searchQuery: '',
      draftText: '',
      draftMedia: [],
      draftIdempotencyKey: 'k-init',
      turboWriteConfirmed: false,
      globalPreset: 3, // TURBO -> requires ack
      identity: { role: 'steer' },
      selectedId: '11111111-1111-4111-8111-111111111111',
      selectedProjectId: '',
      cancelConfirmArmedCid: '',
      sendBusy: false,
      cancelBusy: false,
      approvingHash: '',
      actionError: '',
      actionNotice: '',
      pendingApproveKeys: new Map(),
      pendingResumeKeys: new Map(),
      studioOverview: {
        projects: [
          { id: 'proj-a', name: 'RepoA' },
          { id: 'proj-b', name: 'RepoB' },
        ],
      },
    };

    const refs = shellMod.createWorkspaceShellDom({
      rootEl,
      state,
      layoutButtonLabel: (p) => `视图: ${p}`,
      handlers: {
        onSwitchMobileTab: (tab) => switchedTabs.push(tab),
      },
    });
    assert.ok(rootEl.contains(refs.topbar));
    assert.ok(rootEl.contains(refs.composerCard));
    assert.ok(rootEl.contains(refs.timeline));
    assert.ok(rootEl.contains(refs.mobileNav));
    assert.ok(rootEl.contains(refs.sidebarProjects));
    refs.navOverviewBtn.click();
    assert.deepEqual(switchedTabs, ['overview']);

    shellMod.renderSidebarProjectsBar(refs, state, {
      onSelectProject: (pid) => {
        selectedProjects.push(pid);
        state.selectedProjectId = pid;
      },
    });
    assert.equal(refs.sidebarProjects.classList.contains('rc-hidden'), false);
    const chips = Array.from(refs.sidebarProjects.querySelectorAll('button.rc-chip'));
    assert.equal(chips.length, 3);
    chips[1].click();
    assert.deepEqual(selectedProjects, ['proj-a']);
    shellMod.renderSidebarProjectsBar(refs, state, {
      onSelectProject: (pid) => selectedProjects.push(pid),
    });
    Array.from(refs.sidebarProjects.querySelectorAll('button.rc-chip'))[1].click();
    assert.deepEqual(selectedProjects, ['proj-a', '']);

    // Convo actions: TURBO ack guard, 2-tap cancel + resetCancelConfirm, approve key reuse & mismatch clear
    const sentPayloads = [];
    const canceledPayloads = [];
    const approveCalls = [];
    let approveShouldFail = 'transient_error';
    const notices = [];
    let refreshCount = 0;

    const mockWs = {
      async sendMessage(cid, text, opts) {
        sentPayloads.push({ cid, text, opts });
        return { ok: true };
      },
      async cancelConversation(cid, opts) {
        canceledPayloads.push({ cid, opts });
        return { ok: true };
      },
      async approveWaitingStep(cid, payload) {
        approveCalls.push({ cid, payload });
        if (approveShouldFail) {
          const err = new Error(approveShouldFail);
          err.code = approveShouldFail;
          throw err;
        }
        return { ok: true };
      },
    };

    let keySeq = 0;
    const actions = actionsMod.createConvoActionHandlers({
      state,
      getWsClient: () => mockWs,
      canSteer: () => true,
      createIdempotencyKey: () => `k-${++keySeq}`,
      setActionNotice: (msg) => notices.push(msg),
      syncComposerControls: () => {},
      renderDetailTimeline: () => {},
      fetchAndRenderSnapshot: () => {},
      refreshAllData: () => {
        refreshCount += 1;
      },
    });

    // 1. handleSendDraft blocks on unconfirmed TURBO
    state.draftText = 'hello world';
    state.turboWriteConfirmed = false;
    await actions.handleSendDraft();
    assert.equal(sentPayloads.length, 0);
    assert.match(state.actionError, /TURBO/);

    // Confirmed TURBO sends and clears draft
    state.turboWriteConfirmed = true;
    await actions.handleSendDraft();
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].text, 'hello world');
    assert.equal(sentPayloads[0].opts.turboWriteConfirmed, true);
    assert.equal(state.draftText, '');

    // 2. handleCancelConvo 2-tap arm -> resetCancelConfirm -> arm -> confirm
    await actions.handleCancelConvo();
    assert.equal(state.cancelConfirmArmedCid, state.selectedId);
    assert.equal(canceledPayloads.length, 0);
    actions.resetCancelConfirm();
    assert.equal(state.cancelConfirmArmedCid, '');

    await actions.handleCancelConvo();
    assert.equal(state.cancelConfirmArmedCid, state.selectedId);
    await actions.handleCancelConvo();
    assert.equal(canceledPayloads.length, 1);
    assert.equal(state.cancelConfirmArmedCid, '');

    // 3. handleApproveStep reuses idempotency key on transient error, clears on waiting_step_mismatch
    const step = { stepIndex: 7, waitingStepHash: 'hash-7' };
    await actions.handleApproveStep(step, 'allow_once');
    await actions.handleApproveStep(step, 'allow_once');
    assert.equal(approveCalls.length, 2);
    assert.equal(
      approveCalls[0].payload.idempotencyKey,
      approveCalls[1].payload.idempotencyKey,
      'transient failure must reuse same idempotencyKey on retry'
    );

    approveShouldFail = 'waiting_step_mismatch';
    const beforeRefresh = refreshCount;
    await actions.handleApproveStep(step, 'allow_once');
    assert.equal(approveCalls.length, 3);
    assert.equal(refreshCount, beforeRefresh + 1);

    approveShouldFail = null;
    await actions.handleApproveStep(step, 'allow_once');
    assert.equal(approveCalls.length, 4);
    assert.notEqual(
      approveCalls[3].payload.idempotencyKey,
      approveCalls[2].payload.idempotencyKey,
      'after waiting_step_mismatch cleared key, next attempt allocates a fresh idempotencyKey'
    );
    assert.match(notices[notices.length - 1], /Allow Once/);
  } finally {
    dom.window.close();
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
  }
});

test('MathML inline $...$ and \\(...\\) render fractions, roots, scripts, Greek, arrows, and blackboard bold', async () => {
  await withMathDom(({ tlMod }) => {
    const node = tlMod.renderSafeMarkdown(
      '质量 $E = mc^2$，求根 $\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$，立方根 \\(\\sqrt[3]{x_i} \\to \\mathbb{R}\\)，和式 $\\sum_{i=1}^{n} \\alpha_i$。'
    );
    const maths = node.querySelectorAll('span.rc-md-math-inline > math[display="inline"]');
    assert.equal(maths.length, 4, 'expected 4 inline <math> formulas');
    assert.ok(maths[0].querySelector('msup'), 'mc^2 must produce <msup>');
    assert.ok(maths[1].querySelector('mfrac'), '\\frac must produce <mfrac>');
    assert.ok(maths[1].querySelector('msqrt'), '\\sqrt must produce <msqrt>');
    assert.ok(maths[2].querySelector('mroot'), '\\sqrt[3] must produce <mroot>');
    assert.ok(maths[2].querySelector('msub'), 'x_i must produce <msub>');
    assert.ok(maths[2].textContent.includes('→'), '\\to must map to →');
    assert.ok(maths[2].textContent.includes('ℝ'), '\\mathbb{R} must map to ℝ');
    assert.ok(maths[3].querySelector('munderover'), '\\sum_{i=1}^{n} must produce <munderover>');
    assert.ok(maths[3].textContent.includes('α'), '\\alpha must map to α');
  });
});

test('MathML block $$...$$, \\[...\\], and matrix/cases/aligned environments render display math', async () => {
  await withMathDom(({ mdMod }) => {
    const md = [
      '$$\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}$$',
      '',
      '$$',
      'f(x) = \\begin{cases}',
      '  x^2, & x \\ge 0 \\\\',
      '  -x, & x < 0',
      '\\end{cases}',
      '$$',
      '',
      '\\[',
      'A = \\begin{bmatrix} 1 & 2 \\\\ 3 & 4 \\end{bmatrix}',
      '\\]',
      '',
      '\\begin{aligned}',
      'y &= ax + b \\\\',
      'z &= cx + d',
      '\\end{aligned}',
    ].join('\n');

    const node = mdMod.renderSafeMarkdown(md);
    const blocks = node.querySelectorAll('div.rc-md-math-block > math[display="block"]');
    assert.equal(blocks.length, 4, 'expected 4 display <math> blocks');
    assert.ok(blocks[0].querySelector('msubsup'), '\\int_0^\\infty must produce <msubsup>');
    assert.ok(blocks[1].querySelector('mtable'), 'cases must produce <mtable>');
    assert.equal(blocks[1].querySelectorAll('mtr').length, 2, 'cases must have 2 rows');
    assert.equal(blocks[1].querySelectorAll('mtd').length, 4, 'cases must have 4 cells');
    assert.ok(blocks[2].querySelector('mtable'), 'bmatrix must produce <mtable>');
    assert.ok(blocks[2].textContent.includes('[') && blocks[2].textContent.includes(']'));
    assert.ok(blocks[3].querySelector('mtable'), 'aligned must produce <mtable>');
  });
});

test('Currency, escaped \\$, inline code, and fenced code blocks never trigger math rendering', async () => {
  await withMathDom(({ mdMod }) => {
    const md = [
      'The budget is $100 and $200, or $100-$200, or \\$100 total.',
      'Code `$x^2$` and `$$E=mc^2$$` stay literal.',
      '```tex',
      '$$\\frac{1}{2}$$',
      '```',
    ].join('\n');
    const node = mdMod.renderSafeMarkdown(md);
    assert.equal(node.querySelectorAll('math').length, 0, 'must not render <math> for currency/escaped/code');
    assert.ok(node.textContent.includes('$100 and $200'));
    assert.ok(node.textContent.includes('$100-$200'));
    assert.ok(node.textContent.includes('$100 total'));
    assert.equal(node.querySelector('code.rc-md-code')?.textContent, '$x^2$');
    assert.equal(node.querySelector('pre.rc-pre')?.textContent, '$$\\frac{1}{2}$$');
  });
});

test('Multiplication asterisks inside math do not turn into <em> tags', async () => {
  await withMathDom(({ mdMod }) => {
    const node = mdMod.renderSafeMarkdown('Result: $a * b + c * d$ and *normal italic*.');
    assert.equal(node.querySelectorAll('math').length, 1);
    const ems = node.querySelectorAll('em');
    assert.equal(ems.length, 1);
    assert.equal(ems[0].textContent, 'normal italic');
  });
});

test('Formulas inside bold, headings, lists, quotes, and tables (including $|x|$) render cleanly', async () => {
  await withMathDom(({ mdMod }) => {
    const md = [
      '## 标题 $\\alpha + \\beta$',
      '> 引用 $x^2 + y^2 = r^2$',
      '- 列表项 **$E = mc^2$**',
      '',
      '| 变量 | 表达式 |',
      '| --- | --- |',
      '| 绝对值 | $|x|$ 与 $P(A|B)$ |',
      '| 价格 | $100 |',
    ].join('\n');
    const node = mdMod.renderSafeMarkdown(md);
    assert.ok(node.querySelector('.rc-md-h math'), 'heading must contain <math>');
    assert.ok(node.querySelector('.rc-md-quote math'), 'quote must contain <math>');
    assert.ok(node.querySelector('.rc-md-li strong math'), 'bold inside list must contain <math>');
    const rows = node.querySelectorAll('.rc-md-table tbody tr');
    assert.equal(rows.length, 2, 'table must preserve 2 body rows');
    assert.equal(rows[0].querySelectorAll('td').length, 2, 'pipes inside $|x|$ and $P(A|B)$ must not split table columns');
    assert.equal(rows[0].querySelectorAll('td math').length, 2);
    assert.equal(rows[1].querySelectorAll('td math').length, 0, 'currency cell $100 must stay text');
  });
});

test('Unclosed streaming block math delimiters do not throw or drop text', async () => {
  await withMathDom(({ mdMod }) => {
    const node = mdMod.renderSafeMarkdown('正在推导：\n$$\n\\frac{a}{b}\n尚未结束');
    assert.ok(node.textContent.includes('正在推导'));
    assert.ok(node.textContent.includes('尚未结束'));
    assert.equal(node.querySelectorAll('math').length, 0);
  });
});

test('XSS and unsafe attribute guards in LaTeX renderer', async () => {
  await withMathDom(({ mdMod, mathMod }) => {
    const node = mdMod.renderSafeMarkdown('$\\text{<script>alert(1)</script>} + \\color{red;url(x)}{a}$');
    assert.equal(node.querySelector('script'), null, 'Zero-XSS: never emit <script>');
    const mrow = node.querySelector('mrow[mathcolor]');
    assert.equal(mrow, null, 'unsafe CSS color value must be rejected');
    assert.ok(node.textContent.includes('<script>alert(1)</script>'));

    const safeColored = mathMod.renderLatexToMathDom('\\textcolor{#ff5500}{x}', { display: false });
    assert.equal(safeColored.querySelector('mrow')?.getAttribute('mathcolor'), '#ff5500');
  });
});

test('Markdown balanced-paren links, multi-backtick code spans, h5/h6 headings, nested \\text{$...$} math & .rc-math-small CSS', async () => {
  await withMathDom(({ mdMod, mathMod }) => {
    // 1. Balanced parentheses in Markdown link URLs
    const linkNode = mdMod.renderSafeMarkdown(
      'See [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)) and ([Nested](https://example.test/a_(b_(c)))).'
    );
    const links = linkNode.querySelectorAll('a.rc-md-link');
    assert.equal(links.length, 2, 'expected 2 links with balanced parentheses');
    assert.equal(links[0].getAttribute('href'), 'https://en.wikipedia.org/wiki/Foo_(bar)');
    assert.equal(links[0].textContent, 'Wiki');
    assert.equal(links[1].getAttribute('href'), 'https://example.test/a_(b_(c))');
    assert.equal(links[1].textContent, 'Nested');
    assert.ok(linkNode.textContent.includes('(Nested).'), 'surrounding parens stay outside link');

    // 2. Multi-backtick inline code spans (including single outer space trim and table pipes)
    const codeNode = mdMod.renderSafeMarkdown(
      'Use ``code with ` tick`` and `` `padded` `` plus ```a `` b```.\n\n| Col | Code |\n| --- | --- |\n| x | `` a | `b` `` |'
    );
    const codes = Array.from(codeNode.querySelectorAll('code.rc-md-code')).map((c) => c.textContent);
    assert.deepEqual(codes, ['code with ` tick', '`padded`', 'a `` b', 'a | `b`']);
    assert.equal(codeNode.querySelectorAll('.rc-md-table tbody td').length, 2);

    // 3. h5 and h6 headings
    const hdrNode = mdMod.renderSafeMarkdown('##### Fifth Level\n###### Sixth Level');
    const hdrs = hdrNode.querySelectorAll('.rc-md-h');
    assert.equal(hdrs.length, 2);
    assert.equal(hdrs[0].getAttribute('data-level'), '5');
    assert.equal(hdrs[0].textContent, 'Fifth Level');
    assert.equal(hdrs[1].getAttribute('data-level'), '6');
    assert.equal(hdrs[1].textContent, 'Sixth Level');

    // 4. Nested $...$ inline math inside \text{...} (display, inline, escaped \$, XSS safe)
    const nestedDisplay = mathMod.renderLatexToMathDom('\\text{for all $x \\in \\mathbb{R}$ and cost \\$5 with $n^2 > 0$}', { display: true });
    assert.ok(nestedDisplay.querySelector('msup'), 'n^2 inside \\text{$...$} must compile to <msup>');
    assert.ok(nestedDisplay.textContent.includes('for all '));
    assert.ok(nestedDisplay.textContent.includes('∈'));
    assert.ok(nestedDisplay.textContent.includes('ℝ'));
    assert.ok(nestedDisplay.textContent.includes('$5'));

    const nestedInline = mdMod.renderSafeMarkdown('Piecewise $f(x) = 1 \\text{ if $x^2 > 0$}$ done.');
    const inlineMath = nestedInline.querySelector('span.rc-md-math-inline > math');
    assert.ok(inlineMath, 'inline $...$ containing \\text{$...$} must render <math>');
    assert.ok(inlineMath.querySelector('msup'), 'inner $x^2 > 0$ inside \\text must render <msup>');

    const xssNested = mathMod.renderLatexToMathDom('\\text{safe $<script>alert(1)</script>$}', { display: false });
    assert.equal(xssNested.querySelector('script'), null, 'nested \\text math must remain Zero-XSS');

    // 5. smallmatrix emits .rc-math-small and timeline.css defines .rc-math-small (zero inline style:)
    const smallMat = mathMod.renderLatexToMathDom('\\begin{smallmatrix} 1 & 2 \\\\ 3 & 4 \\end{smallmatrix}', { display: false });
    const tbl = smallMat.querySelector('mtable.rc-math-small');
    assert.ok(tbl, 'smallmatrix must emit <mtable class="rc-math-small">');
    assert.equal(tbl.getAttribute('style'), null, 'must never emit inline style attribute');
    const timelineCss = fs.readFileSync(path.join(PWA_DIR, 'src', 'styles', 'timeline.css'), 'utf8');
    assert.match(timelineCss, /\.rc-math-small\s*\{[^}]*font-size\s*:/, 'timeline.css must style .rc-math-small');

    // 6. SIZE_DELIM_BASE must never resolve Object.prototype keys (\constructorl / \toStringr)
    const protoMath = mathMod.renderLatexToMathDom('\\constructorl x + \\toStringr y', { display: false });
    assert.equal(protoMath.querySelector('mo[minsize]'), null, 'prototype-named commands must not match size delimiters');
    assert.ok(protoMath.textContent.includes('constructorl'));
    assert.ok(protoMath.textContent.includes('toStringr'));

    // 7. Unclosed '[' runs must remain O(N) without quadratic rescanning
    const t0 = performance.now();
    const openRun = '['.repeat(16384);
    const bigOpenNode = mdMod.renderSafeMarkdown(openRun);
    const bigClosedNode = mdMod.renderSafeMarkdown(`${openRun}]`);
    const elapsedMs = performance.now() - t0;
    assert.equal(bigOpenNode.textContent.length, 16384);
    assert.equal(bigClosedNode.textContent.length, 16385);
    assert.ok(elapsedMs < 100, `16KB unclosed brackets must parse in <100ms (took ${elapsedMs.toFixed(1)}ms)`);
  });
});

test('Desktop user/custom.css excludes KaTeX and MathML subtrees and contains zero :has()', () => {
  const css = fs.readFileSync(path.join(REPO, 'user', 'custom.css'), 'utf8');
  assert.equal(css.includes(':has('), false, 'user/custom.css must contain zero :has() rules');

  const proseMatch = css.match(
    /:is\(\[data-testid="planner-response-text"\],\s*\[data-markdown-root\],\s*\.select-text,\s*\.prose,\s*\.markdown,\s*article\)\s*:is\([^)]+\)[^\n{]*\{/
  );
  assert.ok(proseMatch, 'expected AI prose rule in user/custom.css');
  for (const excl of [':not(.katex)', ':not(.katex *)', ':not(.katex-display)', ':not(math)', ':not(math *)']) {
    assert.ok(proseMatch[0].includes(excl), `AI prose rule missing ${excl}`);
  }

  const userMatch = css.match(
    /:is\(\[data-testid="user-input-step"\],\s*\[data-testid="user-message-content"\],\s*\.agy-user-bubble\)\s*:is\([^)]+\)[^\n{]*\{/
  );
  assert.ok(userMatch, 'expected user bubble rule in user/custom.css');
  for (const excl of [':not(.katex)', ':not(.katex *)', ':not(.katex-display)', ':not(math)', ':not(math *)']) {
    assert.ok(userMatch[0].includes(excl), `user bubble rule missing ${excl}`);
  }
});
