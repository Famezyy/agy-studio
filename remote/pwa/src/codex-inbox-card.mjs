/**
 * AGY Studio Remote PWA — Codex Inbox & Inline Request Card Renderer
 * Pure-DOM, strict CSSOM. Reuses shared inbox shell from inbox-view.mjs.
 */
import { isCodexQuestion } from './codex-store.mjs';
import { codexInboxFilter } from './inbox-filters.mjs';
import { appendHistory } from './inbox-history.mjs';
import { renderInboxShell } from './inbox-view.mjs';
import { btn, btnSm, div, el, formatRelativeTime, span } from './ui-helpers.mjs';

const isArr = Array.isArray, S = (v) => String(v ?? '').trim();
const DECISIONS = { accept: ['仅本次允许', 'is-primary'], acceptForSession: ['本会话允许', ''], decline: ['拒绝', 'is-danger'], cancel: ['取消', ''] };
const requestDrafts = new Map();
const isPlanImplMethod = (m) => String(m || '') === 'item/plan/requestImplementation';
const isUserInputMethod = (m, it) => isCodexQuestion({ method: m, kind: it?.kind }) || isPlanImplMethod(m);

function getRequestDraft(reqKey, questions) {
  let rec = requestDrafts.get(reqKey);
  if (!rec || rec.qCount !== questions.length) {
    rec = { qCount: questions.length, byId: Object.create(null) };
    questions.forEach((q, i) => { rec.byId[String(q?.id || `q_${i}`)] = { selectedLabel: '', writeIn: '', revealSecret: false }; });
    requestDrafts.set(reqKey, rec);
    if (requestDrafts.size > 48) requestDrafts.delete(requestDrafts.keys().next().value);
  }
  return rec;
}

function formatAutoResolveHint(item) {
  if (String(item?.state || 'pending') !== 'pending') return '';
  const at = Number(item?.autoResolveAtMs || 0), dur = Number(item?.autoResolutionMs || 0);
  if (!(at > 0) && !(dur > 0)) return '';
  const rem = at > 0 ? Math.max(0, Math.ceil((at - Date.now()) / 1000)) : Math.max(1, Math.ceil(dur / 1000));
  return rem > 0 ? `约 ${rem}s 后桌面自动关闭` : '桌面即将自动关闭';
}

function getStatusBadge(item) {
  const st = String(item?.state || 'pending');
  if (st === 'answered') return ['已回答', 'ok'];
  if (st === 'closed') return ['已关闭', 'neutral'];
  if (isPlanImplMethod(item?.method)) return ['确认计划', 'info'];
  if (isUserInputMethod(item?.method, item)) return item?.isBlocking === false || String(item?.method || '').includes('asyncQuestion') ? ['可补充回答', 'info'] : ['等待你回答', 'danger'];
  return ['待审批', 'warn'];
}

function formatPermissionsSummary(perms) {
  if (!perms || typeof perms !== 'object') return '申请额外运行权限';
  const p = [], fs = perms.fileSystem;
  if (fs && typeof fs === 'object') {
    if (isArr(fs.read) && fs.read.length) p.push(`读取: ${fs.read.join(', ')}`);
    if (isArr(fs.write) && fs.write.length) p.push(`写入: ${fs.write.join(', ')}`);
    if (isArr(fs.entries) && fs.entries.length) p.push(`目录规则: ${fs.entries.length} 项`);
  }
  if (perms.network?.enabled) p.push('网络访问: 允许');
  return p.length ? p.join(' · ') : JSON.stringify(perms);
}

function renderUserInputForm(item, { dis, busy, canWrite, state, onSubmitAnswer }) {
  const qs = isArr(item?.questions) && item.questions.length ? item.questions : isArr(item?.options) && item.options.length ? [{ id: String(item.optionId || item.questionId || 'choice'), header: item.header || '选项选择', question: item.question || item.prompt || item.title || item.summary || '请选择一项', options: item.options, isOther: Boolean(item.isOther), otherPlaceholder: item.otherPlaceholder }] : [];
  if (!qs.length) return div('rc-inbox-card-summary', item?.summary || '等待用户输入');
  const reqKey = String(item?.id || item?.requestId || `${item?.threadId || 't'}:${item?.itemId || 'i'}`), draft = getRequestDraft(reqKey, qs);
  const qVal = (id) => { const e = draft.byId[id]; return e ? (S(e.writeIn) || S(e.selectedLabel)) : ''; };
  const hasAny = () => qs.some((q, i) => Boolean(qVal(String(q?.id || `q_${i}`))));
  const isPlan = isPlanImplMethod(item?.method), isAsync = String(item?.method || '').includes('asyncQuestion') || item?.isBlocking === false;
  const submitLabel = () => busy ? '提交中…' : !isPlan ? '提交回答' : qs.some((q, i) => Boolean(S(draft.byId[String(q?.id || `q_${i}`)]?.writeIn))) ? '发送修改意见' : qs.some((q, i) => S(draft.byId[String(q?.id || `q_${i}`)]?.selectedLabel) === '是，实施此计划') ? '开始实施' : '确认提交';
  const submitBtn = btnSm('is-primary', submitLabel(), () => {
    if (dis || !hasAny()) return;
    const out = {};
    qs.forEach((q, i) => { const qid = String(q?.id || `q_${i}`), v = qVal(qid); if (v) out[qid] = { answers: [v] }; });
    onSubmitAnswer?.(item, out);
  }, { disabled: dis || !hasAny() });
  const updateUi = () => { submitBtn.disabled = dis || !hasAny(); submitBtn.textContent = submitLabel(); };
  const blocks = qs.map((q, qi) => {
    const qid = String(q?.id || `q_${qi}`), entry = (draft.byId[qid] ||= { selectedLabel: '', writeIn: '', revealSecret: false }), opts = isArr(q?.options) ? q.options : [], isSecret = Boolean(q?.isSecret), optBtns = [];
    const writeInput = (Boolean(q?.isOther) || !opts.length || ((isAsync || isPlan) && q?.isOther !== false))
      ? el('input', { type: isSecret && !entry.revealSecret ? 'password' : 'text', className: 'rc-rename-input', placeholder: q?.otherPlaceholder || (isPlan ? '否，告诉 Codex 应该如何调整计划…' : isSecret ? '输入敏感内容…' : '输入自填回答…'), value: entry.writeIn || '', disabled: dis, onInput: (ev) => { entry.writeIn = String(ev.target.value || ''); if (entry.writeIn.trim()) { entry.selectedLabel = ''; for (const b of optBtns) b.setAttribute('aria-pressed', 'false'); } updateUi(); } })
      : null;
    for (const opt of opts) {
      const lbl = typeof opt === 'string' ? opt : String(opt?.label ?? opt?.title ?? opt?.name ?? opt?.value ?? ''), desc = typeof opt === 'object' && opt ? String(opt.description || '') : '';
      if (!lbl) continue;
      const b = btn('rc-codex-opt-btn', null, () => {
        if (dis) return;
        entry.selectedLabel = entry.selectedLabel === lbl ? '' : lbl;
        if (entry.selectedLabel) { entry.writeIn = ''; if (writeInput) writeInput.value = ''; }
        for (const x of optBtns) x.setAttribute('aria-pressed', x === b && entry.selectedLabel === lbl ? 'true' : 'false');
        updateUi();
      }, { 'aria-pressed': entry.selectedLabel === lbl && !S(entry.writeIn) ? 'true' : 'false', disabled: dis }, el('strong', { text: lbl }), desc ? span('rc-ov-muted', desc) : null);
      optBtns.push(b);
    }
    let inputRow = writeInput;
    if (writeInput && isSecret) {
      const tgl = btnSm('', entry.revealSecret ? '隐藏' : '显示', () => { entry.revealSecret = !entry.revealSecret; writeInput.type = entry.revealSecret ? 'text' : 'password'; tgl.textContent = entry.revealSecret ? '隐藏' : '显示'; }, { disabled: dis });
      inputRow = div('rc-codex-secret-row', writeInput, tgl);
    }
    return div('rc-codex-req-q', div('rc-inbox-card-top', q?.header ? span('rc-inbox-tag', String(q.header), { 'data-tone': 'info' }) : null, isSecret ? span('rc-inbox-tag', '敏感输入', { 'data-tone': 'warn' }) : null), div('rc-inbox-card-title', String(q?.question || q?.title || q?.text || q?.prompt || '')), optBtns.length ? div('rc-codex-opt-list', ...optBtns) : null, inputRow);
  });
  const foot = state === 'answered' ? div('rc-convo-meta', '该问题已完成提交并写回 Codex。') : state === 'closed' ? div('rc-convo-meta', '该请求已关闭或已取消，无法再提交。') : div('rc-inbox-card-actions', submitBtn, !canWrite ? span('rc-convo-meta', '只读模式 (observe)，仅协作/管理员可提交回答') : null);
  return div('rc-codex-req-form', ...blocks, foot);
}

function renderApprovalBody(item, { dis, busy, canWrite, state, onSubmitApproval }) {
  const m = String(item?.method || ''), details = [];
  if (m.includes('commandExecution')) { const cmd = isArr(item?.command) ? item.command.join(' ') : S(item?.command); if (cmd) details.push(el('pre', { className: 'rc-pre', text: cmd })); }
  else if (m.includes('fileChange')) { if (item?.grantRoot) details.push(div('rc-mono rc-ov-muted', `授权根目录: ${item.grantRoot}`)); }
  else if (m.includes('permissions')) details.push(div('rc-inbox-card-summary', formatPermissionsSummary(item?.permissions)));
  else if (item?.summary) details.push(div('rc-inbox-card-summary', String(item.summary)));
  if (item?.cwd && /commandExecution|permissions/.test(m)) details.push(div('rc-mono rc-ov-muted', `目录: ${item.cwd}`));
  if (item?.reason && /commandExecution|fileChange|permissions/.test(m)) details.push(div(m.includes('permissions') ? 'rc-convo-meta' : 'rc-inbox-card-summary', String(item.reason)));
  if (state === 'pending' && !canWrite) details.push(div('rc-convo-meta', '只读模式 (observe)，无法执行审批操作'));
  const actionsEl = state === 'answered' ? div('rc-convo-meta', '已完成审批回执。')
    : state === 'closed' ? div('rc-convo-meta', '该审批已关闭，操作已禁用。')
    : m.includes('permissions')
      ? div('rc-inbox-card-actions', ...[['is-primary', busy ? '处理中…' : '本次批准(turn)', 'accept', 'turn', item?.permissions || {}], ['', '本会话批准(session)', 'acceptForSession', 'session', item?.permissions || {}], ['is-danger', '拒绝', 'decline', 'turn', {}]].map(([cls, txt, decision, scope, permissions]) => btnSm(cls, txt, () => onSubmitApproval?.(item, { decision, scope, permissions }), { disabled: dis })))
      : div('rc-inbox-card-actions', ...(isArr(item?.availableDecisions) && item.availableDecisions.length ? item.availableDecisions : ['accept', 'acceptForSession', 'decline', 'cancel']).map((d) => {
          if (typeof d === 'string') { const [lbl, cls] = DECISIONS[d] || [d, '']; return btnSm(cls, busy && d === 'accept' ? '处理中…' : lbl, () => onSubmitApproval?.(item, d), { disabled: dis }); }
          return d && typeof d === 'object' ? btnSm('', d.acceptWithExecpolicyAmendment ? '允许并记住命令策略' : d.applyNetworkPolicyAmendment ? '应用网络策略' : '允许', () => onSubmitApproval?.(item, d), { disabled: dis }) : null;
        }));
  return div('rc-codex-req-form', ...details, actionsEl);
}

export function renderCodexRequestCard(item, { canWrite = false, busy = false, compact = false, onSubmitAnswer = null, onSubmitApproval = null, onJumpToThread = null } = {}) {
  const state = String(item?.state || 'pending'), dis = !(state === 'pending' && canWrite) || busy, [bLbl, bTone] = getStatusBadge(item), proj = S(item?.projectName || item?.project), autoHint = formatAutoResolveHint(item);
  return el('article', { className: compact ? 'rc-inbox-card is-compact' : 'rc-inbox-card', 'data-codex-req-id': String(item?.id || item?.requestId || ''), 'data-req-state': state },
    div('rc-inbox-card-top', span('rc-inbox-kind-pill', bLbl, { 'data-tone': bTone }), span('rc-inbox-tag', 'Codex', { 'data-tone': 'info' }), proj ? span('rc-inbox-tag', proj) : null, item?.updatedAt || item?.createdAt ? span('rc-inbox-time', formatRelativeTime(item.updatedAt || item.createdAt)) : null),
    div('rc-inbox-card-title', String(item?.threadTitle || item?.title || item?.threadId || 'Codex 会话')),
    autoHint ? div('rc-convo-meta', autoHint) : null,
    isUserInputMethod(item?.method, item) ? renderUserInputForm(item, { dis, busy, canWrite, state, onSubmitAnswer }) : renderApprovalBody(item, { dis, busy, canWrite, state, onSubmitApproval }),
    !compact && item?.threadId && typeof onJumpToThread === 'function' ? div('rc-inbox-card-actions', btn('rc-btn is-sm', '回到会话', () => onJumpToThread(item.threadId, item))) : null);
}

export function renderCodexInboxListView(container, { inbox = null, history = null, canWrite = false, busyIds = {}, activeFilter = 'all', onSelectFilter = null, onSubmitAnswer = null, onSubmitApproval = null, onJumpToThread = null, onRefresh = null } = {}) {
  if (!container) return;
  const items = isArr(inbox?.items) ? inbox.items.filter((it) => it && !(history?.ready && ['answered', 'closed'].includes(it.state))) : [];
  const past = history?.ready ? history.total : 0, counts = { all: items.length + past, pending: 0, question: 0, approval: 0, handled: past }, filtered = [];
  for (const it of items) {
    const pending = it.state === 'pending', kind = pending ? (isUserInputMethod(it?.method, it) ? 'question' : 'approval') : (['answered', 'closed'].includes(it.state) ? 'handled' : '');
    if (kind) counts[kind] += 1;
    if (pending) counts.pending += 1;
    if (activeFilter === 'all' || kind === activeFilter || (activeFilter === 'pending' && pending)) filtered.push(it);
  }
  const listWrap = div('rc-inbox-list');
  if (!filtered.length && !(history && (activeFilter === 'handled' || (activeFilter === 'all' && (past || history.loading))))) listWrap.appendChild(div('rc-empty rc-inbox-empty', div('rc-inbox-empty-text', '暂无待处理提问或审批')));
  else for (const item of filtered) { const k = String(item.id || item.requestId || ''); listWrap.appendChild(renderCodexRequestCard(item, { canWrite, busy: Boolean(busyIds && k && busyIds[k]), compact: false, onSubmitAnswer, onSubmitApproval, onJumpToThread })); }
  appendHistory(listWrap, history, activeFilter, onJumpToThread);
  renderInboxShell(container, {
    title: 'Codex 收件箱', ariaLabel: 'Codex 收件箱', badgeText: `${counts.question + counts.approval} 待处理`,
    badgeTone: counts.question + counts.approval > 0 ? 'warn' : 'info',
    headerRight: [btnSm('', '↻ 刷新', () => { history?.refresh(); onRefresh?.(); })],
    filters: codexInboxFilter.options, counts, activeFilter, onSelectFilter, listEl: listWrap,
  });
}
