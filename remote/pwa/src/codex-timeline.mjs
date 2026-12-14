/**
 * AGY Studio Remote PWA — Codex Timeline Step Decoration & Inline Request Panels
 * Pure-DOM, strict CSSOM.
 */
import { renderCodexRequestCard } from './codex-inbox-card.mjs';
import { extractRawStepImages } from './codex-store.mjs';
import { btn, btnSm, clearNode, createSvgIcon, div, el, pill, setHidden, span } from './ui-helpers.mjs';

export function clearCodexTicketCache() {}

export function extractCodexStepImages(step) {
  return extractRawStepImages(step).map((img) => {
    const imgPath = String(img.path || img.savedPath || '');
    const src = String(img.dataUrl || (/^https?:\/\//i.test(img.url || '') ? img.url : '') || '');
    const parts = imgPath.replace(/\\/g, '/').split('/').filter(Boolean);
    return { path: imgPath, src, name: String(img.name || parts[parts.length - 1] || '图片'), kind: String(img.type || '') };
  });
}

function insertBeforeFoot(cardEl, node) {
  const foot = cardEl.querySelector?.('.rc-step-foot');
  if (foot?.parentNode === cardEl) cardEl.insertBefore(node, foot);
  else cardEl.appendChild(node);
}
function insertAfterHead(cardEl, node) {
  const head = cardEl.querySelector?.('.rc-step-head');
  if (head?.parentNode === cardEl) cardEl.insertBefore(node, head.nextSibling);
  else insertBeforeFoot(cardEl, node);
}

export function renderCodexInlinePanels({ container, threadId = '', pendingRequests = [], canWrite = false, busyIds = {}, onSubmitAnswer = null, onSubmitApproval = null } = {}) {
  if (!container) return;
  clearNode(container);
  const active = (Array.isArray(pendingRequests) ? pendingRequests : []).filter((r) => r && typeof r === 'object' && String(r.state || 'pending') === 'pending' && (!threadId || !r.threadId || r.threadId === threadId));
  setHidden(container, !active.length);
  for (const req of active) {
    const k = String(req.id || req.requestId || '');
    container.appendChild(renderCodexRequestCard(req, { canWrite, busy: Boolean(busyIds && k && busyIds[k]), compact: true, onSubmitAnswer, onSubmitApproval }));
  }
}

export function decorateCodexStepCard(cardEl, step, { threadId = '', pendingRequests = null, onPreviewFile = null, onDownloadFile = null, onOpenPlanDrawer = null, onOpenDiffDrawer = null, onSelectAsyncOption = null } = {}) {
  if (!cardEl || !step || typeof step !== 'object') return cardEl;
  const mdBodies = () => Array.from(cardEl.children || []).filter((ch) => ch.classList?.contains('rc-md'));

  if (step.codexKind === 'plan') {
    cardEl.classList?.add('is-codex-plan');
    if (!cardEl.querySelector?.('.rc-codex-plan-card')) {
      const clickable = typeof onOpenPlanDrawer === 'function', openPlan = () => onOpenPlanDrawer?.(step);
      const raw = String(step.text || '').trim(), lines = raw ? raw.replace(/\r\n?/g, '\n').split('\n') : [];
      const itemCount = lines.filter((ln) => /^\s*(?:[-*]|\d+\.)\s+\S/.test(ln)).length, isLong = raw.length > 280 || lines.length > 9;
      const headKids = [
        span('rc-codex-plan-head-l', null, null, span('rc-codex-plan-ico', null, { 'aria-hidden': 'true' }, createSvgIcon('doc', { size: 13 })), span('rc-codex-plan-title', '实施计划'), span('rc-codex-plan-sub', itemCount ? `${itemCount} 项要点` : raw.length ? `${raw.length} 字` : 'Plan')),
        clickable ? span('rc-codex-plan-cta', null, null, span('', '查看计划'), span('rc-codex-plan-chev', '›', { 'aria-hidden': 'true' })) : pill('Plan', 'info'),
      ];
      const bodies = mdBodies();
      const planBody = el('div', {
        className: `rc-codex-plan-body${isLong ? ' is-clamped' : ''}${clickable ? ' is-clickable' : ''}`,
        ...(clickable ? { onClick: (ev) => { if (!ev?.target?.closest?.('a, button, input, textarea, select') && !String(globalThis?.window?.getSelection?.()?.toString?.() || '').trim()) openPlan(); } } : {}),
      }, ...bodies);
      insertAfterHead(cardEl, el('div', { className: `rc-codex-plan-card${clickable ? ' is-clickable' : ''}` },
        clickable ? btn('rc-codex-plan-head', null, openPlan, { 'aria-label': '查看完整实施计划', title: '点击查看完整计划与执行操作' }, ...headKids) : div('rc-codex-plan-head', ...headKids),
        bodies.length ? planBody : null,
        clickable && isLong ? btn('rc-codex-plan-foot', null, openPlan, { 'aria-label': '展开完整实施计划' }, span('', `展开完整计划 · 共 ${raw.length} 字`), span('rc-codex-plan-chev', '›', { 'aria-hidden': 'true' })) : null));
    }
  }

  if (step.codexHeartbeat && typeof step.codexHeartbeat === 'object' && !cardEl.querySelector?.('.rc-codex-hb-card, .rc-codex-hb-trigger')) {
    const hb = step.codexHeartbeat, bodies = mdBodies();
    const hbHeadL = (title, sub) => span('rc-codex-hb-head-l', null, null, span('rc-codex-hb-ico', null, { 'aria-hidden': 'true' }, createSvgIcon('clock', { size: 12 })), span('rc-codex-hb-title', title), sub ? span('rc-codex-hb-sub', sub) : null);
    if (hb.kind === 'trigger') {
      cardEl.classList?.add('is-codex-hb-trigger-step');
      const d = hb.currentTimeIso ? new Date(String(hb.currentTimeIso).trim()) : null;
      const hhmm = d && !Number.isNaN(d.getTime()) ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : '';
      insertAfterHead(cardEl, el('details', { className: 'rc-codex-hb-trigger' },
        el('summary', { className: 'rc-codex-hb-trig-head' }, hbHeadL('定时任务触发', hhmm), span('rc-codex-qa-chev', '▾', { 'aria-hidden': 'true' })),
        div('rc-codex-hb-trig-body', ...(bodies.length ? bodies : [div('rc-codex-hb-empty', '已按计划触发巡检')]))));
    } else {
      cardEl.classList?.add('is-codex-heartbeat');
      const isSilent = String(hb.decision || '').toUpperCase() === 'DONT_NOTIFY';
      insertAfterHead(cardEl, el('div', { className: 'rc-codex-hb-card', 'data-decision': hb.streaming ? 'STREAMING' : isSilent ? 'DONT_NOTIFY' : 'NOTIFY' },
        div('rc-codex-hb-head', hbHeadL('定时任务', String(hb.automationId || '').trim()), span('rc-codex-hb-badge', hb.streaming ? '执行中' : isSilent ? '静默跳过' : '任务通知')),
        div('rc-codex-hb-body', ...(bodies.length ? bodies : [div('rc-codex-hb-empty', hb.streaming ? '正在执行定时巡检…' : isSilent ? '本次定时巡检已完成，按规则无需打扰' : '定时任务已执行')]))));
    }
  }

  if (step.codexKind === 'userInputResponse' && Array.isArray(step.codexAnsweredQuestions) && step.codexAnsweredQuestions.length > 0) {
    cardEl.classList?.add('is-codex-qa');
    if (!cardEl.querySelector?.('.rc-codex-qa-card')) {
      const qaList = step.codexAnsweredQuestions;
      insertBeforeFoot(cardEl, el('details', { className: 'rc-codex-qa-card', open: true },
        el('summary', { className: 'rc-codex-qa-head' },
          span('rc-codex-qa-head-l', null, null, span('rc-codex-qa-ico', '?', { 'aria-hidden': 'true' }), span('rc-codex-qa-title', `已询问 ${qaList.length} 个问题`)),
          span('rc-codex-qa-head-r', null, null, span('rc-codex-qa-badge', '已回复'), span('rc-codex-qa-chev', '▾', { 'aria-hidden': 'true' }))),
        div('rc-codex-qa-list', ...qaList.map((q) => {
          const hdr = String(q?.header || '').trim(), qt = String(q?.question || hdr || '问题').trim() || '问题';
          const ans = Array.isArray(q?.answers) ? q.answers.map((a) => String(a || '').trim()).filter(Boolean) : [], skip = !ans.length;
          return div('rc-codex-qa-item',
            div('rc-codex-qa-qrow', hdr && hdr !== qt ? span('rc-codex-qa-tag', hdr) : null, div('rc-codex-qa-q', qt)),
            el('div', { className: 'rc-codex-qa-arow', ...(skip ? { 'data-skipped': 'true' } : {}) }, span('rc-codex-qa-mark', skip ? '–' : '✓', { 'aria-hidden': 'true' }), span('rc-codex-qa-a', skip ? '已跳过' : ans.join('、'))));
        }))));
    }
  }

  const stepImages = extractCodexStepImages(step);
  if (stepImages.length && !cardEl.querySelector?.('.rc-step-media-badge.is-clickable, .rc-step-img-chips, .rc-codex-img-grid')) {
    insertBeforeFoot(cardEl, div('rc-codex-img-grid', ...stepImages.map((img, idx) => {
      const lbl = img.name && img.name !== '图片' ? img.name : `图片 ${idx + 1}`;
      return div('rc-codex-img-chip',
        btn('rc-img-icon-btn', null, () => onPreviewFile?.({ cascadeId: threadId, filePath: img.path || img.src, url: img.src || '', provider: 'codex', title: img.name }), { title: `点击预览图片 ${img.path || lbl}`, 'aria-label': `预览图片 ${lbl}` }, span('rc-img-ico-wrap', null, { 'aria-hidden': 'true' }, createSvgIcon('image', { size: 13 })), span('rc-codex-img-name', lbl), span('rc-img-cta', '查看 ›')),
        img.path && onDownloadFile ? btn('rc-img-icon-dl', '⬇', () => onDownloadFile(img.path), { title: `下载 ${lbl}`, 'aria-label': `下载 ${lbl}` }) : null);
    })));
  }

  const rawAsync = Array.isArray(step.codexAsyncQuestions) ? step.codexAsyncQuestions : step.codexAsyncQuestions ? [step.codexAsyncQuestions] : [];
  const hasLive = Boolean(step.itemId && Array.isArray(pendingRequests) && pendingRequests.some((r) => r && String(r.state || 'pending') === 'pending' && r.itemId === step.itemId && (!threadId || !r.threadId || r.threadId === threadId)));
  if (rawAsync.length && !hasLive && !cardEl.querySelector?.('.rc-codex-async-note')) {
    const qNodes = rawAsync.map((q) => {
      const line = !q ? '' : typeof q !== 'object' ? String(q).trim() : [String(q.header || '').trim(), String(q.question || q.title || q.text || q.prompt || '').trim()].filter(Boolean).join('：');
      const opts = q && typeof q === 'object' && Array.isArray(q.options) ? q.options.map((o) => (typeof o === 'string' ? o.trim() : String(o?.label ?? o?.title ?? o?.name ?? o?.value ?? '').trim())).filter(Boolean) : [];
      return !line && !opts.length ? null : div('rc-codex-async-q', line ? div('rc-codex-async-line', line) : null, opts.length ? div('rc-codex-async-opts', ...opts.map((opt) => (typeof onSelectAsyncOption === 'function' ? btn('rc-codex-async-chip', opt, () => onSelectAsyncOption(opt, q, step)) : span('rc-codex-async-chip', opt)))) : null);
    }).filter(Boolean);
    if (qNodes.length) insertBeforeFoot(cardEl, el('div', { className: 'rc-codex-async-note', role: 'note' }, div('rc-codex-async-head', pill('交互选项（历史记录）', 'info'), span('rc-ov-muted', '非阻塞异步提示')), ...qNodes));
  }
  if (step.codexDiff && !cardEl.querySelector?.('[data-codex-diff-btn="true"]')) {
    insertBeforeFoot(cardEl, div('rc-inbox-card-actions', btnSm('', '查看改动 Diff', () => onOpenDiffDrawer?.(step), { 'data-codex-diff-btn': 'true' })));
  }
  return cardEl;
}
