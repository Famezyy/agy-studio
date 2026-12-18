import {
  ATTR_ACTIVE, ATTR_AG_I18N_IGNORE, ATTR_MAGA_OWN, EVENT_GUIDELINES_UPDATED, SEL_AUTOSCROLL_VIEWPORT, SEL_CONVERSATION_VIEW,
  SEL_USER_MESSAGE_CONTENT, UI_AG_OV_QUICK_BAR, dropAttr, findAll, findOne, pageElement, setAttr, setChildren, strokeSvg,
} from '../core/dom.mjs';
import { summaryGet, trimText } from '../core/env.mjs';
import { bindWindowEvent, dispatchWindowCustomEvent } from '../core/ui-helpers.mjs';
import { curationCards, getCuration, reviewCandidate } from './projects/doc-editor-modal.mjs';
import { isReadOnlyProject } from './projects/projection.mjs';
import { createDomKit } from '../../studio/shared/dom-kit.mjs';

const USER_STEP = '[data-testid="user-input-step"]';
const EXPORT_STEPS = USER_STEP + ', [data-testid="agent-response"], [data-testid="planner-response-text"]';
const RESPONSE_CONTROLS = '[data-testid="thinking-collapsible-trigger"], [data-testid="worked-for-collapsible"], ' +
  '[data-testid="cascade-system-message-toolbar"], [data-testid="user-message-actions"], button';
const FLASH = 'data-ag-ov-turn-flash';
const viewport = () => pageElement(SEL_AUTOSCROLL_VIEWPORT) || pageElement(SEL_CONVERSATION_VIEW) || document;
const nativeTerminal = () => pageElement('button[data-testid="overview-panel-row-terminal"]');
const promptText = el => (findOne(el, SEL_USER_MESSAGE_CONTENT) || el).textContent.replace(/\s+/g, ' ').trim();

function responseText(el) {
  const clone = el.cloneNode(true);
  for (const control of findAll(clone, RESPONSE_CONTROLS)) control.remove();
  return (clone.innerText ?? clone.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim();
}

function collectMarkdown(L) {
  const blocks = [];
  let prompts = 0, previous = null;
  for (const el of findAll(viewport(), EXPORT_STEPS)) {
    // Document order keeps descendants contiguous under their outermost match.
    if (previous?.contains(el)) continue;
    previous = el;
    const user = el.matches(USER_STEP);
    const text = user ? promptText(el) : responseText(el);
    if (!text) continue;
    const heading = user ? '## ' + L('提问', 'Prompt') + ' ' + (++prompts) : '### ' + L('回复', 'Response');
    blocks.push(heading + '\n\n' + text);
  }
  return { blocks, turnCount: prompts || blocks.length };
}

export function createOverviewQuickBar(rt, {
  getActiveCascadeId, resolveActiveOverviewWorkspace, showNotice, openProjectDocModal, openCurationChatInProject,
}) {
  const { L, later, cancelLater } = rt;
  const { h, setLeafText } = createDomKit(document);
  let cid, drawer, lastOutline, memoryDrawer, workspace;
  let flashTarget, flashTimer = 0, olderTimer = 0;

  function clearFlash() {
    if (flashTimer) cancelLater(flashTimer);
    if (flashTarget) dropAttr(flashTarget, FLASH);
    flashTarget = null;
    flashTimer = 0;
  }

  function jump(target) {
    clearFlash();
    try { target.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
    catch { target.scrollIntoView?.(); }
    flashTarget = target;
    setAttr(target, FLASH, '1');
    flashTimer = later(clearFlash, 1400);
  }

  function refreshOutline(force = false) {
    if (!drawer) return;
    const vp = viewport();
    const older = findOne(vp, '[data-testid="load-older-messages-button"]');
    const steps = findAll(vp, USER_STEP);
    const turns = [];
    for (const el of steps.length ? steps : findAll(vp, SEL_USER_MESSAGE_CONTENT)) {
      const text = promptText(el);
      if (text) turns.push({ el, text });
    }
    const label = L('大纲', 'Outline');
    if (!force && lastOutline?.label === label && lastOutline.older === older &&
        lastOutline.turns.length === turns.length && turns.every(({ el, text }, i) =>
          el === lastOutline.turns[i].el && text === lastOutline.turns[i].text)) return;
    lastOutline = { label, older, turns };
    setChildren(drawer,
      h('div', { className: 'ag-ov-outline-hdr' }, label + ' · ' + turns.length),
      older && h('button', {
        type: 'button', className: 'ag-ov-outline-older',
        onClick() {
          older.click();
          if (!olderTimer && drawer) olderTimer = later(() => { olderTimer = 0; refreshOutline(); }, 250);
        },
      }, L('加载更早提问…', 'Load older messages…')),
      !turns.length && h('div', { className: 'ag-ov-outline-empty' }, L('当前对话暂无提问', 'No prompts in this chat yet')),
      turns.map(({ el, text }, i) => h('button', {
        type: 'button', className: 'ag-ov-outline-item', title: text.slice(0, 240), onClick: () => jump(el),
      }, h('span', { className: 'ag-ov-outline-idx' }, i + 1), h('span', { className: 'ag-ov-outline-txt' }, text))));
  }

  function closeOutline() {
    if (olderTimer) cancelLater(olderTimer);
    olderTimer = 0;
    drawer?.remove();
    drawer = lastOutline = null;
    pressed(outline, false);
  }

  function toggleOutline() {
    if (drawer) return closeOutline();
    closeMemory();
    drawer = h('div', { className: 'ag-ov-outline-drawer' });
    barEl.appendChild(drawer);
    pressed(outline, true);
    refreshOutline();
  }

  function closeMemory() {
    memoryDrawer?.remove();
    memoryDrawer = null;
    pressed(memory, false);
  }

  function toggleMemory() {
    if (memoryDrawer) return closeMemory();
    closeOutline();
    memoryDrawer = h('div', { className: 'ag-ov-memory-drawer' });
    barEl.appendChild(memoryDrawer);
    pressed(memory, true);
    const previous = workspace;
    refreshMemory(true);
    if (previous === workspace) renderMemory();
  }

  async function refreshMemory(force = false) {
    const { project } = resolveActiveOverviewWorkspace(force);
    const root = !isReadOnlyProject(project) && project?.dirPath;
    const lang = L('zh', 'en');
    if (workspace?.root !== root || workspace?.lang !== lang || workspace?.project?.id !== project?.id ||
        workspace?.project?.name !== project?.name) {
      workspace = { root, project, lang, next: 0 };
      renderMemory();
    }
    const current = workspace;
    if (!root || current.busy || (!force && Date.now() < current.next)) return;
    current.next = Infinity;
    const request = getCuration(project, lang);
    current.request = request;
    const data = await request;
    if (current !== workspace || request !== current.request) return;
    current.next = Date.now() + 5000;
    if (!force && current.data && JSON.stringify(current.data) === JSON.stringify(data)) return;
    current.data = data;
    renderMemory();
  }

  function renderMemory() {
    const current = workspace;
    const { data, project, root, busy } = current;
    const { count = 0, threshold = 5, recentReplacements = [], curationPrompt } = data || {};
    const ratio = count + '/' + threshold;
    const ready = count >= threshold ? '1' : null;
    setAttr(memory, 'data-ready', ready);
    setLeafText(badge, count > 0 ? ratio : '');
    setAttr(badge, 'hidden', count > 0 ? null : '');
    if (!memoryDrawer) return;
    const button = (label, onClick, attrs) => h('button', { type: 'button', onClick, disabled: busy, ...attrs }, label);
    const openIndex = () => openProjectDocModal(project, { kind: 'doc', relPath: '.agents/memory/MEMORY.md' });
    const n = recentReplacements.length;
    async function review(item, promote) {
      if (current !== workspace || current.busy) return;
      current.busy = true;
      current.request = null;
      renderMemory();
      const res = await reviewCandidate(root, item, promote);
      current.busy = false;
      if (current !== workspace) return;
      if (!res?.ok) showNotice?.(L('操作失败', 'Action failed') + ' · ' + (res?.error || 'unavailable'));
      else if (promote) showNotice?.(L('已写入项目记忆', 'Added to project memory'));
      if (res?.ok) dispatchWindowCustomEvent(EVENT_GUIDELINES_UPDATED, { repoRoot: root });
      else refreshMemory(true);
    }
    setChildren(memoryDrawer,
      h('div', { className: 'ag-ov-memory-header' },
        h('strong', null, L('记忆提炼', 'Memory') + ' · ' + ratio),
        root && button(L('打开 MEMORY.md', 'Open MEMORY.md'), openIndex)),
      root && !data?.ok
        ? h('div', null, data ? L('读取失败', 'Load failed') : L('读取中…', 'Loading…'))
        : count > 0 ? [
          button(L('提炼到记忆', 'Distill to memory'), () => openCurationChatInProject(project, curationPrompt),
            { className: 'ag-ov-distill', 'data-ready': ready, disabled: busy || !curationPrompt }),
          curationCards(data, L, busy, review, true),
        ] : [
          h('div', null, L('暂无待提炼踩坑（满 5 条将亮起提醒）', 'No pending lessons (lights up at 5)')),
        ],
      n > 0 && button(L('最近替换 ' + n + ' 条（可撤销）', n + ' recent replacements (undoable)'),
        () => openProjectDocModal(project, { kind: 'curation' })));
  }

  function syncTerminal() {
    const btn = nativeTerminal();
    setAttr(terminal, 'disabled', btn ? null : '');
    pressed(terminal, btn?.getAttribute('aria-pressed') === 'true' || btn?.getAttribute('aria-expanded') === 'true');
  }

  function openTerminal() {
    const btn = nativeTerminal();
    if (btn) btn.click();
    else showNotice?.(L('当前页面无可用终端', 'Terminal is unavailable here'));
    syncTerminal();
  }

  async function exportChat() {
    const { blocks, turnCount } = collectMarkdown(L);
    if (!blocks.length) return showNotice?.(L('当前对话暂无可导出内容', 'Nothing to export in this chat'));
    const ws = resolveActiveOverviewWorkspace();
    const summary = summaryGet(ws.summaries, getActiveCascadeId());
    const title = trimText(summary?.annotations?.title) || trimText(summary?.title) || trimText(summary?.summary) ||
      document.title.replace(/\s*-\s*Antigravity$/i, '').trim() || L('对话导出', 'Chat Export');
    const meta = L('项目', 'Project') + ': ' + (ws.project?.name || '—') + ' · ' + L('日期', 'Date') + ': ' + new Date().toLocaleDateString();
    const md = ['# ' + title, meta, ...blocks].join('\n\n') + '\n';

    function downloadMd() {
      const slug = title.replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 90).replace(/^-+|-+$/g, '') || 'chat';
      const url = URL.createObjectURL(new Blob([md], { type: 'text/markdown;charset=utf-8' }));
      const link = h('a', { href: url, download: slug + '.md', hidden: true });
      try {
        document.body.appendChild(link);
        link.click();
      } finally {
        link.remove();
        URL.revokeObjectURL(url);
      }
    }

    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(md);
        copied = true;
      }
    } catch {}
    if (copied) {
      showNotice?.(L('已复制对话 Markdown（' + turnCount + ' 轮）', 'Copied Markdown (' + turnCount + ' turns)'),
        { actionLabel: L('保存 .md', 'Save .md'), onAction: downloadMd });
    } else {
      downloadMd();
      showNotice?.(L('已下载对话 Markdown（' + turnCount + ' 轮）', 'Downloaded Markdown (' + turnCount + ' turns)'));
    }
  }

  function pressed(button, active) {
    setAttr(button, 'aria-pressed', active);
    setAttr(button, ATTR_ACTIVE, active ? '1' : '0');
  }

  function tile(key, shapes, onClick) {
    return h('button', { type: 'button', className: 'ag-ov-quick-btn', 'data-ov-quick': key, onClick },
      strokeSvg(16, shapes, { 'aria-hidden': 'true' }), h('span'));
  }

  const outline = tile('outline', ['M2 3h1m3 0h8M2 8h1m3 0h8M2 13h1m3 0h8'], toggleOutline);
  const memory = tile('memory', ['M3 13V3.5a2 2 0 0 1 2-2h8v13H5a1.5 1.5 0 0 1 0-3h8M6 5h4M6 8h2'], toggleMemory);
  const badge = h('span', { className: 'ag-ov-quick-badge', hidden: true });
  memory.insertBefore(badge, memory.lastElementChild);
  const terminal = tile('terminal', ['M2 2.5h12v11H2zM4.5 5.5 7 8l-2.5 2.5M9 10.5h2.5'], openTerminal);
  const exportBtn = tile('export', ['M8 1.5v9M4.5 7 8 10.5 11.5 7M2 10v4h12v-4'], exportChat);
  const barEl = h('div', { id: UI_AG_OV_QUICK_BAR, [ATTR_MAGA_OWN]: '1', [ATTR_AG_I18N_IGNORE]: '1' },
    h('div', { className: 'ag-ov-quick-grid' }, outline, memory, terminal, exportBtn));
  const unsubscribe = bindWindowEvent(EVENT_GUIDELINES_UPDATED, () => {
    if (workspace) refreshMemory(true);
  });

  function sync(scrollBody, sectionsEl, curCid, force) {
    if (cid !== curCid) {
      closeOutline();
      closeMemory();
      clearFlash();
      cid = curCid;
    }
    setLeafText(outline.lastElementChild, L('大纲', 'Outline'));
    setLeafText(memory.lastElementChild, L('记忆', 'Memory'));
    setLeafText(terminal.lastElementChild, L('终端', 'Terminal'));
    setLeafText(exportBtn.lastElementChild, L('导出', 'Export'));
    pressed(outline, !!drawer);
    pressed(memory, !!memoryDrawer);
    refreshMemory(force);
    syncTerminal();
    refreshOutline(force);
    if (barEl.nextElementSibling !== sectionsEl) scrollBody.insertBefore(barEl, sectionsEl);
  }

  function teardown() {
    closeOutline();
    closeMemory();
    workspace = null;
    clearFlash();
    barEl.remove();
    cid = null;
  }

  function dispose() {
    teardown();
    unsubscribe();
  }

  return { sync, refreshMemory, teardown, dispose };
}
