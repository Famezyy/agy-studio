import test from 'node:test';
import assert, { equal, deepEqual, match, ok as check } from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createInitialCodexState } from '../../remote/pwa/src/codex-controller.mjs';
import { applyCodexItemEvent, applyCodexSnapshot, applyCodexStreamDelta, computeCodexInboxBadgeCount, getCodexVisibleSteps, mergeCodexInboxDelta, loadCodexShowThinking } from '../../remote/pwa/src/codex-store.mjs';
import { renderCodexRequestCard } from '../../remote/pwa/src/codex-inbox-card.mjs';
import { renderDetailTimeline } from '../../remote/pwa/src/timeline-view.mjs';
import { createViewerController } from '../../remote/pwa/src/viewer-drawer.mjs';
import { withDom, REPO_ROOT, makeHarness } from '../helpers/codex-pwa-fixtures.mjs';
import { createInitialAppState, resetAppStateForUnpair } from '../../remote/pwa/src/app-state.mjs';
import { agyInboxFilter } from '../../remote/pwa/src/inbox-filters.mjs';
import { renderConvoActionSheet } from '../../remote/pwa/src/studio-panel.mjs';
import { clearCodexTicketCache, decorateCodexStepCard, extractCodexStepImages } from '../../remote/pwa/src/codex-timeline.mjs';
import { commandPreview } from '../../remote/pwa/src/codex-command.mjs';
import { OWN_FOOTER_PILL_IDS, OWN_HOST_IDS } from '../../desktop/core/dom.mjs';
import { createCodexLiveCapsuleRuntime, formatCodexJobViewModel, selectRelevantCodexJob } from '../../desktop/modules/codex-live-capsule.mjs';
import { mountPwa, query, queryAll } from '../helpers/dom.mjs';
import { setTimeout as delay } from 'node:timers/promises';

function makeJob(overrides = {}) {
  return {
    instanceId: 'mcp-1', jobId: 'job-1', kind: 'exec', mode: 'workspace-write', status: 'running', engine: 'warm', cwd: '/work/wt-a', branch: 'feat/a', model: 'gpt-6.3-astra',
    effort: 'high', threadId: 'thr-1', turnId: 'turn-1', ephemeral: false, startedAt: 100_000, updatedAt: 112_000, finishedAt: 0, scopeClean: true, canInterrupt: true, ...overrides
  };
}

test('item/plan/requestImplementation renders plan confirmation UI, handles dynamic labels, snapshot hydration, feedback & implement exitPlanMode even with focused submit button', async t => {
  const dom = mountPwa(t);
  const makePlanReq = (id = 'plan-req-1', threadId = 'thr-1') => ({
    id, requestId: id, threadId, itemId: 'plan-item-1', method: 'item/plan/requestImplementation', kind: 'question', state: 'pending', title: '你好啊', threadTitle: '你好啊',
    questions: [{
      id: 'plan_confirm', header: '实施此计划？', question: '实施此计划？', options: [{ label: '是，实施此计划', description: '退出计划模式并开始按当前计划实施' }], isOther: true,
      otherPlaceholder: '否，告诉 Codex 应该如何调整计划…'
    }]
  });
  const cardSubmits = [];
  const card = renderCodexRequestCard(makePlanReq('plan-card-unit'), { canWrite: true, compact: true, onSubmitAnswer: (it, ans) => cardSubmits.push({ id: it.id, ans }) });
  const badge = query(card, '.rc-inbox-kind-pill'); equal(badge?.textContent, '确认计划'); equal(badge?.getAttribute('data-tone'), 'info');
  const optBtn = query(card, '.rc-codex-opt-btn'); check(optBtn?.textContent.includes('是，实施此计划')); const input = query(card, 'input.rc-rename-input');
  equal(input?.getAttribute('placeholder'), '否，告诉 Codex 应该如何调整计划…'); const cardSubmitBtn = Array.from(queryAll(card, '.rc-inbox-card-actions button')).at(-1);
  equal(cardSubmitBtn?.textContent, '确认提交'); equal(cardSubmitBtn?.disabled, true); optBtn.click();
  equal(cardSubmitBtn.textContent, '开始实施'); equal(cardSubmitBtn.disabled, false); input.value = '第 2 步请先补充边界校验';
  input.dispatchEvent(new window.Event('input', { bubbles: true })); equal(optBtn.getAttribute('aria-pressed'), 'false'); equal(cardSubmitBtn.textContent, '发送修改意见');
  equal(cardSubmitBtn.disabled, false); input.value = ''; input.dispatchEvent(new window.Event('input', { bubbles: true }));
  equal(cardSubmitBtn.textContent, '确认提交'); equal(cardSubmitBtn.disabled, true); optBtn.click();
  equal(cardSubmitBtn.textContent, '开始实施'); cardSubmitBtn.click(); deepEqual(cardSubmits, [{ id: 'plan-card-unit', ans: { plan_confirm: { answers: ['是，实施此计划'] } } }]);
  const h = makeHarness(dom, { layoutMode: 'desktop' }); const { refs, state, calls } = h; h.codexCtrl.switchEngine('codex');
  await delay(20); const tid = 'thr-1'; state.codex.planModeByThread[tid] = true;
  h.wsClient.codexFetchSnapshot = async (reqTid) => ({
    ok: true, source: 'cdp', activeTurnId: '', thread: { id: reqTid, title: '你好啊', isRunning: false },
    steps: [{ itemId: 'u-plan-1', type: 'userMessage', content: [{ type: 'text', text: '你好啊' }] }, { itemId: 'plan-item-1', type: 'plan', text: '# 实施计划\n1. 更新确认卡片\n2. 补充测试' }],
    queue: [], inboxItems: [makePlanReq('plan-req-fb', reqTid)]
  });
  await h.codexCtrl.selectThread(tid); const attachBtn = query(refs.composerFooter, '.rc-attach-btn'); equal(attachBtn?.getAttribute('data-plan'), 'true');
  check(query(refs.timeline, '.is-codex-plan')); const inlineHost = query(refs.timeline, '.rc-codex-inline-host'); check(inlineHost && !inlineHost.classList.contains('rc-hidden'));
  check(inlineHost.textContent.includes('实施此计划？')); check(inlineHost.textContent.includes('确认计划')); equal(refs.inboxToggleBadge.textContent, '1');
  equal(refs.inboxToggleBadge.classList.contains('rc-hidden'), false);
  h.wsClient.codexRespondInbox = async (payload) => { calls.codexRespondInbox.push(payload); return { ok: true, action: 'feedback', exitPlanMode: false }; };
  const fbInput = query(inlineHost, 'input.rc-rename-input'); fbInput.value = '补充单测后再执行'; fbInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  const fbBtn = Array.from(queryAll(inlineHost, '.rc-inbox-card-actions button')).find((b) => b.textContent === '发送修改意见'); check(fbBtn); fbBtn.click();
  await delay(20); deepEqual(calls.codexRespondInbox.at(-1)?.answers, { plan_confirm: { answers: ['补充单测后再执行'] } }); equal(state.codex.planModeByThread[tid], true);
  equal(query(refs.composerFooter, '.rc-attach-btn')?.getAttribute('data-plan'), 'true'); equal(state.actionNotice, '已发送调整意见，继续完善计划');
  equal(refs.actionBanner.textContent, '已发送调整意见，继续完善计划'); equal(query(refs.timeline, '.rc-codex-inline-host')?.classList.contains('rc-hidden'), true);
  h.codexCtrl.handleDelta({ kind: 'codex_inbox', data: { upsert: [makePlanReq('plan-req-impl', tid)] } }); const inlineHost2 = query(refs.timeline, '.rc-codex-inline-host');
  check(inlineHost2 && !inlineHost2.classList.contains('rc-hidden'));
  h.wsClient.codexRespondInbox = async (payload) => { calls.codexRespondInbox.push(payload); return { ok: true, action: 'implement', exitPlanMode: true }; };
  query(inlineHost2, '.rc-codex-opt-btn').click(); const implBtn = Array.from(queryAll(inlineHost2, '.rc-inbox-card-actions button')).find((b) => b.textContent === '开始实施');
  check(implBtn); implBtn.focus(); equal(document.activeElement, implBtn);
  implBtn.click(); await delay(20); deepEqual(calls.codexRespondInbox.at(-1)?.answers, { plan_confirm: { answers: ['是，实施此计划'] } });
  equal(state.codex.planModeByThread[tid], false); equal(JSON.parse(window.localStorage.getItem('rc:codexPlanModes') || '{}')[tid], undefined);
  equal(query(refs.composerFooter, '.rc-attach-btn')?.getAttribute('data-plan'), 'false'); const inlineHostAfter = query(refs.timeline, '.rc-codex-inline-host');
  equal(inlineHostAfter?.classList.contains('rc-hidden'), true); equal(inlineHostAfter?.querySelector('.rc-inbox-card'), null);
  equal(refs.inboxToggleBadge.classList.contains('rc-hidden'), true); equal(state.actionNotice, '已确认并开始实施计划'); equal(refs.actionBanner.textContent, '已确认并开始实施计划');
});

test('Codex userInputResponse renders collapsible .rc-codex-qa-card without assistant copy button and keeps AGY isolated', async t => {
  const h = makeHarness(mountPwa(t)); const { refs, state } = h; const tid = 'thr-qa-1';
  state.activeEngine = 'codex'; state.wsStatus = 'connected'; state.codex.hostAttached = true;
  state.codex.threads = [{ id: tid, title: 'QA 历史会话', status: 'IDLE', stepCount: 3, lastModifiedTime: 1700000005000 }];
  h.wsClient.codexFetchSnapshot = async () => ({
    ok: true, source: 'cdp', thread: { id: tid, title: 'QA 历史会话', status: 'IDLE' },
    steps: [
      { itemId: 'u-1', turnId: 't-1', type: 'userMessage', content: [{ type: 'text', text: '请先确认配置' }] },
      {
        itemId: 'qa-1', turnId: 't-1', callId: 'call-qa-1', type: 'userInputResponse', createdAtMs: 1700000002000,
        questions: [
          { id: 'q1', header: '框架', question: '选择哪个测试框架？', answers: ['Vitest', 'Node test'] }, { id: 'q2', header: '发布策略', question: '是否立即发布？', answers: [] },
          { id: '', header: '', question: '', answers: [] }
        ]
      },
      { itemId: 'a-1', turnId: 't-1', type: 'agentMessage', text: '好的，已按你的选择执行。' }
    ],
    queue: []
  });
  await h.codexCtrl.selectThread(tid); const qaStep = query(refs.timeline, '.rc-step.is-codex-qa'); check(qaStep);
  equal(qaStep.getAttribute('data-role'), 'assistant'); equal(query(qaStep, '.rc-step-copy'), null); const detailsEl = query(qaStep, 'details.rc-codex-qa-card');
  check(detailsEl); equal(detailsEl.open, true); const headEl = query(detailsEl, 'summary.rc-codex-qa-head');
  check(headEl); equal(query(headEl, '.rc-codex-qa-ico')?.textContent, '?'); check(headEl.textContent.includes('已询问 2 个问题'));
  equal(query(headEl, '.rc-codex-qa-chev')?.textContent, '▾'); const items = Array.from(queryAll(detailsEl, '.rc-codex-qa-item')); equal(items.length, 2);
  equal(items[0].querySelector('.rc-codex-qa-q')?.textContent, '选择哪个测试框架？'); equal(items[0].querySelector('.rc-codex-qa-a')?.textContent, 'Vitest、Node test');
  equal(items[1].querySelector('.rc-codex-qa-q')?.textContent, '是否立即发布？'); equal(items[1].querySelector('.rc-codex-qa-a')?.textContent, '已跳过');
  applyCodexItemEvent(state.codex, {
    threadId: tid, turnId: 't-2', phase: 'completed',
    item: { itemId: 'qa-2', idx: 3, type: 'userInputResponse', codexKind: 'userInputResponse', questions: [{ id: 'q3', header: '补充', question: '需要生成文档吗？', answers: ['需要'] }] }
  });
  h.codexCtrl.renderTimeline(); const allQaCards = queryAll(refs.timeline, 'details.rc-codex-qa-card'); equal(allQaCards.length, 2);
  check(allQaCards[1].textContent.includes('已询问 1 个问题')); check(allQaCards[1].textContent.includes('需要生成文档吗？')); check(allQaCards[1].textContent.includes('需要'));
  h.codexCtrl.switchEngine('agy');
  renderDetailTimeline({
    state: {
      ...state, activeEngine: 'agy', snapshots: new Map([['agy-1', { cascadeId: 'agy-1', steps: [{ idx: 0, type: 'USER_INPUT', status: 'DONE', text: 'AGY 消息' }] }]]),
      streams: new Map()
    },
    refs, onSelectConversation: () => {}
  });
  equal(query(refs.timeline, '.rc-codex-qa-card'), null);
});

test('User message copy button copies text instantaneously without fetching images (supports Codex, AGY & execCommand fallback)', async t => {
  const dom = mountPwa(t); const imgDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator'); const prevFetch = globalThis.fetch; const writeTextCalls = [];
  const fetchCalls = []; const ticketReqs = [];
  const setMockClipboard = ({ withWriteText = true } = {}) => {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Mozilla/5.0 Chrome/130.0.0.0', ...(withWriteText ? { clipboard: { writeText: async (txt) => { writeTextCalls.push(txt); } } } : {}) } });
  };
  try {
    setMockClipboard({ withWriteText: true }); globalThis.fetch = async (url) => { fetchCalls.push(String(url)); throw new Error('unexpected_fetch'); };
    const h = makeHarness(dom); const { state } = h; const tid = 'thr-copy-1';
    state.activeEngine = 'codex'; state.wsStatus = 'connected'; state.codex.hostAttached = true;
    state.codex.threads = [{ id: tid, title: '复制文本测试', status: 'IDLE', stepCount: 3, lastModifiedTime: 1700000005000 }];
    h.wsClient.requestDownloadTicket = async (args) => { ticketReqs.push(args); return { ok: true, url: '/api/remote/file?token=nope' }; };
    h.wsClient.codexFetchSnapshot = async () => ({
      ok: true, source: 'cdp', thread: { id: tid, title: '复制文本测试', status: 'IDLE' },
      steps: [
        { itemId: 'u-text', turnId: 't-1', type: 'userMessage', content: [{ type: 'text', text: '仅文本消息' }], createdAt: 1700000001000 },
        {
          itemId: 'u-mixed', turnId: 't-2', type: 'userMessage',
          content: [{ type: 'text', text: '带图消息的文字内容' }, { type: 'localImage', path: 'C:/tmp/shot-1.png' }, { type: 'image', url: imgDataUrl }], createdAt: 1700000002000
        },
        { itemId: 'u-img-only', turnId: 't-3', type: 'userMessage', content: [{ type: 'localImage', path: 'C:/tmp/only.png' }] }
      ],
      queue: []
    });
    await h.codexCtrl.selectThread(tid); const userCards = Array.from(queryAll(h.refs.timeline, '.rc-step[data-role="user"]')); equal(userCards.length, 3);
    const copyBtnText = userCards[0].querySelector('.rc-step-foot .rc-step-copy'); const copyBtnMixed = userCards[1].querySelector('.rc-step-foot .rc-step-copy');
    const copyBtnImgOnly = userCards[2].querySelector('.rc-step-foot .rc-step-copy'); check(copyBtnText); check(copyBtnMixed);
    equal(copyBtnImgOnly, null); copyBtnText.click(); await delay(15);
    equal(writeTextCalls.at(-1), '仅文本消息'); equal(copyBtnText.getAttribute('data-copied'), 'true'); equal(copyBtnText.textContent, '已复制');
    copyBtnMixed.click(); await delay(15); equal(writeTextCalls.at(-1), '带图消息的文字内容');
    equal(ticketReqs.length, 0); equal(fetchCalls.length, 0); equal(copyBtnMixed.getAttribute('data-copied'), 'true');
    equal(copyBtnMixed.textContent, '已复制'); setMockClipboard({ withWriteText: false }); const execCalls = [];
    document.execCommand = (cmd) => { execCalls.push(cmd); return true; };
    copyBtnMixed.click(); await delay(15); deepEqual(execCalls, ['copy']);
    equal(copyBtnMixed.getAttribute('data-copied'), 'true'); setMockClipboard({ withWriteText: true });
    const agyStep = { idx: 0, type: 'USER_INPUT', status: 'DONE', text: 'AGY 带图消息', images: [{ path: 'D:/agy/pic.png', name: 'pic.png' }], createdAt: 1700000003000 };
    renderDetailTimeline({
      state: { ...state, activeEngine: 'agy', selectedId: 'agy-1', snapshots: new Map([['agy-1', { cascadeId: 'agy-1', steps: [agyStep] }]]), streams: new Map() }, refs: h.refs,
      onSelectConversation: () => {}
    });
    const agyCopyBtn = query(h.refs.timeline, '.rc-step[data-role="user"] .rc-step-foot .rc-step-copy'); check(agyCopyBtn); agyCopyBtn.click();
    await delay(15); equal(writeTextCalls.at(-1), 'AGY 带图消息'); equal(ticketReqs.length, 0);
    equal(agyCopyBtn.textContent, '已复制');
  } finally { if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc); globalThis.fetch = prevFetch; }
});

test('mobile inbox remembers the last category across app restarts, even with zero items', async t => {
  const dom = mountPwa(t);
  const openInbox = () => { const h = makeHarness(dom, { layoutMode: 'mobile' }); h.state.activeEngine = 'codex'; h.state.mobileTab = 'approvals'; h.codexCtrl.renderSidebarList(); return h; };
  const selected = (h) => query(h.refs.sidebarList, '[role=tab][aria-selected=true]')?.textContent;
  const choose = (h, label) => Array.from(queryAll(h.refs.sidebarList, '[role=tab]')).find((tab) => tab.textContent.startsWith(label)).click(); let h = openInbox();
  equal(selected(h), '全部 (0)'); agyInboxFilter.save('alerts');
  for (const label of ['等待回答', '待审批', '已处理', '全部']) {
    choose(h, label); h.state.mobileTab = 'chats'; h.codexCtrl.renderSidebarList();
    h = openInbox(); await h.codexCtrl.refreshInbox(); equal(selected(h), label + ' (0)');
    equal(createInitialAppState().inboxFilter, 'alerts');
  }
  choose(h, '待审批'); const state = createInitialAppState(); equal(state.codex.inboxFilter, 'approval');
  equal(state.mobileTab, 'chats'); resetAppStateForUnpair(state, { alertManager: { reset() {} }, resetCancelConfirm() {}, setActionNotice() {} });
  equal(createInitialAppState().inboxFilter, 'all'); equal(selected(openInbox()), '全部 (0)');
});

test('inbox filter preferences reject unknown categories and tolerate unavailable device storage', async t => {
  const dom = mountPwa(t); window.localStorage.setItem('rc:codexInboxFilter', 'dismissed'); window.localStorage.setItem('agy_remote_inbox_filter_v1', 'question');
  equal(createInitialCodexState().inboxFilter, 'all'); equal(createInitialAppState().inboxFilter, 'all');
  Object.defineProperty(dom.window, 'localStorage', { configurable: true, get() { throw new Error('disabled'); } }); equal(createInitialCodexState().inboxFilter, 'all');
  equal(agyInboxFilter.save('landable'), 'landable');
});

test('Codex history follows the cursor and shows older threads once', async t => {
  const h = makeHarness(mountPwa(t)); const listFirstPage = h.wsClient.codexListThreads; const cursors = [];
  h.wsClient.codexListThreads = async ({ cursor }) => {
    cursors.push(cursor); const page = await listFirstPage(); if (!cursor) return { ...page, nextCursor: 'older' };
    equal(cursor, 'older'); return { ...page, threads: [...page.threads, { ...page.threads[0], id: 'older-chat', title: '项目旧会话' }], nextCursor: null };
  };
  h.state.activeEngine = 'codex'; await h.codexCtrl.refreshAll(); for (let i = 0; i < 30 && h.state.codex.threads.length < 2; i += 1) await delay(5);
  deepEqual(cursors, ['', 'older']); deepEqual(h.state.codex.threads.map(t => t.id), ['thr-1', 'older-chat']); check(h.refs.sidebarList.textContent.includes('项目旧会话'));
});

test('codex timeline deduplicates streamed deltas on item completion, renders Plan/Async decorations, inline requests, and viewer docs/git', async t => {
  const h = makeHarness(mountPwa(t)); const { state: { codex }, codexCtrl: controller, refs } = h; controller.switchEngine('codex');
  await delay(20); await controller.selectThread('thr-1'); await delay(20);
  applyCodexStreamDelta(codex, { threadId: 'thr-1', turnId: 't-2', itemId: 'msg-9', channel: 'agent_text', delta: '流式草稿' }); let steps = getCodexVisibleSteps(codex, 'thr-1');
  equal(steps.filter((s) => s.itemId === 'msg-9').length, 1);
  applyCodexItemEvent(codex, { threadId: 'thr-1', turnId: 't-2', phase: 'completed', item: { id: 'msg-9', type: 'agentMessage', text: '流式草稿完成版' } });
  steps = getCodexVisibleSteps(codex, 'thr-1'); equal(steps.filter((s) => s.itemId === 'msg-9').length, 1); equal(steps.find((s) => s.itemId === 'msg-9').text, '流式草稿完成版');
  controller.handleDelta({ kind: 'codex_plan', data: { threadId: 'thr-1', explanation: '执行计划', plan: [{ step: '检查循环依赖', status: 'completed' }, { step: '跑全量测试', status: 'inProgress' }] } });
  controller.handleDelta({ kind: 'codex_diff', data: { threadId: 'thr-1', diff: '@@ -1 +1 @@\n+ok\n' } });
  controller.handleDelta({
    kind: 'codex_inbox',
    data: { upsert: [{
      id: 'req-q-1', requestId: 'req-q-1', threadId: 'thr-1', method: 'item/tool/requestUserInput', kind: 'question', state: 'pending', title: '需要选择模式',
      questions: [{ id: 'mode', header: '运行方式', question: '请选择', options: [{ label: 'Plan', description: '先出方案' }] }]
    }] }
  });
  controller.renderTimeline(); check(query(refs.timeline, '.is-codex-plan')); check(query(refs.timeline, '.rc-codex-async-note'));
  check(query(refs.timeline, '.rc-codex-inline-host')?.textContent.includes('等待你回答')); const docs = controller.getViewerDocs('thr-1');
  deepEqual(docs.map((d) => d.name), ['Plan.md', 'TurnDiff.diff']); await h.viewerCtrl.openGit({ projectId: 'cproj-1' }); equal(h.calls.codexFetchGitStatus.length, 1);
  check(refs.viewerDrawer.textContent.includes('feat/codex'));
});

test('codex inbox modal, badge isolation, answer submit & jump back to thread', async t => {
  const h = makeHarness(mountPwa(t)); const { state: { codex } } = h; h.codexCtrl.switchEngine('codex');
  await delay(20);
  mergeCodexInboxDelta(codex, { items: [
    {
      id: 'appr-1', requestId: 'appr-1', threadId: 'thr-1', itemId: 'item-cmd-1', method: 'item/commandExecution/requestApproval', kind: 'approval', state: 'pending', title: '命令执行审批',
      command: 'npm test'
    },
    { id: 'q-done', requestId: 'q-done', threadId: 'thr-1', method: 'item/tool/requestUserInput', kind: 'question', state: 'answered', title: '已处理提问' }
  ] });
  equal(computeCodexInboxBadgeCount(codex), 1); h.state.inboxOpen = true; h.codexCtrl.renderDecisionInbox();
  equal(h.refs.inboxToggleBadge.textContent, '1'); check(query(h.refs.inboxHost, '.rc-inbox-backdrop > .rc-inbox-modal'));
  const approveOnce = Array.from(queryAll(h.refs.inboxHost, 'button')).find((b) => b.textContent.includes('仅本次允许')); check(approveOnce); approveOnce.click();
  await delay(20); equal(h.calls.codexRespondInbox.length, 1); equal(h.calls.codexRespondInbox[0].decision, 'accept');
  equal(computeCodexInboxBadgeCount(codex), 0); equal(h.state.inboxOpen, false); equal(codex.selectedThreadId, 'thr-1');
});

test('remote/pwa/src static ESM import graph has zero cycles including new Codex & settings modules', () => {
  const srcDir = path.join(REPO_ROOT, 'remote', 'pwa', 'src'); const files = fs.readdirSync(srcDir).filter((f) => f.endsWith('.mjs')).map((f) => path.join(srcDir, f));
  const adj = new Map();
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8'); const deps = [];
    for (const m of text.matchAll(/(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g)) { const target = path.resolve(path.dirname(file), m[1]); if (fs.existsSync(target)) deps.push(target); }
    adj.set(file, deps);
  }
  const color = new Map(); const stack = [];
  function dfs(node) {
    color.set(node, 1); stack.push(node);
    for (const dep of adj.get(node) || []) {
      if (color.get(dep) === 1) { const idx = stack.indexOf(dep); assert.fail(`Static import cycle detected: ${stack.slice(idx).concat(dep).map((p) => path.basename(p)).join(' -> ')}`); }
      if (!color.get(dep)) dfs(dep);
    }
    stack.pop(); color.set(node, 2);
  }
  for (const f of files) if (!color.get(f)) dfs(f);
});

test('Codex action sheet renders Codex Desktop groups & move-project subview while preserving AGY 5-item sheet', async t => {
  mountPwa(t); const modal = document.createElement('div'); document.body.appendChild(modal);
  const agyConvo = { id: 'agy-1', title: 'AGY Chat', pinned: false, cwd: 'C:/work/agy' };
  renderConvoActionSheet(modal, { open: true, convo: agyConvo, engine: 'agy', canWrite: true, online: true }); match(query(modal, '[data-act="copy-id"]').textContent, /复制对话 ID/);
  deepEqual(Array.from(queryAll(modal, '[data-act]')).map((b) => b.getAttribute('data-act')), ['pin', 'rename', 'copy-id', 'copy-transcript', 'archive']);
  const codexConvo = { id: 'thr-1', title: 'Codex Chat', pinned: false, unread: false, projectId: 'cproj-1', cwd: 'C:/repo/codex-app' };
  const projects = [{ id: 'cproj-1', name: 'CodexApp' }, { id: 'cproj-2', name: 'SecondApp' }];
  renderConvoActionSheet(modal, { open: true, convo: codexConvo, engine: 'codex', projects, canWrite: true, online: true, isUnread: false });
  deepEqual(Array.from(queryAll(modal, '[data-act]')).map((b) => b.getAttribute('data-act')), ['rename', 'pin', 'unread', 'move-project', 'fork', 'copy-transcript', 'copy-cwd', 'copy-id', 'archive', 'delete']);
  equal(query(modal, '[data-act="unread"]').textContent.includes('标记为未读'), true); equal(query(modal, '[data-act="delete"]').classList.contains('is-danger'), true);
  renderConvoActionSheet(modal, { open: true, convo: { ...codexConvo, cwd: '' }, engine: 'codex', projects, canWrite: true, online: true, isUnread: true, confirmArchive: true, confirmDelete: true });
  equal(query(modal, '[data-act="copy-cwd"]'), null); equal(query(modal, '[data-act="unread"]').textContent.includes('标记为已读'), true);
  equal(query(modal, '[data-act="archive"]').textContent.includes('确认归档？'), true); equal(query(modal, '[data-act="delete"]').textContent.includes('确认永久删除？（不可恢复）'), true);
  let chosenProj = null; let backedOut = false;
  renderConvoActionSheet(modal, {
    open: true, convo: codexConvo, engine: 'codex', projects, canWrite: true, online: true, moveProjectMode: true, onCommitMoveProject: (pid) => { chosenProj = pid; },
    onCancelMoveProject: () => { backedOut = true; }
  });
  match(query(modal, '.rc-convo-sheet-title')?.textContent || '', /移动到项目/); const projBtns = Array.from(queryAll(modal, '[data-act="move-project-item"]')); equal(projBtns.length, 3);
  equal(projBtns[0].getAttribute('data-project-id'), ''); equal(projBtns[1].getAttribute('aria-current'), 'true'); match(projBtns[1].textContent, /✓/);
  projBtns[2].click(); equal(chosenProj, 'cproj-2'); query(modal, '[data-act="move-project-back"]').click();
  equal(backedOut, true);
});

test('Codex mobile shows background terminals in the sidebar and timeline without locking the composer', async t => {
  const h = makeHarness(mountPwa(t), { layoutMode: 'mobile' }); const { codexCtrl: controller, refs } = h; h.state.activeEngine = 'codex';
  await controller.refreshAll(); await controller.selectThread('thr-1'); const task = { id: 'exec-1', title: '神魔中控监听' };
  const patch = (tasks) => controller.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: 'thr-1', backgroundRunning: tasks.length > 0, backgroundTasks: tasks }] } });
  const button = refs.sendBtn.textContent; patch([task]); check(query(refs.sidebarList, '[data-bg="true"]'));
  match(refs.sidebarList.textContent, /后台/); equal(query(refs.timeline, '.rc-live-tasks-headline')?.textContent, '后台运行中 · 1 个任务');
  equal(query(refs.timeline, '.rc-live-tasks-sub')?.textContent, task.title); equal(query(refs.timeline, '.rc-live-task-title')?.textContent, task.title);
  equal(refs.sendBtn.textContent, button); equal(Boolean(h.state.codex.threads[0].turnActive), false); h.state.codex.filter = 'running';
  controller.renderSidebarList(); check(query(refs.sidebarList, '[data-bg="true"]')); patch([]);
  equal(query(refs.sidebarList, '[data-bg="true"]'), null); equal(query(refs.timeline, '.rc-live-tasks-panel'), null); equal(refs.sendBtn.textContent, button);
});

test('app.mjs wires data-engine, unread & resume', () => {
  const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'remote', 'pwa', 'src', 'app.mjs'), 'utf8');
  check(appSrc.includes("rootEl.setAttribute('data-engine', state.activeEngine || 'agy');")); check(appSrc.includes('isConvoUnread: (c) => codexCtrl.isThreadUnread(c),'));
  check(appSrc.includes('codexCtrl.handleResume?.();'));
});

test('Mobile settings explain unavailable CDP, support clipboard fallback, and never open disk-only Codex by accident', async t => {
  const h = makeHarness(mountPwa(t), { layoutMode: 'mobile', cdpReady: false }); const { codexCtrl: controller, refs, state, wsClient: client } = h; state.restoreCodex = true;
  client.codexStatus = async () => ({ state: 'offline', hostAttached: false, source: 'disk' }); await controller.onConnected(); equal(state.activeEngine, 'agy');
  check(refs.engineBadge.classList.contains('rc-hidden')); check(refs.detailEngineBadge.classList.contains('rc-hidden')); controller.openFromNotification('thr-1');
  const menu = refs.moreMenu; equal(state.moreMenuOpen, true); query(menu, '[data-engine-opt="codex"]').click();
  equal(state.activeEngine, 'agy'); equal(h.calls.codexListThreads, 0); const text = query(menu, 'textarea[readonly]');
  check(!text.classList.contains('rc-hidden')); match(text.value, /回环地址/); match(text.value, /等我确认/);
  query(menu, '.rc-codex-setup-copy').click(); await delay(5); match(menu.textContent, /长按/);
  let copied = ''; document.execCommand = () => { copied = document.activeElement.value; return true; };
  query(menu, '.rc-codex-setup-copy').click(); await delay(5); equal(copied, text.value);
  match(menu.textContent, /已复制/); client.codexStatus = async () => { throw new Error('codex_disabled'); };
  await controller.checkAvailability(); match(menu.textContent, /网关未启用/); client.codexStatus = async () => { throw new Error('timeout'); };
  await controller.checkAvailability(); match(menu.textContent, /暂时无法检测/); let resolveProbe;
  client.codexStatus = () => new Promise((resolve) => { resolveProbe = resolve; }); const pending = controller.checkAvailability();
  controller.handleDelta({ kind: 'codex_status', data: { state: 'ready', hostAttached: true } }); resolveProbe({ hostAttached: false, state: 'offline' }); await pending;
  equal(state.activeEngine, 'agy'); equal(state.codex.cdpAvailability, 'ready'); equal(refs.engineBadge.classList.contains('rc-hidden'), false);
  equal(query(menu, '.rc-codex-setup-copy'), null); controller.handleDelta({ kind: 'codex_desktop_ui', data: { selectedThreadId: 'thr-2' } }); equal(state.codex.hostAttached, true);
});

test('codex-timeline renders inline images with 50s ticket cache, error fallback & preview trigger', async t => {
  mountPwa(t); clearCodexTicketCache(); const ticketCalls = [];
  const previewCalls = []; const downloadCalls = [];
  const wsMock = { async requestDownloadTicket(opts) { ticketCalls.push(opts); return { url: `/api/files/download?t=${ticketCalls.length}`, fileName: 'out.png' }; } };
  const imgs = extractCodexStepImages({
    images: [{ type: 'localImage', path: 'C:\\work\\chart.png' }, 'https://example.com/a.webp'], imageGeneration: { savedPath: '/tmp/gen.png' }, imageView: { path: '/tmp/view.jpg' },
    dataUrl: 'data:image/png;base64,AAAA'
  });
  equal(imgs.length, 5); const card1 = document.createElement('div'); card1.className = 'rc-step';
  decorateCodexStepCard(
    card1, { images: [{ path: 'C:\\work\\chart.png' }, { dataUrl: 'data:image/png;base64,AAAA' }] },
    { threadId: 'thr-img', wsClient: wsMock, onPreviewFile: (o) => previewCalls.push(o), onDownloadFile: (p) => downloadCalls.push(p) }
  );
  await delay(10); equal(ticketCalls.length, 0); equal(queryAll(card1, 'img').length, 0);
  const iconBtns = queryAll(card1, '.rc-codex-img-chip .rc-img-icon-btn'); equal(iconBtns.length, 2); iconBtns[0].click();
  equal(previewCalls.length, 1); equal(previewCalls[0].provider, 'codex'); equal(previewCalls[0].filePath, 'C:\\work\\chart.png');
  iconBtns[1].click(); equal(previewCalls.length, 2); equal(previewCalls[1].url, 'data:image/png;base64,AAAA');
  query(card1, '.rc-codex-img-chip .rc-img-icon-dl')?.click(); deepEqual(downloadCalls, ['C:\\work\\chart.png']); const userCard = document.createElement('div');
  userCard.className = 'rc-step'; const userBadge = document.createElement('button'); userBadge.className = 'rc-step-media-badge is-clickable';
  userCard.appendChild(userBadge); decorateCodexStepCard(userCard, { images: [{ path: 'C:\\work\\chart.png' }] }, { threadId: 'thr-img', onPreviewFile: (o) => previewCalls.push(o) });
  equal(query(userCard, '.rc-codex-img-grid'), null);
});

test('mobile detail shows the current project and keeps a tappable connection light across engines', async t => {
  const h = makeHarness(mountPwa(t), { layoutMode: 'mobile' }); const { codexCtrl: controller } = h; const sub = h.refs.detailSub;
  const name = () => query(sub, '.rc-detail-project')?.textContent; const light = () => query(sub, '.rc-detail-conn .rc-brand-dot')?.dataset.state; let taps = 0;
  const state = { ...h.state, snapshots: new Map(), streams: new Map(), tapProjects: [{ id: 'aproj-1', name: '当前项目' }] };
  const render = () => renderDetailTimeline({ state, refs: h.refs, onTapConnStatus: () => taps++ }); render(); equal(name(), '当前项目');
  equal(light(), 'connected'); check(!sub.textContent.includes('在线')); query(sub, '.rc-detail-conn').click();
  equal(taps, 1); state.hostAttached = false; state.conversations = [{ id: state.selectedId }];
  render(); equal(name(), '独立会话'); equal(light(), 'error');
  match(query(sub, '.rc-detail-conn').getAttribute('aria-label'), /仅历史/); controller.switchEngine('codex'); await controller.selectThread('thr-1');
  equal(name(), 'CodexApp'); const renamed = '很长的项目名称-移动端网页适配'; controller.handleDelta({ kind: 'codex_projects', data: { projects: [{ id: 'cproj-1', name: renamed }] } });
  equal(name(), renamed); query(sub, '.rc-detail-project').click(); equal(h.state.actionNotice, renamed);
  h.state.wsStatus = 'reconnecting'; controller.renderTopStatus(); equal(light(), 'error');
  match(query(sub, '.rc-detail-conn').getAttribute('aria-label'), /重连中/); h.state.wsStatus = 'connected'; h.state.codex.hostAttached = true;
  controller.renderTopStatus(); equal(light(), 'connected');
});

test('topbar & detail header engine badges reflect AGY vs Codex across switchEngine & detail timeline renders', async t => {
  const h = makeHarness(mountPwa(t), { layoutMode: 'mobile' }); const { refs } = h; check(query(h.rootEl, '.rc-topbar-left')?.contains(refs.engineBadge));
  equal(refs.engineBadge.getAttribute('data-engine'), 'agy'); equal(refs.engineBadge.textContent, 'AGY'); equal(refs.detailEngineBadge.getAttribute('data-engine'), 'agy');
  equal(refs.detailEngineBadge.textContent, 'AGY');
  renderDetailTimeline({ state: { ...h.state, snapshots: new Map(), streams: new Map(), studioOverview: { worktreeByCid: {} } }, refs: refs });
  equal(refs.detailSub.firstElementChild, refs.detailEngineBadge); equal(refs.detailEngineBadge.getAttribute('data-engine'), 'agy'); h.codexCtrl.switchEngine('codex');
  equal(refs.engineBadge.getAttribute('data-engine'), 'codex'); equal(refs.engineBadge.textContent, 'Codex'); equal(refs.detailEngineBadge.getAttribute('data-engine'), 'codex');
  equal(refs.detailEngineBadge.textContent, 'Codex'); await h.codexCtrl.selectThread('thr-1'); equal(refs.detailSub.firstElementChild, refs.detailEngineBadge);
  equal(refs.detailEngineBadge.textContent, 'Codex'); h.codexCtrl.switchEngine('agy'); equal(refs.engineBadge.getAttribute('data-engine'), 'agy');
  equal(refs.detailEngineBadge.getAttribute('data-engine'), 'agy'); equal(refs.engineBadge.tagName, 'BUTTON'); check(refs.engineBadge.classList.contains('is-switcher'));
  check(query(refs.engineBadge, '.rc-engine-badge-swap')); refs.engineBadge.click(); equal(h.state.activeEngine, 'codex');
  equal(window.localStorage.getItem('rc:activeEngine'), 'codex'); equal(refs.engineBadge.getAttribute('data-engine'), 'codex'); equal(refs.engineBadge.textContent, 'Codex');
  equal(refs.brandTitle.textContent, 'AGY Studio'); refs.engineBadge.click(); equal(h.state.activeEngine, 'agy');
  equal(window.localStorage.getItem('rc:activeEngine'), 'agy'); equal(refs.engineBadge.getAttribute('data-engine'), 'agy'); equal(refs.engineBadge.textContent, 'AGY');
  equal(refs.brandTitle.textContent, 'AGY Studio');
});

test('Settings session submenu manages Codex default permission & busy mode with persistence and submitNewChat policy, leaving AGY untouched', async t => {
  const h = makeHarness(mountPwa(t)); const { codexCtrl: controller, refs } = h; h.state.moreMenuOpen = true;
  h.moreCtrl.render(); query(refs.moreMenu, '[data-more-section="session"]')?.click(); equal(query(refs.moreMenu, '[data-codex-perm-opt]'), null);
  equal(query(refs.moreMenu, '[data-codex-busy-opt]'), null); query(refs.moreMenu, '.rc-more-back-btn')?.click(); controller.switchEngine('codex');
  await delay(20); h.state.moreMenuOpen = true; h.moreCtrl.render();
  const sessionDir = query(refs.moreMenu, '[data-more-section="session"]'); match(sessionDir?.textContent || '', /请求批准 · 忙时排队/); sessionDir.click();
  const permBtns = queryAll(refs.moreMenu, '[data-codex-perm-opt]'); const busyBtns = queryAll(refs.moreMenu, '[data-codex-busy-opt]'); equal(permBtns.length, 2);
  equal(busyBtns.length, 2); check(refs.moreMenu.textContent.includes('新会话默认权限')); check(refs.moreMenu.textContent.includes('忙时发送方式'));
  permBtns[1].click(); busyBtns[1].click(); equal(window.localStorage.getItem('rc:codexDefaultPermMode'), 'full-access');
  equal(window.localStorage.getItem('rc:codexBusySendMode'), 'steer'); equal(controller.getDefaultPermissionMode(), 'full-access'); equal(controller.getBusySendMode(), 'steer');
  query(refs.moreMenu, '.rc-more-back-btn')?.click(); match(query(refs.moreMenu, '[data-more-section="session"]')?.textContent || '', /完全权限 · 忙时立即引导/);
  controller.openNewChat('cproj-1'); const ta = query(refs.newChatModal, '.rc-modal-textarea'); ta.value = '以完全权限启动新会话';
  ta.dispatchEvent(new window.Event('input', { bubbles: true })); query(refs.newChatModal, '.rc-new-chat-submit').click(); await delay(25);
  const createCall = h.calls.codexCreateThread.at(-1); equal(createCall?.permissionMode, 'full-access'); equal(createCall?.approvalPolicy, 'never');
  equal(createCall?.sandbox, 'danger-full-access'); deepEqual(createCall?.sandboxPolicy, { type: 'dangerFullAccess' });
  equal(controller.getThreadPermissionMode('thr-new'), 'full-access');
});

test('Codex command cards shorten the shell only in the preview and keep live output available in one tap', async () => {
  const command = '"C:\\\\Users\\\\demo\\\\.cache\\\\native tools\\\\pwsh.exe" -NoProfile -Command "[Console]::OutputEncoding=[Text.Encoding]::UTF8; rg -n 赠送 src"';
  equal(commandPreview(command), 'rg -n 赠送 src'); equal(commandPreview("/bin/bash -lc 'npm run build'"), 'npm run build');
  equal(commandPreview('git status --short'), 'git status --short');
  await withDom(async (dom) => {
    const h = makeHarness(dom, { layoutMode: 'mobile' }); h.wsClient.codexFetchSnapshot = async () => ({ ok: true, steps: [] }); h.codexCtrl.switchEngine('codex');
    await h.codexCtrl.selectThread('thr-1'); const send = (kind, data) => h.codexCtrl.handleDelta({ kind, data: { threadId: 'thr-1', turnId: 't-cmd', ...data } });
    const card = () => query(h.refs.timeline, '.rc-cmd-group'); const item = { type: 'commandExecution', id: 'cmd-a', command, cwd: 'C:\\repo' };
    send('codex_turn', { phase: 'started', turn: { id: 't-cmd', status: 'inProgress' } }); send('codex_item', { event: 'item/started', item });
    equal(card().querySelector('.rc-cmd-preview').textContent, 'rg -n 赠送 src'); match(card().textContent, /运行中/); assert.doesNotMatch(card().textContent, /commandExecution|\.cache/);
    equal(card().querySelector('.rc-pre'), null); equal(query(h.refs.timeline, '.rc-live-tasks-panel'), null);
    const opened = new Promise((resolve) => card().addEventListener('toggle', resolve, { once: true })); card().open = true; await opened;
    equal(card().querySelector('.rc-pre').textContent, command); send('codex_stream', { itemId: item.id, channel: 'commandExecution', delta: '<b>用户输入</b>' });
    equal(card().open, true); deepEqual([...card().querySelectorAll('.rc-pre')].map(n => n.textContent), [command, '<b>用户输入</b>']); equal(card().querySelector('b'), null);
    equal(card().querySelectorAll('.rc-code-copy').length, 2); send('codex_item', { event: 'item/completed', item: { ...item, status: 'completed', exitCode: 0, durationMs: 1500 } });
    match(card().textContent, /已完成/); match(card().textContent, /退出码 0.*1\.5 s/); send('codex_item', { event: 'item/started', item: { ...item, id: 'cmd-b', command: 'npm test' } });
    equal(card().querySelectorAll('.rc-tool-row').length, 2); match(card().querySelector('summary').textContent, /2 条命令.*npm test.*1 条运行中/);
    equal(query(h.refs.timeline, '.rc-live-tasks-panel'), null); send('codex_item', { event: 'item/completed', item: { ...item, id: 'cmd-b', command: 'npm test', exitCode: 1 } });
    match(card().querySelector('summary').textContent, /1 条失败/);
    send('codex_item', { event: 'item/completed', item: { type: 'fileChange', id: 'change', changes: [{ path: 'src/App.vue', diff: '+test' }] } });
    match(card().querySelector('summary').textContent, /3 项操作.*1 项失败/); match(card().querySelectorAll('.rc-tool-row')[2].textContent, /文件修改.*App.vue/);
    assert.doesNotMatch(card().textContent, /commandExecution|fileChange/);
  });
});

test('Codex thinking default hides prose & shows 正在思考… without fake runCommand, and no-flicker when toggled on', async t => {
  const h = makeHarness(mountPwa(t)); const { codexCtrl: controller, refs } = h;
  h.wsClient.codexFetchSnapshot = async (tid) => ({ ok: true, activeTurnId: '', thread: { id: tid, isRunning: false }, steps: [{ itemId: 'u-1', type: 'userMessage', content: [{ type: 'text', text: '请分析思考过程显示' }] }], queue: [] });
  controller.switchEngine('codex'); await controller.selectThread('thr-1'); await delay(20);
  equal(controller.getShowThinking(), false); equal(loadCodexShowThinking(), false);
  controller.handleDelta({ kind: 'codex_turn', data: { threadId: 'thr-1', phase: 'started', turn: { id: 'turn-think-1', status: 'inProgress' } } });
  controller.handleDelta({ kind: 'codex_item', data: { threadId: 'thr-1', turnId: 'turn-think-1', event: 'item/started', item: { id: 'rs-1', type: 'reasoning', summary: [], content: [] } } });
  equal(query(refs.timeline, '.rc-live-task-item'), null); equal(query(refs.timeline, '.rc-live-status-text')?.textContent, '正在思考…');
  controller.handleDelta({ kind: 'codex_stream', data: { threadId: 'thr-1', turnId: 'turn-think-1', itemId: 'rs-1', channel: 'reasoningSummary', delta: '先检查代码结构' } });
  equal(query(refs.timeline, '.rc-activity-group'), null); equal(query(refs.timeline, '.rc-live-task-item'), null);
  equal(query(refs.timeline, '.rc-live-status-text')?.textContent, '正在思考…');
  controller.handleDelta({ kind: 'codex_item', data: { threadId: 'thr-1', turnId: 'turn-think-1', event: 'item/completed', item: { id: 'rs-1', type: 'reasoning', summary: [], content: [] } } });
  equal(query(refs.timeline, '.rc-activity-group'), null); equal(h.state.codex.snapshots['thr-1']?.steps?.find((s) => s.itemId === 'rs-1')?.thinking, '先检查代码结构');
  controller.setShowThinking(true); equal(window.localStorage.getItem('rc:codexShowThinking'), '1'); equal(createInitialCodexState().showThinking, true);
  check(query(refs.timeline, 'details[data-detail-key="think:rs-1"]'));
  controller.handleDelta({ kind: 'codex_item', data: { threadId: 'thr-1', turnId: 'turn-think-1', event: 'item/started', item: { id: 'rs-2', type: 'reasoning', summary: [], content: [] } } });
  controller.handleDelta({ kind: 'codex_stream', data: { threadId: 'thr-1', turnId: 'turn-think-1', itemId: 'rs-2', channel: 'reasoningSummary', delta: '深入分析根因' } });
  const liveThinkEl = query(refs.timeline, 'details[data-detail-key="think:rs-2"]'); check(liveThinkEl); equal(liveThinkEl.classList.contains('is-running'), true);
  check(query(liveThinkEl, '.rc-pulse.rc-tool-pulse')); equal(query(liveThinkEl, '.rc-activity-summary')?.textContent, '正在思考… (6 字)'); liveThinkEl.open = true;
  liveThinkEl.dispatchEvent(new window.Event('toggle'));
  controller.handleDelta({ kind: 'codex_item', data: { threadId: 'thr-1', turnId: 'turn-think-1', event: 'item/completed', item: { id: 'rs-2', type: 'reasoning', summary: [], content: [] } } });
  controller.handleDelta({ kind: 'codex_item', data: { threadId: 'thr-1', turnId: 'turn-think-1', event: 'item/completed', item: { id: 'rs-2', type: 'reasoning', summary: [], content: [] } } });
  const doneThinkEl = query(refs.timeline, 'details[data-detail-key="think:rs-2"]'); check(doneThinkEl); equal(doneThinkEl.classList.contains('is-running'), false);
  equal(doneThinkEl.open, true); equal(query(doneThinkEl, '.rc-activity-summary')?.textContent, '思考过程 (6 字)');
  equal(query(doneThinkEl, '.rc-activity-thinking')?.textContent, '深入分析根因');
  controller.handleDelta({
    kind: 'codex_item',
    data: { threadId: 'thr-1', turnId: 'turn-think-1', event: 'item/completed', item: { id: 'cmd-1', type: 'commandExecution', command: 'npm test', aggregatedOutput: 'ok' } }
  });
  const allGroups = queryAll(refs.timeline, '.rc-activity-group'); equal(allGroups.length, 3); const rs2AfterCmd = query(refs.timeline, 'details[data-detail-key="think:rs-2"]');
  equal(rs2AfterCmd?.querySelector('.rc-activity-summary')?.textContent, '思考过程 (6 字)'); equal(rs2AfterCmd?.querySelectorAll('.rc-tool-row').length, 0);
  h.wsClient.codexFetchSnapshot = async (tid) => ({
    ok: true, activeTurnId: '', thread: { id: tid, isRunning: false },
    steps: [
      { itemId: 'u-1', type: 'userMessage', content: [{ type: 'text', text: '请分析思考过程显示' }] }, { itemId: 'rs-1', type: 'reasoning', summary: [], content: [] },
      { itemId: 'rs-2', type: 'reasoning', summary: [], content: [] }, { itemId: 'cmd-1', type: 'commandExecution', command: 'npm test', aggregatedOutput: 'ok' }
    ],
    queue: []
  });
  await controller.refreshSnapshot('thr-1'); const rs2AfterSnap = query(refs.timeline, 'details[data-detail-key="think:rs-2"]');
  equal(rs2AfterSnap?.querySelector('.rc-activity-thinking')?.textContent, '深入分析根因'); equal(rs2AfterSnap?.querySelector('.rc-activity-summary')?.textContent, '思考过程 (6 字)');
});

test('Settings session submenu renders 显示思考过程 switch exclusively in Codex mode and re-renders timeline', async t => {
  const h = makeHarness(mountPwa(t)); const { codexCtrl: controller, refs } = h;
  h.wsClient.codexFetchSnapshot = async (tid) => ({
    ok: true, activeTurnId: '', thread: { id: tid, isRunning: false },
    steps: [{ itemId: 'u-1', type: 'userMessage', content: [{ type: 'text', text: '测试设置开关' }] }, { itemId: 'rs-set', type: 'reasoning', summary: ['设置菜单切换测试'], content: [] }],
    queue: []
  });
  h.state.moreMenuOpen = true; h.moreCtrl.render(); query(refs.moreMenu, '[data-more-section="session"]')?.click();
  equal(Array.from(queryAll(refs.moreMenu, '[role="switch"]')).some((el) => el.textContent.includes('显示思考过程')), false); query(refs.moreMenu, '.rc-more-back-btn')?.click();
  controller.switchEngine('codex'); await controller.selectThread('thr-1'); await delay(20);
  equal(query(refs.timeline, 'details[data-detail-key="think:rs-set"]'), null); h.state.moreMenuOpen = true; h.moreCtrl.render();
  query(refs.moreMenu, '[data-more-section="session"]')?.click();
  const findThinkSwitch = () => Array.from(queryAll(refs.moreMenu, '[role="switch"]')).find((el) => el.textContent.includes('显示思考过程')); const sw1 = findThinkSwitch(); check(sw1);
  equal(sw1.getAttribute('aria-checked'), 'false'); sw1.click(); const sw2 = findThinkSwitch();
  equal(sw2?.getAttribute('aria-checked'), 'true'); equal(controller.getShowThinking(), true); equal(window.localStorage.getItem('rc:codexShowThinking'), '1');
  check(query(refs.timeline, 'details[data-detail-key="think:rs-set"]')); sw2.click(); equal(findThinkSwitch()?.getAttribute('aria-checked'), 'false');
  equal(controller.getShowThinking(), false); equal(window.localStorage.getItem('rc:codexShowThinking'), '0');
  equal(query(refs.timeline, 'details[data-detail-key="think:rs-set"]'), null);
});

test('codex timeline renders cohesive clickable Plan card and theme-adaptive Plan viewer sheet with sticky footer', async t => {
  const dom = mountPwa(t); let vCtrl = null; let insertedReply = '';
  const h = makeHarness(dom, { layoutMode: 'mobile', getViewerCtrl: () => vCtrl }); const { state: { codex }, codexCtrl: controller, refs, state } = h;
  vCtrl = createViewerController({
    state, getHostEl: () => refs.viewerDrawer, getWsClient: () => h.wsClient, canSteer: () => true, getActiveEngine: () => state.activeEngine, getCodexProjects: () => codex.projects,
    getCodexDocs: (tid) => controller.getViewerDocs(tid), isCodexOnline: () => true, onInsertQuickReply: (txt) => { insertedReply = txt; }
  });
  controller.switchEngine('codex'); await delay(20); codex.selectedThreadId = 'thr-1';
  const longBody = '# 详细改造方案\n' + Array.from({ length: 12 }, (_, i) => `- 第 ${i + 1} 步：检查主题液态玻璃对比度与圆角适配效果`).join('\n');
  applyCodexSnapshot(codex, 'thr-1', {
    hydrated: true,
    steps: [
      { idx: 0, itemId: 'p1', type: 'PLANNER_RESPONSE', codexKind: 'plan', status: 'DONE', text: '# 五言绝句《江舟寄远》\n\n- 前两句写秋夜泊船\n- 第三句写灯下折信\n- 末句写两地同秋夜' },
      { idx: 1, itemId: 'p2', type: 'PLANNER_RESPONSE', codexKind: 'plan', status: 'DONE', text: longBody }
    ]
  });
  controller.renderTimeline(); const planCards = Array.from(queryAll(refs.timeline, '.rc-step.is-codex-plan .rc-codex-plan-card')); equal(planCards.length, 2);
  equal(refs.timeline.textContent.includes('全屏查看'), false); equal(planCards[0].querySelector('.rc-codex-plan-title')?.textContent, '实施计划');
  equal(planCards[0].querySelector('.rc-codex-plan-sub')?.textContent, '3 项要点'); match(planCards[0].querySelector('.rc-codex-plan-cta')?.textContent || '', /查看计划/);
  equal(planCards[0].querySelector('.rc-codex-plan-body')?.classList.contains('is-clamped'), false); equal(planCards[0].querySelector('.rc-codex-plan-foot'), null);
  equal(planCards[1].querySelector('.rc-codex-plan-body')?.classList.contains('is-clamped'), true);
  match(planCards[1].querySelector('.rc-codex-plan-foot')?.textContent || '', /展开完整计划/); planCards[0].querySelector('.rc-codex-plan-head').click(); equal(state.viewer.open, true);
  equal(state.viewer.activeArtifactName, 'Plan-1.md'); const drawer = refs.viewerDrawer; const docChips = Array.from(queryAll(drawer, '.rc-viewer-chips .rc-viewer-doc-chip'));
  equal(docChips.length, 2); equal(query(drawer, '.rc-viewer-chips .rc-pill[data-tone="info"]'), null);
  check(query(drawer, '.rc-viewer-doc-chip[aria-pressed="true"] .rc-viewer-doc-kind')); equal(query(drawer, '.rc-viewer-doc-bar .rc-viewer-doc-title')?.textContent, 'Plan-1.md');
  check(query(drawer, '.rc-viewer-md .rc-md')); const foot = query(drawer, '.rc-viewer-foot.is-doc-foot'); check(foot);
  check(Array.from(queryAll(foot, '.rc-vf-acts button')).some((b) => b.textContent === '复制全文')); const approveBtn = query(foot, '.rc-viewer-approve-btn');
  equal(approveBtn?.textContent, '批准执行'); check(query(foot, '.rc-viewer-close-foot')); approveBtn.click();
  equal(state.viewer.open, false); equal(insertedReply, '批准该计划，请开始按方案实施。'); planCards[1].querySelector('.rc-codex-plan-body').click();
  equal(state.viewer.open, true); equal(state.viewer.activeArtifactName, 'Plan.md'); query(drawer, '.rc-viewer-close-foot').click();
  equal(state.viewer.open, false);
  applyCodexSnapshot(codex, 'thr-1', { hydrated: true, steps: [{ idx: 0, itemId: 'p-only', type: 'PLANNER_RESPONSE', codexKind: 'plan', status: 'DONE', text: '# 单一计划\n- 步骤一' }] });
  controller.renderTimeline(); query(refs.timeline, '.rc-codex-plan-head').click(); equal(query(drawer, '.rc-viewer-chips'), null);
});

test('mobile topbar hides connected wsPill RTT badge and shows it on non-connected states', async t => {
  const h = makeHarness(mountPwa(t), { layoutMode: 'mobile' }); const { refs, state } = h; equal(refs.wsPill.classList.contains('rc-ws-pill'), true);
  state.wsStatus = 'connected'; state.wsRttMs = 28; h.codexCtrl.switchEngine('codex');
  await delay(15); equal(refs.wsPill.getAttribute('data-state'), 'connected'); equal(refs.wsPill.textContent, '已连接 · 28ms');
  state.wsStatus = 'reconnecting'; state.wsDetail = '重连中…'; h.codexCtrl.renderTopStatus();
  equal(refs.wsPill.getAttribute('data-state'), 'reconnecting'); equal(refs.wsPill.getAttribute('data-tone'), 'warn');
  const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'remote/pwa/src/app-status.mjs'), 'utf8'); match(appSrc, /refs\.wsPill\.setAttribute\('data-state',\s*state\.wsStatus\)/);
});

test('Codex timeline renders clean <heartbeat> cards without XML tags, supports clickable codex://threads/ links, suppresses unread on silentHeartbeat, and formats codex_rpc_error details', async t => {
  const h = makeHarness(mountPwa(t)); const { state: { codex }, codexCtrl: controller, refs } = h; h.state.activeEngine = 'codex';
  codex.hostAttached = true; const tidA = '01a25a0e-00d5-7dc1-be15-34c80d1daa35'; const tidB = '01a25a1a-8b74-7842-9e79-b27cb03e1d0a';
  codex.threads = [
    { id: tidA, title: '向 test-pro 首个会话问好', projectId: 'p1', projectName: 'test', status: 'IDLE', stepCount: 2, lastModifiedTime: Date.now() },
    { id: tidB, title: 'agy异常继续', projectId: 'p1', projectName: 'test', status: 'IDLE', stepCount: 2, lastModifiedTime: Date.now() - 1000 }
  ];
  h.wsClient.codexFetchSnapshot = async (tid) => {
    h.calls.codexFetchSnapshot.push(tid);
    if (tid === tidA) {
      return {
        ok: true, thread: { id: tidA, title: '向 test-pro 首个会话问好', status: 'IDLE' },
        steps: [{ itemId: 'm-link', type: 'agentMessage', text: `已把原巡检任务迁到[你指定的会话](codex://threads/${tidB})。` }]
      };
    }
    return {
      ok: true, thread: { id: tidB, title: 'agy异常继续', status: 'IDLE' },
      steps: [
        {
          itemId: 'm-trig', type: 'userMessage',
          content: [{ type: 'text', text: '<heartbeat><current_time_iso>2026-12-09T15:59:18.828Z</current_time_iso><instructions>巡检服务</instructions></heartbeat>' }]
        },
        {
          itemId: 'm-hb-silent', type: 'agentMessage',
          text: '<heartbeat>\n  <automation_id>automation-3</automation_id>\n  <decision>DONT_NOTIFY</decision>\n  <message>本次触发时间已过北京时间 08:00，按要求跳过，不补发。</message>\n</heartbeat>'
        },
        {
          itemId: 'm-hb-notify', type: 'agentMessage', text: '<heartbeat><automation_id>automation-4</automation_id><decision>NOTIFY</decision><message>服务已自动拉起</message></heartbeat>'
        }
      ]
    };
  };
  await controller.selectThread(tidA); const linkBtn = query(refs.timeline, '.rc-md-thread-link'); check(linkBtn);
  check(linkBtn.textContent.includes('你指定的会话')); equal(refs.timeline.textContent.includes('codex://threads/'), false); linkBtn.click();
  await delay(25); equal(codex.selectedThreadId, tidB); const tlText = refs.timeline.textContent;
  equal(tlText.includes('<heartbeat>'), false); equal(tlText.includes('<decision>'), false); equal(tlText.includes('<automation_id>'), false);
  check(tlText.includes('本次触发时间已过北京时间 08:00，按要求跳过，不补发。')); check(tlText.includes('服务已自动拉起'));
  const silentCard = query(refs.timeline, '.rc-codex-hb-card[data-decision="DONT_NOTIFY"]'); const notifyCard = query(refs.timeline, '.rc-codex-hb-card[data-decision="NOTIFY"]');
  const trigDetails = query(refs.timeline, 'details.rc-codex-hb-trigger'); check(silentCard); check(silentCard.textContent.includes('静默跳过'));
  check(silentCard.textContent.includes('automation-3')); check(notifyCard); check(notifyCard.textContent.includes('任务通知'));
  check(trigDetails);
  controller.handleDelta({
    kind: 'codex_stream',
    data: {
      threadId: tidB, turnId: 't-s1', itemId: 'itm-hb-stream', channel: 'agent_text',
      delta: '<heartbeat>\n<automation_id>automation-3</automation_id>\n<decision>DONT_NOTIFY</decision>\n<message>正在检查'
    }
  });
  equal(refs.timeline.textContent.includes('<heartbeat>'), false); check(refs.timeline.textContent.includes('正在检查'));
  controller.handleDelta({ kind: 'codex_summaries', data: { changed: [{ id: tidA, status: 'IDLE', isRunning: false, turnActive: false, unread: false, silentHeartbeat: true }] } });
  controller.handleDelta({ kind: 'codex_turn', data: { threadId: tidA, phase: 'completed', turn: { id: 't-sil', status: 'completed' }, silentHeartbeat: true } });
  equal(controller.isThreadUnread(codex.threads[0]), false);
  h.wsClient.codexSendMessage = async () => { const e = new Error('codex_rpc_error'); e.code = 'codex_rpc_error'; e.detail = 'thread not found: 01a25a0e'; throw e; };
  codex.draftText = '测试错误详情'; refs.draftInput.value = '测试错误详情'; await controller.sendDraft();
  check(h.state.actionError.includes('thread not found: 01a25a0e'), `expected readable error detail, got: ${h.state.actionError}`);
});

test('selectRelevantCodexJob returns only active jobs and prioritizes matching cwd then scope violations', () => {
  equal(selectRelevantCodexJob([]), null); const actOther = makeJob({ jobId: 'act-other', cwd: '/work/wt-b', updatedAt: 195_000 });
  const actMatch = makeJob({ jobId: 'act-match', cwd: '/work/wt-a', updatedAt: 180_000 });
  const actViolation = makeJob({ jobId: 'act-viol', cwd: '/work/wt-a', scopeClean: false, updatedAt: 170_000 });
  equal(selectRelevantCodexJob([actOther, actMatch], { activeCwd: '/work/wt-a' })?.jobId, 'act-match');
  equal(selectRelevantCodexJob([actMatch, actViolation], { activeCwd: '/work/wt-a' })?.jobId, 'act-viol');
  equal(selectRelevantCodexJob([actOther], { activeCwd: '/work/wt-a' })?.jobId, 'act-other'); const finDone = makeJob({ jobId: 'done', status: 'completed', finishedAt: 198_000 });
  const finFailed = makeJob({ jobId: 'failed', status: 'failed', finishedAt: 199_000 }); equal(selectRelevantCodexJob([finDone, finFailed], { activeCwd: '/work/wt-a' }), null);
});

test('formatCodexJobViewModel formats running, scope-violation, and stopping states across zh/en', () => {
  const enVm = formatCodexJobViewModel(makeJob(), { isZh: false, now: 112_000 }); equal(enVm.active, true); equal(enVm.scopeClean, true);
  equal(enVm.pillText, 'Codex 12s'); equal(enVm.tooltip, 'gpt-6.3-astra · high · Warm'); equal(enVm.stopLabel, 'Interrupt Codex');
  const zhMinVm = formatCodexJobViewModel(makeJob(), { isZh: true, now: 165_000 }); equal(zhMinVm.pillText, 'Codex 1m05s'); equal(zhMinVm.tooltip, 'gpt-6.3-astra · high · 热引擎');
  const violVm = formatCodexJobViewModel(makeJob({ scopeClean: false }), { isZh: true, now: 125_000 }); equal(violVm.scopeClean, false); equal(violVm.pillText, 'Codex 越界');
  const stopVm = formatCodexJobViewModel(makeJob(), { isZh: true, now: 125_000, stopping: true }); equal(stopVm.pillText, 'Codex 急停中…');
});

test('Pure-DOM JSDOM lifecycle: minimal running pill with inline stop button, zero drawer, silent removal on completion', async t => {
  equal(OWN_FOOTER_PILL_IDS.has('agy-codex-live-pill'), true); equal(OWN_HOST_IDS.has('agy-codex-live-pill'), true); equal(OWN_HOST_IDS.has('agy-codex-live-drawer'), false);
  mountPwa(t,
    '<!DOCTYPE html><html data-ag-ux-lang="zh-CN"><body><div id="antigravity.agentSidePanelInputBox"><div class="agy-composer-footer"><div><button type="button">+</button></div><div><button data-testid="input-cancel-button" style="display:none"></button></div></div></div></body></html>',
    { url: 'http://localhost/c/conv-1' }
  );
  Object.defineProperty(document, 'hidden', { value: false, configurable: true, writable: true }); const calls = [];
  let listState = { ok: true, jobs: [], activeCount: 0, serverOnline: true }; let resolveInterrupt = null;
  const rpcClient = { codex: { mcpJobs: {
    list: async (p) => { calls.push(['list', p]); return listState; },
    interrupt: async (p) => { calls.push(['interrupt', p]); return await new Promise((resolve) => { resolveInterrupt = resolve; }); }
  } } };
  const rt = createCodexLiveCapsuleRuntime({ rpcClient, getActiveCwd: () => '/work/wt-a', now: () => 112_000 });
  try {
    await rt.poll(); equal(document.getElementById('agy-codex-live-pill'), null); equal(rt.computePollDelayMs(), 12000);
    equal(calls[0][1].includeRecent, false); listState = { ok: true, activeCount: 1, serverOnline: true, jobs: [makeJob({ conversationId: 'conv-1', scopeClean: false })] }; await rt.poll();
    const pill = document.getElementById('agy-codex-live-pill'); check(pill); equal(pill.dataset.scope, 'violation');
    equal(query(pill, '.cxl-lb')?.textContent, 'Codex 越界'); equal(document.getElementById('agy-codex-live-drawer'), null); equal(rt.computePollDelayMs(), 1200);
    const stopBtn = query(pill, '.cxl-stop'); check(stopBtn); stopBtn.click();
    equal(stopBtn.disabled, true); equal(query(pill, '.cxl-lb')?.textContent, 'Codex 急停中…');
    deepEqual(calls.find((c) => c[0] === 'interrupt')?.[1], { instanceId: 'mcp-1', jobId: 'job-1', reason: 'user_interrupt' });
    listState = { ok: true, activeCount: 0, serverOnline: true, jobs: [makeJob({ conversationId: 'conv-1', status: 'interrupted', finishedAt: 113_000 })] }; resolveInterrupt({ ok: true }); await delay(15);
    equal(document.getElementById('agy-codex-live-pill'), null); equal(rt.computePollDelayMs(), 12000);
  } finally { rt.dispose(); }
});
