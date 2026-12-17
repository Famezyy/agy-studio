import test from 'node:test';
import assert, { equal, deepEqual, match, ok as check } from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { classifyPairingCodeInput, createPairViewController, formatPairingError, normalizePairingCodeInput } from '../../remote/pwa/src/pair-view.mjs';
import { renderUnifiedDiffDom } from '../../remote/pwa/src/viewer-drawer.mjs';
import { btn, el, readFileAsDataUrl, renderScaledCanvas } from '../../remote/pwa/src/ui-helpers.mjs';
import { mountPwa, mountTimeline, query, queryAll } from '../helpers/dom.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import * as timelineMod from '../../remote/pwa/src/timeline-view.mjs';
import * as studioPanelMod from '../../remote/pwa/src/studio-panel.mjs';
import * as mdMod from '../../remote/pwa/src/timeline-markdown.mjs';
import * as mathMod from '../../remote/pwa/src/math-render.mjs';

function browser(t) {
  return mountPwa(
    t, undefined, { url: 'https://agy.example.test/' },
    { navigator: { userAgent: 'Mozilla/5.0 (iPhone)', clipboard: { writeText: async () => {} } }, fetch: globalThis.fetch, crypto: globalThis.crypto, indexedDB: globalThis.indexedDB }
  ).window.document;
}

const REPO = path.resolve(import.meta.dirname, '../..');

const PWA_DIR = path.join(REPO, 'remote/pwa');

function collectCssFilesRecursive(dir) {
  const out = []; if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) { const abs = path.join(dir, ent.name); if (ent.isDirectory()) out.push(...collectCssFilesRecursive(abs)); else if (ent.isFile() && ent.name.endsWith('.css')) out.push(abs); }
  return out;
}

function readAllPwaCss() { return collectCssFilesRecursive(path.join(PWA_DIR, 'src')).sort().map((p) => fs.readFileSync(p, 'utf8')).join('\n'); }

function createMemoryIndexedDb() {
  const stores = new Map();
  return {
    stores,
    open(_name, _version) {
      const req = {};
      queueMicrotask(() => {
        const db = {
          objectStoreNames: { contains: (s) => stores.has(s) }, createObjectStore: (s) => { if (!stores.has(s)) stores.set(s, new Map()); },
          transaction(storeName) {
            if (!stores.has(storeName)) stores.set(storeName, new Map()); const map = stores.get(storeName);
            return { objectStore() {
              return {
                get(key) { const r = {}; queueMicrotask(() => { r.result = map.get(key); r.onsuccess?.(); }); return r; },
                put(record) { const r = {}; queueMicrotask(() => { map.set(record.id, record); r.onsuccess?.(); }); return r; },
                delete(key) { const r = {}; queueMicrotask(() => { map.delete(key); r.onsuccess?.(); }); return r; }
              };
            } };
          },
          close() {}
        };
        req.result = db; req.onupgradeneeded?.(); req.onsuccess?.();
      });
      return req;
    }
  };
}

async function flushMicrotasks(ticks = 6) { for (let i = 0; i < ticks; i += 1) { await Promise.resolve(); } await delay(0); }

test('Pairing view validation: 64-char proxy token detection, URL extraction & structured error messages', async () => {
  const pairMod = await import('../../remote/pwa/src/pair-view.mjs'); equal(pairMod.normalizePairingCodeInput('  aabbccdd11223344  '), 'AABBCCDD11223344');
  equal(pairMod.normalizePairingCodeInput('https://agy.example.com/?code=abcd1234ef567890'), 'ABCD1234EF567890'); const proxyCheck = pairMod.classifyPairingCodeInput('a'.repeat(64));
  equal(proxyCheck.kind, 'proxy_token'); match(proxyCheck.error, /64 位反代代理密钥/); match(pairMod.formatPairingError({ code: 'no_active_pairing' }), /没有有效配对码/);
  match(pairMod.formatPairingError({ code: 'pairing_expired' }), /已过期/); match(pairMod.formatPairingError({ code: 'invalid_pairing_code' }), /不正确/);
  match(pairMod.formatPairingError({ code: 'rate_limited', retryAfterSec: 42 }), /42 秒/);
});

test('Markdown blockquotes group consecutive lines, render quick-copy pill preserving SVG icon', async t => {
  const { renderSafeMarkdown } = await import('../../remote/pwa/src/timeline-markdown.mjs'); mountPwa(t, '<div id="root"></div>');
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator'); const copied = [];
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async (txt) => { copied.push(txt); } } } });
  try {
    const md = ['可以直接发给中控：', '> 先提交工作区里 D-027 的改动（`tools/agent/review.py`）。', '> 然后新建一个任务：把 `review.levelMaxRounds` 加进面板。', '>', '> L1 级别，验证全绿后按 D-022 部署。', '', '>   ', '', '> 单行引用测试'].join('\n');
    const root = renderSafeMarkdown(md); document.getElementById('root').appendChild(root); const quotes = Array.from(queryAll(root, '.rc-md-quote'));
    equal(quotes.length, 3); const firstQuote = quotes[0]; equal(queryAll(firstQuote, '.rc-md-quote-body > p.rc-md-p').length, 2);
    equal(queryAll(firstQuote, 'code.rc-md-code').length, 2); const firstBtn = query(firstQuote, 'button.rc-md-quote-copy'); check(firstBtn);
    check(query(firstBtn, 'svg.rc-md-quote-copy-ico')); equal(query(firstBtn, '.rc-md-quote-copy-label')?.textContent, '复制'); firstBtn.click();
    await delay(15); equal(copied.length, 1); equal(copied[0], '先提交工作区里 D-027 的改动（`tools/agent/review.py`）。\n然后新建一个任务：把 `review.levelMaxRounds` 加进面板。\n\nL1 级别，验证全绿后按 D-022 部署。');
    equal(firstBtn.getAttribute('data-copied'), 'true'); equal(query(firstBtn, '.rc-md-quote-copy-label')?.textContent, '已复制'); check(query(firstBtn, 'svg.rc-md-quote-copy-ico'));
    equal(quotes[1].querySelector('button.rc-md-quote-copy'), null); const singleBtn = quotes[2].querySelector('button.rc-md-quote-copy'); check(singleBtn);
    singleBtn.click(); await delay(15); equal(copied[1], '单行引用测试');
  } finally { if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc); else delete globalThis.navigator; }
});

test('JSDOM incremental streaming retains 100% of historical DOM nodes at 40, 200, and 1,000 steps across 100 stream updates', t => {
  const refs = mountTimeline(t);
  for (const stepCount of [40, 200, 1000]) {
    const cid = `aaaaaaaa-aaaa-4aaa-8aaa-${String(stepCount).padStart(12, '0')}`; const steps = [];
    for (let i = 0; i < stepCount; i += 1) {
      if (i % 2 === 0) { steps.push({ idx: i, type: 'USER_INPUT', status: 'DONE', text: `Question ${i}`, toolCalls: [] }); }
      else if (i === stepCount - 1) {
        steps.push({ idx: i, type: 'PLANNER_RESPONSE', status: 'DONE', text: `Clean answer ${i}`, eosLeak: { lines: 2, preview: '<SYSTEM_MESSAGE>\nleaked\n</SYSTEM_MESSAGE>' }, toolCalls: [] });
      }
      else { steps.push({ idx: i, type: 'PLANNER_RESPONSE', status: 'DONE', text: `Answer ${i}`, toolCalls: [] }); }
    }
    const state = {
      selectedId: cid, identity: { role: 'steer' }, hostAttached: true, wsStatus: 'connected',
      conversations: [{ id: cid, title: `Perf ${stepCount}`, status: 'RUNNING', turnActive: true, waitingSteps: [] }],
      snapshots: new Map([[
        cid,
        {
          cascadeId: cid, source: 'cdp', status: 'RUNNING', turnActive: true, steps, totalSteps: stepCount, lastStepIdx: stepCount - 1, hasMore: false, waitingSteps: [],
          streamingText: ''
        }
      ]]),
      streams: new Map([[cid, { stepIdx: stepCount, text: 'Stream chunk 0', thinkingText: '', status: 'RUNNING' }]]),
      studioOverview: { studioPrefs: { hideThinkingProse: true, quarantineEosLeaks: true } }, snapshotLoading: false, snapshotError: '', approvingHash: ''
    };
    timelineMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onApprove: () => {} }); const historySlot = query(refs.timeline, '[data-timeline-slot="history"]');
    check(historySlot); const beforeNodes = Array.from(historySlot.children); equal(beforeNodes.length, stepCount, `expected ${stepCount} rendered historical top-level nodes`);
    const histFold = query(historySlot, '.rc-eos-leak-fold'); check(histFold); histFold.open = true;
    const streamCardBefore = query(refs.timeline, '.rc-stream-card'); check(streamCardBefore); let acc = 'Stream start';
    for (let k = 1; k <= 100; k += 1) {
      acc += ` word_${k}`;
      const textWithOptionalLeak = k >= 95 ? `${acc}\nuser\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>\n[leak] #${k}\n</SYSTEM_MESSAGE>` : acc;
      state.streams.set(cid, { stepIdx: stepCount, text: textWithOptionalLeak, thinkingText: '', status: 'RUNNING' });
      timelineMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onApprove: () => {} });
    }
    const afterNodes = Array.from(historySlot.children); equal(afterNodes.length, beforeNodes.length); let retained = 0;
    for (let i = 0; i < beforeNodes.length; i += 1) { if (beforeNodes[i] === afterNodes[i]) retained += 1; }
    equal(retained, stepCount, `at ${stepCount} steps, 100% of historical DOM nodes must retain identity (${retained}/${stepCount})`); equal(histFold.open, true);
    const streamCardAfter = query(refs.timeline, '.rc-stream-card'); equal(streamCardAfter, streamCardBefore); check(streamCardAfter.textContent.includes('word_100'));
    const streamLeakFold = query(streamCardAfter, '.rc-eos-leak-fold'); check(streamLeakFold); check(streamLeakFold.textContent.includes('[leak] #100'));
  }
});

test('streaming finish, overlap, and reset reconcile cleanly without duplicate bubbles and preserve focused ask-question inputs', t => {
  const refs = mountTimeline(t); const cid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const baseSteps = [{ idx: 0, type: 'USER_INPUT', status: 'DONE', text: 'Run check', toolCalls: [] }, { idx: 1, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'First answer', toolCalls: [] }];
  const state = {
    selectedId: cid, identity: { role: 'steer' }, hostAttached: true, wsStatus: 'connected',
    conversations: [{ id: cid, title: 'Reconcile', status: 'RUNNING', turnActive: true, waitingSteps: [] }],
    snapshots: new Map([[cid, { cascadeId: cid, status: 'RUNNING', turnActive: true, steps: baseSteps, totalSteps: 2, lastStepIdx: 1, waitingSteps: [] }]]),
    streams: new Map([[cid, { stepIdx: 2, text: 'Drafting reply...', thinkingText: '', status: 'RUNNING' }]]), studioOverview: { studioPrefs: { hideThinkingProse: true } },
    snapshotLoading: false, snapshotError: '', approvingHash: ''
  };
  timelineMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onApprove: () => {} }); const historySlot = query(refs.timeline, '[data-timeline-slot="history"]');
  const beforeHistNodes = Array.from(historySlot.children); equal(queryAll(refs.timeline, '.rc-stream-card').length, 1);
  check(query(refs.timeline, '.rc-stream-card').textContent.includes('Drafting reply...'));
  state.streams.set(cid, { stepIdx: 3, text: 'Reset fresh reply', thinkingText: '', status: 'RUNNING' });
  timelineMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onApprove: () => {} }); equal(queryAll(refs.timeline, '.rc-stream-card').length, 1);
  check(query(refs.timeline, '.rc-stream-card').textContent.includes('Reset fresh reply'));
  equal(query(refs.timeline, '.rc-stream-card').textContent.includes('Drafting reply...'), false); deepEqual(Array.from(historySlot.children), beforeHistNodes);
  state.snapshots.set(cid, {
    cascadeId: cid, status: 'RUNNING', turnActive: true, steps: [...baseSteps, { idx: 3, type: 'PLANNER_RESPONSE', status: 'RUNNING', text: 'Reset fresh reply', toolCalls: [] }],
    totalSteps: 4, lastStepIdx: 3, waitingSteps: []
  });
  timelineMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onApprove: () => {} }); equal(query(refs.timeline, '.rc-stream-card'), null);
  const matchingStepCards = Array.from(queryAll(refs.timeline, '.rc-step')).filter((n) => n.textContent.includes('Reset fresh reply')); equal(matchingStepCards.length, 1);
  state.streams.delete(cid); state.conversations[0].status = 'IDLE'; state.conversations[0].turnActive = false;
  state.snapshots.set(cid, {
    cascadeId: cid, status: 'IDLE', turnActive: false, steps: [...baseSteps, { idx: 3, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'Final reconciled answer', toolCalls: [] }],
    totalSteps: 4, lastStepIdx: 3, waitingSteps: []
  });
  timelineMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onApprove: () => {} }); equal(query(refs.timeline, '.rc-stream-card'), null);
  equal(Array.from(queryAll(refs.timeline, '.rc-step')).filter((n) => n.textContent.includes('Final reconciled answer')).length, 1);
  state.snapshots.set(cid, {
    cascadeId: cid, status: 'WAITING', turnActive: true, steps: baseSteps, totalSteps: 2, lastStepIdx: 1,
    waitingSteps: [{ stepIndex: 2, waitingStepHash: 'ask-hash-1', interactionCase: 'askQuestion', questions: [{ question: 'Pick one', isMultiSelect: false, options: [{ id: '1', text: 'A' }] }] }]
  });
  timelineMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onApprove: () => {} }); const askInput = query(refs.timeline, '.rc-ask-writein'); check(askInput);
  askInput.focus(); askInput.value = 'in-progress custom answer'; timelineMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onApprove: () => {} });
  equal(document.activeElement, askInput); equal(askInput.value, 'in-progress custom answer');
});

test('open stream <details> in conversation A are never misattributed to conversation B or C on switch', t => {
  const refs = mountTimeline(t); const cidA = 'cccccccc-cccc-4ccc-8ccc-aaaaaaaaaaaa'; const cidB = 'dddddddd-dddd-4ddd-8ddd-bbbbbbbbbbbb';
  const cidC = 'eeeeeeee-eeee-4eee-8eee-cccccccccccc';
  const leakSuffix = '\nuser\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>\n[leaked]\n</SYSTEM_MESSAGE>';
  const makeConvoState = (cid, title) => ({ id: cid, title, status: 'RUNNING', turnActive: true, waitingSteps: [] });
  const makeSnap = (cid, label) => ({
    cascadeId: cid, status: 'RUNNING', turnActive: true, steps: [{ idx: 0, type: 'USER_INPUT', status: 'DONE', text: `Prompt ${label}`, toolCalls: [] }], totalSteps: 1, lastStepIdx: 0,
    waitingSteps: []
  });
  const state = {
    selectedId: cidA, identity: { role: 'steer' }, hostAttached: true, wsStatus: 'connected',
    conversations: [makeConvoState(cidA, 'Convo A'), makeConvoState(cidB, 'Convo B'), makeConvoState(cidC, 'Convo C')],
    snapshots: new Map([[cidA, makeSnap(cidA, 'A')], [cidB, makeSnap(cidB, 'B')], [cidC, makeSnap(cidC, 'C')]]),
    streams: new Map([
      [cidA, { stepIdx: 1, text: `Stream A${leakSuffix}`, thinkingText: 'Thinking A', status: 'RUNNING' }],
      [cidB, { stepIdx: 1, text: `Stream B${leakSuffix}`, thinkingText: 'Thinking B', status: 'RUNNING' }]
    ]),
    studioOverview: { studioPrefs: { hideThinkingProse: false, quarantineEosLeaks: true } }, snapshotLoading: false, snapshotError: '', approvingHash: ''
  };
  const render = () => timelineMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onApprove: () => {} }); render();
  const streamSlot = query(refs.timeline, '[data-timeline-slot="stream"]'); const thinkA = query(streamSlot, 'details[data-detail-key="stream-thinking"]');
  const leakA = query(streamSlot, 'details[data-detail-key="eosleak:stream"]'); check(thinkA && leakA); equal(thinkA.open, false);
  equal(leakA.open, false); thinkA.open = true; leakA.open = true;
  state.selectedId = cidB; render(); const thinkB = query(streamSlot, 'details[data-detail-key="stream-thinking"]');
  const leakB = query(streamSlot, 'details[data-detail-key="eosleak:stream"]'); check(thinkB && leakB); equal(thinkB.open, false);
  equal(leakB.open, false); state.selectedId = cidA; render();
  equal(query(streamSlot, 'details[data-detail-key="stream-thinking"]').open, true); equal(query(streamSlot, 'details[data-detail-key="eosleak:stream"]').open, true);
  state.selectedId = cidC; render(); equal(query(streamSlot, '.rc-stream-card'), null);
  state.streams.set(cidC, { stepIdx: 1, text: `Stream C${leakSuffix}`, thinkingText: 'Thinking C', status: 'RUNNING' }); render();
  equal(query(streamSlot, 'details[data-detail-key="stream-thinking"]').open, false); equal(query(streamSlot, 'details[data-detail-key="eosleak:stream"]').open, false);
  state.selectedId = cidA; render(); equal(query(streamSlot, 'details[data-detail-key="stream-thinking"]').open, true);
  equal(query(streamSlot, 'details[data-detail-key="eosleak:stream"]').open, true);
});

test('PWA shell regressions: Markdown Zero-XSS & stale IDLE stream suppression', async t => {
  mountPwa(t, '', { url: 'http://127.0.0.1/' });
  const mdNode = timelineMod.renderSafeMarkdown([
    '### 总结', '- **重点**：查看 [app.mjs](file:///Users/demo/app.mjs#L10) 与 [Docs](https://example.com/docs)', '- XSS: [bad](javascript:alert(1)) <script>alert(2)</script> `inline()`',
    '```js', 'const x = 1;', '```'
  ].join('\n'));
  equal(query(mdNode, 'script'), null); check(query(mdNode, '.rc-md-h[data-level="3"]')); equal(query(mdNode, '.rc-md-file')?.textContent, 'app.mjs');
  const extLink = query(mdNode, 'a.rc-md-link'); equal(extLink?.getAttribute('href'), 'https://example.com/docs'); equal(extLink?.getAttribute('rel'), 'noopener noreferrer');
  equal(query(mdNode, 'a[href^="javascript:"]'), null); equal(query(mdNode, 'code.rc-md-code')?.textContent, 'inline()'); equal(query(mdNode, 'pre.rc-pre')?.textContent, 'const x = 1;');
  const cid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'; const doc = document;
  const refs = { detailTitle: doc.createElement('h2'), detailSub: doc.createElement('div'), timeline: doc.createElement('div') };
  const state = {
    selectedId: cid, identity: { role: 'observe' }, hostAttached: true, wsStatus: 'connected', conversations: [{ id: cid, title: 'Completed Chat', status: 'IDLE', waitingSteps: [] }],
    snapshots: new Map([[cid, { cascadeId: cid, status: 'IDLE', steps: [{ idx: 1, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'Done' }], waitingSteps: [] }]]),
    streams: new Map([[cid, { stepIdx: 1, text: 'Stale leftover text', thinkingText: '', status: 'DONE' }]]), studioOverview: null, snapshotLoading: false, snapshotError: '',
    approvingHash: ''
  };
  timelineMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onApprove: () => {} }); equal(query(refs.timeline, '.rc-stream-card'), null);
  state.snapshots.get(cid).status = 'RUNNING'; state.streams.get(cid).status = 'RUNNING';
  timelineMod.renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onApprove: () => {} }); check(query(refs.timeline, '.rc-stream-card'));
  equal(refs.detailSub.textContent.includes('null'), false); const nestedMd = timelineMod.renderSafeMarkdown('回归测试（**隔离工作树 `8d1b3f0` 内查看 [sw.js](file:///tmp/sw.js)**）');
  const strongEl = query(nestedMd, 'strong'); check(strongEl); equal(query(strongEl, 'code.rc-md-code')?.textContent, '8d1b3f0');
  equal(query(strongEl, 'code.rc-md-file')?.textContent, 'sw.js'); equal(strongEl.textContent.includes('`'), false); const opusContainer = doc.createElement('div');
  studioPanelMod.renderOpusGateBanner(opusContainer, { opusGate: { proposal: { id: 'p-1', kind: 'plan', recommendedTier: 'high', summary: 'Plan finalized' } }, canWrite: false });
  equal(opusContainer.textContent.includes('null'), false); const resumeContainer = doc.createElement('div');
  studioPanelMod.renderResumeBanner(resumeContainer, { resumeState: { interrupted: true, active: false, lastIdx: 7, reason: 'interrupted' }, canWrite: true, online: true, needTurboConfirm: false });
  equal(resumeContainer.textContent.includes('null'), false);
});

test('Mobile UI regressions: Overview panel, code copy & step data-role', async t => {
  mountPwa(t, '', { url: 'http://127.0.0.1/' }); const helpersMod = await import('../../remote/pwa/src/ui-helpers.mjs');
  const overviewMod = await import('../../remote/pwa/src/overview-panel.mjs');
  equal(helpersMod.formatResetCountdown(2700), '45m'); equal(helpersMod.formatResetCountdown(12000), '3h 20m');
  equal(helpersMod.formatResetCountdown(0), ''); const fixedNowMs = 1_795_783_509_000; const fixedNowSec = Math.floor(fixedNowMs / 1000);
  equal(helpersMod.formatResetCountdown(fixedNowSec + 1080, fixedNowMs), '18m'); equal(helpersMod.formatResetCountdown(fixedNowSec + 5 * 86400 + 3600, fixedNowMs), '5d 1h');
  equal(helpersMod.formatResetCountdown((fixedNowSec + 7200) * 1000, fixedNowMs), '2h'); equal(helpersMod.formatResetCountdown(fixedNowSec - 10, fixedNowMs), '');
  const ovRoot = document.createElement('aside'); let filteredPid = ''; const origSetAttr = window.Element.prototype.setAttribute;
  let inlineStyleAttrCalls = 0;
  window.Element.prototype.setAttribute = function patchedSetAttr(name, val) { if (String(name).toLowerCase() === 'style') inlineStyleAttrCalls += 1; return origSetAttr.call(this, name, val); };
  try {
    overviewMod.renderOverviewPanel(ovRoot, {
      overview: {
        quota: {
          tierName: 'Ultra', claude: { fiveHourRemainingPct: 92, weeklyRemainingPct: 79, fiveHourResetSec: 3600, weeklyResetSec: 172800 },
          gemini: { fiveHourRemainingPct: 80, weeklyRemainingPct: 90, fiveHourResetSec: 1800, weeklyResetSec: 86400 }
        },
        todayUsage: { date: '2026-11-26', requests: 120, totalTokens: 1_500_000, uncached: 150_000, cacheRead: 850_000, output: 500_000 },
        projects: [{ id: 'proj-maga', name: 'MAGA', shortPath: '~/Developer/MAGA', worktrees: [{ branch: 'main', isMain: true }] }],
        worktreeByCid: { 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1': { branch: 'feat/remote-dual-ui', repoName: 'MAGA', projectId: 'proj-maga' } },
        activeCascade: { cascadeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', opusGate: { proposal: { id: 'p-1' } }, autoCompact: { pending: null } }
      },
      selectedConvo: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', title: 'Dual UI Test', status: 'IDLE', stepCount: 12 },
      snapshot: { cascadeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', status: 'IDLE', source: 'cdp', steps: [{ idx: 1 }] }, selectedProjectId: '',
      onSelectProject: (pid) => { filteredPid = pid; }
    });
  } finally { window.Element.prototype.setAttribute = origSetAttr; }
  equal(inlineStyleAttrCalls, 0); const meterFills = Array.from(queryAll(ovRoot, '.rc-meter-fill')); equal(meterFills.length, 4);
  deepEqual(meterFills.map((n) => n.style.width), ['92%', '79%', '80%', '90%']);
  deepEqual(Array.from(queryAll(ovRoot, '.rc-usage-seg')).map((n) => n.style.width), ['57%', '10%', '33%']); match(ovRoot.textContent, /80% · 30m/);
  match(ovRoot.textContent, /1\.5M tok/); match(ovRoot.textContent, /缓存 85%/); match(ovRoot.textContent, /feat\/remote-dual-ui/);
  equal(ovRoot.textContent.includes('null'), false); const projBtn = Array.from(queryAll(ovRoot, 'button')).find((b) => b.textContent === '筛选'); check(projBtn);
  projBtn.click(); equal(filteredPid, 'proj-maga'); const codeMd = timelineMod.renderSafeMarkdown('```ts\nconst answer = 42;\n```');
  check(query(codeMd, '.rc-code-block')); equal(query(codeMd, '.rc-code-head .rc-code-lang')?.textContent, 'ts'); check(query(codeMd, '.rc-code-head .rc-code-copy'));
  equal(query(codeMd, 'pre.rc-pre')?.textContent, 'const answer = 42;'); const userCard = timelineMod.renderStepCard({ idx: 1, type: 'USER_INPUT', status: 'DONE', text: 'Hi' });
  const botCard = timelineMod.renderStepCard({ idx: 2, type: 'PLANNER_RESPONSE', status: 'DONE', text: 'Hello' });
  const toolCard = timelineMod.renderStepCard({ idx: 3, type: 'GENERIC', status: 'DONE', toolCalls: [] }); equal(userCard.getAttribute('data-role'), 'user');
  equal(botCard.getAttribute('data-role'), 'assistant'); equal(toolCard.getAttribute('data-role'), 'tool');
  const appSrc = fs.readFileSync(path.join(PWA_DIR, 'src', 'app.mjs'), 'utf8') + '\n' + fs.readFileSync(path.join(PWA_DIR, 'src', 'tap-session.mjs'), 'utf8');
  const cssSrc = readAllPwaCss(); match(appSrc, /if\s*\(kind\s*===\s*'host_status'\)[\s\S]*?renderStudioPanels\(\)/);
  match(appSrc, /if\s*\(!wasAttached\s*&&\s*state\.hostAttached\)\s*\{\s*refreshAllData\(\);/); match(appSrc, /onStatus:[\s\S]*?renderStudioPanels\(\)/);
  check(cssSrc.includes('.rc-composer-card') && cssSrc.includes('&[data-writable="false"]'));
  check(cssSrc.includes('.rc-group-subagent'));
  check(cssSrc.includes('.rc-app[data-layout-mode="mobile"][data-mobile-view="detail"] .rc-topbar')); check(cssSrc.includes('.rc-readonly-banner[data-writable="true"]'));
  check(cssSrc.includes('.rc-app[data-layout-mode="mobile"] .rc-footer-left')); const menuEl = document.createElement('div'); let menuActions = [];
  studioPanelMod.renderMobileMoreMenu(menuEl, {
    open: true, hostLine: 'CDP 在线 (cdp)', role: 'steer', presetLabel: 'Review-Driven',
    onOpenOverview: () => menuActions.push('overview'), onRefreshAll: () => menuActions.push('refresh'), onUnpair: () => menuActions.push('unpair')
  });
  equal(menuEl.classList.contains('rc-hidden'), false); match(menuEl.textContent, /CDP 在线 \(cdp\)/); match(menuEl.textContent, /STEER/);
  query(menuEl, '[data-more-section="appearance"]')?.click(); for (const btn of queryAll(menuEl, '.rc-more-item')) btn.click(); query(menuEl, '.rc-more-back-btn')?.click();
  query(menuEl, '[data-more-section="session"]')?.click(); for (const btn of queryAll(menuEl, '.rc-more-item')) btn.click();
  deepEqual(menuActions, ['overview', 'refresh', 'unpair']); studioPanelMod.renderMobileMoreMenu(menuEl, { open: false }); equal(menuEl.classList.contains('rc-hidden'), true);
});

test('Mobile shell at 1440px, composer and conversation actions', async t => {
  mountPwa(t, '<div id="app"></div>', { url: 'http://127.0.0.1/' }); const shellMod = await import('../../remote/pwa/src/workspace-shell.mjs');
  const actionsMod = await import('../../remote/pwa/src/convo-actions.mjs'); const rootEl = document.getElementById('app'); const selectedProjects = [];
  const switchedTabs = [];
  const state = {
    searchQuery: '', draftText: '', draftMedia: [], draftIdempotencyKey: 'k-init', turboWriteConfirmed: false, globalPreset: 3, identity: { role: 'steer' },
    selectedId: '11111111-1111-4111-8111-111111111111', selectedProjectId: '', cancelConfirmArmedCid: '', sendBusy: false, cancelBusy: false, approvingHash: '', actionError: '',
    actionNotice: '', pendingApproveKeys: new Map(), pendingResumeKeys: new Map(), studioOverview: { projects: [{ id: 'proj-a', name: 'RepoA' }, { id: 'proj-b', name: 'RepoB' }] }
  };
  const refs = shellMod.createWorkspaceShellDom({ rootEl, state, handlers: { onSwitchMobileTab: (tab) => switchedTabs.push(tab) } });
  const { applyLayoutAttrsToDom } = await import('../../remote/pwa/src/app-layout.mjs');
  window.innerWidth = 1440;
  state.mobileView = 'list';
  state.mobileTab = 'overview';
  applyLayoutAttrsToDom({ rootEl, state, workspaceRefs: refs, renderMoreMenu() {} });
  equal(rootEl.dataset.layoutMode, 'mobile');
  equal(refs.navOverviewBtn.getAttribute('aria-pressed'), 'true');
  check(rootEl.contains(refs.overviewPane));
  equal(query(rootEl, '.rc-desktop-only, .rc-pane-resizer, .rc-inbox-host'), null);
  check(rootEl.contains(refs.topbar)); check(rootEl.contains(refs.composerCard)); check(rootEl.contains(refs.timeline));
  check(rootEl.contains(refs.mobileNav)); check(rootEl.contains(refs.sidebarProjects)); refs.navOverviewBtn.click();
  deepEqual(switchedTabs, ['overview']); shellMod.renderSidebarProjectsBar(refs, state, { onSelectProject: (pid) => { selectedProjects.push(pid); state.selectedProjectId = pid; } });
  equal(refs.sidebarProjects.classList.contains('rc-hidden'), false); const chips = Array.from(queryAll(refs.sidebarProjects, 'button.rc-chip')); equal(chips.length, 3);
  chips[1].click(); deepEqual(selectedProjects, ['proj-a']); shellMod.renderSidebarProjectsBar(refs, state, { onSelectProject: (pid) => selectedProjects.push(pid) });
  Array.from(queryAll(refs.sidebarProjects, 'button.rc-chip'))[1].click(); deepEqual(selectedProjects, ['proj-a', '']); const sentPayloads = [];
  const canceledPayloads = []; const approveCalls = []; let approveShouldFail = 'transient_error';
  const notices = []; let refreshCount = 0;
  const mockWs = {
    async sendMessage(cid, text, opts) { sentPayloads.push({ cid, text, opts }); return { ok: true }; },
    async cancelConversation(cid, opts) { canceledPayloads.push({ cid, opts }); return { ok: true }; },
    async approveWaitingStep(cid, payload) { approveCalls.push({ cid, payload }); if (approveShouldFail) { const err = new Error(approveShouldFail); err.code = approveShouldFail; throw err; } return { ok: true }; }
  };
  let keySeq = 0;
  const actions = actionsMod.createConvoActionHandlers({
    state, getWsClient: () => mockWs, canSteer: () => true, createIdempotencyKey: () => `k-${++keySeq}`, setActionNotice: (msg) => notices.push(msg), syncComposerControls: () => {},
    renderDetailTimeline: () => {}, fetchAndRenderSnapshot: () => {}, refreshAllData: () => { refreshCount += 1; }
  });
  state.draftText = 'hello world'; state.turboWriteConfirmed = false; await actions.handleSendDraft();
  equal(sentPayloads.length, 0); match(state.actionError, /TURBO/); state.turboWriteConfirmed = true;
  await actions.handleSendDraft(); equal(sentPayloads.length, 1); equal(sentPayloads[0].text, 'hello world');
  equal(sentPayloads[0].opts.turboWriteConfirmed, true); equal(state.draftText, ''); await actions.handleCancelConvo();
  equal(state.cancelConfirmArmedCid, state.selectedId); equal(canceledPayloads.length, 0); actions.resetCancelConfirm();
  equal(state.cancelConfirmArmedCid, ''); await actions.handleCancelConvo(); equal(state.cancelConfirmArmedCid, state.selectedId);
  await actions.handleCancelConvo(); equal(canceledPayloads.length, 1); equal(state.cancelConfirmArmedCid, '');
  const step = { stepIndex: 7, waitingStepHash: 'hash-7' }; await actions.handleApproveStep(step, 'allow_once'); await actions.handleApproveStep(step, 'allow_once');
  equal(approveCalls.length, 2); equal(approveCalls[0].payload.idempotencyKey, approveCalls[1].payload.idempotencyKey); approveShouldFail = 'waiting_step_mismatch';
  const beforeRefresh = refreshCount; await actions.handleApproveStep(step, 'allow_once'); equal(approveCalls.length, 3);
  equal(refreshCount, beforeRefresh + 1); approveShouldFail = null; await actions.handleApproveStep(step, 'allow_once');
  equal(approveCalls.length, 4); assert.notEqual(approveCalls[3].payload.idempotencyKey, approveCalls[2].payload.idempotencyKey); match(notices[notices.length - 1], /Allow Once/);
});

test('MathML inline $...$ and \\(...\\) render fractions, roots, scripts, Greek, arrows, and blackboard bold', t => {
  mountPwa(t);
  const node = timelineMod.renderSafeMarkdown('质量 $E = mc^2$，求根 $\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$，立方根 \\(\\sqrt[3]{x_i} \\to \\mathbb{R}\\)，和式 $\\sum_{i=1}^{n} \\alpha_i$。');
  const maths = queryAll(node, 'span.rc-md-math-inline > math[display="inline"]'); equal(maths.length, 4); check(maths[0].querySelector('msup'));
  check(maths[1].querySelector('mfrac')); check(maths[1].querySelector('msqrt')); check(maths[2].querySelector('mroot'));
  check(maths[2].querySelector('msub')); check(maths[2].textContent.includes('→')); check(maths[2].textContent.includes('ℝ'));
  check(maths[3].querySelector('munderover')); check(maths[3].textContent.includes('α'));
});

test('MathML block $$...$$, \\[...\\], and matrix/cases/aligned environments render display math', t => {
  mountPwa(t);
  const md = [
    '$$\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}$$', '', '$$', 'f(x) = \\begin{cases}', '  x^2, & x \\ge 0 \\\\', '  -x, & x < 0', '\\end{cases}', '$$', '', '\\[',
    'A = \\begin{bmatrix} 1 & 2 \\\\ 3 & 4 \\end{bmatrix}', '\\]', '', '\\begin{aligned}', 'y &= ax + b \\\\', 'z &= cx + d', '\\end{aligned}'
  ].join('\n');
  const node = mdMod.renderSafeMarkdown(md); const blocks = queryAll(node, 'div.rc-md-math-block > math[display="block"]'); equal(blocks.length, 4);
  check(blocks[0].querySelector('msubsup')); check(blocks[1].querySelector('mtable')); equal(blocks[1].querySelectorAll('mtr').length, 2);
  equal(blocks[1].querySelectorAll('mtd').length, 4); check(blocks[2].querySelector('mtable')); check(blocks[2].textContent.includes('[') && blocks[2].textContent.includes(']'));
  check(blocks[3].querySelector('mtable'));
});

test('Currency, escaped \\$, inline code, and fenced code blocks never trigger math rendering', t => {
  mountPwa(t); const md = ['The budget is $100 and $200, or $100-$200, or \\$100 total.', 'Code `$x^2$` and `$$E=mc^2$$` stay literal.', '```tex', '$$\\frac{1}{2}$$', '```'].join('\n');
  const node = mdMod.renderSafeMarkdown(md); equal(queryAll(node, 'math').length, 0); check(node.textContent.includes('$100 and $200'));
  check(node.textContent.includes('$100-$200')); check(node.textContent.includes('$100 total')); equal(query(node, 'code.rc-md-code')?.textContent, '$x^2$');
  equal(query(node, 'pre.rc-pre')?.textContent, '$$\\frac{1}{2}$$');
});

test('Multiplication asterisks inside math do not turn into <em> tags', t => {
  mountPwa(t); const node = mdMod.renderSafeMarkdown('Result: $a * b + c * d$ and *normal italic*.'); equal(queryAll(node, 'math').length, 1);
  const ems = queryAll(node, 'em'); equal(ems.length, 1); equal(ems[0].textContent, 'normal italic');
});

test('Formulas inside bold, headings, lists, quotes, and tables (including $|x|$) render cleanly', t => {
  mountPwa(t);
  const md = ['## 标题 $\\alpha + \\beta$', '> 引用 $x^2 + y^2 = r^2$', '- 列表项 **$E = mc^2$**', '', '| 变量 | 表达式 |', '| --- | --- |', '| 绝对值 | $|x|$ 与 $P(A|B)$ |', '| 价格 | $100 |'].join('\n');
  const node = mdMod.renderSafeMarkdown(md); check(query(node, '.rc-md-h math')); check(query(node, '.rc-md-quote math'));
  check(query(node, '.rc-md-li strong math')); const rows = queryAll(node, '.rc-md-table tbody tr'); equal(rows.length, 2);
  equal(rows[0].querySelectorAll('td').length, 2); equal(rows[0].querySelectorAll('td math').length, 2); equal(rows[1].querySelectorAll('td math').length, 0);
});

test('Unclosed streaming block math delimiters do not throw or drop text', t => {
  mountPwa(t); const node = mdMod.renderSafeMarkdown('正在推导：\n$$\n\\frac{a}{b}\n尚未结束'); check(node.textContent.includes('正在推导'));
  check(node.textContent.includes('尚未结束')); equal(queryAll(node, 'math').length, 0);
});

test('XSS and unsafe attribute guards in LaTeX renderer', t => {
  mountPwa(t); const node = mdMod.renderSafeMarkdown('$\\text{<script>alert(1)</script>} + \\color{red;url(x)}{a}$'); equal(query(node, 'script'), null);
  const mrow = query(node, 'mrow[mathcolor]'); equal(mrow, null); check(node.textContent.includes('<script>alert(1)</script>'));
  const safeColored = mathMod.renderLatexToMathDom('\\textcolor{#ff5500}{x}', { display: false }); equal(query(safeColored, 'mrow')?.getAttribute('mathcolor'), '#ff5500');
});

test('Markdown balanced-paren links, multi-backtick code spans, h5/h6 headings, nested \\text{$...$} math & .rc-math-small CSS', t => {
  mountPwa(t); const linkNode = mdMod.renderSafeMarkdown('See [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)) and ([Nested](https://example.test/a_(b_(c)))).');
  const links = queryAll(linkNode, 'a.rc-md-link'); equal(links.length, 2); equal(links[0].getAttribute('href'), 'https://en.wikipedia.org/wiki/Foo_(bar)');
  equal(links[0].textContent, 'Wiki'); equal(links[1].getAttribute('href'), 'https://example.test/a_(b_(c))'); equal(links[1].textContent, 'Nested');
  check(linkNode.textContent.includes('(Nested).'));
  const codeNode = mdMod.renderSafeMarkdown('Use ``code with ` tick`` and `` `padded` `` plus ```a `` b```.\n\n| Col | Code |\n| --- | --- |\n| x | `` a | `b` `` |');
  const codes = Array.from(queryAll(codeNode, 'code.rc-md-code')).map((c) => c.textContent); deepEqual(codes, ['code with ` tick', '`padded`', 'a `` b', 'a | `b`']);
  equal(queryAll(codeNode, '.rc-md-table tbody td').length, 2); const hdrNode = mdMod.renderSafeMarkdown('##### Fifth Level\n###### Sixth Level');
  const hdrs = queryAll(hdrNode, '.rc-md-h'); equal(hdrs.length, 2); equal(hdrs[0].getAttribute('data-level'), '5');
  equal(hdrs[0].textContent, 'Fifth Level'); equal(hdrs[1].getAttribute('data-level'), '6'); equal(hdrs[1].textContent, 'Sixth Level');
  const nestedDisplay = mathMod.renderLatexToMathDom('\\text{for all $x \\in \\mathbb{R}$ and cost \\$5 with $n^2 > 0$}', { display: true }); check(query(nestedDisplay, 'msup'));
  check(nestedDisplay.textContent.includes('for all ')); check(nestedDisplay.textContent.includes('∈')); check(nestedDisplay.textContent.includes('ℝ'));
  check(nestedDisplay.textContent.includes('$5')); const nestedInline = mdMod.renderSafeMarkdown('Piecewise $f(x) = 1 \\text{ if $x^2 > 0$}$ done.');
  const inlineMath = query(nestedInline, 'span.rc-md-math-inline > math'); check(inlineMath); check(query(inlineMath, 'msup'));
  const xssNested = mathMod.renderLatexToMathDom('\\text{safe $<script>alert(1)</script>$}', { display: false }); equal(query(xssNested, 'script'), null);
  const smallMat = mathMod.renderLatexToMathDom('\\begin{smallmatrix} 1 & 2 \\\\ 3 & 4 \\end{smallmatrix}', { display: false }); const tbl = query(smallMat, 'mtable.rc-math-small');
  check(tbl); equal(tbl.getAttribute('style'), null); const timelineCss = fs.readFileSync(path.join(PWA_DIR, 'src', 'styles', 'timeline.css'), 'utf8');
  match(timelineCss, /\.rc-math-small\s*\{[^}]*font-size\s*:/); const protoMath = mathMod.renderLatexToMathDom('\\constructorl x + \\toStringr y', { display: false });
  equal(query(protoMath, 'mo[minsize]'), null); check(protoMath.textContent.includes('constructorl')); check(protoMath.textContent.includes('toStringr'));
  const t0 = performance.now(); const openRun = '['.repeat(16384); const bigOpenNode = mdMod.renderSafeMarkdown(openRun);
  const bigClosedNode = mdMod.renderSafeMarkdown(`${openRun}]`); const elapsedMs = performance.now() - t0; equal(bigOpenNode.textContent.length, 16384);
  equal(bigClosedNode.textContent.length, 16385); check(elapsedMs < 100, `16KB unclosed brackets must parse in <100ms (took ${elapsedMs.toFixed(1)}ms)`);
});

test('Desktop user/custom.css excludes KaTeX and MathML subtrees and contains zero :has()', () => {
  const css = fs.readFileSync(path.join(REPO, 'user', 'custom.css'), 'utf8'); equal(css.includes(':has('), false);
  const proseMatch = css.match(/:is\(\[data-testid="planner-response-text"\],\s*\[data-markdown-root\],\s*\.select-text,\s*\.prose,\s*\.markdown,\s*article\)\s*:is\([^)]+\)[^\n{]*\{/);
  check(proseMatch);
  for (const excl of [':not(.katex)', ':not(.katex *)', ':not(.katex-display)', ':not(math)', ':not(math *)']) { check(proseMatch[0].includes(excl), `AI prose rule missing ${excl}`); }
  const userMatch = css.match(/:is\(\[data-testid="user-input-step"\],\s*\[data-testid="user-message-content"\],\s*\.agy-user-bubble\)\s*:is\([^)]+\)[^\n{]*\{/); check(userMatch);
  for (const excl of [':not(.katex)', ':not(.katex *)', ':not(.katex-display)', ':not(math)', ':not(math *)']) { check(userMatch[0].includes(excl), `user bubble rule missing ${excl}`); }
});

test('pair-view: normalizePairingCodeInput, classifyPairingCodeInput & formatPairingError edge cases', () => {
  equal(normalizePairingCodeInput(''), ''); equal(normalizePairingCodeInput(null), ''); equal(normalizePairingCodeInput('  ab cd 12 34  '), 'ABCD1234');
  equal(normalizePairingCodeInput('https://agy.example.test/?code=abcd1234ef567890'), 'ABCD1234EF567890');
  equal(normalizePairingCodeInput('https://agy.example.test/#pair=0123456789abcdef'), '0123456789ABCDEF');
  equal(normalizePairingCodeInput('http://127.0.0.1:18791/#pair=aabbccddeeff0011'), 'AABBCCDDEEFF0011');
  equal(normalizePairingCodeInput('https://agy.example.test/?pair=1122334455667788'), '1122334455667788'); equal(normalizePairingCodeInput('#pair=9988776655443322'), '9988776655443322');
  equal(normalizePairingCodeInput('#foo=1&code=ab%20cd1234'), 'ABCD1234'); equal(normalizePairingCodeInput('#code=%ZZmalformed'), '%ZZMALFORMED');
  equal(normalizePairingCodeInput('?code=deadbeef00112233'), 'DEADBEEF00112233'); deepEqual(classifyPairingCodeInput('   '), { normalized: '', kind: 'empty', error: '' });
  const proxyInUrl = classifyPairingCodeInput(`https://agy.example.test/#pair=${'f'.repeat(64)}`); equal(proxyInUrl.kind, 'proxy_token'); match(proxyInUrl.error, /64 位反代代理密钥/);
  deepEqual(classifyPairingCodeInput('abcd1234ef567890'), { normalized: 'ABCD1234EF567890', kind: 'ok', error: '' }); match(formatPairingError({ code: 'no_active_pairing' }), /没有有效配对码/);
  match(formatPairingError({ code: 'pairing_expired' }), /已过期/); match(formatPairingError({ code: 'invalid_pairing_code' }), /不正确/);
  match(formatPairingError({ code: 'rate_limited', retryAfterSec: 12.2 }), /13 秒/); match(formatPairingError({ code: 'rate_limited', retryAfterSec: 0 }), /稍后再试/);
  match(formatPairingError({ code: 'turbo_acknowledgement_required' }), /TURBO/); equal(formatPairingError({ message: 'custom_err' }), 'custom_err');
  equal(formatPairingError(null), '配对失败');
});

test('pair-view: createPairViewController covers health races, TURBO gate, XSS safety, errors & enrollment', async t => {
  const doc = browser(t); const idb = createMemoryIndexedDb(); Object.defineProperty(globalThis, 'indexedDB', { value: idb, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'crypto', {
    value: { subtle: { generateKey: async () => ({ privateKey: { kind: 'priv' }, publicKey: { kind: 'pub' } }), exportKey: async () => ({ kty: 'EC', crv: 'P-256', x: 'xval', y: 'yval' }) } },
    configurable: true, writable: true
  });
  const rootEl = doc.getElementById('root');
  const state = {
    identity: null, health: null, globalPreset: null, hostAttached: false, capabilities: null, pairingCode: '', deviceName: '', turboAcknowledged: false, pairingBusy: false,
    pairingError: '', showFullFingerprint: false
  };
  let pairedCalls = 0; let ctrl; const render = () => ctrl.renderPairingScreen();
  ctrl = createPairViewController({ state, rootEl, render, onPaired: () => { pairedCalls += 1; } }); const slowHealth = Promise.withResolvers();
  const fastHealth = Promise.withResolvers(); let healthCallIdx = 0;
  globalThis.fetch = async (url) => {
    equal(url, '/api/health'); healthCallIdx += 1; const body = await (healthCallIdx === 1 ? slowHealth.promise : fastHealth.promise);
    return { ok: true, status: 200, json: async () => body };
  };
  const p1 = ctrl.loadHealthForPairing(); const p2 = ctrl.loadHealthForPairing();
  fastHealth.resolve({ globalPreset: 1, hostAttached: true, transport: 'cloudflare-access', gatewayFingerprint: 'abcdef1234567890abcdef1234567890<img src=x>', capabilities: { steer: true } });
  await p2; slowHealth.resolve({ globalPreset: 3, hostAttached: false, transport: 'stale', gatewayFingerprint: 'stale-fp' }); await p1;
  equal(state.globalPreset, 1); equal(state.hostAttached, true); equal(query(rootEl, 'img'), null);
  equal(query(rootEl, '.rc-turbo-alert'), null); const fpBtn = [...queryAll(rootEl, 'button')].find((b) => b.className.includes('rc-mono')); check(fpBtn);
  check(fpBtn.textContent.includes('…')); fpBtn.click(); equal(state.showFullFingerprint, true);
  const fpBtnFull = [...queryAll(rootEl, 'button')].find((b) => b.className.includes('rc-mono')); check(fpBtnFull.textContent.includes('<img src=x>'));
  const codeInput = doc.getElementById('rc-pair-code'); const submitBtn = doc.getElementById('rc-pair-submit'); const warnEl = doc.getElementById('rc-pair-code-warn');
  equal(submitBtn.disabled, true); codeInput.value = 'a'.repeat(64); codeInput.dispatchEvent(new window.Event('input'));
  equal(submitBtn.disabled, true); equal(warnEl.classList.contains('rc-hidden'), false); match(warnEl.textContent, /64 位反代代理密钥/);
  query(rootEl, 'form').dispatchEvent(new window.Event('submit', { cancelable: true })); await flushMicrotasks(); match(state.pairingError, /64 位反代代理密钥/);
  const codeInput2 = doc.getElementById('rc-pair-code'); codeInput2.value = 'https://agy.example.test/#pair=0123456789abcdef'; codeInput2.dispatchEvent(new window.Event('input'));
  equal(state.pairingCode, '0123456789ABCDEF'); equal(codeInput2.value, '0123456789ABCDEF'); equal(doc.getElementById('rc-pair-submit').disabled, false);
  equal(doc.getElementById('rc-pair-code-warn').classList.contains('rc-hidden'), true); state.pairingCode = '';
  query(rootEl, 'form').dispatchEvent(new window.Event('submit', { cancelable: true })); await flushMicrotasks(); match(state.pairingError, /16 位一次性配对码/);
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({ error: 'gateway_down' }) });
  const refreshBtn = [...queryAll(rootEl, 'button')].find((b) => b.textContent === '刷新状态'); refreshBtn.click(); await flushMicrotasks();
  equal(state.pairingError, 'gateway_down'); state.pairingCode = '0123456789ABCDEF'; state.turboAcknowledged = false;
  globalThis.fetch = async (url) => { if (url === '/api/health') return { ok: true, status: 200, json: async () => ({ globalPreset: null }) }; throw new Error('should_not_pair_without_ack'); };
  query(rootEl, 'form').dispatchEvent(new window.Event('submit', { cancelable: true })); await flushMicrotasks(); match(state.pairingError, /未能确认本机安全预设/);
  check(query(rootEl, '.rc-turbo-alert'));
  globalThis.fetch = async (url) => {
    if (url === '/api/health') { return { ok: true, status: 200, json: async () => ({ globalPreset: 3, gatewayFingerprint: 'fp-turbo' }) }; }
    throw new Error('should_not_pair_without_turbo_ack');
  };
  query(rootEl, 'form').dispatchEvent(new window.Event('submit', { cancelable: true })); await flushMicrotasks(); match(state.pairingError, /TURBO 权限模式/);
  equal(doc.getElementById('rc-pair-submit').disabled, true); const turboCb = doc.getElementById('rc-turbo-ack'); turboCb.checked = true;
  turboCb.dispatchEvent(new window.Event('change')); equal(state.turboAcknowledged, true); equal(doc.getElementById('rc-pair-submit').disabled, false);
  const devInput = doc.getElementById('rc-device-name'); devInput.value = '  Pixel 9 Pro  '; devInput.dispatchEvent(new window.Event('input'));
  globalThis.fetch = async (url) => {
    if (url === '/api/health') return { ok: true, status: 200, json: async () => ({ globalPreset: 3 }) };
    return { ok: false, status: 429, json: async () => ({ ok: false, error: 'rate_limited', retryAfterSec: 25 }) };
  };
  query(rootEl, 'form').dispatchEvent(new window.Event('submit', { cancelable: true })); await flushMicrotasks(10); equal(state.pairingBusy, false);
  match(state.pairingError, /25 秒/); let postedBody = null;
  globalThis.fetch = async (url, init) => {
    if (url === '/api/health') { return { ok: true, status: 200, json: async () => ({ globalPreset: 3, gatewayFingerprint: 'fp-fallback' }) }; } postedBody = JSON.parse(init.body);
    return { ok: true, status: 200, json: async () => ({ ok: true, deviceId: 'dev-99', role: 'steer', gatewayFingerprint: 'fp-server' }) };
  };
  query(rootEl, 'form').dispatchEvent(new window.Event('submit', { cancelable: true })); query(rootEl, 'form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await flushMicrotasks(12); equal(pairedCalls, 1); equal(state.pairingBusy, false);
  equal(state.pairingCode, ''); equal(state.identity.deviceId, 'dev-99'); equal(state.identity.deviceName, 'Pixel 9 Pro');
  equal(state.identity.role, 'steer'); equal(state.identity.gatewayFingerprint, 'fp-server'); equal(postedBody.code, '0123456789ABCDEF');
  equal(postedBody.turboAcknowledged, true); equal(idb.stores.get('identities').get('current').deviceId, 'dev-99');
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ globalPreset: 0 }) }); await ctrl.loadHealthForPairing(); equal(state.globalPreset, 3);
});

test('viewer-drawer: renderUnifiedDiffDom handles empty, multi-file headers, no-newline markers & XSS safely', t => {
  browser(t); const emptyDom = renderUnifiedDiffDom('   '); match(emptyDom.textContent, /无文本差异/);
  const sampleDiff = [
    'diff --git a/a.js b/a.js', 'index 111..222 100644', '--- a/a.js', '+++ b/a.js', '@@ -10,2 +10,3 @@', ' const keep = "<img src=x onerror=alert(1)>";', '-const oldVal = 1;',
    '\\ No newline at end of file', '+const newVal = 2;', 'diff --git a/b.js b/b.js', 'new file mode 100644', '@@ -0,0 +1,1 @@', '+export const b = 1;'
  ].join('\n');
  const diffEl = renderUnifiedDiffDom(sampleDiff, { wrap: true }); equal(diffEl.getAttribute('data-wrap'), 'true'); equal(query(diffEl, 'img'), null);
  const rows = [...queryAll(diffEl, '.rc-diff-line')]; const noNewlineRow = rows.find((r) => r.textContent.includes('No newline at end of file'));
  check(noNewlineRow.classList.contains('is-meta')); equal(query(noNewlineRow, '.rc-diff-ln').textContent, '');
  const addRow = rows.find((r) => r.textContent.includes('const newVal = 2;')); equal(query(addRow, '.rc-diff-ln').textContent, '11');
  const newFileModeRow = rows.find((r) => r.textContent.includes('new file mode 100644')); check(newFileModeRow.classList.contains('is-meta'));
  equal(query(newFileModeRow, '.rc-diff-ln').textContent, '');
});

test('ui-helpers: el() class shorthand, btn() overloads, readFileAsDataUrl() & renderScaledCanvas()', async t => {
  browser(t); const savedFR = Object.getOwnPropertyDescriptor(globalThis, 'FileReader');
  try {
    const box = el('div.rc-card.is-open', { className: 'extra-cls', 'data-k': 'v', onclick: 'alert(1)' }, el('span.rc-lbl', 'hi')); equal(box.tagName, 'DIV');
    equal(box.className, 'rc-card is-open extra-cls'); equal(box.getAttribute('data-k'), 'v'); equal(box.getAttribute('onclick'), null);
    equal(box.firstChild.tagName, 'SPAN'); equal(box.firstChild.className, 'rc-lbl'); equal(box.firstChild.textContent, 'hi');
    const plainTextEl = el('p.rc-note', 'hello ', el('strong', 'world')); equal(plainTextEl.className, 'rc-note'); equal(plainTextEl.textContent, 'hello world');
    let clicks = 0; const actionBtn = btn('rc-btn is-sm', [el('span', 'Go'), ' Now'], () => { clicks += 1; }, { 'aria-label': 'go' });
    equal(actionBtn.tagName, 'BUTTON'); equal(actionBtn.getAttribute('type'), 'button'); equal(actionBtn.className, 'rc-btn is-sm');
    equal(actionBtn.getAttribute('aria-label'), 'go'); equal(actionBtn.textContent, 'Go Now'); actionBtn.click();
    equal(clicks, 1); const disabledBtn = btn('rc-btn', 'Wait', { disabled: true, 'data-tone': 'warn' }); equal(disabledBtn.disabled, true);
    equal(disabledBtn.getAttribute('data-tone'), 'warn'); Object.defineProperty(globalThis, 'FileReader', { value: undefined, configurable: true, writable: true });
    await assert.rejects(() => readFileAsDataUrl({ name: 'a.png' }, { unavailableErr: 'no_reader' }), /no_reader/);
    class FakeFileReader { readAsDataURL(f) { if (f.fail) this.onerror?.(); else { this.result = 'data:image/png;base64,AAAA'; this.onload?.(); } } }
    Object.defineProperty(globalThis, 'FileReader', { value: FakeFileReader, configurable: true, writable: true });
    equal(await readFileAsDataUrl({ name: 'ok.png' }), 'data:image/png;base64,AAAA');
    await assert.rejects(() => readFileAsDataUrl({ fail: true }, { readErr: 'boom_read' }), /boom_read/); const drawn = []; const origCreate = document.createElement.bind(document);
    let returnNullCtx = false;
    document.createElement = (tag) => {
      const node = origCreate(tag);
      if (String(tag).toLowerCase() === 'canvas') { node.getContext = () => returnNullCtx ? null : { drawImage: (src, x, y, w, h) => drawn.push({ src, x, y, w, h }) }; } return node;
    };
    const fakeImg = { tag: 'img' }; const c1 = renderScaledCanvas(fakeImg, 2000, 1000, 1000, 0.5); equal(c1.width, 500);
    equal(c1.height, 250); deepEqual(drawn.at(-1), { src: fakeImg, x: 0, y: 0, w: 500, h: 250 }); const c2 = renderScaledCanvas(fakeImg, 400, 300, 1080);
    equal(c2.width, 400); equal(c2.height, 300); returnNullCtx = true;
    equal(renderScaledCanvas(fakeImg, 100, 100, 100), null);
  } finally { if (savedFR) Object.defineProperty(globalThis, 'FileReader', savedFR); else delete globalThis.FileReader; }
});
