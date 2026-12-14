/**
 * AGY Studio Remote PWA — New Chat Modal, Mobile History, Opus Gate Actions, Drafts & Slash Bar
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import {
  activateFocusTrap, appendNodes, attrs, btn, btnSm, clearNode, createSvgIcon,
  div, el, mergeEffectiveProjects, releaseFocusTrap, setHidden, span,
} from './ui-helpers.mjs';

const setTextDiff = (node, txt) => { if (node && node.textContent !== txt) node.textContent = txt; };

export function syncTurboConfirmBar(labelEl, checkboxEl, textEl, { writable = false, needTurboConfirm = false, confirmed = false, busy = false } = {}) {
  if (!labelEl || !checkboxEl) return;
  const active = Boolean(writable && needTurboConfirm);
  checkboxEl.checked = Boolean(active && confirmed);
  checkboxEl.disabled = Boolean(busy);
  setHidden(labelEl, !active);
  labelEl.setAttribute('data-confirmed', active && confirmed ? 'true' : 'false');
  if (active && textEl) {
    textEl.textContent = confirmed ? 'TURBO 本会话已确认（点击可撤销）' : 'TURBO 模式：勾选允许本会话直接执行本机操作';
  }
}

const newChatModalDom = new WeakMap();

function resolveNewChatProjectPath(proj) {
  if (!proj || typeof proj !== 'object') return { display: '', full: '' };
  const r0 = Array.isArray(proj.roots) && proj.roots.length ? (typeof proj.roots[0] === 'string' ? proj.roots[0] : proj.roots[0]?.path || '') : '';
  const full = String(proj.rootPath || proj.cwd || proj.path || r0 || '').trim(), shortP = String(proj.shortPath || '').trim();
  return { display: full || shortP, full: full || shortP };
}

export function renderNewChatModal(
  container,
  { open = false, projects = [], selectedProjectId = '', promptText = '', busy = false, errorText = '',
    needTurboConfirm = false, turboConfirmed = false, online = false,
    onProjectChange = null, onPromptChange = null, onTurboChange = null, onSubmit = null, onClose = null } = {}
) {
  if (!container) return;
  setHidden(container, !open);
  if (!open) {
    if (newChatModalDom.has(container) || container.childNodes.length) { clearNode(container); newChatModalDom.delete(container); }
    releaseFocusTrap(container);
    return;
  }
  const prevActiveEl = container.ownerDocument?.activeElement || null;
  let dom = newChatModalDom.get(container);
  if (!dom || dom.backdrop?.parentNode !== container) {
    const h = { busy: false, onProjectChange: null, onPromptChange: null, onTurboChange: null, onSubmit: null, onClose: null };
    const projPathText = span('rc-modal-proj-path-text rc-mono');
    const projPathRow = el('div', { className: 'rc-modal-proj-path rc-hidden', 'data-role': 'new-chat-project-path', 'data-empty': 'true' },
      createSvgIcon('folder', { size: 13, className: 'rc-svg-icon rc-modal-proj-path-ico' }), projPathText);
    let domRef = null;
    const syncProjectPath = (pid) => {
      const cleanPid = String(pid || '').trim();
      if (!cleanPid) { setHidden(projPathRow, true); projPathRow.setAttribute('data-empty', 'true'); projPathRow.removeAttribute('title'); return setTextDiff(projPathText, ''); }
      const { display, full } = resolveNewChatProjectPath((domRef?.projectList || []).find((p) => p && String(p.id || '') === cleanPid));
      setHidden(projPathRow, false);
      projPathRow.setAttribute('data-empty', display ? 'false' : 'true');
      if (full) projPathRow.setAttribute('title', full); else projPathRow.removeAttribute('title');
      setTextDiff(projPathText, display || '未绑定本地目录');
    };
    const selectEl = el('select', { className: 'rc-select', onChange: (ev) => { const v = String(ev.target.value || ''); h.onProjectChange?.(v); syncProjectPath(v); } });
    const textareaEl = el('textarea', {
      className: 'rc-modal-textarea', rows: '4', placeholder: '输入首条指令，直接启动新会话…',
      onInput: (ev) => h.onPromptChange?.(ev.target.value),
      onKeydown: (ev) => { if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') { ev.preventDefault(); h.onSubmit?.(); } },
    });
    const turboCheckbox = el('input', { type: 'checkbox', onChange: (ev) => h.onTurboChange?.(Boolean(ev.target.checked)) });
    const turboText = span(), turboRow = el('label', { className: 'rc-turbo-inline rc-hidden' }, turboCheckbox, turboText);
    const errorEl = el('div', { className: 'rc-action-banner rc-hidden', 'data-tone': 'danger' });
    const closeBtn = btnSm('is-ghost', '关闭', () => h.onClose?.()), cancelBtn = btnSm('rc-new-chat-cancel', '取消', () => h.onClose?.());
    const submitSpin = span('rc-submit-spinner rc-hidden', null, { 'aria-hidden': 'true' }), submitLabel = span('rc-submit-label', '开始对话');
    const submitDots = span('rc-submit-dots rc-hidden', null, { 'aria-hidden': 'true' }, span('rc-submit-dot'), span('rc-submit-dot'), span('rc-submit-dot'));
    const submitBtn = btnSm('is-primary rc-new-chat-submit', null, () => h.onSubmit?.(), { 'data-busy': 'false', 'aria-busy': 'false' }, submitSpin, submitLabel, submitDots);
    const busyBar = el('div', { className: 'rc-modal-busy-bar rc-hidden', 'aria-hidden': 'true' }, span('rc-modal-busy-fill'));
    const card = el('div', { className: 'rc-modal-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': '新建会话', 'data-busy': 'false', onClick: (ev) => ev?.stopPropagation?.() },
      busyBar, div('rc-model-pop-head', el('strong', { text: '新建会话' }), closeBtn),
      div('rc-modal-field', el('label', { className: 'rc-modal-label', text: '所属项目' }), selectEl, projPathRow),
      div('rc-modal-field', el('label', { className: 'rc-modal-label', text: '首条指令' }), textareaEl),
      turboRow, errorEl, div('rc-modal-actions', cancelBtn, submitBtn));
    const backdrop = el('div', { className: 'rc-modal-backdrop', onClick: () => { if (!h.busy) h.onClose?.(); } }, card);
    clearNode(container); appendNodes(container, backdrop);
    dom = domRef = { handlers: h, backdrop, card, busyBar, selectEl, syncProjectPath, projectList: [], textareaEl, turboRow, turboCheckbox, turboText, errorEl, closeBtn, cancelBtn, submitBtn, submitSpin, submitLabel, submitDots, projectsSig: null };
    newChatModalDom.set(container, dom);
  }

  const isBusy = Boolean(busy), activeEl = container.ownerDocument?.activeElement || null;
  Object.assign(dom.handlers, { busy: isBusy, onProjectChange, onPromptChange, onTurboChange, onSubmit, onClose });
  const projectList = Array.isArray(projects) ? projects : [];
  dom.projectList = projectList;
  const projectsSig = projectList.map((p) => `${String(p?.id || '')}\u0000${String(p?.name || p?.shortPath || p?.id || 'Project')}`).join('\u0001');
  if (dom.projectsSig !== projectsSig && activeEl !== dom.selectEl) {
    clearNode(dom.selectEl);
    appendNodes(dom.selectEl, el('option', { value: '', text: '默认独立会话（不绑定项目）' }),
      ...projectList.map((p) => el('option', { value: String(p.id || ''), text: p.name || p.shortPath || p.id || 'Project' })));
    dom.projectsSig = projectsSig;
  }
  const nextProjectId = String(selectedProjectId || ''), nextPrompt = String(promptText || ''), nextError = String(errorText || '');
  dom.selectEl.disabled = isBusy;
  if (dom.selectEl.value !== nextProjectId && activeEl !== dom.selectEl) dom.selectEl.value = nextProjectId;
  dom.syncProjectPath(activeEl === dom.selectEl ? dom.selectEl.value : nextProjectId);
  dom.textareaEl.disabled = isBusy;
  if (dom.textareaEl.value !== nextPrompt && (activeEl !== dom.textareaEl || nextPrompt === '')) dom.textareaEl.value = nextPrompt;

  setHidden(dom.turboRow, !needTurboConfirm);
  dom.turboRow.setAttribute('data-confirmed', turboConfirmed ? 'true' : 'false');
  dom.turboCheckbox.checked = Boolean(needTurboConfirm && turboConfirmed);
  dom.turboCheckbox.disabled = isBusy;
  setTextDiff(dom.turboText, turboConfirmed ? 'TURBO 新会话已确认' : 'TURBO 模式：勾选允许新会话直接执行本机操作');
  setHidden(dom.errorEl, !nextError);
  setTextDiff(dom.errorEl, nextError);

  const busyStr = isBusy ? 'true' : 'false';
  dom.card?.setAttribute('data-busy', busyStr);
  setHidden(dom.busyBar, !isBusy); setHidden(dom.submitSpin, !isBusy); setHidden(dom.submitDots, !isBusy);
  dom.closeBtn.disabled = dom.cancelBtn.disabled = isBusy;
  dom.submitBtn.disabled = !online || isBusy || !nextPrompt.trim() || (needTurboConfirm && !turboConfirmed);
  attrs(dom.submitBtn, { 'data-busy': busyStr, 'aria-busy': busyStr });
  setTextDiff(dom.submitLabel, isBusy ? '正在启动' : '开始对话');
  activateFocusTrap(container, dom.card, prevActiveEl);
}

const WRITE_ERROR_MAP = {
  forbidden_role_observe: '当前设备为只读角色 (observe)，无法执行远程写操作',
  host_not_attached: 'Antigravity 桌面宿主未连接，无法执行写操作',
  host_offline: 'Antigravity 桌面宿主未连接，无法执行写操作',
  turbo_write_confirmation_required: '本机处于 TURBO 或未知权限模式，请先勾选高危确认框后再发送',
  waiting_step_mismatch: '目标审批步骤已变化或已失效，已自动刷新最新状态',
  write_rate_limited: '写操作过于频繁，请稍后再试',
  too_many_concurrent_writes: '并发写请求过多，请等待当前操作完成',
  idempotency_key_conflict: '请求幂等键冲突，已重置请求标识，请重新确认后发送',
  outcome_unknown: '远端执行结果未知（请求超时或连接中断），已自动刷新会话状态，请确认是否已生效后再决定是否重发',
  cascade_write_busy: '桌面端或另一请求正在操作该会话，请稍后再试',
  resume_state_changed: '会话状态已更新，当前无需续跑，已自动刷新状态',
  compact_requires_active_pane: '请先在桌面端激活对应会话窗口，或使用发送框触发压缩',
  compact_rejected_or_busy: '当前会话正在运行或等待审批，请稍后再压缩上下文',
  compact_unavailable: '当前宿主版本暂不支持远程触发 /compact',
  artifact_not_found: '未找到对应的文档 Artifact',
  sensitive_file_blocked: '该文件属于敏感凭据/环境变量，已按安全策略禁止查看',
  not_a_git_repo: '当前目录不是 Git 仓库',
  project_not_authorized: '该项目目录未在桌面端授权列表中',
  create_not_supported: '当前宿主版本暂不支持远程新建会话，请重启桌面端后重试',
  project_not_found: '未找到目标项目，请刷新后重试',
  model_not_found: '未找到目标模型选项，已保持当前模型',
  invalid_model: '未找到目标模型选项，已保持当前模型',
  unsupported_media_mime: '仅支持 PNG / JPEG / WebP / GIF 格式图片',
  media_payload_too_large: '图片附件体积过大，请减少张数或换小尺寸截图',
  image_too_large: '图片附件体积过大，请减少张数或换小尺寸截图',
  too_many_media_items: '单次最多附带 4 张图片',
  annotate_not_supported: '当前桌面宿主暂不支持远程修改会话属性，请重启桌面端后重试',
  invalid_title: '会话标题不能为空',
};

export const formatWriteError = (err) => { const c = String(err?.code || err?.message || '操作失败'); return WRITE_ERROR_MAP[c] || c; };

export function createNewChatController({
  state, getRefs, getWsClient, canSteer, isTurboPreset, createIdempotencyKey, uuidRe,
  setActionNotice, selectConversation, refreshAllData, onRequestClose, onCreatedWithTurbo = null,
}) {
  const isOnline = () => Boolean(state.hostAttached && state.wsStatus === 'connected');
  function render() {
    const refs = getRefs();
    if (!refs?.newChatModal) return;
    renderNewChatModal(refs.newChatModal, {
      open: state.newChatOpen && canSteer(), projects: mergeEffectiveProjects(state),
      selectedProjectId: state.newChatProjectId, promptText: state.newChatPrompt, busy: state.newChatBusy,
      errorText: state.newChatError, needTurboConfirm: isTurboPreset(state.globalPreset),
      turboConfirmed: state.newChatTurboConfirmed, online: isOnline(),
      onProjectChange: (pid) => { state.newChatProjectId = pid; },
      onPromptChange: (txt) => {
        state.newChatPrompt = txt; state.newChatError = '';
        const b = refs.newChatModal.querySelector('.rc-new-chat-submit');
        if (b) b.disabled = !isOnline() || state.newChatBusy || !String(txt || '').trim() || (isTurboPreset(state.globalPreset) && !state.newChatTurboConfirmed);
      },
      onTurboChange: (checked) => { state.newChatTurboConfirmed = checked; render(); },
      onSubmit: submit,
      onClose: () => {
        if (state.newChatBusy) return;
        if (typeof onRequestClose === 'function') return onRequestClose();
        state.newChatOpen = false; state.newChatError = ''; render();
      },
    });
  }

  async function submit() {
    const wsClient = getWsClient(), text = String(state.newChatPrompt || '').trim(), needTurbo = isTurboPreset(state.globalPreset);
    if (!wsClient || !canSteer() || state.newChatBusy || !text || (needTurbo && !state.newChatTurboConfirmed)) return;
    state.newChatBusy = true; state.newChatError = ''; render();
    try {
      const usedTurbo = Boolean(needTurbo && state.newChatTurboConfirmed);
      const res = await wsClient.createConversation({
        projectId: state.newChatProjectId || '', text, idempotencyKey: createIdempotencyKey(), turboWriteConfirmed: usedTurbo,
      });
      state.newChatOpen = false; state.newChatPrompt = ''; state.newChatBusy = false;
      state.newChatTurboConfirmed = Boolean(state.newChatTurboDefault);
      setActionNotice('新会话已启动'); render();
      if (res?.cascadeId && uuidRe.test(res.cascadeId)) {
        if (usedTurbo) onCreatedWithTurbo?.(res.cascadeId);
        if (Array.isArray(state.conversations) && !state.conversations.some((c) => c?.id === res.cascadeId)) {
          state.conversations = [{ id: res.cascadeId, title: text.slice(0, 96), summary: text, status: 'RUNNING', turnActive: true, lastModifiedTime: Date.now(), projectId: state.newChatProjectId || '' }, ...state.conversations];
        }
        selectConversation(res.cascadeId);
      } else onRequestClose?.({ alreadyClosed: true });
      refreshAllData();
    } catch (err) {
      state.newChatError = formatWriteError(err);
    } finally {
      if (state.newChatBusy) { state.newChatBusy = false; render(); }
    }
  }
  return { render, submit };
}

export function createMobileHistoryController({
  state, getLayoutMode, hasOpenModal = null, onNavigateToList, onNavigateToDetail, onCloseOverlays, onCloseModal,
}) {
  const activeCid = () => (state.activeEngine === 'codex' ? state.codex?.selectedThreadId : state.selectedId) || '';
  let bound = false, suppressNextPop = '', pendingReplaceDetailCid = '', suppressTimer = null;
  const isMobile = () => getLayoutMode() === 'mobile';
  const hasHistory = () => typeof window !== 'undefined' && typeof window.history?.pushState === 'function';
  const tryHist = (fn) => { if (hasHistory()) try { fn(window.history); } catch {} };

  const clearSuppressPop = () => {
    suppressNextPop = ''; pendingReplaceDetailCid = '';
    if (suppressTimer) { clearTimeout(suppressTimer); suppressTimer = null; }
  };
  const armSuppressPop = (kind, replaceDetailCid = '') => {
    clearSuppressPop(); suppressNextPop = kind; pendingReplaceDetailCid = replaceDetailCid;
    suppressTimer = setTimeout(() => { suppressTimer = null; suppressNextPop = ''; pendingReplaceDetailCid = ''; }, 500);
  };
  const ensureBaseState = () => tryHist((h) => { if (!h.state?.rcView) h.replaceState({ rcView: 'list' }, ''); });
  const popIfView = (view) => {
    if (!isMobile() || !hasHistory() || window.history.state?.rcView !== view) return;
    armSuppressPop(view);
    try { window.history.back(); } catch { clearSuppressPop(); }
  };

  function enterDetail(cid) {
    if (!isMobile() || !cid) return;
    tryHist((h) => {
      ensureBaseState();
      const cur = h.state;
      if (cur?.rcView === 'modal' && cur.fromView === 'detail') { armSuppressPop('modal-to-detail', cid); h.back(); }
      else if (cur?.rcView === 'modal' || cur?.rcView === 'detail') h.replaceState({ rcView: 'detail', cid }, '');
      else h.pushState({ rcView: 'detail', cid }, '');
    });
  }
  const leaveDetail = () => { onNavigateToList?.(); popIfView('detail'); };
  const enterModal = () => {
    if (!isMobile()) return;
    tryHist((h) => { ensureBaseState(); if (h.state?.rcView !== 'modal') h.pushState({ rcView: 'modal', fromView: state.mobileView || 'list', cid: activeCid() }, ''); });
  };
  const leaveModal = ({ alreadyClosed = false } = {}) => { if (!alreadyClosed) onCloseModal?.(); popIfView('modal'); };

  function handlePopState(ev) {
    if (suppressNextPop) {
      const cidToReplace = pendingReplaceDetailCid;
      clearSuppressPop();
      if (cidToReplace) tryHist((h) => h.replaceState({ rcView: 'detail', cid: cidToReplace }, ''));
      return;
    }
    if (!isMobile()) return;
    const next = ev?.state || {};
    if (state.modelPopoverOpen || state.contextPopoverOpen || state.moreMenuOpen || state.inboxOpen) {
      onCloseOverlays?.();
      if (state.mobileView === 'detail' && activeCid() && next.rcView !== 'detail') tryHist((h) => h.pushState({ rcView: 'detail', cid: activeCid() }, ''));
      return;
    }
    const modalOpen = Boolean(state.viewer?.open || state.newChatOpen || (typeof hasOpenModal === 'function' ? hasOpenModal() : typeof document !== 'undefined' && document.getElementById('project-modal')));
    if (modalOpen && next.rcView !== 'modal') return onCloseModal?.();
    if (next.rcView === 'detail' && next.cid) return onNavigateToDetail?.(next.cid);
    if (state.mobileView === 'detail') onNavigateToList?.();
  }

  const bind = () => { if (!bound && typeof window !== 'undefined') { bound = true; ensureBaseState(); window.addEventListener('popstate', handlePopState); } };
  return { bind, enterDetail, leaveDetail, enterModal, leaveModal, handlePopState, closeOverlays: () => onCloseOverlays?.(), closeModal: leaveModal, navigateToList: () => onNavigateToList?.() };
}

const REVIEW_NOTICES = { codex: '已发起 Codex 审查', carbon: '已发起 Carbon High 审查', opus: '已发起 Opus High 审查' };

export function createOpusGateActions({
  state, getWsClient, canSteer, requiresTurboAck, createIdempotencyKey, buildPrompt,
  setActionNotice, syncComposerControls, refreshStudioOverview, refreshAllData,
}) {
  async function runOpusOp(prop, fn) {
    const wsClient = getWsClient(), targetCid = state.selectedId;
    if (!wsClient || !targetCid || !canSteer() || state.opusDismissBusy || !prop?.id) return;
    state.opusDismissBusy = true; state.actionError = ''; state.actionNotice = ''; syncComposerControls();
    try { await fn(wsClient, targetCid); }
    catch (err) { if (state.selectedId === targetCid) state.actionError = formatWriteError(err); }
    finally { state.opusDismissBusy = false; syncComposerControls(); }
  }
  const dismiss = (prop) => runOpusOp(prop, async (ws, cid) => {
    await ws.dismissOpusProposal(cid, prop.id, { ts: prop.ts });
    if (state.selectedId === cid) setActionNotice('已忽略 Opus Gate 检查点建议');
    refreshStudioOverview(cid);
  });
  const triggerReview = (prop, reviewerModel = 'opus') => {
    const needTurbo = requiresTurboAck(state.globalPreset), confirmed = Boolean(needTurbo && state.turboWriteConfirmed);
    if (needTurbo && !confirmed) {
      if (!getWsClient() || !state.selectedId || !canSteer() || state.opusDismissBusy || !prop?.id) return;
      state.actionError = '请先勾选 TURBO / 未知权限高危确认框后再发起审查'; state.actionNotice = ''; syncComposerControls(); return;
    }
    return runOpusOp(prop, async (ws, cid) => {
      const raw = String(reviewerModel || '').trim().toLowerCase();
      const targetModel = raw === 'codex' || raw === 'carbon' ? raw : 'opus';
      await ws.sendMessage(cid, buildPrompt(prop, targetModel), { turboWriteConfirmed: confirmed, idempotencyKey: createIdempotencyKey() });
      await ws.dismissOpusProposal(cid, prop.id, { ts: prop.ts }).catch(() => {});
      if (state.selectedId === cid) setActionNotice(REVIEW_NOTICES[targetModel]);
      refreshAllData();
    });
  };
  return { dismiss, triggerReview };
}

const DRAFTS_STORAGE_KEY = 'agy_remote_drafts_v1', MAX_SAVED_DRAFTS = 80, MAX_DRAFT_CHARS = 12000;
const SLASH_COMMANDS = [
  { cmd: '/compact', desc: '压缩上下文', trailingSpace: false },
  { cmd: '/plan', desc: '先规划方案', trailingSpace: true },
  { cmd: '/goal', desc: '持续执行到底', trailingSpace: true },
  { cmd: '/grill-me', desc: '交互式对齐需求', trailingSpace: true },
  { cmd: '/boost', desc: '深度分析与验证', trailingSpace: true },
  { cmd: '/teamwork', desc: '多智能体协作', trailingSpace: true },
];

function readDraftStore() {
  try {
    const raw = typeof window !== 'undefined' && window.localStorage?.getItem(DRAFTS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

export function loadConversationDraft(cascadeId) {
  if (!cascadeId) return '';
  const entry = readDraftStore()[cascadeId];
  return typeof entry?.text === 'string' ? entry.text : '';
}

export function listDraftConversationIds(engine = 'agy') {
  const out = new Set(), isCodex = engine === 'codex';
  for (const [k, entry] of Object.entries(readDraftStore())) {
    if (!k || typeof entry?.text !== 'string' || !entry.text.trim()) continue;
    if (isCodex ? k.startsWith('codex:') : !k.startsWith('codex:')) {
      const id = isCodex ? k.slice(6).trim() : k;
      if (id) out.add(id);
    }
  }
  return out;
}

export function collectEngineDraftIds({ engine = 'agy', activeId = '', activeText = '', activeMedia = null, mediaById = null } = {}) {
  const out = listDraftConversationIds(engine), cleanActive = String(activeId || '').trim();
  if (cleanActive) {
    if (String(activeText || '').trim() || activeMedia?.length) out.add(cleanActive);
    else out.delete(cleanActive);
  }
  if (mediaById instanceof Map) for (const [k, arr] of mediaById.entries()) if (k && arr?.length) out.add(k);
  return out;
}

export function saveConversationDraft(cascadeId, text) {
  if (!cascadeId) return;
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const store = readDraftStore(), clean = String(text || '');
    if (!clean.trim()) { if (!(cascadeId in store)) return; delete store[cascadeId]; }
    else {
      store[cascadeId] = { text: clean.slice(0, MAX_DRAFT_CHARS), ts: Date.now() };
      const entries = Object.entries(store);
      if (entries.length > MAX_SAVED_DRAFTS) {
        entries.sort((a, b) => Number(b[1]?.ts || 0) - Number(a[1]?.ts || 0));
        return window.localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries.slice(0, MAX_SAVED_DRAFTS))));
      }
    }
    window.localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(store));
  } catch {}
}

export function renderSlashCommandBar(container, { draftText = '', slashCommands = null, writable = false, online = false, onPick = null } = {}) {
  if (!container) return;
  const raw = String(draftText || '');
  const show = Boolean(writable && online && raw.startsWith('/') && !raw.includes('\n') && !/\s/.test(raw) && raw.length <= 48);
  const hideBar = () => { if (!container.classList.contains('rc-hidden')) { clearNode(container); setHidden(container, true); } };
  if (!show) return hideBar();
  const source = Array.isArray(slashCommands) && slashCommands.length ? slashCommands : SLASH_COMMANDS;
  const needle = raw.trim().toLowerCase(), needleBare = needle.slice(1);
  const matches = source.filter((item) => {
    const cmd = item ? String(item.cmd || (item.name ? `/${item.name}` : '')).toLowerCase() : '';
    if (!cmd || cmd === needle) return false;
    return !needleBare || cmd.startsWith(needle) || cmd.includes(needleBare) || String(item.desc || '').toLowerCase().includes(needleBare);
  }).slice(0, 16);
  if (!matches.length) { clearNode(container); setHidden(container, true); return; }
  clearNode(container); setHidden(container, false);
  for (const item of matches) {
    const cmdText = String(item.cmd || `/${item.name}`);
    container.appendChild(
      btn('rc-slash-chip', null, () => onPick?.(item.trailingSpace !== false ? `${cmdText} ` : cmdText), null,
        span('rc-slash-cmd', cmdText), item.kind === 'skill' ? span('rc-slash-kind', '技能') : null, span('rc-slash-desc', String(item.desc || '')))
    );
  }
}
