/**
 * Collapsible Pure-DOM Scoped Preview Panel (#ag-automation-preview).
 * Adaptive visibility-aware polling (2-5 fps when open) with immediate Red blackout.
 */
import {
  appendNode, bindEvent, unbindEvent, writeAttr, dropAttr, markOwn,
  ATTR_ARIA_LABEL, UI_AG_AUTOMATION_PREVIEW,
} from '../core/dom.mjs';
import { makeOwnEl } from '../core/composer-dom.mjs';
import { asText, L } from '../core/env.mjs';
import { desktopRpc } from '../../studio/shared/rpc-client.mjs';
import {
  invokeAutomationRpc,
  isPreviewRedBlackout,
  buildFrameDataUrl,
  formatPreviewFreshness,
  formatPreviewBlackoutNotice,
  computePreviewPollDelayMs,
} from '../../studio/shared/automation-ui.mjs';

export {
  isPreviewRedBlackout,
  buildFrameDataUrl,
  formatPreviewFreshness,
  computePreviewPollDelayMs,
};

const PREVIEW_ID = UI_AG_AUTOMATION_PREVIEW;

export function createAutomationPreviewRuntime({
  rpcClient = desktopRpc,
  now = Date.now,
  onStop = null,
  onOpenChange = null,
} = {}) {
  const getDoc = () => globalThis.document;
  let dead = false;
  let openState = false;
  let task = null;
  let inFlight = false;
  let repoll = false;
  let tid = 0;
  let nextAt = 0;
  let reqGen = 0;
  let stopping = false;
  let blackoutActive = false;
  let blackoutReason = '';
  let lastFrame = null;
  let errorCount = 0;

  let root = null;
  let targetEl = null;
  let freshEl = null;
  let imgEl = null;
  let noticeEl = null;
  let stopBtn = null;
  let closeBtn = null;

  const clearTimer = () => {
    if (tid) {
      clearTimeout(tid);
      tid = 0;
    }
    nextAt = 0;
  };

  const clearImageImmediately = () => {
    lastFrame = null;
    if (imgEl) {
      imgEl.src = '';
      dropAttr(imgEl, 'src');
      imgEl.hidden = true;
    }
  };

  const removePanel = () => {
    clearImageImmediately();
    root?.remove();
    root = targetEl = freshEl = imgEl = noticeEl = stopBtn = closeBtn = null;
  };

  const computeDelay = () => {
    if (dead) return 0;
    return computePreviewPollDelayMs({
      open: openState,
      hidden: Boolean(getDoc()?.hidden),
      hasTask: Boolean(task?.taskId),
      blackout: blackoutActive,
      hadFrame: Boolean(lastFrame),
      errorCount,
    });
  };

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

  async function handleStopClick() {
    if (stopping || !task?.taskId) return;
    stopping = true;
    sync();
    try {
      if (typeof onStop === 'function') {
        await onStop(task.taskId);
      } else {
        await invokeAutomationRpc(rpcClient, 'automation.task.stop', {
          taskId: task.taskId,
          reason: 'desktop_preview_stop',
        });
      }
    } catch { /* status poll reconciles */ } finally {
      stopping = false;
      if (!dead) sync();
    }
  }

  function ensureDom(doc) {
    if (root?.isConnected) return root;
    targetEl = makeOwnEl('span', 'ag-auto-prev-target ag-ab-ell');
    freshEl = makeOwnEl('span', 'ag-auto-prev-fresh ag-ab-mono ag-ab-mute');
    const meta = makeOwnEl('div', 'ag-ab-col');
    meta.append(targetEl, freshEl);

    stopBtn = makeOwnEl('button', 'ag-ab-btn', L('停止', 'Stop'), {
      type: 'button',
      'data-action': 'preview-stop',
      'data-tone': 'danger',
    });
    stopBtn.onclick = (e) => {
      e.stopPropagation();
      void handleStopClick();
    };

    closeBtn = makeOwnEl('button', 'ag-ab-btn', L('收起', 'Hide'), {
      type: 'button',
      'data-action': 'preview-close',
    });
    closeBtn.onclick = (e) => {
      e.stopPropagation();
      close();
    };

    const controls = makeOwnEl('div', 'ag-ab-btns');
    controls.append(stopBtn, closeBtn);

    const head = makeOwnEl('div', 'ag-ab-row ag-ab-head');
    head.append(meta, controls);

    imgEl = makeOwnEl('img', 'ag-auto-prev-img', null, { alt: L('自动化预览', 'Automation preview') });
    imgEl.hidden = true;
    noticeEl = makeOwnEl('div', 'ag-auto-prev-notice');

    const stage = makeOwnEl('div', 'ag-ab-row ag-ab-stage');
    stage.append(imgEl, noticeEl);

    root = markOwn(makeOwnEl('section', 'ag-ab-box ag-ab-col', null, {
      id: PREVIEW_ID,
      role: 'region',
      [ATTR_ARIA_LABEL]: L('自动化实时预览', 'Automation live preview'),
    }));
    root.append(head, stage);
    appendNode(doc.body, root);
    return root;
  }

  function sync() {
    const doc = getDoc();
    if (dead || !doc?.body) return;
    if (!openState || !task?.taskId) {
      removePanel();
      return;
    }
    ensureDom(doc);
    const isZh = L('zh', 'en') === 'zh';
    const label = asText(lastFrame?.targetLabel || task?.targetLabel || task?.taskId);
    targetEl.textContent = label || L('自动化目标', 'Automation target');
    stopBtn.disabled = stopping;
    stopBtn.textContent = stopping ? L('停止中…', 'Stopping…') : L('停止', 'Stop');
    closeBtn.textContent = L('收起', 'Hide');

    if (blackoutActive) {
      clearImageImmediately();
      writeAttr(root, 'data-blackout', '1');
      freshEl.textContent = L('已遮罩', 'Blackout');
      noticeEl.hidden = false;
      noticeEl.textContent = formatPreviewBlackoutNotice(blackoutReason, isZh);
      return;
    }

    dropAttr(root, 'data-blackout');
    const dataUrl = buildFrameDataUrl(lastFrame);
    if (dataUrl) {
      if (imgEl.src !== dataUrl) imgEl.src = dataUrl;
      imgEl.hidden = false;
      noticeEl.hidden = true;
      noticeEl.textContent = '';
      freshEl.textContent = formatPreviewFreshness(lastFrame.capturedAt, now(), isZh);
    } else {
      clearImageImmediately();
      noticeEl.hidden = false;
      noticeEl.textContent = L('等待最新预览帧…', 'Waiting for preview frame…');
      freshEl.textContent = formatPreviewFreshness(0, now(), isZh);
    }
  }

  async function poll(force = false) {
    if (dead || !openState || !task?.taskId || (!force && getDoc()?.hidden)) {
      clearTimer();
      return;
    }
    if (isPreviewRedBlackout(task)) {
      blackoutActive = true;
      clearImageImmediately();
      sync();
      clearTimer();
      return;
    }
    if (inFlight) {
      if (force) repoll = true;
      schedule();
      return;
    }
    const reqTaskId = task.taskId;
    const gen = ++reqGen;
    clearTimer();
    inFlight = true;
    try {
      const resp = await invokeAutomationRpc(rpcClient, 'automation.preview.get', { taskId: reqTaskId });
      if (dead || gen !== reqGen || !openState || task?.taskId !== reqTaskId) return;
      if (resp?.ok) {
        errorCount = 0;
        if (isPreviewRedBlackout(task, resp)) {
          blackoutActive = true;
          blackoutReason = asText(resp.blackoutReason) || '';
          clearImageImmediately();
        } else {
          blackoutActive = false;
          blackoutReason = '';
          lastFrame = resp.frame || null;
        }
      } else {
        errorCount += 1;
      }
      sync();
    } catch {
      if (!dead && gen === reqGen) {
        errorCount += 1;
        sync();
      }
    } finally {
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

  function setTask(nextTask) {
    if (dead) return;
    const prevId = task?.taskId || '';
    const nextId = nextTask?.taskId || '';
    task = nextTask && nextId ? { ...nextTask } : null;
    if (!task) {
      reqGen += 1;
      blackoutActive = false;
      blackoutReason = '';
      clearTimer();
      const wasOpen = openState;
      openState = false;
      removePanel();
      if (wasOpen) onOpenChange?.(false);
      return;
    }
    if (prevId !== nextId) {
      reqGen += 1;
      lastFrame = null;
      errorCount = 0;
      blackoutReason = '';
    }
    const taskRed = isPreviewRedBlackout(task);
    if (taskRed) {
      reqGen += 1;
      blackoutActive = true;
      clearImageImmediately();
      clearTimer();
      if (openState) sync();
      return;
    }
    if (blackoutActive && !taskRed) {
      blackoutActive = false;
      blackoutReason = '';
    }
    if (openState) {
      sync();
      if (prevId !== nextId || !lastFrame) void poll(true);
      else schedule();
    }
  }

  function open(nextTask = null) {
    if (dead) return false;
    if (nextTask) task = { ...nextTask };
    if (!task?.taskId) return false;
    const changed = !openState;
    openState = true;
    blackoutActive = isPreviewRedBlackout(task);
    if (blackoutActive) clearImageImmediately();
    sync();
    if (!blackoutActive) void poll(true);
    if (changed) onOpenChange?.(true);
    return true;
  }

  function close() {
    if (!openState && !root) return;
    reqGen += 1;
    openState = false;
    clearTimer();
    removePanel();
    onOpenChange?.(false);
  }

  function toggle(nextTask = null) {
    if (openState) {
      close();
      return false;
    }
    return open(nextTask);
  }

  const onVis = () => {
    if (dead) return;
    if (getDoc()?.hidden) {
      clearTimer();
    } else if (openState && task?.taskId && !isPreviewRedBlackout(task)) {
      void poll(true);
    }
  };
  bindEvent(getDoc(), 'visibilitychange', onVis, true);

  const destroy = () => {
    if (dead) return;
    dead = true;
    reqGen += 1;
    openState = false;
    task = null;
    repoll = false;
    clearTimer();
    unbindEvent(getDoc(), 'visibilitychange', onVis, true);
    removePanel();
  };

  return {
    open,
    close,
    toggle,
    isOpen: () => openState,
    setTask,
    poll,
    sync,
    computePollDelayMs: computeDelay,
    destroy,
    dispose: destroy,
  };
}

export function mountAutomationPreview(ctx = {}) {
  return createAutomationPreviewRuntime(ctx);
}
