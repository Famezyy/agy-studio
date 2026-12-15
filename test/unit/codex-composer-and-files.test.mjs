import test from 'node:test';
import assert, { equal, deepEqual, match, ok as check } from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createCodexController, createInitialCodexState, buildCodexContextMetrics, normalizeCodexModelsCatalog } from '../../remote/pwa/src/codex-controller.mjs';
import { applyCodexSnapshot, applyCodexStreamDelta, applyCodexTurnEvent, getCodexVisibleSteps } from '../../remote/pwa/src/codex-store.mjs';
import { renderCodexRequestCard } from '../../remote/pwa/src/codex-inbox-card.mjs';
import { createMobileHistoryController, renderNewChatModal } from '../../remote/pwa/src/mobile-enhancements.mjs';
import { createViewerController, createInitialViewerState } from '../../remote/pwa/src/viewer-drawer.mjs';
import { createRemoteWsClient } from '../../remote/pwa/src/ws-client.mjs';
import { withDom, REPO_ROOT, makeHarness } from '../helpers/codex-pwa-fixtures.mjs';
import { createConvoActionHandlers, createConvoActionSheetController } from '../../remote/pwa/src/convo-actions.mjs';
import { downloadRemoteFile } from '../../remote/pwa/src/file-transfer.mjs';
import { decorateCodexStepCard } from '../../remote/pwa/src/codex-timeline.mjs';
import { openCodexQueueModal } from '../../remote/pwa/src/codex-composer.mjs';
import { renderSafeMarkdown } from '../../remote/pwa/src/timeline-view.mjs';
import { renderMediaPreviewStrip } from '../../remote/pwa/src/composer-bar.mjs';
import { mountPwa, query, queryAll, TestSocket } from '../helpers/dom.mjs';
import { setTimeout as delay } from 'node:timers/promises';

test('Codex image preview close preserves scroll position (no spurious popstate detail reload, retains older turns, anchors viewport step)', async t => {
  const dom = mountPwa(t); const tid = 'thr-img-scroll'; const stack = [{ rcView: 'list' }];
  let stackIdx = 0; let mh = null; let navToDetailCalls = 0;
  let navToListCalls = 0; const origHist = Object.getOwnPropertyDescriptor(dom.window, 'history');
  Object.defineProperty(dom.window, 'history', {
    configurable: true,
    value: {
      get state() { return stack[stackIdx]; }, pushState(st) { stack.splice(stackIdx + 1); stack.push(st); stackIdx = stack.length - 1; }, replaceState(st) { stack[stackIdx] = st; },
      back() { if (stackIdx > 0) { stackIdx -= 1; const nextSt = stack[stackIdx]; setTimeout(() => mh?.handlePopState({ state: nextSt }), 0); } }
    }
  });
  try {
    let viewerCtrl = null; const h = makeHarness(dom, { layoutMode: 'mobile', getMobileHistory: () => mh, getViewerCtrl: () => viewerCtrl });
    const { state: { codex }, codexCtrl: controller, state } = h; state.activeEngine = 'codex'; state.wsStatus = 'connected';
    codex.hostAttached = true; codex.threads = [{ id: tid, title: '图片历史会话', status: 'IDLE', stepCount: 4, lastModifiedTime: 1700000000000 }];
    viewerCtrl = createViewerController({
      state, getHostEl: () => h.refs.viewerDrawer, getWsClient: () => h.wsClient, canSteer: () => true, getActiveEngine: () => state.activeEngine,
      getCodexProjects: () => codex.projects, getCodexDocs: (id) => controller.getViewerDocs(id), isCodexOnline: () => true, onEnterModal: () => mh.enterModal(),
      onLeaveModal: () => mh.leaveModal()
    });
    mh = createMobileHistoryController({
      state, getLayoutMode: () => 'mobile', onNavigateToList: () => { navToListCalls += 1; state.mobileView = 'list'; },
      onNavigateToDetail: (cid) => { navToDetailCalls += 1; controller.selectThread(cid, { skipHistoryPush: true }); }, onCloseOverlays: () => {},
      onCloseModal: () => { if (state.viewer.open) { state.viewer.open = false; viewerCtrl.render(); } }
    });
    const imgData = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='; let snapFetchCount = 0;
    h.wsClient.codexFetchSnapshot = async () => {
      snapFetchCount += 1;
      return {
        ok: true, source: 'cdp', hasMore: true, backwardsCursor: 'cur-2', thread: { id: tid, title: '图片历史会话', status: 'IDLE' },
        steps: [
          { itemId: 'item-img-1', turnId: 't-3', type: 'agentMessage', text: '历史截图说明', images: [{ type: 'image', dataUrl: imgData, name: 'history.png' }] },
          { itemId: 'item-mid', turnId: 't-4', type: 'agentMessage', text: '后续消息' }
        ],
        queue: []
      };
    };
    await controller.selectThread(tid); equal(snapFetchCount, 1); deepEqual(window.history.state, { rcView: 'detail', cid: tid });
    const tl = h.refs.timeline; Object.defineProperty(tl, 'scrollHeight', { configurable: true, get: () => 2600 });
    Object.defineProperty(tl, 'clientHeight', { configurable: true, get: () => 700 }); tl.scrollTop = 420; const imgBtn = query(tl, '.rc-img-icon-btn');
    check(imgBtn); imgBtn.click(); await delay(15);
    equal(state.viewer.open, true); deepEqual(window.history.state, { rcView: 'modal', fromView: 'detail', cid: tid });
    const closeFoot = query(h.refs.viewerDrawer, '.rc-viewer-close-foot'); check(closeFoot); closeFoot.click();
    await delay(25); equal(state.viewer.open, false); deepEqual(window.history.state, { rcView: 'detail', cid: tid });
    equal(navToDetailCalls, 0); equal(snapFetchCount, 1); equal(tl.scrollTop, 420);
    imgBtn.click(); await delay(15); equal(state.viewer.open, true);
    mh.closeModal(); await delay(25); equal(state.viewer.open, false);
    deepEqual(window.history.state, { rcView: 'detail', cid: tid }); equal(navToDetailCalls, 0); equal(tl.scrollTop, 420);
    imgBtn.click(); await delay(15); equal(state.viewer.open, true);
    window.history.back(); await delay(25); equal(state.viewer.open, false);
    equal(navToDetailCalls, 0); equal(tl.scrollTop, 420); window.history.back();
    await delay(25); equal(navToListCalls, 1); state.mobileView = 'detail';
    applyCodexSnapshot(codex, tid, {
      hasMore: false, backwardsCursor: null,
      steps: [{ itemId: 'item-old-1', turnId: 't-1', type: 'userMessage', text: '更早的问题' }, { itemId: 'item-old-2', turnId: 't-2', type: 'agentMessage', text: '更早的回复' }]
    }, { prependOlder: true });
    equal(codex.snapshots[tid].steps.length, 4); equal(codex.snapshots[tid].hasMore, false);
    applyCodexSnapshot(codex, tid, {
      hasMore: true, backwardsCursor: 'cur-3',
      steps: [
        { itemId: 'item-img-1', turnId: 't-3', type: 'agentMessage', text: '历史截图说明', images: [{ type: 'image', dataUrl: imgData, name: 'history.png' }] },
        { itemId: 'item-mid', turnId: 't-4', type: 'agentMessage', text: '后续消息' }, { itemId: 'item-new-5', turnId: 't-5', type: 'agentMessage', text: '最新消息' }
      ]
    });
    deepEqual(codex.snapshots[tid].steps.map((s) => s.itemId), ['item-old-1', 'item-old-2', 'item-img-1', 'item-mid', 'item-new-5']); equal(codex.snapshots[tid].hasMore, false);
    equal(codex.snapshots[tid].backwardsCursor, null); tl.scrollTop = 500; controller.renderTimeline();
    equal(tl.scrollTop, 500); tl.getBoundingClientRect = () => ({ top: 60, bottom: 760, height: 700 }); const origProtoRect = window.HTMLElement.prototype.getBoundingClientRect;
    let rectHits = 0;
    window.HTMLElement.prototype.getBoundingClientRect = function mockRect() {
      const sk = this.getAttribute?.('data-codex-step-key');
      if (sk === 'item-img-1') { rectHits += 1; const top = rectHits === 1 ? 100 : 1000; return { top, bottom: top + 200, height: 200 }; }
      return { top: 0, bottom: 0, height: 0 };
    };
    try { tl.scrollTop = 500; controller.renderTimeline(); equal(tl.scrollTop, 1400); } finally { window.HTMLElement.prototype.getBoundingClientRect = origProtoRect; }
  } finally { if (origHist) Object.defineProperty(dom.window, 'history', origHist); }
});

test('codex composer handles plan mode, busy queue/steer toggle, model catalog normalization, and context compaction metrics', async t => {
  const h = makeHarness(mountPwa(t)); const { state: { codex }, codexCtrl: controller, refs, calls } = h; controller.switchEngine('codex');
  await delay(20); codex.selectedThreadId = 'thr-1'; controller.syncComposerControls();
  const cat = normalizeCodexModelsCatalog(codex); equal(cat.families.length, 1); equal(cat.selected.value, 'gpt-5.4::high');
  equal(cat.families[0].variants[2].displayEffort, 'High'); equal(query(refs.composerFooter, '.rc-codex-mode-pill'), null);
  equal(query(refs.composerFooter, '.rc-codex-busy-btn'), null); equal(query(refs.composerFooter, '[data-codex-state="plan"]'), null);
  equal(query(refs.composerFooter, '[data-codex-state="queue"]')?.textContent, '排队'); const attachBtn = query(refs.composerFooter, '.rc-attach-btn'); check(attachBtn);
  equal(attachBtn.getAttribute('data-plan'), 'false'); attachBtn.click(); equal(refs.attachPopover.dataset.open, 'true');
  const popLabels = Array.from(queryAll(refs.attachPopover, '.rc-attach-menu-item')).map((x) => x.textContent);
  check(popLabels.some((t) => t.includes('相机')) && popLabels.some((t) => t.includes('图片')) && popLabels.some((t) => t.includes('文件')));
  const planOpt = query(refs.attachPopover, '[data-codex-opt="plan"]'); const permOpt = query(refs.attachPopover, '[data-codex-opt="perm"]'); check(planOpt && permOpt);
  equal(planOpt.getAttribute('aria-pressed'), 'false'); planOpt.click(); equal(codex.planModeByThread['thr-1'], true);
  equal(calls.codexUpdateSettings.at(-1)?.collaborationMode?.mode, 'plan'); equal(query(refs.composerFooter, '.rc-attach-btn')?.getAttribute('data-plan'), 'true');
  equal(query(refs.composerFooter, '[data-codex-state="plan"]')?.textContent, '计划'); query(refs.composerFooter, '.rc-attach-btn').click();
  query(refs.attachPopover, '[data-codex-opt="perm"]').click(); equal(controller.getThreadPermissionMode('thr-1'), 'full-access');
  equal(calls.codexUpdateSettings.at(-1)?.permissionMode, 'full-access'); equal(calls.codexUpdateSettings.at(-1)?.approvalPolicy, 'never');
  deepEqual(calls.codexUpdateSettings.at(-1)?.sandboxPolicy, { type: 'dangerFullAccess' });
  codex.draftMedia = Array.from({ length: 6 }, (_, i) => ({ id: `m-${i}`, kind: 'image', name: `${i}.png`, previewUrl: 'data:image/png;base64,AAAA' }));
  controller.syncComposerControls(); const attachFullBtn = query(refs.composerFooter, '.rc-attach-btn'); equal(attachFullBtn?.disabled, false);
  attachFullBtn.click(); equal(query(refs.attachPopover, '[data-attach-kind="image"]')?.disabled, true); equal(query(refs.attachPopover, '[data-codex-opt="perm"]')?.disabled, false);
  attachFullBtn.click(); codex.draftMedia = []; controller.syncComposerControls();
  applyCodexTurnEvent(codex, { threadId: 'thr-1', phase: 'started', turn: { id: 'turn-live', status: 'inProgress' } }); controller.syncComposerControls();
  equal(refs.sendBtn.textContent, '排队'); query(refs.composerFooter, '.rc-attach-btn').click(); const busyOptBefore = query(refs.attachPopover, '[data-codex-opt="busy"]');
  check(busyOptBefore); equal(busyOptBefore.getAttribute('aria-pressed'), 'false'); check(busyOptBefore.textContent.includes('排队'));
  query(refs.composerFooter, '.rc-attach-btn').click(); controller.handleDraftInput('顺便补一个单测'); await controller.sendDraft();
  equal(calls.codexSendMessage.at(-1)?.sendMode, 'queue'); equal(calls.codexSendMessage.at(-1)?.collaborationMode?.mode, 'plan');
  equal(calls.codexSendMessage.at(-1)?.permissionMode, 'full-access'); deepEqual(calls.codexSendMessage.at(-1)?.sandboxPolicy, { type: 'dangerFullAccess' });
  equal(codex.queuesByThread['thr-1'].length, 1); query(refs.composerFooter, '.rc-attach-btn').click(); const busyOpt = query(refs.attachPopover, '[data-codex-opt="busy"]');
  check(busyOpt); busyOpt.click(); equal(codex.busySendMode, 'steer');
  equal(refs.sendBtn.textContent, '引导'); equal(query(refs.composerFooter, '[data-codex-state="steer"]')?.textContent, '引导');
  equal(query(refs.composerFooter, '[data-codex-state="queue"]'), null); controller.handleDraftInput('改用只读模式'); await controller.sendDraft();
  equal(calls.codexSendMessage.at(-1)?.sendMode, 'steer'); equal(calls.codexSendMessage.at(-1)?.expectedTurnId, 'turn-live');
  query(refs.composerFooter, '[data-codex-state="steer"]').click(); equal(codex.busySendMode, 'queue');
  equal(query(refs.composerFooter, '[data-codex-state="queue"]')?.textContent, '排队'); query(refs.composerFooter, '[data-codex-state="plan"]').click();
  equal(codex.planModeByThread['thr-1'], false); equal(query(refs.composerFooter, '[data-codex-state="plan"]'), null);
  const metrics = buildCodexContextMetrics({ modelContextWindow: 200000, last: { totalTokens: 60000, inputTokens: 50000, cachedInputTokens: 25000 } }); equal(metrics.ctxPct, 30);
  equal(metrics.ctxRatioStr, '60k / 200k');
  codex.models = [
    ...codex.models,
    {
      id: 'aimami_relay_9ca06638e0::deepseek-v4.1-flash-1017', model: 'aimami_relay_9ca06638e0::deepseek-v4.1-flash-1017', displayName: 'ds',
      supportedReasoningEfforts: [{ reasoningEffort: 'high' }]
    },
    { id: 'relay::plain-no-effort', model: 'relay::plain-no-effort', displayName: 'plain', supportedReasoningEfforts: [] }
  ];
  await controller.selectModelOption({ model: 'aimami_relay_9ca06638e0::deepseek-v4.1-flash-1017::high', customLabel: 'ds (High)' });
  equal(calls.codexUpdateSettings.at(-1)?.model, 'aimami_relay_9ca06638e0::deepseek-v4.1-flash-1017'); equal(calls.codexUpdateSettings.at(-1)?.effort, 'high');
  await controller.selectModelOption({ model: 'relay::plain-no-effort', customLabel: 'plain' }); equal(calls.codexUpdateSettings.at(-1)?.model, 'relay::plain-no-effort');
  equal(calls.codexUpdateSettings.at(-1)?.effort, undefined);
});

test('Codex action sheet controller wires unread badge, moveProject, forkThread, copyCwd & 2-step deleteThread', async t => {
  const dom = mountPwa(t); const copiedTexts = []; const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async (txt) => { copiedTexts.push(txt); } } } });
  try {
    const h = makeHarness(dom); const { state: { codex }, refs, state, wsClient: client, calls } = h;
    let liveThreads = [{
      id: 'thr-1', title: '修复 Codex 隔离集成', preview: '正在测试 Codex 独立线程', projectId: 'cproj-1', projectName: 'CodexApp', cwd: 'C:/repo/codex-app', status: 'IDLE', stepCount: 2,
      lastModifiedTime: 1700000005000, pinned: false, unread: false
    }];
    const projects = [
      { id: 'cproj-1', name: 'CodexApp', rootPath: 'C:/repo/codex-app', shortPath: 'repo/codex-app' },
      { id: 'cproj-2', name: 'SideApp', rootPath: 'C:/repo/side-app', shortPath: 'repo/side-app' }
    ];
    client.codexListProjects = async () => ({ ok: true, projects }); client.codexListThreads = async () => ({ ok: true, projects, threads: liveThreads.map((t) => ({ ...t })) });
    client.codexAnnotateThread = async (tid, patch) => { calls.codexAnnotateThread.push({ tid, patch }); liveThreads = liveThreads.map((t) => (t.id === tid ? { ...t, ...patch } : t)); return { ok: true }; };
    client.codexForkThread = async (tid) => {
      calls.codexForkThread.push(tid);
      const forked = {
        id: 'thr-fork-1', title: '分支会话', preview: '分支', projectId: 'cproj-1', projectName: 'CodexApp', cwd: 'C:/repo/codex-app', status: 'IDLE', stepCount: 2,
        lastModifiedTime: 1700000009000, pinned: false, unread: false
      };
      liveThreads = [forked, ...liveThreads]; return { ok: true, thread: forked };
    };
    client.codexDeleteThread = async (tid) => { calls.codexDeleteThread.push(tid); liveThreads = liveThreads.filter((t) => t.id !== tid); return { ok: true, threadId: tid }; };
    let sheetCtrl = null;
    const codexCtrl = createCodexController({
      state, getRefs: () => refs, getWsClient: () => client, canSteer: () => true, getLayoutMode: () => 'desktop', applyLayoutAttrs: () => {}, getMobileHistory: () => null,
      getViewerCtrl: () => h.viewerCtrl, getConvoActionSheet: () => sheetCtrl, setActionNotice: (msg) => { state.actionNotice = msg; },
      renderWorkspace: () => { codexCtrl.renderTopStatus(); codexCtrl.renderOverview(); codexCtrl.renderFilterChips(); codexCtrl.renderSidebarList(); codexCtrl.renderTimeline(); },
      renderMoreMenu: () => h.moreCtrl.render()
    });
    const actions = createConvoActionHandlers({
      state, getWsClient: () => client, canSteer: () => true, getActiveEngine: () => state.activeEngine, getCodexCtrl: () => codexCtrl, createIdempotencyKey: () => 'idem-1',
      setActionNotice: (msg) => { state.actionNotice = msg; }, syncComposerControls: () => codexCtrl.syncComposerControls(), renderDetailTimeline: () => codexCtrl.renderTimeline(),
      fetchAndRenderSnapshot: () => {}, refreshAllData: () => {}
    });
    sheetCtrl = createConvoActionSheetController({
      state, getRefs: () => refs, canSteer: () => true, getActiveEngine: () => state.activeEngine, getCodexThreads: () => codex.threads, getCodexProjects: () => codex.projects,
      isCodexOnline: () => codexCtrl.isOnline(), handleAnnotateConvo: actions.handleAnnotateConvo, handleCopyConvoId: actions.handleCopyConvoId,
      handleCopyConvoTranscript: actions.handleCopyConvoTranscript, handleForkConvo: (cid) => codexCtrl.forkThread(cid), handleDeleteConvo: (cid) => codexCtrl.deleteThread(cid),
      handleCopyCwd: (c) => codexCtrl.copyCwd(c), isConvoUnread: (c) => codexCtrl.isThreadUnread(c), handleToggleUnread: (cid, next) => codexCtrl.toggleUnread(cid, next),
      handleMoveProject: (cid, pid) => codexCtrl.moveProject(cid, pid)
    });
    state.activeEngine = 'codex'; await codexCtrl.refreshAll(); sheetCtrl.open('thr-1');
    query(refs.convoActionModal, '[data-act="unread"]').click(); await delay(20); deepEqual(calls.codexAnnotateThread.at(-1), { tid: 'thr-1', patch: { unread: true } });
    check(query(refs.sidebarList, '.rc-convo-dot[data-unread="true"]')); match(query(refs.sidebarList, '.rc-proj-unread-badge')?.textContent || '', /1 未读/); sheetCtrl.open('thr-1');
    query(refs.convoActionModal, '[data-act="copy-cwd"]').click(); await delay(15); equal(copiedTexts.at(-1), 'C:/repo/codex-app');
    equal(state.actionNotice, '已复制工作目录'); sheetCtrl.open('thr-1'); const copyLink = query(refs.convoActionModal, '[data-act="copy-id"]');
    match(copyLink.textContent, /复制深度链接/); copyLink.click(); await delay(15);
    equal(copiedTexts.at(-1), 'codex://threads/thr-1'); equal(state.actionNotice, '已复制深度链接'); sheetCtrl.open('thr-1');
    query(refs.convoActionModal, '[data-act="move-project"]').click(); query(refs.convoActionModal, '[data-act="move-project-item"][data-project-id="cproj-2"]').click();
    await delay(20); deepEqual(calls.codexAnnotateThread.at(-1), { tid: 'thr-1', patch: { projectId: 'cproj-2' } });
    equal(codex.threads.find((t) => t.id === 'thr-1')?.projectId, 'cproj-2'); sheetCtrl.open('thr-1'); query(refs.convoActionModal, '[data-act="fork"]').click();
    await delay(25); deepEqual(calls.codexForkThread, ['thr-1']); equal(codex.selectedThreadId, 'thr-fork-1');
    check(codex.threads.some((t) => t.id === 'thr-fork-1')); sheetCtrl.open('thr-fork-1'); query(refs.convoActionModal, '[data-act="delete"]').click();
    equal(calls.codexDeleteThread.length, 0); match(query(refs.convoActionModal, '[data-act="delete"]').textContent, /确认永久删除/);
    query(refs.convoActionModal, '[data-act="delete"]').click(); await delay(25); deepEqual(calls.codexDeleteThread, ['thr-fork-1']);
    equal(codex.threads.some((t) => t.id === 'thr-fork-1'), false); equal(codex.selectedThreadId, '');
  } finally { if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc); }
});

test('codex new chat switches immediately without waiting for pending codexListThreads, renders optimistic prompt, dedups real userMessage & streams delta', async t => {
  const dom = mountPwa(t); const newTid = 'thr-nonblocking-1'; const turnId = 'turn-nonblocking-1';
  let mh = null; const h = makeHarness(dom, { layoutMode: 'mobile', getMobileHistory: () => mh }); const { state: { codex }, codexCtrl: controller, refs, state } = h;
  mh = createMobileHistoryController({
    state, getLayoutMode: () => 'mobile', onNavigateToList: () => {}, onNavigateToDetail: () => {}, onCloseOverlays: () => {},
    onCloseModal: () => { state.newChatOpen = false; controller.renderNewChat(); }
  });
  state.activeEngine = 'codex'; codex.hostAttached = true; codex.projects = [{ id: 'cproj-1', name: 'CodexApp', rootPath: 'C:/repo/codex-app', shortPath: 'repo/codex-app' }];
  h.wsClient.codexCreateThread = async (payload) => {
    h.calls.codexCreateThread.push(payload);
    return {
      ok: true, thread: { id: newTid, title: payload.text, preview: payload.text, projectId: payload.projectId, status: 'running', isRunning: true, activeTurnId: turnId },
      turn: { id: turnId, status: 'inProgress' }
    };
  };
  h.wsClient.codexListThreads = () => new Promise(() => {});
  h.wsClient.codexFetchSnapshot = async (tid) => { h.calls.codexFetchSnapshot.push(tid); return { ok: true, activeTurnId: turnId, thread: { id: tid, isRunning: true }, steps: [], queue: [] }; };
  controller.openNewChat('cproj-1'); equal(state.newChatOpen, true); const textarea = query(refs.newChatModal, '.rc-modal-textarea');
  check(textarea); textarea.value = '首条非阻塞指令'; textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
  const submitBtn = query(refs.newChatModal, '.rc-new-chat-submit'); equal(submitBtn.disabled, false); submitBtn.click();
  await delay(25); equal(state.newChatOpen, false); check(refs.newChatModal.classList.contains('rc-hidden'));
  equal(refs.newChatModal.childElementCount, 0); equal(state.mobileView, 'detail'); equal(codex.selectedThreadId, newTid);
  equal(query(refs.timeline, '.rc-loading-shell'), null);
  const countUserMsgs = () => Array.from(queryAll(refs.timeline, '.rc-step')).filter((node) => node.textContent.includes('首条非阻塞指令')).length; equal(countUserMsgs(), 1);
  controller.handleDelta({ kind: 'codex_item', data: { threadId: newTid, turnId, phase: 'completed', item: { id: 'item-u-real', type: 'userMessage', content: [{ type: 'text', text: '首条非阻塞指令' }] } } });
  equal(countUserMsgs(), 1); equal(getCodexVisibleSteps(codex, newTid).filter((s) => s.type === 'USER_INPUT').length, 1);
  controller.handleDelta({ kind: 'codex_stream', data: { threadId: newTid, turnId, itemId: 'item-a-live', channel: 'agentMessage', delta: '实时流式回复片段' } });
  check(refs.timeline.textContent.includes('实时流式回复片段'));
});

test('applyCodexSnapshot + getCodexVisibleSteps preserves optimistic user message on empty active snapshot and keeps inProgress assistant steps streamable', () => {
  const codex = createInitialCodexState(); const tid = 'thr-opt-snap'; const turnId = 'turn-opt-1';
  codex.snapshots[tid] = {
    threadId: tid, steps: [{ itemId: 'opt-u-1', turnId, idx: 0, type: 'USER_INPUT', codexKind: 'userMessage', text: '保留乐观消息', status: 'DONE', optimistic: true }], activeTurnId: turnId,
    turnActive: true, status: 'RUNNING'
  };
  applyCodexSnapshot(codex, tid, { activeTurnId: turnId, turnActive: true, steps: [] }); let steps = getCodexVisibleSteps(codex, tid); equal(steps.length, 1);
  equal(steps[0].optimistic, true); equal(steps[0].text, '保留乐观消息');
  applyCodexSnapshot(codex, tid, {
    activeTurnId: turnId, turnActive: true,
    steps: [
      { itemId: 'u-real', turnId, type: 'userMessage', content: [{ type: 'text', text: '保留乐观消息' }] },
      { itemId: 'a-inprog', turnId, type: 'agentMessage', status: 'inProgress', text: '' }
    ]
  });
  applyCodexStreamDelta(codex, { threadId: tid, turnId, itemId: 'a-inprog', channel: 'agentMessage', delta: '流式增量不被丢弃' }); steps = getCodexVisibleSteps(codex, tid);
  const assistantStep = steps.find((s) => s.itemId === 'a-inprog'); check(assistantStep); equal(assistantStep.isStreaming, true);
  equal(assistantStep.text, '流式增量不被丢弃');
});

test('createMobileHistoryController.enterDetail uses replaceState when transitioning directly from modal state', async t => {
  const dom = mountPwa(t); const calls = []; let currentHistoryState = { rcView: 'modal', fromView: 'list', cid: '' };
  const origDesc = Object.getOwnPropertyDescriptor(dom.window, 'history');
  Object.defineProperty(dom.window, 'history', {
    configurable: true,
    value: {
      get state() { return currentHistoryState; }, pushState(st, title, url = '') { currentHistoryState = st; calls.push({ method: 'pushState', st, title, url }); },
      replaceState(st, title, url = '') { currentHistoryState = st; calls.push({ method: 'replaceState', st, title, url }); }, back() {}
    }
  });
  try {
    const mh = createMobileHistoryController({
      state: { mobileView: 'list', selectedId: '' }, getLayoutMode: () => 'mobile', onNavigateToList: () => {}, onNavigateToDetail: () => {}, onCloseOverlays: () => {},
      onCloseModal: () => {}
    });
    mh.enterDetail('thr-from-modal'); equal(calls.length, 1); equal(calls[0].method, 'replaceState');
    deepEqual(calls[0].st, { rcView: 'detail', cid: 'thr-from-modal' }); currentHistoryState = { rcView: 'list' }; mh.enterDetail('thr-from-list');
    equal(calls.length, 2); equal(calls[1].method, 'pushState'); deepEqual(calls[1].st, { rcView: 'detail', cid: 'thr-from-list' });
  } finally { if (origDesc) Object.defineProperty(dom.window, 'history', origDesc); }
});

test('CDP connected mode, draft-safe fallback to AGY, and settings-only reconnect', async t => {
  const h = makeHarness(mountPwa(t)); const { refs, state } = h; const prevList = h.wsClient.codexListThreads;
  h.wsClient.codexListThreads = async () => ({
    ...(await prevList()), hostAttached: true,
    status: { hostAttached: true, connected: true, state: 'ready', cdpPort: 9223, windowTitle: 'Codex Desktop', account: { planType: 'pro', email: 'dev@example.com' } }
  });
  h.codexCtrl.switchEngine('codex'); await delay(25); equal(refs.hostPill.textContent, 'CDP');
  equal(refs.hostPill.getAttribute('data-tone'), 'ok'); equal(refs.hostPill.getAttribute('data-connected'), 'true'); state.moreMenuOpen = true;
  h.moreCtrl.render(); check(query(refs.moreMenu, '.rc-more-hero-host')?.textContent.includes('Codex 桌面 CDP 在线 (9223)')); check(query(refs.moreMenu, '.rc-engine-seg'));
  check(refs.overviewPane.textContent.includes('Codex 账号额度')); check(refs.overviewPane.textContent.includes('Codex 桌面 CDP 状态'));
  check(refs.overviewPane.textContent.includes('CDP 已挂载')); check(refs.overviewPane.textContent.includes('9223')); check(refs.overviewPane.textContent.includes('Codex Desktop'));
  state.codex.selectedThreadId = 'thr-1'; refs.draftInput.value = '先保留这条草稿';
  h.codexCtrl.handleDelta({ kind: 'codex_status', data: { hostAttached: false, state: 'stopped', cdpPort: 9223 } }); equal(state.activeEngine, 'agy');
  equal(state.codex.draftText, '先保留这条草稿'); check(refs.engineBadge.classList.contains('rc-hidden')); check(refs.detailEngineBadge.classList.contains('rc-hidden'));
  equal(refs.overviewPane.textContent, 'AGY Overview Only'); state.moreMenuOpen = true; h.moreCtrl.render();
  match(refs.moreMenu.textContent, /尚未连接 Codex/); h.wsClient.codexStatus = async () => ({ hostAttached: true, state: 'ready' }); query(refs.moreMenu, '.rc-codex-setup-check').click();
  await delay(10); equal(state.activeEngine, 'agy'); equal(query(refs.moreMenu, '.rc-codex-setup-check'), null);
  equal(refs.engineBadge.classList.contains('rc-hidden'), false); equal(h.calls.codexReconnect, 0); query(refs.moreMenu, '[data-engine-opt="codex"]').click();
  equal(state.activeEngine, 'codex'); await delay(20);
});

test('turn_already_ended cancels steer without silent resend and allows one-click send as new message', async t => {
  const h = makeHarness(mountPwa(t)); const { state: { codex }, calls } = h; h.codexCtrl.switchEngine('codex');
  await delay(25); codex.selectedThreadId = 'thr-1'; codex.threads[0].turnActive = true;
  codex.threads[0].activeTurnId = 'turn-busy-1'; codex.busySendMode = 'steer'; h.codexCtrl.handleDraftInput('立即引导内容');
  let attempt = 0;
  h.wsClient.codexSendMessage = async (payload) => {
    attempt += 1; calls.codexSendMessage.push(payload); if (attempt === 1) throw Object.assign(new Error('turn_already_ended'), { code: 'turn_already_ended' });
    return { ok: true, mode: 'started', turn: { id: 'turn-new-2', status: 'inProgress' } };
  };
  await h.codexCtrl.sendDraft(); equal(calls.codexSendMessage.length, 1); equal(calls.codexSendMessage[0].sendMode, 'steer');
  equal(codex.draftText, '立即引导内容'); check(h.refs.actionBanner.textContent.includes('当前轮次已结束，已取消立即引导。请确认是否作为新消息发送'));
  const newMsgBtn = Array.from(queryAll(h.refs.actionBanner, 'button')).find((b) => b.textContent === '作为新消息发送'); check(newMsgBtn); newMsgBtn.click();
  await delay(25); equal(calls.codexSendMessage.length, 2); equal(calls.codexSendMessage[1].sendMode, 'auto');
  equal(calls.codexSendMessage[1].clientUserMessageId, calls.codexSendMessage[0].clientUserMessageId); equal(codex.draftText, '');
});

test('disconnect records uncertainSend, reconciles delivered message on reconnect without auto-resend, and retains draft if missing', async t => {
  const h = makeHarness(mountPwa(t)); const { state: { codex }, codexCtrl: controller, calls } = h; controller.switchEngine('codex');
  await delay(25); codex.selectedThreadId = 'thr-1'; controller.handleDraftInput('断线校验消息');
  h.wsClient.codexSendMessage = async (payload) => { calls.codexSendMessage.push(payload); throw Object.assign(new Error('ws_not_connected'), { code: 'ws_not_connected' }); };
  await controller.sendDraft(); const sentId = calls.codexSendMessage[0].clientUserMessageId; equal(codex.draftText, '断线校验消息');
  equal(codex.uncertainSendByThread['thr-1']?.clientUserMessageId, sentId); check(h.refs.actionBanner.textContent.includes('连接中断，发送结果待核对'));
  h.wsClient.codexFetchSnapshot = async (tid) => ({ ok: true, thread: { id: tid }, turns: [{ id: 't-rec-1', items: [{ id: 'u-1', type: 'userMessage', clientId: sentId, text: '断线校验消息' }] }] });
  await controller.onConnected(); equal(calls.codexSendMessage.length, 1); equal(codex.draftText, '');
  equal(codex.uncertainSendByThread['thr-1'], undefined); check(h.refs.actionBanner.textContent.includes('上一条消息已送达')); controller.handleDraftInput('断线未送达消息');
  await controller.sendDraft(); equal(calls.codexSendMessage.length, 2); h.wsClient.codexFetchSnapshot = async (tid) => ({ ok: true, thread: { id: tid }, turns: [] });
  await controller.refreshSnapshot('thr-1'); equal(calls.codexSendMessage.length, 2); equal(codex.draftText, '断线未送达消息');
  equal(h.refs.sendBtn.disabled, false);
});

test('codex_desktop_ui activeDesktopThreadId renders 桌面端停留 and requestOptionPicker renders autoResolveAtMs countdown', async t => {
  const h = makeHarness(mountPwa(t)); const { state: { codex }, codexCtrl: controller, refs } = h; controller.switchEngine('codex');
  await delay(25); controller.handleDelta({ kind: 'codex_desktop_ui', data: { hostAttached: true, cdpPort: 9223, activeDesktopThreadId: 'thr-1', windowTitle: 'Codex' } });
  check(refs.sidebarList.textContent.includes('桌面端停留'));
  codex.threads = [...codex.threads, { id: 'thr-2', title: 'Second Thread', preview: 'Second', projectId: 'p1', projectName: 'Alpha', status: 'IDLE', lastModifiedTime: Date.now() - 1000 }];
  controller.handleDelta({ kind: 'codex_status', data: { hostAttached: true, cdpPort: 9223, activeDesktopThreadId: 'thr-2', windowTitle: 'Codex' } });
  const rowsAfterSwitch = Array.from(queryAll(refs.sidebarList, '.rc-convo-item'));
  const row1 = rowsAfterSwitch.find((r) => r.textContent.includes('Alpha') || r.textContent.includes('First') || r.getAttribute('data-cid') === 'thr-1');
  const row2 = rowsAfterSwitch.find((r) => r.textContent.includes('Second Thread') || r.getAttribute('data-cid') === 'thr-2'); check(row2 && row2.textContent.includes('桌面端停留'));
  if (row1 && row1 !== row2) equal(row1.textContent.includes('桌面端停留'), false);
  controller.handleDelta({ kind: 'codex_status', data: { hostAttached: true, cdpPort: 9223, activeDesktopThreadId: '', windowTitle: 'Codex' } });
  equal(refs.sidebarList.textContent.includes('桌面端停留'), false);
  controller.handleDelta({ kind: 'codex_status', data: { hostAttached: true, cdpPort: 9223, activeDesktopThreadId: 'thr-1', windowTitle: 'Codex' } });
  controller.handleDelta({
    kind: 'codex_inbox',
    data: {
      ok: true,
      items: [{
        id: 'opt-1', threadId: 'thr-1', method: 'item/tool/requestOptionPicker', state: 'pending', title: '选项选择', question: '选择执行策略', autoResolveAtMs: Date.now() + 45_000,
        options: [{ label: '直接执行', description: '保持当前配置' }, { label: '先预览' }]
      }]
    }
  });
  equal(codex.inbox.counts.question, 1); codex.selectedThreadId = 'thr-1'; controller.renderTimeline();
  const cardText = query(refs.timeline, '.rc-codex-inline-host')?.textContent || ''; check(cardText.includes('等待你回答')); check(cardText.includes('直接执行'));
  match(cardText, /约 \d+s 后桌面自动关闭/);
});

test('ws-client preserves msg.detail on err.detail & err.data for desktop_has_unsent_draft preview in codex-controller', async t => {
  const dom = mountPwa(t); const prevFetch = globalThis.fetch; const prevWs = globalThis.WebSocket;
  let client = null;
  try {
    const kp = await globalThis.crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']); const sentFrames = []; let activeSock = null;
    class FakeWs extends TestSocket {
      constructor() {super(); activeSock = this; queueMicrotask(() => this.emit('open', {}));}
      respond(msg) {
        sentFrames.push(msg);
        if (msg.type === 'hello') { queueMicrotask(() => this.emitJson({ type: 'welcome', epoch: 'ep-draft', seq: 0 })); }
        else if (msg.type === 'req' && msg.method === 'codex.thread.send') {
          const count = sentFrames.filter((m) => m.method === 'codex.thread.send').length;
          if (count === 1) { queueMicrotask(() => this.emitJson({ type: 'res', reqId: msg.reqId, ok: false, error: 'desktop_has_unsent_draft', detail: '电脑草稿无冒号' })); }
          else if (count === 2) { queueMicrotask(() => this.emitJson({ type: 'res', reqId: msg.reqId, ok: false, error: 'desktop_has_unsent_draft: 电脑草稿：含冒号', detail: '电脑草稿：含冒号' })); }
          else { queueMicrotask(() => this.emitJson({ type: 'res', reqId: msg.reqId, ok: true, result: { ok: true, mode: 'turn_started', turn: { id: 't-ok', status: 'inProgress' } } })); }
        }
        else if (msg.type === 'req') { queueMicrotask(() => this.emitJson({ type: 'res', reqId: msg.reqId, ok: true, result: {} })); }
      }
    }
    globalThis.WebSocket = FakeWs;
    globalThis.fetch = async () => ({ ok: true, status: 200, url: 'http://localhost/api/auth/challenge', headers: { get: () => 'application/json' }, json: async () => ({ ok: true, nonce: 'nonce-draft-1' }) });
    let connected = false; client = createRemoteWsClient({ deviceId: 'dev-draft-1', privateKey: kp.privateKey }, { onWelcome: () => { connected = true; } });
    for (let i = 0; i < 40 && !connected; i += 1) await delay(10);
    equal(connected, true); check(activeSock);
    await assert.rejects(() => client.codexSendMessage({ threadId: 'thr-1', text: '测试 1' }), (err) => err.code === 'desktop_has_unsent_draft' && err.detail === '电脑草稿无冒号' && err.data?.detail === '电脑草稿无冒号');
    const h = makeHarness(dom); h.wsClient.codexSendMessage = client.codexSendMessage; h.codexCtrl.switchEngine('codex');
    await delay(25); h.state.codex.selectedThreadId = 'thr-1'; h.codexCtrl.handleDraftInput('手机发送内容');
    await h.codexCtrl.sendDraft(); equal(h.refs.actionBanner.classList.contains('rc-hidden'), false); check(h.refs.actionBanner.textContent.includes('电脑草稿：含冒号'));
    const confirmBtn = Array.from(queryAll(h.refs.actionBanner, 'button')).find((b) => b.textContent === '确认继续发送'); check(confirmBtn); confirmBtn.click();
    await delay(25); equal(h.state.codex.draftText, ''); const thirdSend = sentFrames.filter((m) => m.method === 'codex.thread.send')[2];
    equal(thirdSend?.params?.forceIgnoreDesktopDraft, true);
  } finally { client?.dispose?.(); globalThis.fetch = prevFetch; globalThis.WebSocket = prevWs; }
});

test('submitNewChat enters RUNNING detail immediately with hydrated user bubble while refreshThreads runs in background', async t => {
  const h = makeHarness(mountPwa(t), { layoutMode: 'mobile' }); const { state: { codex }, refs } = h; h.state.activeEngine = 'codex';
  codex.hostAttached = true; let releaseList = null;
  h.wsClient.codexListThreads = () => new Promise((resolve) => { releaseList = () => resolve({ ok: true, threads: [{ id: 'thr-new', title: '极速新建', projectId: 'cproj-1', status: 'IDLE' }] }); });
  h.wsClient.codexFetchSnapshot = async (tid) => ({ ok: true, activeTurnId: 'turn-1', thread: { id: tid, isRunning: true }, steps: [], queue: [] }); h.codexCtrl.openNewChat('cproj-1');
  const textarea = query(refs.newChatModal, '.rc-modal-textarea'); check(textarea); textarea.value = '极速新建会话提示词';
  textarea.dispatchEvent(new window.Event('input', { bubbles: true })); const submitBtn = query(refs.newChatModal, '.rc-new-chat-submit'); check(submitBtn);
  equal(submitBtn.disabled, false); submitBtn.click(); await delay(20);
  equal(codex.selectedThreadId, 'thr-new'); equal(h.state.mobileView, 'detail'); const topThread = codex.threads[0];
  equal(topThread?.id, 'thr-new'); equal(topThread?.status, 'RUNNING'); equal(topThread?.isRunning, true);
  equal(topThread?.turnActive, true); equal(codex.snapshots['thr-new']?.hydrated, true); check(refs.timeline.textContent.includes('极速新建会话提示词'));
  equal(query(refs.timeline, '.rc-loading-shell'), null); releaseList?.(); await Promise.resolve();
});

test('unhydrated thread shell triggers AGY loading skeleton during snapshot fetch, then reveals history', async t => {
  const h = makeHarness(mountPwa(t), { layoutMode: 'mobile' }); const { state: { codex }, refs } = h; h.state.activeEngine = 'codex';
  codex.threads = [{ id: 'thr-hist', title: '历史加载会话', projectId: 'cproj-1', status: 'IDLE', stepCount: 4 }];
  h.codexCtrl.handleDelta({ kind: 'codex_item', data: { threadId: 'thr-hist', event: 'item/completed', item: { id: 'bg-s1', role: 'system', text: '' } } });
  equal(codex.snapshots['thr-hist']?.hydrated, false); let resolveSnap = null; h.wsClient.codexFetchSnapshot = () => new Promise((r) => { resolveSnap = r; });
  const selPromise = h.codexCtrl.selectThread('thr-hist'); await Promise.resolve(); equal(codex.loadingSnapshot, true);
  check(query(refs.timeline, '.rc-loading-shell')); equal(query(refs.timeline, '.rc-empty-title'), null);
  resolveSnap({
    ok: true, activeTurnId: '', thread: { id: 'thr-hist', isRunning: false, stepCount: 2 },
    steps: [{ type: 'USER_INPUT', itemId: 'u1', text: '历史问题 A' }, { type: 'PLANNER_RESPONSE', itemId: 'a1', text: '历史回复 B' }]
  });
  await selPromise; await delay(10); equal(codex.loadingSnapshot, false);
  equal(codex.snapshots['thr-hist']?.hydrated, true); equal(query(refs.timeline, '.rc-loading-shell'), null); check(refs.timeline.textContent.includes('历史问题 A'));
  check(refs.timeline.textContent.includes('历史回复 B'));
});

test('markdown path recognition & viewer-drawer openFilePreview handle images, markdown, >256KB text & binary with codex provider', async t => {
  const dom = mountPwa(t); const prevFetch = globalThis.fetch; const ticketReqs = [];
  try {
    const previews = [], downloads = [];
    const mdEl = renderSafeMarkdown('图 ![截图](C:\\work\\pic.png) 与 [文档](file:///C:/work/guide.md#L5) 与 `C:\\work\\main.ts` 及 /var/log/run.log 结束', { onPreviewFile: (fp, lbl) => previews.push({ fp, lbl }), onDownloadFile: (fp) => downloads.push(fp) });
    const pvBtns = queryAll(mdEl, '.rc-md-file-dl.is-preview'); const dlBtns = queryAll(mdEl, '.rc-md-file-dl.is-dl-icon'); equal(pvBtns.length, 4);
    equal(dlBtns.length, 4); pvBtns.forEach((b) => b.click()); dlBtns.forEach((b) => b.click());
    deepEqual(previews.map((x) => x.fp), ['C:\\work\\pic.png', 'file:///C:/work/guide.md#L5', 'C:\\work\\main.ts', '/var/log/run.log']); equal(downloads.length, 4);
    const h = makeHarness(dom); const { refs } = h; h.state.activeEngine = 'codex';
    h.wsClient.requestDownloadTicket = async (opts) => {
      ticketReqs.push(opts); if (String(opts.filePath).endsWith('.png')) return { url: '/api/files/download?t=img', fileName: 'pic.png', mimeType: 'image/png', bytes: 1200 };
      if (String(opts.filePath).endsWith('.md')) return { url: '/api/files/download?t=md', fileName: 'guide.md', mimeType: 'text/markdown', bytes: 24 };
      if (String(opts.filePath).endsWith('.log')) return { url: '/api/files/download?t=log', fileName: 'big.log', mimeType: 'text/plain', bytes: 300 * 1024 };
      return { url: '/api/files/download?t=bin', fileName: 'arch.zip', mimeType: 'application/zip', bytes: 4096 };
    };
    globalThis.fetch = async (url) => { if (String(url).includes('t=md')) return { ok: true, text: async () => '# 标题\n\n正文 **粗体**' }; return { ok: true, text: async () => 'A'.repeat(270 * 1024) }; };
    await h.viewerCtrl.openFilePreview({ cascadeId: 'thr-1', filePath: 'C:\\work\\pic.png', provider: 'codex' }); equal(h.state.viewer.tab, 'file');
    check(query(refs.viewerDrawer, '.rc-viewer-preview-img')?.getAttribute('src')?.includes('t=img')); equal(ticketReqs[0].provider, 'codex'); equal(ticketReqs[0].inline, true);
    await h.viewerCtrl.openFilePreview({ cascadeId: 'thr-1', filePath: 'C:\\work\\guide.md', provider: 'codex' });
    check(query(refs.viewerDrawer, '.rc-viewer-md .rc-md-h')?.textContent?.includes('标题'));
    await h.viewerCtrl.openFilePreview({ cascadeId: 'thr-1', filePath: '/var/log/big.log', provider: 'codex' });
    check(query(refs.viewerDrawer, '.rc-viewer-warn')?.textContent?.includes('256 KB')); equal(query(refs.viewerDrawer, '.rc-viewer-code-pre')?.textContent?.length, 256 * 1024);
    await h.viewerCtrl.openFilePreview({ cascadeId: 'thr-1', filePath: 'C:\\work\\arch.zip', provider: 'codex' }); check(query(refs.viewerDrawer, '.rc-viewer-bin-card'));
    await downloadRemoteFile({ wsClient: h.wsClient, cascadeId: 'thr-1', filePath: 'C:\\work\\arch.zip', provider: 'codex' }); const lastTicket = ticketReqs[ticketReqs.length - 1];
    equal(lastTicket.provider, 'codex'); equal(lastTicket.inline, undefined);
  } finally { globalThis.fetch = prevFetch; }
});

test('Codex 单条排队消息可在队列栏和管理弹窗立即引导，失败保留编辑内容', async t => {
  const h = makeHarness(mountPwa(t), { layoutMode: 'mobile' }); const { codexCtrl: controller } = h; controller.switchEngine('codex');
  await delay(20); const c = h.state.codex, tid = 'thr-1', bar = h.refs.codexQueueBar; c.selectedThreadId = tid;
  c.busySendMode = 'queue'; const item = { id: 'q1', text: '请继续' }; c.queuesByThread[tid] = [item];
  controller.syncComposerControls(); equal(query(bar, '.is-primary')?.textContent, '立即执行');
  applyCodexTurnEvent(c, { threadId: tid, phase: 'started', turn: { id: 'turn-live', status: 'inProgress' } }); controller.syncComposerControls(); const calls = [];
  h.wsClient.codexQueueSteer = async (...args) => { calls.push(args); if (calls.length === 2) throw new Error('turn_already_ended'); return { mode: 'steered', items: [] }; };
  const quick = query(bar, '.is-primary'); equal(quick.textContent, '立即引导'); quick.click();
  quick.click(); await new Promise((r) => setImmediate(r)); deepEqual(calls, [[tid, 'q1', { expectedTurnId: 'turn-live', text: undefined }]]);
  equal(bar.childElementCount, 0); c.queuesByThread[tid] = [item]; controller.syncComposerControls();
  Array.from(queryAll(bar, 'button')).find((b) => b.textContent === '管理').click(); const doc = document, modal = query(doc, '.rc-codex-queue-modal');
  const action = query(modal, '.rc-codex-q-start.is-primary'); equal(action.textContent, '立即引导'); check(!action.classList.contains('rc-hidden'));
  const editor = query(modal, 'textarea'); editor.value = '已切换权限，请继续'; editor.dispatchEvent(new window.Event('input'));
  action.click(); await new Promise((r) => setImmediate(r)); match(query(modal, '.rc-codex-q-status').textContent, /当前轮次已结束/);
  equal(editor.value, '已切换权限，请继续'); deepEqual(c.queuesByThread[tid], [item]); action.click();
  await new Promise((r) => setImmediate(r)); deepEqual(calls[2], [tid, 'q1', { expectedTurnId: 'turn-live', text: '已切换权限，请继续' }]); equal(query(doc, '.rc-codex-queue-modal'), null);
  deepEqual(c.queuesByThread[tid], []); equal(c.busySendMode, 'queue');
});

test('Mobile queue edits and previews attachments per row, keeps image-only rows, and retains selection on merge error', async () => {
  await withDom(async ({ window }) => {
    const previews = [], updates = [];
    const items = [
      { id: 'q1', input: [{ type: 'text', text: '日志\n\n[已上传附件]\n- detail.log: C:\\work\\detail.log' }, { type: 'localImage', path: 'C:\\work\\x.png' }] },
      { id: 'q2', input: [{ type: 'localImage', path: 'C:\\work\\y.png' }] }
    ];
    const previous = globalThis.FileReader; const previousFetch = globalThis.fetch; globalThis.FileReader = window.FileReader;
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: true, fileName: 'info.txt', hostPath: 'C:\\work\\info.txt' }) });
    const modal = openCodexQueueModal({
      items, canWrite: true, initialSelectAll: true,
      attachments: {
        cascadeId: 'th-1', provider: 'codex', max: 6, viewer: { openFilePreview: (o) => previews.push(o) },
        wsClient: { requestUploadTicket: async (opts) => { equal(opts.provider, 'codex'); return { url: '/upload' }; } }
      },
      onUpdateItem: (item, text, edit) => {
        updates.push({ id: item.id, text, edit }); const input = item.input.filter((p) => p.type !== 'text');
        for (const added of edit.imageEdit?.add || []) input.push({ type: 'localImage', path: added.name }); items[0] = { id: item.id, input: [{ type: 'text', text }, ...input] };
        return { items };
      },
      onMergeSendItems: () => { throw new Error('断线'); }
    });
    try {
      const rows = queryAll(window.document, '.rc-codex-queue-item'); equal(rows[0].querySelector('textarea').value, '日志'); equal(rows[1].querySelector('textarea').value, '');
      rows[0].querySelector('[aria-label="预览 detail.log"]').click(); rows[1].querySelector('[aria-label="预览 y.png"]').click();
      deepEqual(previews.map((p) => p.filePath), ['C:\\work\\detail.log', 'C:\\work\\y.png']); rows[0].querySelector('[aria-label="移除 detail.log"]').click(); await delay(10);
      deepEqual(updates[0], { id: 'q1', text: '日志', edit: { replaceFiles: true } }); equal(rows[0].querySelectorAll('.rc-codex-q-chip').length, 1);
      const picker = rows[0].querySelector('input[type=file]');
      Object.defineProperty(picker, 'files', { value: [new window.File(['abc'], 'add.png', { type: 'image/png' }), new window.File(['123'], 'info.txt', { type: 'text/plain' })] });
      picker.dispatchEvent(new window.Event('change')); for (let n = 0; n < 50 && updates.length < 2; n++) await delay(10);
      equal(updates[1].edit.imageEdit.add[0].dataBase64, 'YWJj'); equal(updates[1].text, '日志\n\n[已上传附件]\n- info.txt: C:\\work\\info.txt');
      equal(rows[0].querySelectorAll('.rc-codex-q-chip').length, 3); equal(rows[1].querySelectorAll('.rc-codex-q-chip').length, 1);
      query(window.document, '.rc-codex-q-merge-btn').click(); await delay(10); match(query(window.document, '.rc-codex-q-status').textContent, /断线/);
      equal(queryAll(window.document, '.rc-codex-q-check:checked').length, 2);
    } finally { modal.close(); globalThis.fetch = previousFetch; if (previous === undefined) delete globalThis.FileReader; else globalThis.FileReader = previous; }
  });
});

test('Beautified queue bar renders up to 2 numbered rows + overflow hint and openCodexQueueModal supports reorder/edit/start/delete', async t => {
  const h = makeHarness(mountPwa(t)); h.codexCtrl.switchEngine('codex'); await delay(20);
  h.state.codex.selectedThreadId = 'thr-1'; h.state.codex.queuesByThread['thr-1'] = [{ id: 'q1', text: '第一条待发任务' }, { id: 'q2', text: '第二条待发任务' }, { id: 'q3', text: '第三条待发任务' }];
  h.codexCtrl.syncComposerControls(); const qBar = h.refs.codexQueueBar; check(query(qBar, '.rc-codex-q-dot'));
  check(qBar.textContent.includes('待发队列')); check(qBar.textContent.includes('3 条')); const rows = queryAll(qBar, '.rc-codex-queue-row');
  equal(rows.length, 2); check(rows[0].textContent.includes('#1') && rows[0].textContent.includes('第一条待发任务'));
  check(rows[1].textContent.includes('#2') && rows[1].textContent.includes('第二条待发任务')); check(qBar.textContent.includes('还有 1 条待发')); const ops = [];
  const modal = openCodexQueueModal({
    threadTitle: '测试队列', items: h.state.codex.queuesByThread['thr-1'], isBusy: false, canWrite: true, onReorderItems: async (ids) => { ops.push(['reorder', ids]); },
    onUpdateItem: async (it, txt) => { ops.push(['update', it.id, txt]); }, onDeleteItem: async (it) => { ops.push(['delete', it.id]); },
    onStartItem: async (it) => { ops.push(['start', it.id]); }
  });
  const modalEl = query(document, '.rc-codex-queue-modal'); check(modalEl); check(modalEl.textContent.includes('#1 下一条发送'));
  check(modalEl.textContent.includes('#2 排队中')); const itemsEls = () => Array.from(queryAll(modalEl, '.rc-codex-queue-item'));
  itemsEls()[1].querySelector('button[aria-label="上移"]')?.click(); await delay(15); deepEqual(ops[0], ['reorder', ['q2', 'q1', 'q3']]);
  const editor0 = itemsEls()[0].querySelector('textarea'); editor0.value = '已修改的队首任务'; Array.from(itemsEls()[0].querySelectorAll('button')).find((b) => b.textContent === '保存')?.click();
  await delay(15); deepEqual(ops[1], ['update', 'q2', '已修改的队首任务']); Array.from(itemsEls()[1].querySelectorAll('button')).find((b) => b.textContent === '删除')?.click();
  await delay(15); deepEqual(ops[2], ['delete', 'q1']); Array.from(itemsEls()[0].querySelectorAll('button')).find((b) => b.textContent === '立即执行')?.click();
  await delay(15); deepEqual(ops[3], ['start', 'q2']); equal(query(document, '.rc-codex-queue-modal'), null);
  modal?.close?.();
});

test('Async options (delivery: async, questions: [{ title, options }]) render cleanly in both Inbox and Timeline and deduplicate live pending box', async t => {
  const h = makeHarness(mountPwa(t)); h.codexCtrl.switchEngine('codex'); await delay(20);
  const asyncItem = {
    id: 'async-1', requestId: 'async-1', threadId: 'thr-1', itemId: 'item-async-2', method: 'item/agentMessage/asyncQuestion', state: 'pending', title: '测试3异步询问',
    questions: [{ id: 'q_async', title: '请选择后续步骤', options: ['继续修复', { label: '先跳过', description: '稍后处理' }] }]
  };
  const submitted = []; const card = renderCodexRequestCard(asyncItem, { canWrite: true, onSubmitAnswer: (it, ans) => submitted.push({ id: it.id, ans }) });
  equal(query(card, '.rc-inbox-kind-pill')?.textContent, '可补充回答'); equal(query(card, '.rc-inbox-kind-pill')?.getAttribute('data-tone'), 'info');
  check(card.textContent.includes('请选择后续步骤')); const optBtns = queryAll(card, '.rc-codex-opt-btn'); equal(optBtns.length, 2);
  check(query(card, 'input.rc-rename-input')); optBtns[0].click(); Array.from(queryAll(card, 'button')).find((b) => b.textContent === '提交回答')?.click();
  deepEqual(submitted, [{ id: 'async-1', ans: { q_async: { answers: ['继续修复'] } } }]);
  h.wsClient.codexFetchSnapshot = async (tid) => ({
    ok: true, activeTurnId: '', thread: { id: tid, isRunning: false },
    steps: [
      { itemId: 'u-hist', type: 'userMessage', content: [{ type: 'text', text: '测试3' }] },
      { itemId: 'item-async-hist', type: 'agentMessage', text: 'Turn 2 回复正文', delivery: 'async', questions: [{ title: '历史交互问题', options: ['方案 A', { label: '方案 B' }] }] }
    ],
    queue: []
  });
  await h.codexCtrl.selectThread('thr-1'); await delay(25); const asyncNote = query(h.refs.timeline, '.rc-codex-async-note');
  check(asyncNote); check(asyncNote.textContent.includes('交互选项（历史记录）')); check(asyncNote.textContent.includes('历史交互问题'));
  const chips = Array.from(queryAll(asyncNote, '.rc-codex-async-chip')).map((n) => n.textContent); deepEqual(chips, ['方案 A', '方案 B']); query(asyncNote, '.rc-codex-async-chip')?.click();
  equal(h.state.codex.draftText, '方案 A'); const stepCard = document.createElement('div'); stepCard.className = 'rc-step';
  decorateCodexStepCard(stepCard, { itemId: 'item-async-2', codexAsyncQuestions: [{ title: '重复提示', options: ['X'] }] }, { threadId: 'thr-1', pendingRequests: [asyncItem] });
  equal(query(stepCard, '.rc-codex-async-note'), null);
});

test('File preview UX renders compact liquid-glass sheet without fake tab, supports footer close, image zoom, backdrop guard & swipe-down close', async t => {
  const dom = mountPwa(t); const prevFetch = globalThis.fetch;
  try {
    const h = makeHarness(dom, { layoutMode: 'mobile' }); const { state } = h; state.activeEngine = 'codex';
    h.wsClient.requestDownloadTicket = async ({ filePath }) => String(filePath).endsWith('.png') ? { url: '/api/files/download?t=img', fileName: 'shot.png', mimeType: 'image/png', bytes: 2048 } : { url: '/api/files/download?t=md', fileName: 'README.md', mimeType: 'text/markdown', bytes: 128 };
    globalThis.fetch = async () => ({ ok: true, text: async () => '# 文档\n\n内容' });
    await h.viewerCtrl.openFilePreview({ cascadeId: 'thr-1', filePath: 'C:\\repo\\docs\\README.md', provider: 'codex' }); const drawer = h.refs.viewerDrawer;
    const sheet = query(drawer, '.rc-viewer-sheet.is-file-preview'); const backdrop = query(drawer, '.rc-viewer-backdrop.is-file-preview'); check(backdrop);
    check(sheet); equal(query(drawer, '.rc-viewer-tabs'), null); equal(query(drawer, '[data-rc-viewer-tab="file"]'), null);
    equal(query(drawer, '.rc-viewer-body .rc-viewer-meta-row'), null); check(query(sheet, '.rc-viewer-grabber')); equal(query(sheet, '.rc-vf-tag')?.textContent, 'MD');
    equal(query(sheet, '.rc-vf-t')?.textContent, 'README.md'); match(query(sheet, '.rc-vf-sub')?.textContent || '', /128 B/); const foot = query(sheet, '.rc-viewer-foot');
    check(foot); deepEqual(Array.from(queryAll(foot, '.rc-vf-acts .rc-btn')).map((b) => b.textContent), ['复制内容', '复制路径', '下载']); const closeFoot = query(foot, '.rc-viewer-close-foot');
    check(closeFoot); closeFoot.click(); equal(state.viewer.open, false);
    equal(drawer.classList.contains('rc-hidden'), true); await h.viewerCtrl.openFilePreview({ cascadeId: 'thr-1', filePath: 'C:\\repo\\media\\shot.png', provider: 'codex' });
    deepEqual(Array.from(queryAll(drawer, '.rc-viewer-foot .rc-vf-acts .rc-btn')).map((b) => b.textContent), ['复制路径', '下载']); const pvBox = query(drawer, '.rc-viewer-preview-box');
    const pvImg = query(drawer, '.rc-viewer-preview-img'); equal(pvBox?.classList.contains('is-zoomed'), false); pvImg.click();
    equal(pvBox?.classList.contains('is-zoomed'), true); pvImg.click(); equal(pvBox?.classList.contains('is-zoomed'), false);
    const sheetNow = query(drawer, '.rc-viewer-sheet.is-file-preview'); const backdropNow = query(drawer, '.rc-viewer-backdrop.is-file-preview');
    pvBox.dispatchEvent(new window.Event('pointerdown', { bubbles: true })); backdropNow.click(); equal(state.viewer.open, true);
    const touchEvt = (type, y) => Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), { touches: type === 'touchend' ? [] : [{ clientX: 120, clientY: y }], changedTouches: [{ clientX: 120, clientY: y }] });
    const grabber = query(sheetNow, '.rc-viewer-grabber'); grabber.dispatchEvent(touchEvt('touchstart', 100)); grabber.dispatchEvent(touchEvt('touchmove', 130));
    equal(sheetNow.style.transform, 'translateY(30px)'); grabber.dispatchEvent(touchEvt('touchend', 130)); equal(state.viewer.open, true);
    equal(sheetNow.style.transform, ''); grabber.dispatchEvent(touchEvt('touchstart', 100)); grabber.dispatchEvent(touchEvt('touchmove', 190));
    equal(sheetNow.style.transform, 'translateY(90px)'); grabber.dispatchEvent(touchEvt('touchend', 190)); equal(state.viewer.open, false);
    equal(drawer.classList.contains('rc-hidden'), true);
  } finally { globalThis.fetch = prevFetch; }
});

test('codex send timeout auto-reconciles on live turn/started and codex_stream patches active card in-place without rebuilding history DOM', async t => {
  const h = makeHarness(mountPwa(t), { layoutMode: 'mobile' }); const { state: { codex }, codexCtrl: controller, refs } = h; controller.switchEngine('codex');
  await delay(20); codex.selectedThreadId = 'thr-1';
  applyCodexSnapshot(codex, 'thr-1', { hydrated: true, steps: [{ idx: 0, itemId: 'hist-u1', type: 'USER_INPUT', status: 'DONE', text: '历史问题' }] }); controller.renderTimeline();
  const footerBefore = refs.composerFooter.firstElementChild; controller.handleDraftInput('测试2发消息'); equal(codex.draftText, '测试2发消息');
  equal(refs.sendBtn.disabled, false); equal(refs.composerFooter.firstElementChild, footerBefore);
  h.wsClient.codexSendMessage = async () => { throw Object.assign(new Error('codex_request_timeout:turn/start'), { code: 'codex_request_timeout' }); }; await controller.sendDraft();
  equal(h.state.actionError, ''); check(codex.uncertainSendByThread['thr-1']); equal(codex.draftText, '测试2发消息');
  controller.handleDelta({ kind: 'codex_turn', data: { threadId: 'thr-1', phase: 'started', turn: { id: 't-live-2', status: 'inProgress' } } });
  equal(codex.uncertainSendByThread['thr-1'], undefined); equal(codex.draftText, ''); check(refs.actionBanner.textContent.includes('已送达'));
  controller.handleDelta({ kind: 'codex_stream', data: { threadId: 'thr-1', turnId: 't-live-2', itemId: 'msg-s1', channel: 'agent_text', delta: '第一段' } });
  const histCardBefore = query(refs.timeline, '[data-codex-step-key="hist-u1"]'); const streamCardBefore = query(refs.timeline, '[data-codex-step-key="msg-s1"]');
  check(histCardBefore && streamCardBefore); check(streamCardBefore.textContent.includes('第一段'));
  controller.handleDelta({ kind: 'codex_stream', data: { threadId: 'thr-1', turnId: 't-live-2', itemId: 'msg-s1', channel: 'agent_text', delta: ' 第二段' } });
  equal(query(refs.timeline, '[data-codex-step-key="hist-u1"]'), histCardBefore); equal(query(refs.timeline, '[data-codex-step-key="msg-s1"]'), streamCardBefore);
  check(streamCardBefore.textContent.includes('第一段 第二段'));
});

test('Composer attachment strip click-to-preview works for images & uploaded files in both AGY and Codex without interfering with remove', async t => {
  const h = makeHarness(mountPwa(t), { layoutMode: 'mobile' }); const { codexCtrl: controller, refs, state } = h; const realViewerState = createInitialViewerState();
  state.viewer = realViewerState;
  const realViewerCtrl = createViewerController({
    state, getHostEl: () => refs.viewerDrawer, getWsClient: () => ({ async requestDownloadTicket() { return { ok: true, url: '/api/dl?t=1' }; } }), canSteer: () => true,
    getActiveEngine: () => state.activeEngine
  });
  const previewCalls = []; const origOpen = realViewerCtrl.openFilePreview; realViewerCtrl.openFilePreview = async (opts) => { previewCalls.push(opts); return origOpen(opts); };
  h.viewerCtrl.openFilePreview = realViewerCtrl.openFilePreview; const imgUrl = 'data:image/jpeg;base64,AAAA'; controller.switchEngine('codex');
  await controller.refreshAll(); await controller.selectThread('thr-1');
  state.codex.draftMedia = [
    { id: 'img-1', kind: 'image', name: '14313.jpg', mimeType: 'image/jpeg', dataBase64: 'AAAA', previewUrl: imgUrl, sizeBytes: 109_568 },
    { id: 'file-1', kind: 'file', name: 'notes.md', hostPath: 'C:/repo/codex-app/notes.md', sizeBytes: 2048 },
    { id: 'file-up', kind: 'file', name: 'uploading.pdf', uploading: true, sizeBytes: 4096 }
  ];
  controller.syncComposerControls(); const chips = Array.from(queryAll(refs.mediaStrip, '.rc-media-chip')); equal(chips.length, 3);
  equal(chips[0].classList.contains('is-previewable'), true); equal(chips[1].classList.contains('is-previewable'), true); equal(chips[2].classList.contains('is-previewable'), false);
  equal(chips[2].querySelector('.rc-media-preview-btn'), null); chips[0].querySelector('.rc-media-preview-btn').click(); await delay(10);
  equal(previewCalls.length, 1); equal(previewCalls[0].provider, 'codex'); equal(previewCalls[0].title, '14313.jpg');
  equal(previewCalls[0].url, imgUrl); equal(state.viewer.open, true); equal(state.viewer.tab, 'file');
  equal(query(refs.viewerDrawer, '.rc-viewer-preview-img')?.getAttribute('src'), imgUrl); match(refs.viewerDrawer.textContent, /14313\.jpg/);
  match(refs.viewerDrawer.textContent, /107 KB/); realViewerCtrl.close(); equal(state.viewer.open, false);
  const countBeforeRemove = previewCalls.length; query(refs.mediaStrip, '.rc-media-chip .rc-media-rm').click(); equal(state.codex.draftMedia.length, 2);
  equal(previewCalls.length, countBeforeRemove); query(refs.mediaStrip, '.rc-media-chip.is-file .rc-media-preview-btn').click(); await delay(10);
  equal(previewCalls.at(-1)?.filePath, 'C:/repo/codex-app/notes.md'); equal(previewCalls.at(-1)?.provider, 'codex'); realViewerCtrl.close();
  state.activeEngine = 'agy'; state.selectedId = '11111111-1111-4111-8111-111111111111';
  const agyMedia = [{ id: 'agy-1', name: 'screen.png', mimeType: 'image/png', dataBase64: 'AAAA', previewUrl: 'data:image/png;base64,AAAA', sizeBytes: 51_200 }]; let removedId = '';
  renderMediaPreviewStrip(refs.mediaStrip, agyMedia, {
    onRemove: (id) => { removedId = id; },
    onPreview: (item) => realViewerCtrl.openFilePreview({ cascadeId: state.selectedId, filePath: item.previewUrl, url: item.previewUrl, title: item.name, bytes: item.sizeBytes })
  });
  query(refs.mediaStrip, '.rc-media-preview-btn').click(); await delay(10); equal(state.viewer.open, true);
  equal(query(refs.viewerDrawer, '.rc-viewer-preview-img')?.getAttribute('src'), 'data:image/png;base64,AAAA'); realViewerCtrl.close(); query(refs.mediaStrip, '.rc-media-rm').click();
  equal(removedId, 'agy-1'); equal(state.viewer.open, false); const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'remote', 'pwa', 'src', 'app.mjs'), 'utf8');
  match(appSrc, /renderMediaPreviewStrip\(refs\.mediaStrip, state\.draftMedia,[\s\S]{0,400}onPreview:/);
  match(appSrc, /maxMediaCount:\s*normalizeMaxAttachments\(state\.maxAttachments\)/);
});

test('renderNewChatModal renders animated spinner, shimmer sheen, pulsing dots & top progress bar when busy (shared by AGY & Codex)', async t => {
  mountPwa(t); const host = document.createElement('div'); document.body.appendChild(host);
  renderNewChatModal(host, { open: true, online: true, promptText: '新任务', busy: false }); const card = query(host, '.rc-modal-card');
  const submitBtn = query(host, '.rc-new-chat-submit'); const spinner = query(submitBtn, '.rc-submit-spinner'); const label = query(submitBtn, '.rc-submit-label');
  const dots = query(submitBtn, '.rc-submit-dots'); const busyBar = query(card, '.rc-modal-busy-bar'); equal(card.getAttribute('data-busy'), 'false');
  equal(submitBtn.getAttribute('data-busy'), 'false'); equal(submitBtn.getAttribute('aria-busy'), 'false'); equal(submitBtn.disabled, false);
  equal(label.textContent, '开始对话'); equal(spinner.classList.contains('rc-hidden'), true); equal(dots.classList.contains('rc-hidden'), true);
  equal(busyBar.classList.contains('rc-hidden'), true); renderNewChatModal(host, { open: true, online: true, promptText: '新任务', busy: true });
  equal(card.getAttribute('data-busy'), 'true'); equal(submitBtn.getAttribute('data-busy'), 'true'); equal(submitBtn.getAttribute('aria-busy'), 'true');
  equal(submitBtn.disabled, true); equal(label.textContent, '正在启动'); equal(label.textContent.includes('…'), false);
  equal(spinner.classList.contains('rc-hidden'), false); equal(dots.classList.contains('rc-hidden'), false); equal(queryAll(dots, '.rc-submit-dot').length, 3);
  equal(busyBar.classList.contains('rc-hidden'), false); renderNewChatModal(host, { open: true, online: true, promptText: '新任务', busy: false });
  equal(submitBtn.getAttribute('data-busy'), 'false'); equal(label.textContent, '开始对话'); equal(spinner.classList.contains('rc-hidden'), true);
  equal(dots.classList.contains('rc-hidden'), true); equal(busyBar.classList.contains('rc-hidden'), true);
});
