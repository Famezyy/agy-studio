/**
 * AGY Studio Remote PWA — Conversation Timeline, Step Cards & Waiting Step Cards
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { SILENT_RESUME_SENTINEL, allowsConversationAction } from '../../shared/protocol.mjs';
import { splitHallucinatedSystemTail } from '../../../studio/shared/eos-leak-guard.mjs';
import { resolveConversationProjectInfo } from './sidebar-view.mjs';
import {
  appendNodes, btn, btnSm, buildTimelineLoadingSkeleton, clearNode, copyBtn, createSvgIcon,
  div, el, findConversationMeta, formatTime, hasBackgroundTasks, imgIcoBadge,
  isConversationTurnActive, normalizeRunStatus, normalizeStepStatus, pill, span, syncEngineBadgeEl,
} from './ui-helpers.mjs';
import { renderSafeMarkdown } from './timeline-markdown.mjs';
import {
  buildToolDetailsRow, buildToolExecutionIndex, captureOpenDetailsFromDom, collectLiveExecutionState,
  humanizeToolCategory, isActivityStep, isInternalSystemStep, isThinkingOnlyStep, isVisibleActivityStep,
  makeTrackedDetails, renderActivityGroup, renderLiveExecutionPanel,
} from './timeline-tools.mjs';
import { isErrorStep, renderErrorGroup, renderWaitingCards } from './timeline-waiting.mjs';

export { isActivityStep, isErrorStep, renderSafeMarkdown, renderWaitingCards };

const timelineCacheMap = new WeakMap();
const SLOT_RESET = {
  historyEl: null, streamEl: null, liveEl: null, historySig: '', lastStepsRef: null, execById: null,
  planArgsById: null, lastPlannerText: '', lastToolCategory: '', hasLiveStreamCard: false,
  streamCid: '', streamText: '', streamThinking: '', streamLeakLines: 0, streamLeakPreview: '',
  streamNodes: null, liveSig: '', lastSnapRef: null, lastConvsRef: null,
};

function makeTimelineSlot(name) {
  const slot = el(`div.rc-timeline-${name}`, { 'data-timeline-slot': name });
  if (slot.style) slot.style.display = 'contents';
  return slot;
}

function getTimelineCache(timelineEl) {
  let cache = timelineCacheMap.get(timelineEl);
  if (!cache) {
    cache = { mode: '', cid: '', nextBeforeIdx: null, wtProjectId: '', headerSig: '', callbacks: {}, ...SLOT_RESET };
    timelineCacheMap.set(timelineEl, cache);
  }
  return cache;
}

const resetTimelineSlots = (cache) => Object.assign(cache, SLOT_RESET);

function ensureTimelineSlots(timelineEl, cache) {
  if (cache.mode === 'ready' && cache.historyEl?.parentNode === timelineEl && cache.streamEl?.parentNode === timelineEl && cache.liveEl?.parentNode === timelineEl) {
    return { historyEl: cache.historyEl, streamEl: cache.streamEl, liveEl: cache.liveEl };
  }
  clearNode(timelineEl); resetTimelineSlots(cache);
  const historyEl = makeTimelineSlot('history'), streamEl = makeTimelineSlot('stream'), liveEl = makeTimelineSlot('live');
  appendNodes(timelineEl, historyEl, streamEl, liveEl);
  Object.assign(cache, { mode: 'ready', historyEl, streamEl, liveEl });
  return { historyEl, streamEl, liveEl };
}

function buildStepTailSig(steps) {
  const n = steps.length;
  if (!n) return '0';
  const f = steps[0], l = steps[n - 1], lEos = l?.eosLeak ? `${l.eosLeak.lines || 1}:${String(l.eosLeak.preview || '').length}` : '';
  return `${n}|${f?.idx ?? ''}:${f?.status ?? ''}:${f?.text ? String(f.text).length : 0}|${l?.idx ?? ''}:${l?.type ?? ''}:${l?.status ?? ''}:${l?.text ? String(l.text).length : 0}:${l?.thinking ? String(l.thinking).length : 0}:${l?.toolCalls?.length || 0}:${lEos}:${l?.error ? 1 : 0}`;
}

function openArtifactRef(art, cid, onOpenArtifact, onPreviewFile, fallbackTitle = '文档') {
  if (onOpenArtifact && cid && art.fileName && /\.md$/i.test(art.fileName)) onOpenArtifact(cid, art.fileName);
  else if (onPreviewFile && (art.path || art.uri)) onPreviewFile(art.path || art.uri, art.fileName || fallbackTitle);
}

const preEl = (text, cls = 'rc-pre') => el('pre', { className: cls, text });
const makeLeakFold = (lines, preview, detailKey, cid, bodyCls = 'rc-activity-body') =>
  makeTrackedDetails({ className: 'rc-activity-group rc-eos-leak-fold' }, detailKey, cid,
    el('summary.rc-activity-summary', `已自动折叠模型越界续写片段（约 ${lines} 行）`), div(bodyCls, preEl(preview)));

function patchStreamSlot(streamEl, cache, { cid, hasLiveStreamCard, visibleStreamText, visibleStreamThinking, streamLeak, streamMdOpts }) {
  if (!hasLiveStreamCard) {
    if (cache.hasLiveStreamCard || streamEl.firstChild) { if (cache.streamCid) captureOpenDetailsFromDom(streamEl, cache.streamCid); clearNode(streamEl); }
    Object.assign(cache, { hasLiveStreamCard: false, streamCid: cid, streamText: '', streamThinking: '', streamLeakLines: 0, streamLeakPreview: '', streamNodes: null });
    return;
  }
  const leakLines = streamLeak?.lines || 0, leakPreview = streamLeak?.preview || '';
  if (cache.hasLiveStreamCard && cache.streamCid === cid && cache.streamNodes?.card.parentNode === streamEl && cache.streamText === visibleStreamText && cache.streamThinking === visibleStreamThinking && cache.streamLeakLines === leakLines && cache.streamLeakPreview === leakPreview) return;

  if (!cache.streamNodes || cache.streamCid !== cid || cache.streamNodes.card.parentNode !== streamEl) {
    if (cache.streamCid) captureOpenDetailsFromDom(streamEl, cache.streamCid);
    clearNode(streamEl);
    const head = div('rc-stream-head', span('rc-pulse'), span('', '实时生成流')), card = div('rc-stream-card', head);
    streamEl.appendChild(card);
    cache.streamNodes = { card, head, thinkingEl: null, thinkingSummary: null, thinkingPre: null, mdNode: null, leakEl: null, leakSummary: null, leakPre: null };
    Object.assign(cache, { streamText: '', streamThinking: '', streamLeakLines: 0, streamLeakPreview: '' });
  }
  const sn = cache.streamNodes;
  if (visibleStreamThinking) {
    const lbl = `实时思考 (${visibleStreamThinking.length} 字)`;
    if (!sn.thinkingEl) {
      sn.thinkingSummary = el('summary.rc-activity-summary', lbl); sn.thinkingPre = preEl(visibleStreamThinking);
      sn.thinkingEl = makeTrackedDetails({ className: 'rc-activity-group' }, 'stream-thinking', cid, sn.thinkingSummary, div('rc-activity-body', sn.thinkingPre));
      sn.card.insertBefore(sn.thinkingEl, sn.head.nextSibling);
    } else if (visibleStreamThinking !== cache.streamThinking) { sn.thinkingSummary.textContent = lbl; sn.thinkingPre.textContent = visibleStreamThinking; }
  } else if (sn.thinkingEl) { sn.thinkingEl.remove(); sn.thinkingEl = sn.thinkingSummary = sn.thinkingPre = null; }

  if (visibleStreamText) {
    if (visibleStreamText !== cache.streamText || !sn.mdNode) {
      const nextMd = renderSafeMarkdown(visibleStreamText, streamMdOpts);
      if (sn.mdNode?.parentNode === sn.card) sn.card.replaceChild(nextMd, sn.mdNode); else sn.card.insertBefore(nextMd, sn.leakEl || null);
      sn.mdNode = nextMd;
    }
  } else if (sn.mdNode) { sn.mdNode.remove(); sn.mdNode = null; }

  if (streamLeak) {
    const lbl = `已自动折叠模型越界续写片段（约 ${leakLines} 行）`;
    if (!sn.leakEl) {
      sn.leakSummary = el('summary.rc-activity-summary', lbl); sn.leakPre = preEl(leakPreview);
      sn.leakEl = makeTrackedDetails({ className: 'rc-activity-group rc-eos-leak-fold' }, 'eosleak:stream', cid, sn.leakSummary, div('rc-activity-body', sn.leakPre));
      sn.card.appendChild(sn.leakEl);
    } else {
      if (leakLines !== cache.streamLeakLines) sn.leakSummary.textContent = lbl;
      if (leakPreview !== cache.streamLeakPreview) sn.leakPre.textContent = leakPreview;
    }
  } else if (sn.leakEl) { sn.leakEl.remove(); sn.leakEl = sn.leakSummary = sn.leakPre = null; }

  Object.assign(cache, { hasLiveStreamCard: true, streamCid: cid, streamText: visibleStreamText, streamThinking: visibleStreamThinking, streamLeakLines: leakLines, streamLeakPreview: leakPreview });
}

const STEP_ROLES = {
  USER_INPUT: ['用户', 'user'], 14: ['用户', 'user'], PLANNER_RESPONSE: ['助手', 'assistant'], 15: ['助手', 'assistant'],
  TOOL_CALL: ['工具调用', 'tool'], GENERIC: ['工具调用', 'tool'], 132: ['工具调用', 'tool'],
  ERROR_MESSAGE: ['错误', 'error'], 17: ['错误', 'error'], CHECKPOINT: ['上下文已压缩', 'checkpoint'], 23: ['上下文已压缩', 'checkpoint'],
  SYSTEM_MESSAGE: ['系统', 'system'], 101: ['系统', 'system'],
};

export function renderStepCard(step, { hideThinkingProse = false, compact = false, onOpenArtifact = null, onDownloadFile = null, onPreviewFile = null, resolveImageUrl = null, getCachedImageUrl = null, onSelectConversation = null, cid = '', execById = null, planArgsById = null } = {}) {
  const typeStr = String(step.type || 'STEP'), statusInfo = normalizeStepStatus(step.status);
  const [roleLabel, roleAttr] = STEP_ROLES[typeStr] || [typeStr, 'system'];
  if (compact && (roleAttr === 'checkpoint' || (roleAttr === 'user' && String(step.text || '').startsWith(SILENT_RESUME_SENTINEL)))) {
    return el('div', { className: 'rc-checkpoint-divider', 'data-type': typeStr, 'data-role': roleAttr },
      span('rc-checkpoint-label', roleAttr === 'checkpoint' ? '上下文已压缩 (/compact)' : '已触发静默续跑'));
  }

  const artifactFeedback = roleAttr === 'user' && Array.isArray(step.artifactFeedback) ? step.artifactFeedback.filter((x) => x && (x.fileName || x.title || x.uri)) : [];
  const isPureProceed = roleAttr === 'user' && artifactFeedback.length > 0 && !String(step.text || '').trim() && Number(step.mediaCount || 0) === 0 && !step.images?.length;
  const isDone = statusInfo.label === 'DONE';
  const hasErrBody = Boolean(String(step.text || '').trim() || step.error || (step.thinking && !hideThinkingProse) || step.toolCalls?.length || step.mediaCount > 0 || artifactFeedback.length);
  const useCompactBubble = compact && (roleAttr === 'user' || roleAttr === 'assistant');

  const card = el('article', {
    className: 'rc-step', 'data-type': typeStr, 'data-role': roleAttr,
    ...(compact ? { 'data-compact': 'true' } : {}), ...(isPureProceed ? { 'data-proceed': 'true' } : {}),
    ...(compact && roleAttr === 'error' && !hasErrBody ? { 'data-empty': 'true' } : {}),
  });

  if (!useCompactBubble) {
    card.appendChild(div('rc-step-head', span('rc-step-role', `${roleLabel} #${step.idx ?? '?'}`),
      div('rc-dock-group', step.createdAt ? span('rc-step-time', formatTime(step.createdAt)) : null, !isDone || !compact ? pill(statusInfo.label, statusInfo.tone, `rc-step-status-pill${isDone ? ' is-done' : ''}`) : null)));
  }

  if (step.thinking && !hideThinkingProse) {
    const t = String(step.thinking);
    card.appendChild(makeTrackedDetails({ className: compact ? 'rc-activity-group' : 'rc-details' }, `think:${step.idx ?? 'x'}`, cid,
      el('summary', { className: compact ? 'rc-activity-summary' : undefined, text: compact ? `思考过程 (${t.length} 字)` : `Thinking 思考过程 (${t.length} 字符，点击展开)` }),
      div(compact ? 'rc-activity-body' : 'rc-details-body', preEl(t))));
  }

  if (compact && roleAttr === 'assistant' && step.toolCalls?.length) {
    const g = renderActivityGroup([{ ...step, thinking: '' }], { hideThinkingProse: true, execById, planArgsById, cid, groupKey: `inline:${step.idx ?? 'x'}` });
    if (g) card.appendChild(g);
  }

  const stepImgs = Array.isArray(step.images) ? step.images.map((it, idx) => {
    const o = typeof it === 'string' ? { path: it } : it || {};
    const target = String(o.path || o.savedPath || o.dataUrl || (/^https?:\/\//i.test(o.url || '') ? o.url : '') || '').trim();
    return target ? { target, name: String(o.name || step.mediaNames?.[idx] || `图片 ${idx + 1}`) } : null;
  }).filter(Boolean) : [];
  const mediaCount = Math.max(Number(step.mediaCount || 0), roleAttr === 'user' ? stepImgs.length : 0);
  if (mediaCount > 0) {
    const namesHint = step.mediaNames?.length ? step.mediaNames.join(', ') : '';
    if (onPreviewFile && stepImgs.length === 1) {
      card.appendChild(btn('rc-step-media-badge is-clickable', null, () => onPreviewFile(stepImgs[0].target, stepImgs[0].name),
        { title: `点击预览图片${namesHint ? `：${namesHint}` : ''}`, 'aria-label': `预览附带的 ${mediaCount} 张图片` },
        imgIcoBadge(13), span('rc-step-media-txt', `附带 ${mediaCount} 张图片`), span('rc-img-cta', '查看 ›')));
    } else if (onPreviewFile && stepImgs.length > 1) {
      card.appendChild(div('rc-step-media-box',
        el('div', { className: 'rc-step-media-badge is-header', ...(namesHint ? { title: namesHint } : {}) }, span('rc-step-media-txt', `附带 ${mediaCount} 张图片`), span('rc-img-hint', '点击查看')),
        div('rc-step-img-chips', ...stepImgs.map((im, idx) => btn('rc-img-icon-btn', null, () => onPreviewFile(im.target, im.name),
          { title: `点击预览 ${im.name}`, 'aria-label': `预览图片 ${idx + 1}` }, imgIcoBadge(12), span('', `图 ${idx + 1}`), span('rc-img-chev', '›'))))));
    } else {
      card.appendChild(el('div', { className: 'rc-step-media-badge', ...(namesHint ? { title: namesHint } : {}) }, imgIcoBadge(13), span('rc-step-media-txt', `附带 ${mediaCount} 张图片`)));
    }
  }

  if (artifactFeedback.length) {
    const chips = artifactFeedback.map((af) => {
      const label = af.title || af.fileName || '文档';
      return btn('rc-artifact-chip', null, () => openArtifactRef(af, cid, onOpenArtifact, onPreviewFile, label), { title: `打开文档 ${af.fileName || label}` }, createSvgIcon('doc', { size: 13 }), span('', label));
    });
    card.appendChild(div('rc-artifact-proceeded',
      div('rc-artifact-proceeded-row', span('rc-artifact-proceeded-ico', '✓', { 'aria-hidden': 'true' }), span('rc-artifact-proceeded-lbl', artifactFeedback.every((af) => af.approved !== false) ? '已确认执行' : '已提交文档反馈'), ...chips),
      ...artifactFeedback.map((af) => String(af.comment || '').trim()).filter(Boolean).map((cm) => div('rc-artifact-proceeded-cm', cm))));
  }

  let displayText = step.text ? String(step.text) : '', displayEosLeak = roleAttr === 'assistant' ? step.eosLeak || null : null;
  if (roleAttr === 'assistant' && !displayEosLeak && displayText) {
    const split = splitHallucinatedSystemTail(displayText);
    if (split.hasLeak) { displayText = split.cleanText; displayEosLeak = { lines: Math.max(1, Number(split.leakedLines || 1)), preview: split.leakedText.slice(0, 2048) }; }
  }
  if (displayText) {
    const mdOpts = onOpenArtifact || onDownloadFile || onPreviewFile || resolveImageUrl || getCachedImageUrl || onSelectConversation
      ? { onOpenArtifact, onDownloadFile, onPreviewFile, resolveImageUrl, getCachedImageUrl, onSelectConversation } : null;
    card.appendChild(renderSafeMarkdown(displayText, mdOpts));
  }
  if (roleAttr === 'assistant' && displayEosLeak) {
    card.appendChild(makeLeakFold(Math.max(1, Number(displayEosLeak.lines || 1)), String(displayEosLeak.preview || ''), `eosleak:${step.idx ?? 'x'}`, cid, compact ? 'rc-activity-body' : 'rc-details-body'));
  }
  if ((!compact || roleAttr !== 'assistant') && step.toolCalls?.length) for (const tc of step.toolCalls) card.appendChild(buildToolDetailsRow(tc));
  if (step.error) card.appendChild(preEl(typeof step.error === 'string' ? step.error : JSON.stringify(step.error, null, 2)));

  const showCopy = useCompactBubble && (roleAttr === 'assistant' || roleAttr === 'user') && Boolean(displayText.trim());
  if (useCompactBubble && (step.createdAt || !isDone || showCopy)) {
    card.appendChild(div('rc-step-foot',
      showCopy ? copyBtn(displayText, 'rc-step-copy', { title: roleAttr === 'user' ? '复制用户输入' : '复制整条回复' }) : null,
      !isDone ? pill(statusInfo.label, statusInfo.tone, 'rc-step-status-pill') : null,
      step.createdAt ? span('rc-step-time', formatTime(step.createdAt)) : null));
  }
  return card;
}

export function syncDetailProject(refs, state, convo = findConversationMeta(state, state.selectedId)) {
  const node = refs.detailSub?.querySelector('.rc-detail-project');
  if (!node || !state.selectedId) return;
  let project = resolveConversationProjectInfo(state, convo || { id: state.selectedId });
  if (project.key === 'standalone' && convo?.parentConversationId) {
    const parent = findConversationMeta(state, convo.parentConversationId);
    if (parent) project = resolveConversationProjectInfo(state, parent);
  }
  if (node.textContent !== project.name) node.textContent = node.title = project.name;
}

export function syncDetailConnection(refs, wsStatus, attached) {
  const button = refs.detailSub?.querySelector('.rc-detail-conn');
  if (!button) return;
  const online = wsStatus === 'connected' && attached;
  const label = online ? '在线' : wsStatus === 'connected' ? '宿主离线，仅历史' : wsStatus === 'connecting' || wsStatus === 'reconnecting' ? '重连中' : '离线';
  button.firstElementChild.setAttribute('data-state', online ? 'connected' : 'error');
  button.title = `${label} · 查看连接与宿主状态`;
  button.setAttribute('aria-label', button.title);
}

export function renderDetailTimeline({
  state, refs, onSelectConversation, onApprove = null, onProceedArtifact = null, onOpenArtifact = null,
  onDownloadFile = null, onPreviewFile = null, resolveImageUrl = null, getCachedImageUrl = null,
  onOpenGitDiff = null, onLoadOlder = null, loadingOlder = false, onTapConnStatus = null, onTapProject = null,
}) {
  const cid = state.selectedId, convo = findConversationMeta(state, cid), snap = cid ? state.snapshots.get(cid) : null, streamEntry = cid ? state.streams.get(cid) : null;
  const streamText = typeof streamEntry === 'string' ? streamEntry : streamEntry?.text ?? streamEntry?.streamingText ?? snap?.streamingText ?? '';
  const streamThinking = typeof streamEntry === 'object' && streamEntry ? streamEntry.thinkingText || '' : '';
  const tl = refs.timeline;

  if (refs.detailEngineBadge) syncEngineBadgeEl(refs.detailEngineBadge, state.activeEngine);
  if (!cid) {
    refs.detailTitle.textContent = '请选择一个会话';
    clearNode(refs.detailSub);
    if (refs.detailEngineBadge) refs.detailSub.appendChild(refs.detailEngineBadge);
    resetTimelineSlots(getTimelineCache(tl)); clearNode(tl);
    tl.appendChild(div('rc-empty rc-empty-card',
      div('rc-empty-title', 'AGY Studio Remote'),
      div('', '选择一个会话以查看消息时间线、工具调用与实时流。')
    ));
    return;
  }

  refs.detailTitle.textContent = convo?.title || convo?.summary || cid;
  clearNode(refs.detailSub);
  const turnActive = isConversationTurnActive(convo, snap, streamEntry), bgActive = !turnActive && hasBackgroundTasks(convo, snap, state.conversations);
  const runInfo = bgActive ? { label: '后台任务', tone: 'info' } : normalizeRunStatus(snap?.status ?? convo?.status);
  const wtMeta = state.studioOverview?.worktreeByCid?.[cid] || null;
  appendNodes(refs.detailSub, refs.detailEngineBadge || null, pill(runInfo.label, runInfo.tone),
    btn('rc-detail-conn rc-mobile-only', null, onTapConnStatus, {}, span('rc-brand-dot', null, { 'aria-hidden': 'true' })),
    btn('rc-detail-project rc-mobile-only', null, (ev) => onTapProject?.(ev.currentTarget.textContent), { dir: 'auto' }),
    span('rc-mono rc-detail-cid', cid.slice(0, 13)),
    wtMeta?.branch ? (onOpenGitDiff
      ? btn('rc-pill rc-branch-pill is-clickable', null, () => onOpenGitDiff({ cascadeId: cid, projectId: wtMeta?.projectId || '' }), { 'data-tone': 'info', title: '查看当前分支 Git 变更与 Diff', 'aria-label': `查看 Git 变更 · ${wtMeta.branch}` }, createSvgIcon('git', { size: 12 }), span('', wtMeta.branch))
      : pill(`⎇ ${wtMeta.branch}`, 'info', 'rc-branch-pill')) : null,
    snap?.source ? span('rc-detail-source', `来源: ${snap.source}`) : null);

  syncDetailProject(refs, state, convo);
  syncDetailConnection(refs, state.wsStatus, state.hostAttached);
  const cache = getTimelineCache(tl), prevCid = tl.getAttribute('data-rendered-cid'), prevScrollTop = prevCid === cid ? tl.scrollTop : 0;
  if (prevCid === cid) captureOpenDetailsFromDom(tl, cid);
  const wasNearBottom = prevCid !== cid || tl.scrollHeight - tl.scrollTop - tl.clientHeight < 110;
  const activeEl = tl.ownerDocument?.activeElement || null;
  const steer = ['steer', 'admin'].includes(state.identity?.role);
  const canApprove = steer && allowsConversationAction('canApprove', { cid }, convo, snap);
  if (canApprove && activeEl?.classList?.contains('rc-ask-writein') && tl.contains(activeEl) && prevCid === cid) return;
  tl.setAttribute('data-rendered-cid', cid);

  if (state.snapshotLoading && !snap && !streamText && !streamThinking) { clearNode(tl); resetTimelineSlots(cache); tl.appendChild(buildTimelineLoadingSkeleton()); return; }
  if (state.snapshotError && !snap) { clearNode(tl); resetTimelineSlots(cache); tl.appendChild(div('rc-error-banner', state.snapshotError)); return; }

  const { historyEl, streamEl, liveEl } = ensureTimelineSlots(tl, cache);
  const canWrite = steer && allowsConversationAction('canSend', { cid }, convo, snap);
  const waiting = snap?.waitingSteps?.length ? snap.waitingSteps : convo?.waitingSteps || [];
  const subWaitingList = Array.isArray(convo?.waitingSubagents) ? convo.waitingSubagents : [];
  const studioPrefs = state.studioOverview?.studioPrefs || state.modelCatalog?.studioPrefs || {};
  const hideThinkingProse = studioPrefs.hideThinkingProse !== false, quarantineEosLeaks = studioPrefs.quarantineEosLeaks !== false;
  const steps = Array.isArray(snap?.steps) ? snap.steps : [];
  const showEmpty = !steps.length && !streamText && !waiting.length && !subWaitingList.length;
  const nextBeforeIdx = Number.isInteger(snap?.nextBeforeIdx) ? snap.nextBeforeIdx : -1;
  cache.nextBeforeIdx = nextBeforeIdx > 0 ? nextBeforeIdx : null;

  const historySig = [cid, state.activeEngine || 'agy', snap?.rev ?? '', Number.isInteger(snap?.totalSteps) ? snap.totalSteps : '', Number.isInteger(snap?.lastStepIdx) ? snap.lastStepIdx : '',
    buildStepTailSig(steps), snap?.hasMore ? 1 : 0, nextBeforeIdx, onLoadOlder ? 1 : 0, loadingOlder ? 1 : 0, onOpenArtifact ? 1 : 0, onDownloadFile ? 1 : 0,
    hideThinkingProse ? 1 : 0, quarantineEosLeaks ? 1 : 0, state.themePref || '', state.palettePref || '', showEmpty ? 1 : 0].join('|');

  let { execById, planArgsById, lastPlannerText, lastToolCategory } = cache;
  if (cache.lastStepsRef !== steps || cache.historySig !== historySig) {
    if (prevCid === cid) captureOpenDetailsFromDom(historyEl, cid);
    ({ execById, planArgsById } = buildToolExecutionIndex(steps));
    lastPlannerText = ''; lastToolCategory = '';
    for (let i = steps.length - 1; i >= 0; i--) {
      const s = steps[i];
      if (!lastPlannerText && (s?.type === 'PLANNER_RESPONSE' || s?.type === '15')) {
        const raw = String(s.text || '');
        lastPlannerText = (!s.eosLeak && raw ? splitHallucinatedSystemTail(raw).cleanText : raw).trim();
      }
      if (!lastToolCategory && s?.toolCalls?.length) lastToolCategory = humanizeToolCategory(s.toolCalls[s.toolCalls.length - 1]?.name || s.toolCalls[s.toolCalls.length - 1]?.toolName);
      if (lastPlannerText && lastToolCategory) break;
    }
    const histFrag = document.createDocumentFragment(), tailCommands = new Set();
    if (snap?.hasMore && nextBeforeIdx > 0 && onLoadOlder) {
      histFrag.appendChild(div('rc-load-older-wrap', btnSm('rc-load-older-btn', null, () => onLoadOlder(cid, nextBeforeIdx),
        { 'data-loading': String(Boolean(loadingOlder)), disabled: Boolean(loadingOlder) },
        loadingOlder ? span('rc-mini-spinner', null, { 'aria-hidden': 'true' }) : null,
        span('', loadingOlder ? '正在加载更早消息…' : `加载更早消息（步骤 #${nextBeforeIdx} 之前）`))));
    }
    if (showEmpty) histFrag.appendChild(div('rc-empty', '该会话暂无可显示步骤。'));
    else {
      let actBatch = [], errBatch = [];
      const flushAct = () => { if (!actBatch.length) return; const g = renderActivityGroup(actBatch, { hideThinkingProse, execById, planArgsById, cid, groupKey: `act:${actBatch[0]?.idx ?? 'x'}` }); if (g) histFrag.appendChild(g); actBatch = []; };
      const flushErr = () => { if (!errBatch.length) return; histFrag.appendChild(renderErrorGroup(errBatch, { cid, groupKey: `err:${errBatch[0]?.idx ?? 'x'}` })); errBatch = []; };
      for (const step of steps) {
        if (!step || isInternalSystemStep(step)) continue;
        if (!step.eosLeak && isActivityStep(step)) {
          if (!isVisibleActivityStep(step, hideThinkingProse)) continue;
          if (isThinkingOnlyStep(step)) {
            flushAct(); flushErr();
            const g = renderActivityGroup([step], { hideThinkingProse, execById, planArgsById, cid, groupKey: `think:${step.itemId || (step.idx ?? 'x')}` });
            if (g) histFrag.appendChild(g);
            continue;
          }
          flushErr(); actBatch.push(step); continue;
        }
        if (isErrorStep(step)) { flushAct(); errBatch.push(step); continue; }
        flushAct(); flushErr();
        histFrag.appendChild(renderStepCard(step, { hideThinkingProse, compact: true, onOpenArtifact, onDownloadFile, onPreviewFile, resolveImageUrl, getCachedImageUrl, onSelectConversation, cid, execById, planArgsById }));
      }
      if (state.activeEngine === 'codex' && actBatch.length) {
        for (const tc of actBatch.flatMap((s) => s.toolCalls || [])) if (tc?.id && tc.name === 'commandExecution') tailCommands.add(String(tc.id));
      }
      flushAct(); flushErr();
    }
    clearNode(historyEl); historyEl.appendChild(histFrag);
    Object.assign(cache, { tailCommands, lastStepsRef: steps, historySig, execById, planArgsById, lastPlannerText, lastToolCategory });
  }

  const rawStream = String(streamText || ''), splitStream = rawStream ? splitHallucinatedSystemTail(rawStream) : null;
  const visibleStreamText = splitStream ? splitStream.cleanText : '';
  const streamLeak = splitStream?.hasLeak ? { lines: Math.max(1, Number(splitStream.leakedLines || 1)), preview: splitStream.leakedText.slice(0, 2048) } : null;
  const dupLast = Boolean(rawStream && lastPlannerText && (rawStream.trim() === lastPlannerText || (visibleStreamText && visibleStreamText.trim() === lastPlannerText)));
  const visibleStreamThinking = hideThinkingProse ? '' : streamThinking;
  const hasLiveStreamCard = Boolean(turnActive && (visibleStreamText || streamLeak || visibleStreamThinking) && !dupLast);
  patchStreamSlot(streamEl, cache, {
    cid, hasLiveStreamCard, visibleStreamText, visibleStreamThinking, streamLeak,
    streamMdOpts: onOpenArtifact || onDownloadFile || onPreviewFile || onSelectConversation ? { onOpenArtifact, onDownloadFile, onPreviewFile, onSelectConversation } : null,
  });

  const frag = document.createDocumentFragment(), tailCommands = cache.tailCommands || new Set();
  const liveExec = collectLiveExecutionState({ steps, snap, execById, planArgsById, state, convo, cid });
  const alreadyShown = !hasLiveStreamCard && !liveExec.runningSubagents.length && !liveExec.latestChecklist && !liveExec.latestFocus && !liveExec.isThinking && liveExec.runningTasks.length > 0 && liveExec.runningTasks.every((task) => !task.terminalTitle && tailCommands.has(task.key));
  const livePanel = !alreadyShown && renderLiveExecutionPanel({ cid, isLiveRunning: turnActive && !hasLiveStreamCard && !waiting.length, backgroundRunning: bgActive, lastToolCategory, ...liveExec, onSelectConversation });
  if (livePanel) frag.appendChild(livePanel);

  const hostOnline = Boolean(state.hostAttached && state.wsStatus === 'connected'), canProceed = !turnActive && !waiting.length, busyUri = String(state.proceedingArtifactUri || '');
  for (const art of Array.isArray(snap?.pendingArtifacts) ? snap.pendingArtifacts.filter((a) => a && (a.fileName || a.title || a.uri)) : []) {
    const title = art.title || art.fileName || '文档', isBusyThis = Boolean(busyUri && busyUri === art.uri);
    frag.appendChild(el('div', { className: 'rc-artifact-card', 'data-request-feedback': String(Boolean(art.requestFeedback)) },
      btn('rc-artifact-card-body', null, () => openArtifactRef(art, cid, onOpenArtifact, onPreviewFile, title), { title: `查看文档 ${art.fileName || title}` },
        div('rc-artifact-card-head', span('rc-artifact-card-title', null, null, createSvgIcon('doc', { size: 15 }), span('', title)), span('rc-artifact-card-open', '查看 ›')),
        art.summary ? div('rc-artifact-card-sum', art.summary) : null),
      art.requestFeedback && canProceed ? div('rc-artifact-card-foot',
        btn('rc-artifact-proceed-btn', null, () => onProceedArtifact?.(cid, art), { disabled: !canWrite || !hostOnline || !onProceedArtifact || Boolean(busyUri), 'data-busy': String(isBusyThis) },
          isBusyThis ? span('rc-mini-spinner', null, { 'aria-hidden': 'true' }) : null, span('', isBusyThis ? '正在确认执行…' : '确认执行')),
        !canWrite ? span('rc-artifact-card-hint', '只读模式无法执行') : !hostOnline ? span('rc-artifact-card-hint', '桌面端离线') : null) : null));
  }

  for (const card of renderWaitingCards(waiting, { cid, convo, snap, canWrite: canApprove, hostAttached: hostOnline, busyHash: (state.approvingByCid instanceof Map ? state.approvingByCid.get(cid) : '') || state.approvingHash || '', onApprove })) frag.appendChild(card);
  for (const sub of subWaitingList) {
    if (!sub?.id || !sub.waitingSteps?.length) continue;
    frag.appendChild(div('rc-waiting-card',
      div('rc-waiting-head', span('', `⏳ 子代理等待审批 · ${sub.title || sub.summary || sub.id.slice(0, 8)}`), pill(`${sub.waitingSteps.length} 项`, 'warn')),
      sub.waitingSteps[0]?.commandLine ? preEl(String(sub.waitingSteps[0].commandLine)) : null,
      allowsConversationAction('canWatch', { cid }, convo, snap, sub) && sub.capabilities?.canJump !== false
        ? div('rc-dock-group', btnSm('', '查看并实时跟踪该子代理', () => onSelectConversation(sub.id))) : null));
  }
  clearNode(liveEl); liveEl.appendChild(frag);
  if (wasNearBottom) tl.scrollTop = tl.scrollHeight;
  else if (prevCid === cid) tl.scrollTop = prevScrollTop;
}
