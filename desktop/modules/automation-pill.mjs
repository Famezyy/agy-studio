/**
 * Global Automation Broker Active-Task HUD (#ag-automation-hud) and
 * Short-Lived Approval / Human-Takeover Banner (#ag-automation-approval).
 * Global across conversations (never cleared on route switch), Pure-DOM only.
 */
import {
  appendNode, bindEvent, unbindEvent, writeAttr, dropAttr, clear, markOwn,
  ATTR_ARIA_LABEL, UI_AG_AUTOMATION_HUD, UI_AG_AUTOMATION_APPROVAL,
} from '../core/dom.mjs';
import { makeOwnEl } from '../core/composer-dom.mjs';
import { L } from '../core/env.mjs';
import { desktopRpc } from '../../studio/shared/rpc-client.mjs';
import {
  invokeAutomationRpc,
  normalizeAutomationStatus,
  isActiveAutomationTask,
  filterActiveAutomationTasks,
  isTakeoverOrRedTask,
  selectPrimaryAutomationTask,
  getAutomationHudTone,
  formatTaskSummary,
  formatApprovalContext,
  formatCountdown,
  getApprovalActions,
  resolveApprovalViewModel,
  computeHudPollDelayMs,
} from '../../studio/shared/automation-ui.mjs';
import { createAutomationPreviewRuntime } from './automation-preview.mjs';

export {
  isActiveAutomationTask,
  isTakeoverOrRedTask,
  selectPrimaryAutomationTask,
  formatApprovalContext,
  formatCountdown,
  getApprovalActions,
};

const HUD_ID = UI_AG_AUTOMATION_HUD;
const APPROVAL_ID = UI_AG_AUTOMATION_APPROVAL;

export function createAutomationPillRuntime({
  rpcClient = desktopRpc,
  now = Date.now,
  preview = null,
} = {}) {
  const getDoc = () => globalThis.document;
  const getWin = () => globalThis.window;
  let dead = false;
  let inFlight = false;
  let repoll = false;
  let polledOnce = false;
  let busy = false;
  let tid = 0;
  let nextAt = 0;
  let tasks = [];
  let pendingApprovals = [];

  let hudEl = null;
  let hudCountEl = null;
  let hudSummaryEl = null;
  let hudPreviewBtn = null;
  let hudStopAllBtn = null;
  let approvalEl = null;
  let approvalSig = '';
  let approvalTtlEl = null;

  const ownPreview = !preview;
  const previewCtrl = preview || createAutomationPreviewRuntime({
    rpcClient,
    now,
    onStop: (taskId) => stopTask(taskId, 'desktop_preview_stop'),
    onOpenChange: () => { if (!dead) syncHud(); },
  });

  const clearTimer = () => {
    if (tid) {
      clearTimeout(tid);
      tid = 0;
    }
    nextAt = 0;
  };

  const getActiveTasks = () => filterActiveAutomationTasks(tasks);

  const computeDelay = () => computeHudPollDelayMs({
    dead,
    hidden: Boolean(getDoc()?.hidden),
    activeCount: getActiveTasks().length,
    pendingCount: pendingApprovals.length,
  });

  const schedule = () => {
    const ms = computeDelay();
    if (!ms) {
      clearTimer();
      return;
    }
    const target = now() + ms;
    // Non-starving timer: never push back an earlier pending poll.
    if (tid && nextAt > 0 && nextAt <= target) return;
    clearTimer();
    nextAt = target;
    tid = setTimeout(() => {
      tid = 0;
      nextAt = 0;
      void poll();
    }, ms);
  };

  const removeHud = () => {
    hudEl?.remove();
    hudEl = hudCountEl = hudSummaryEl = hudPreviewBtn = hudStopAllBtn = null;
  };

  const removeApproval = () => {
    approvalEl?.remove();
    approvalEl = approvalTtlEl = null;
    approvalSig = '';
  };

  async function runAction(action, payload) {
    if (dead || busy) return;
    busy = true;
    syncAll();
    try {
      await invokeAutomationRpc(rpcClient, action, payload);
    } catch { /* re-poll reconciles state */ } finally {
      busy = false;
      if (!dead) void poll(true);
    }
  }

  const stopAll = (reason = 'desktop_stop_all') => runAction('automation.task.stopAll', { reason });
  const stopTask = (taskId, reason = 'desktop_stop') => (
    taskId ? runAction('automation.task.stop', { taskId, reason }) : Promise.resolve()
  );
  const decideApproval = (approvalId, decision, allowForTask = false) => (
    approvalId
      ? runAction(
        'automation.approval.decide',
        decision === 'allow'
          ? { approvalId, decision: 'allow', allowForTask: Boolean(allowForTask) }
          : { approvalId, decision: 'deny' },
      )
      : Promise.resolve()
  );
  const resumeTakeover = (taskId) => (
    taskId ? runAction('automation.takeover.resume', { taskId }) : Promise.resolve()
  );

  function ensureHudDom(doc) {
    if (hudEl?.isConnected) return hudEl;
    const dot = makeOwnEl('span', 'ag-ab-dot');
    hudCountEl = makeOwnEl('span', 'ag-auto-count ag-ab-mono');
    hudSummaryEl = makeOwnEl('span', 'ag-auto-summary ag-ab-ell');
    hudPreviewBtn = makeOwnEl('button', 'ag-ab-btn', L('预览', 'Preview'), {
      type: 'button',
      'data-action': 'toggle-preview',
    });
    hudPreviewBtn.onclick = (e) => {
      e.stopPropagation();
      const primary = selectPrimaryAutomationTask(tasks);
      if (primary) previewCtrl.toggle(primary);
      syncHud();
    };
    hudStopAllBtn = makeOwnEl('button', 'ag-ab-btn', L('全部停止', 'Stop All'), {
      type: 'button',
      'data-action': 'stop-all',
      'data-tone': 'danger',
    });
    hudStopAllBtn.onclick = (e) => {
      e.stopPropagation();
      void stopAll('desktop_stop_all');
    };
    const actions = makeOwnEl('div', 'ag-ab-btns');
    actions.append(hudPreviewBtn, hudStopAllBtn);
    hudEl = markOwn(makeOwnEl('div', 'ag-ab-box ag-ab-row', null, {
      id: HUD_ID,
      role: 'status',
      [ATTR_ARIA_LABEL]: L('自动化运行状态', 'Automation active tasks'),
    }));
    hudEl.append(dot, hudCountEl, hudSummaryEl, actions);
    appendNode(doc.body, hudEl);
    return hudEl;
  }

  function syncHud() {
    const doc = getDoc();
    if (dead || !doc?.body) return;
    const active = getActiveTasks();
    if (!active.length) {
      removeHud();
      return;
    }
    const primary = selectPrimaryAutomationTask(active);
    ensureHudDom(doc);
    writeAttr(hudEl, 'data-state', getAutomationHudTone(primary, pendingApprovals));
    hudCountEl.textContent = String(active.length);
    hudSummaryEl.textContent = formatTaskSummary(primary, L('zh', 'en') === 'zh');
    const isPrevOpen = Boolean(previewCtrl?.isOpen?.());
    writeAttr(hudPreviewBtn, 'aria-pressed', isPrevOpen ? 'true' : 'false');
    hudPreviewBtn.textContent = isPrevOpen ? L('隐藏预览', 'Hide Preview') : L('预览', 'Preview');
    hudStopAllBtn.disabled = busy;
    hudStopAllBtn.textContent = busy ? L('停止中…', 'Stopping…') : L('全部停止', 'Stop All');
  }

  function syncApproval() {
    const doc = getDoc();
    if (dead || !doc?.body) return;
    const vm = resolveApprovalViewModel(tasks, pendingApprovals, L('zh', 'en') === 'zh');
    if (!vm) {
      removeApproval();
      return;
    }
    const sig = `${vm.mode}|${vm.taskId}|${vm.approvalId}|${vm.cls}|${vm.contextText}|${busy ? '1' : '0'}`;

    if (!approvalEl?.isConnected) {
      approvalEl = markOwn(makeOwnEl('div', 'ag-ab-box ag-ab-col', null, {
        id: APPROVAL_ID,
        role: 'alertdialog',
        [ATTR_ARIA_LABEL]: L('自动化审批', 'Automation approval'),
      }));
      appendNode(doc.body, approvalEl);
      approvalSig = '';
    }

    if (sig !== approvalSig) {
      approvalSig = sig;
      clear(approvalEl);
      writeAttr(approvalEl, 'data-kind', vm.mode);
      if (vm.cls) writeAttr(approvalEl, 'data-cls', vm.cls);
      else dropAttr(approvalEl, 'data-cls');

      const badge = makeOwnEl('span', 'ag-ab-badge', vm.badgeLabel);
      approvalTtlEl = makeOwnEl('span', 'ag-auto-appr-ttl ag-ab-mono ag-ab-mute');
      const head = makeOwnEl('div', 'ag-ab-row');
      head.append(badge, approvalTtlEl);
      appendNode(approvalEl, head);

      if (vm.contextText) appendNode(approvalEl, makeOwnEl('div', 'ag-auto-appr-ctx', vm.contextText));
      if (vm.noteText) appendNode(approvalEl, makeOwnEl('div', 'ag-ab-mute', vm.noteText));

      const btnRow = makeOwnEl('div', 'ag-ab-btns');
      for (const act of vm.actions) {
        const btn = makeOwnEl('button', 'ag-ab-btn', act.label, {
          type: 'button',
          'data-action': act.id,
          'data-tone': act.tone,
        });
        btn.disabled = busy;
        btn.onclick = (e) => {
          e.stopPropagation();
          if (act.id === 'allow-once') void decideApproval(vm.approvalId, 'allow', false);
          else if (act.id === 'allow-task') void decideApproval(vm.approvalId, 'allow', true);
          else if (act.id === 'deny') void decideApproval(vm.approvalId, 'deny', false);
          else if (act.id === 'resume') void resumeTakeover(vm.taskId);
          else if (act.id === 'stop') {
            void stopTask(vm.taskId, vm.mode === 'takeover' ? 'desktop_takeover_stop' : 'desktop_approval_stop');
          }
        };
        appendNode(btnRow, btn);
      }
      appendNode(approvalEl, btnRow);
    }

    if (approvalTtlEl) {
      approvalTtlEl.textContent = vm.mode === 'approval' ? formatCountdown(vm.expiresAt, now()) : '';
    }
  }

  function syncAll() {
    if (dead) return;
    const primary = selectPrimaryAutomationTask(tasks);
    previewCtrl?.setTask?.(primary);
    syncHud();
    syncApproval();
  }

  async function poll(force = false) {
    if (dead || (!force && getDoc()?.hidden)) {
      clearTimer();
      return;
    }
    if (inFlight) {
      if (force) repoll = true;
      schedule();
      return;
    }
    clearTimer();
    inFlight = true;
    polledOnce = true;
    try {
      const resp = normalizeAutomationStatus(await invokeAutomationRpc(rpcClient, 'automation.status.get', {}));
      if (!dead && resp.ok) {
        tasks = resp.tasks;
        pendingApprovals = resp.pendingApprovals;
        syncAll();
      }
    } catch { /* next poll reconciles */ } finally {
      inFlight = false;
      if (!dead) {
        if (repoll) {
          repoll = false;
          void poll(true);
        } else {
          schedule();
        }
      }
    }
  }

  const onKeyDown = (event) => {
    if (dead || !event || event.key !== 'Escape' || event.repeat) return;
    if (getActiveTasks().length === 0) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    void stopAll('desktop_esc');
  };

  const onVis = () => {
    if (dead) return;
    if (getDoc()?.hidden) clearTimer();
    else void poll(true);
  };

  bindEvent(getWin(), 'keydown', onKeyDown, true);
  bindEvent(getDoc(), 'visibilitychange', onVis, true);

  const notifyChanged = () => {
    if (!dead && !getDoc()?.hidden) void poll(true);
  };

  // Global across conversations: route/composer writes NEVER clear active automation HUD.
  const write = () => {
    if (dead) return;
    if (getActiveTasks().length > 0 || pendingApprovals.length > 0 || hudEl?.isConnected || approvalEl?.isConnected) {
      syncAll();
    }
    if (!polledOnce && !inFlight) void poll();
    else schedule();
  };

  const destroy = () => {
    if (dead) return;
    dead = true;
    repoll = false;
    clearTimer();
    unbindEvent(getWin(), 'keydown', onKeyDown, true);
    unbindEvent(getDoc(), 'visibilitychange', onVis, true);
    tasks = [];
    pendingApprovals = [];
    removeHud();
    removeApproval();
    if (ownPreview) previewCtrl?.destroy?.();
    else previewCtrl?.setTask?.(null);
  };

  return {
    topics: ['composer', 'route'],
    write,
    poll,
    notifyChanged,
    computePollDelayMs: computeDelay,
    preview: previewCtrl,
    destroy,
    dispose: destroy,
  };
}

export function mountAutomationPill(ctx = {}) {
  const runtime = createAutomationPillRuntime(ctx);
  if (ctx?.autoPoll !== false) void runtime.poll();
  return runtime;
}
