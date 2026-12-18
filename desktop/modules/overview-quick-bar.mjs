import {
  ATTR_ACTIVE, ATTR_AG_I18N_IGNORE, ATTR_MAGA_OWN, SEL_AUTOSCROLL_VIEWPORT, SEL_CONVERSATION_VIEW,
  SEL_USER_MESSAGE_CONTENT, UI_AG_OV_QUICK_BAR, dropAttr, findAll, findOne, pageElement, setAttr, setChildren, strokeSvg,
} from '../core/dom.mjs';
import { summaryGet, trimText } from '../core/env.mjs';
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

export function createOverviewQuickBar(rt, { getActiveCascadeId, resolveActiveOverviewWorkspace, showNotice }) {
  const { L, later, cancelLater } = rt;
  const { h, setLeafText } = createDomKit(document);
  let cid, unsubscribe, drawer, lastOutline;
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
    drawer = h('div', { className: 'ag-ov-outline-drawer' });
    barEl.appendChild(drawer);
    pressed(outline, true);
    refreshOutline();
  }

  function isShowingThinking() {
    return rt.studioPrefs ? rt.studioPrefs.get()?.hideThinkingProse === false
      : document.documentElement?.getAttribute('data-agy-show-thinking') === '1';
  }

  function syncThinking() {
    const showing = isShowingThinking();
    pressed(thinking, showing);
    setAttr(thinking, 'title', showing ? L('隐藏思考过程（当前已展开）', 'Hide thinking (shown)')
      : L('显示思考过程（当前已隐藏）', 'Show thinking (hidden)'));
  }

  function toggleThinking() {
    if (rt.studioPrefs?.patch) rt.studioPrefs.patch({ hideThinkingProse: isShowingThinking() });
    else setAttr(document.documentElement, 'data-agy-show-thinking', isShowingThinking() ? null : '1');
    syncThinking();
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
  const thinking = tile('thinking', ['M6 11c0-2-3-2.5-3-5a5 5 0 0 1 10 0c0 2.5-3 3-3 5zM6.5 14h3'], toggleThinking);
  const terminal = tile('terminal', ['M2 2.5h12v11H2zM4.5 5.5 7 8l-2.5 2.5M9 10.5h2.5'], openTerminal);
  const exportBtn = tile('export', ['M8 1.5v9M4.5 7 8 10.5 11.5 7M2 10v4h12v-4'], exportChat);
  const barEl = h('div', { id: UI_AG_OV_QUICK_BAR, [ATTR_MAGA_OWN]: '1', [ATTR_AG_I18N_IGNORE]: '1' },
    h('div', { className: 'ag-ov-quick-grid' }, outline, thinking, terminal, exportBtn));

  function sync(scrollBody, sectionsEl, curCid, force) {
    if (cid !== curCid) {
      closeOutline();
      clearFlash();
      cid = curCid;
    }
    // The preferences runtime is registered after the Overview module.
    unsubscribe ??= rt.studioPrefs?.subscribe?.(syncThinking);
    setLeafText(outline.lastElementChild, L('大纲', 'Outline'));
    setLeafText(thinking.lastElementChild, L('思考', 'Thinking'));
    setLeafText(terminal.lastElementChild, L('终端', 'Terminal'));
    setLeafText(exportBtn.lastElementChild, L('导出', 'Export'));
    pressed(outline, !!drawer);
    syncThinking();
    syncTerminal();
    refreshOutline(force);
    if (barEl.nextElementSibling !== sectionsEl) scrollBody.insertBefore(barEl, sectionsEl);
  }

  function teardown() {
    closeOutline();
    clearFlash();
    barEl.remove();
    cid = null;
  }

  function dispose() {
    teardown();
    unsubscribe?.();
    unsubscribe = null;
  }

  return { sync, teardown, dispose };
}
