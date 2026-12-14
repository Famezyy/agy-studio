/**
 * AGY Studio Remote PWA — Activity Groups, Tool Call Formatting & Live Execution Panel
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import {
  appendNodes, btnSm, checklistIcon, copyBtn, div, el, formatTime, hasNonEmptyArgs,
  isSubagentActive, normalizeStepStatus, parseChecklistItems, parseJsonObj, pill,
  shortenDisplayPath, span, toRunningSubagent, unwrapNestedStr,
} from './ui-helpers.mjs';
import { commandBody, commandPreview, commandSummary } from './codex-command.mjs';

const TOOL_CATEGORY_LABELS = [
  [/^(?:read_file|view_file|viewFile|view_file_outline|view_code_item|read_resource)$/i, '读取'],
  [/^(?:edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|codeAction)$/i, '代码编辑'],
  [/^(?:run_command|runCommand|commandExecution|command_status|send_command_input|manage_task)$/i, '命令'],
  [/^fileChange$/, '文件修改'], [/^webSearch$/, '网页搜索'], [/^(?:mcpToolCall|dynamicToolCall)$/, '工具调用'],
  [/^(?:collabAgentToolCall|subAgentActivity)$/, '协作'], [/^(?:grep|grep_search|find_by_name|list_dir|list_resources)$/i, '搜索'],
  [/^(?:search_web|read_url_content|search_marketplace|mcpTool|call_mcp_tool)$/i, '外部工具'],
  [/^(?:enter_plan_mode|exit_plan_mode)$/i, '规划'], [/^(?:update_steps|update_focus)$/i, '进度'], [/^schedule$/i, '定时'],
  [/^(?:read_board|post_message|swarm|swarm_wait|invoke_subagent|send_message|run_workflow)$/i, '协作'],
];

const isToolStepType = (t) => t === 'TOOL_CALL' || t === 'GENERIC' || t === '132';
const isPlannerType = (t) => t === 'PLANNER_RESPONSE' || t === '15';
const isActiveStepLabel = (lbl) => lbl === 'RUNNING' || lbl === 'QUEUED' || lbl === 'WAITING';
const openDetailKeysByCid = new Map();

function getOpenDetailKeySet(cid) {
  const key = String(cid || '__default__');
  let set = openDetailKeysByCid.get(key);
  if (!set) {
    set = new Set();
    openDetailKeysByCid.set(key, set);
    if (openDetailKeysByCid.size > 32) {
      const oldest = openDetailKeysByCid.keys().next().value;
      if (oldest !== undefined) openDetailKeysByCid.delete(oldest);
    }
  }
  return set;
}

export function captureOpenDetailsFromDom(container, cid) {
  if (!container || !cid) return;
  const set = getOpenDetailKeySet(cid);
  for (const node of container.querySelectorAll?.('details[data-detail-key]') || []) {
    const dk = node.getAttribute('data-detail-key');
    if (dk) node.open ? set.add(dk) : set.delete(dk);
  }
}

export function makeTrackedDetails(props, detailKey, cid, ...children) {
  const openSet = cid ? getOpenDetailKeySet(cid) : null;
  const isOpen = detailKey && openSet ? openSet.has(detailKey) : Boolean(props?.open);
  const lazyIdx = children.findIndex((ch) => typeof ch === 'function');
  const lazyFn = lazyIdx !== -1 ? children[lazyIdx] : null;
  const detailsEl = el(
    'details',
    { ...props, ...(detailKey ? { 'data-detail-key': detailKey } : {}), ...(isOpen ? { open: true } : {}) },
    ...(lazyIdx !== -1 ? children.filter((_, i) => i !== lazyIdx) : children)
  );
  let hydrated = !lazyFn;
  const hydrate = () => {
    if (hydrated || !lazyFn) return;
    hydrated = true;
    const built = lazyFn();
    if (Array.isArray(built)) appendNodes(detailsEl, ...built);
    else if (built) appendNodes(detailsEl, built);
  };
  if (isOpen) hydrate();
  if ((detailKey && openSet) || lazyFn) {
    detailsEl.addEventListener('toggle', () => {
      if (detailsEl.open) { hydrate(); if (detailKey && openSet) openSet.add(detailKey); }
      else if (detailKey && openSet) openSet.delete(detailKey);
    });
  }
  return detailsEl;
}

export function humanizeToolCategory(toolName) {
  const clean = String(toolName || '').trim();
  if (!clean) return '操作';
  return TOOL_CATEGORY_LABELS.find(([re]) => re.test(clean))?.[1] || clean;
}

function parseChecklistSteps(parsed) {
  const items = parseChecklistItems(parsed?.steps ?? parsed?.Steps, false);
  if (!items) return null;
  return { items, done: items.filter((x) => x.status === 'done').length, inProgress: items.filter((x) => x.status === 'in_progress').length, total: items.length };
}

const PREVIEW_KEYS = ['toolSummary', 'focus', 'CommandLine', 'commandLine', 'command', 'Path', 'path', 'AbsolutePath', 'TargetFile', 'Query', 'query', 'Description', 'Prompt', 'Action'];

function extractToolPreview(tc, fallbackText = '') {
  const name = String(tc?.name || tc?.toolName || '').trim();
  const rawArgs = tc?.args ?? tc?.arguments ?? tc?.argumentsJson ?? '';
  const parsed = parseJsonObj(rawArgs);
  if (name === 'commandExecution') return commandPreview(parsed?.command);
  if (parsed) {
    if (/^update_steps$/i.test(name)) {
      const cl = parseChecklistSteps(parsed);
      if (cl) {
        const active = cl.items.find((x) => x.status === 'in_progress');
        return active ? `${cl.done}/${cl.total} · ${active.title}`.slice(0, 72) : `已完成 ${cl.done}/${cl.total} 项`;
      }
    }
    if (/^invoke_subagent$/i.test(name)) {
      const combined = [unwrapNestedStr(String(parsed.Role || parsed.role || parsed.TypeName || '')), unwrapNestedStr(String(parsed.Prompt || parsed.prompt || ''))].filter(Boolean).join(' · ');
      if (combined) return combined.slice(0, 72);
    }
    const key = PREVIEW_KEYS.find((k) => typeof parsed[k] === 'string' && parsed[k].trim());
    if (key) {
      const unq = unwrapNestedStr(parsed[key]);
      if (unq) return (/path|file/i.test(key) || /^[A-Za-z]:[\\/]|^\//.test(unq) ? shortenDisplayPath(unq) : unq.split('\n')[0]).slice(0, 72);
    }
  }
  const direct = unwrapNestedStr(String(fallbackText || ''));
  if (direct) return direct.split('\n')[0].slice(0, 72);
  if (typeof rawArgs === 'string') {
    const t = rawArgs.trim();
    if (t && t !== '{}' && t !== 'null' && t !== '[]') return t.split('\n')[0].slice(0, 72);
  }
  return '';
}

export const isInternalSystemStep = (step) => { const t = String(step?.type || ''); return t === 'SYSTEM_MESSAGE' || t === '101'; };

export function isActivityStep(step) {
  if (step?.images?.length) return false;
  if (step?.codexKind === 'userInputResponse' && step?.codexAnsweredQuestions?.length) return false;
  const t = String(step?.type || '');
  if (isToolStepType(t)) return !step?.error || Boolean(step?.toolCalls?.length);
  if (isPlannerType(t)) return !String(step?.text || '').trim() && !step?.error;
  return false;
}

export function isThinkingOnlyStep(step) {
  if (!step) return false;
  if (step.codexKind === 'reasoning') return true;
  return Boolean(isToolStepType(String(step.type || '')) && !step.toolCalls?.length && !String(step.text || '').trim() && String(step.thinking || '').trim());
}

export function isVisibleActivityStep(step, hideThinkingProse = true) {
  if (!step || !isActivityStep(step)) return false;
  if (step.toolCalls?.length) return true;
  if (isToolStepType(String(step.type || '')) && String(step.text || '').trim()) return true;
  return Boolean(!hideThinkingProse && String(step.thinking || '').trim());
}

export function buildToolExecutionIndex(steps) {
  const execById = new Map(), planArgsById = new Map();
  for (const step of Array.isArray(steps) ? steps : []) {
    if (!step) continue;
    const t = String(step.type || ''), tcs = Array.isArray(step.toolCalls) ? step.toolCalls : [];
    if (isPlannerType(t)) {
      for (const tc of tcs) if (tc?.id && hasNonEmptyArgs(tc.args)) planArgsById.set(String(tc.id), { name: tc.name || '', args: tc.args });
    } else if (isToolStepType(t)) {
      for (const tc of tcs) if (tc?.id) execById.set(String(tc.id), { tc, stepIdx: step.idx, status: step.status, createdAt: step.createdAt || '', fallbackText: tcs.length === 1 ? step.text || '' : '' });
    }
  }
  return { execById, planArgsById };
}

const buildChecklistNode = (cl) =>
  div('rc-checklist', ...cl.items.map((item) => el('div', { className: 'rc-checklist-item', 'data-status': item.status }, span('rc-checklist-icon', checklistIcon(item.status)), span('rc-checklist-text', item.title))));

function buildFormattedToolBody(tc, fallbackText = '') {
  const name = String(tc?.name || tc?.toolName || 'tool').trim();
  const rawArgs = tc?.args ?? tc?.arguments ?? tc?.argumentsJson ?? '';
  const parsed = parseJsonObj(rawArgs);
  if (name === 'commandExecution') return [commandBody({ ...tc, args: parsed || { command: rawArgs } })];
  const outText = typeof tc?.output === 'string' ? tc.output : tc?.output ? JSON.stringify(tc.output, null, 2) : '';
  const body = [];

  if (parsed && /^(?:run_command|runCommand)$/i.test(name)) {
    const cmd = unwrapNestedStr(String(parsed.CommandLine || parsed.commandLine || parsed.command || fallbackText || ''));
    const summary = unwrapNestedStr(String(parsed.toolSummary || ''));
    const tags = [parsed.IsDaemon === true || parsed.IsDaemon === 'true' ? '后台守护' : '', parsed.NotificationTimeoutSeconds ? `超时 ${parsed.NotificationTimeoutSeconds}s` : ''].filter(Boolean);
    if (summary && summary !== cmd) body.push(div('rc-tool-kv-note', summary));
    if (tags.length) body.push(div('rc-tool-tags', ...tags.map((t) => pill(t, 'info'))));
    if (cmd) body.push(div('rc-tool-section', div('rc-tool-sec-head', span('', '命令'), copyBtn(cmd)), el('pre.rc-pre', cmd)));
  } else if (parsed && /^update_focus$/i.test(name)) {
    const focus = unwrapNestedStr(String(parsed.focus || fallbackText || ''));
    if (focus) body.push(div('rc-tool-kv-note', focus));
  } else if (parsed && /^update_steps$/i.test(name)) {
    const cl = parseChecklistSteps(parsed);
    if (cl) body.push(buildChecklistNode(cl));
  } else if (parsed && /^(?:read_file|view_file|edit_file|write_file|replace_file_content)$/i.test(name)) {
    const fp = unwrapNestedStr(String(parsed.Path || parsed.path || parsed.AbsolutePath || parsed.TargetFile || ''));
    const sL = parsed.StartLine ?? parsed.startLine, eL = parsed.EndLine ?? parsed.endLine;
    if (fp) body.push(div('rc-tool-kv-mono', `${fp}${sL || eL ? ` (L${sL || 1}–${eL || 'EOF'})` : ''}`));
    const snip = unwrapNestedStr(String(parsed.Target || parsed.Replacement || parsed.Content || ''));
    if (snip) body.push(el('pre.rc-pre', snip.slice(0, 1200)));
  } else if (parsed && /^invoke_subagent$/i.test(name)) {
    const role = unwrapNestedStr(String(parsed.Role || parsed.TypeName || '')), prompt = unwrapNestedStr(String(parsed.Prompt || ''));
    if (role) body.push(div('rc-tool-kv-note', `子代理角色：${role}`));
    if (prompt) body.push(el('pre.rc-pre', prompt.slice(0, 1600)));
  } else if (parsed) body.push(el('pre.rc-pre', JSON.stringify(parsed, null, 2)));
  else if (typeof rawArgs === 'string' && rawArgs.trim()) body.push(el('pre.rc-pre', rawArgs));

  if (outText) body.push(div('rc-tool-section', div('rc-tool-sec-head', span('', '输出')), el('pre.rc-pre', outText)));
  return body;
}

export function buildToolDetailsRow(tc, fallbackText = '', { status = '', stepIdx = null, detailKey = '', cid = '' } = {}) {
  const name = tc?.name || tc?.toolName || 'tool', preview = extractToolPreview(tc, fallbackText);
  const normSt = status ? normalizeStepStatus(status) : null;
  const isActive = Boolean(normSt && isActiveStepLabel(normSt.label)), isError = normSt?.label === 'ERROR';
  const summary = el('summary.rc-tool-row-sum',
    isActive ? span('rc-pulse rc-tool-pulse') : null,
    span('rc-tool-row-name', name === 'commandExecution' ? '命令' : name),
    preview ? span('rc-tool-row-preview', preview) : null,
    isActive ? pill(normSt.label === 'RUNNING' ? '执行中' : normSt.label, normSt.tone, 'rc-tool-status-pill') : isError ? pill('失败', 'danger', 'rc-tool-status-pill') : null,
    stepIdx != null ? span('rc-tool-step-idx', `#${stepIdx}`) : null);
  return makeTrackedDetails({ className: `rc-tool-row${isActive ? ' is-running' : ''}` }, detailKey, cid, summary, () => {
    const nodes = buildFormattedToolBody(tc, fallbackText);
    return div('rc-details-body', ...(nodes.length ? nodes : [span('rc-convo-meta', '无更多参数输出')]));
  });
}

function renderCommandGroup(tools, groupKey, cid, running) {
  for (const item of tools) {
    if (item.tc.name === 'commandExecution') {
      if (typeof item.tc.args === 'string') item.tc = { ...item.tc, args: parseJsonObj(item.tc.args) || { command: item.tc.args } };
    } else item.toolLabel = [humanizeToolCategory(item.tc.name), extractToolPreview(item.tc)].filter(Boolean).join(' · ');
  }
  const single = tools.length === 1;
  const className = `rc-activity-group rc-cmd-group${running ? ' is-running' : ''}${single ? ' rc-tool-row' : ''}`;
  const body = single ? () => commandBody(tools[0].tc) : div('rc-cmd-list', ...tools.map((item, i) =>
    makeTrackedDetails({ className: 'rc-tool-row' }, item.rowKey, cid, commandSummary([item], i), () =>
      item.toolLabel ? div('rc-details-body', ...buildFormattedToolBody(item.tc, item.fallbackText)) : commandBody(item.tc))));
  return makeTrackedDetails({ className }, groupKey, cid, commandSummary(tools), body);
}

export function renderActivityGroup(stepsBatch, { hideThinkingProse = true, execById = null, planArgsById = null, cid = '', groupKey = '' } = {}) {
  const tools = [], thinkingList = [], seenIds = new Set();
  for (const step of stepsBatch) {
    if (!step) continue;
    const t = String(step.type || ''), stepTools = Array.isArray(step.toolCalls) ? step.toolCalls : [];
    if (stepTools.length) {
      stepTools.forEach((tc, ti) => {
        if (!tc) return;
        const tcId = String(tc?.id || '');
        if (tcId && seenIds.has(tcId)) return;
        if (tcId) seenIds.add(tcId);
        let mergedTc = tc, status = step.status || '', stepIdx = step.idx ?? null, fallbackText = stepTools.length === 1 ? step.text || '' : '';
        if (isPlannerType(t) && tcId && execById?.has(tcId)) {
          const ex = execById.get(tcId);
          mergedTc = { ...tc, name: tc.name || ex.tc?.name || 'tool', args: hasNonEmptyArgs(tc.args) ? tc.args : hasNonEmptyArgs(ex.tc?.args) ? ex.tc.args : '', output: ex.tc?.output || tc.output || '' };
          status = ex.status || status; stepIdx = ex.stepIdx ?? stepIdx; fallbackText = ex.fallbackText || fallbackText;
        } else if (tcId && planArgsById?.has(tcId) && !hasNonEmptyArgs(tc.args)) {
          const pl = planArgsById.get(tcId);
          mergedTc = { ...tc, name: tc.name || pl.name || 'tool', args: pl.args };
        }
        tools.push({ tc: mergedTc, fallbackText, status, stepIdx, rowKey: `${groupKey}:t:${tcId || `${step.idx ?? 'x'}-${ti}`}` });
      });
    } else if (isToolStepType(t) && step.text) {
      tools.push({ tc: { name: 'runCommand', args: step.text }, fallbackText: step.text, status: step.status || '', stepIdx: step.idx ?? null, rowKey: `${groupKey}:raw:${step.idx ?? 'x'}` });
    }
    if (!hideThinkingProse && String(step.thinking || '').trim()) thinkingList.push(String(step.thinking).trim());
  }
  if (!tools.length && !thinkingList.length) return null;

  const runningCount = tools.filter((it) => isActiveStepLabel(normalizeStepStatus(it.status).label)).length;
  const thinkingRunning = !tools.length && thinkingList.length > 0 && stepsBatch.some((s) => isActiveStepLabel(normalizeStepStatus(s?.status).label));
  const isGroupRunning = runningCount > 0 || thinkingRunning;
  if (!thinkingList.length && tools.some(({ tc }) => tc?.name === 'commandExecution')) return renderCommandGroup(tools, groupKey, cid, isGroupRunning);

  let summaryText;
  if (tools.length) {
    const cats = [...new Set(tools.map((it) => humanizeToolCategory(it.tc?.name || it.tc?.toolName)))];
    const verb = runningCount > 0 ? '正在执行' : '已执行';
    if (tools.length === 1) {
      const prev = extractToolPreview(tools[0].tc, tools[0].fallbackText);
      summaryText = prev ? `${verb} ${cats[0]} · ${prev}` : `${verb} 1 项操作 · ${cats[0]}`;
    } else summaryText = `${verb} ${tools.length} 项操作 · ${cats.slice(0, 3).join('、')}${cats.length > 3 ? ' 等' : ''}`;
  } else {
    const totalChars = thinkingList.reduce((acc, s) => acc + s.length, 0);
    summaryText = thinkingRunning ? `正在思考… (${totalChars} 字)` : `思考过程 (${totalChars} 字)`;
  }

  return makeTrackedDetails(
    { className: `rc-activity-group${isGroupRunning ? ' is-running' : ''}` }, groupKey, cid,
    el('summary.rc-activity-summary', isGroupRunning ? span('rc-pulse rc-tool-pulse') : null, span('', summaryText), runningCount > 0 ? pill(`${runningCount} 运行中`, 'info', 'rc-tool-status-pill') : null),
    div('rc-activity-body', ...thinkingList.map((t) => el('pre.rc-pre.rc-activity-thinking', t)),
      ...tools.map((it) => buildToolDetailsRow(it.tc, it.fallbackText, { status: it.status, stepIdx: it.stepIdx, detailKey: it.rowKey, cid })))
  );
}

export function collectLiveExecutionState({ steps, snap = null, planArgsById, state, convo, cid }) {
  const runningTasks = [], seenTaskKeys = new Set(), codex = state?.activeEngine === 'codex';
  if (codex && Array.isArray(convo?.backgroundTasks)) {
    for (const task of convo.backgroundTasks) {
      if (task?.id && task.title && !seenTaskKeys.has(task.id)) { seenTaskKeys.add(task.id); runningTasks.push({ key: task.id, terminalTitle: task.title }); }
    }
  }
  let latestFocus = '', latestChecklist = null, isThinking = false;
  const authSet = Array.isArray(snap?.activeStepIndices) ? new Set(snap.activeStepIndices.map(Number).filter(Number.isInteger)) : null;
  const scanSteps = Array.isArray(steps) ? steps.slice() : [];
  if (snap?.activeOlderTasks?.length) {
    const seen = new Set(scanSteps.map((s) => s?.idx).filter(Number.isInteger));
    for (const older of snap.activeOlderTasks) if (older && Number.isInteger(older.idx) && !seen.has(older.idx)) scanSteps.unshift(older);
  }
  const pushTask = (key, task) => { if (!seenTaskKeys.has(key)) { seenTaskKeys.add(key); runningTasks.push({ key, ...task }); } };

  for (const step of scanSteps) {
    if (!step) continue;
    const t = String(step.type || ''), stepSt = normalizeStepStatus(step.status).label;
    const liveTool = (!codex || convo?.turnActive !== false) && (!authSet || !Number.isInteger(step.idx) || authSet.has(step.idx)) && isToolStepType(t) && (stepSt === 'RUNNING' || stepSt === 'QUEUED');
    if (liveTool && isThinkingOnlyStep(step)) { isThinking = true; continue; }
    const tcs = Array.isArray(step.toolCalls) ? step.toolCalls : [];
    tcs.forEach((tc, ti) => {
      const name = String(tc?.name || tc?.toolName || '').trim(), tcId = String(tc?.id || '');
      const mergedArgs = hasNonEmptyArgs(tc?.args) ? tc.args : (tcId && planArgsById.get(tcId)?.args) || '';
      const parsed = parseJsonObj(mergedArgs);
      if (/^update_focus$/i.test(name) && parsed?.focus) { const f = unwrapNestedStr(String(parsed.focus)); if (f) latestFocus = f; }
      if (/^update_steps$/i.test(name) && parsed) { const cl = parseChecklistSteps(parsed); if (cl) latestChecklist = cl; }
      if (liveTool) pushTask(tcId || `step:${step.idx}:${ti}`, { stepIdx: step.idx, status: step.status, createdAt: step.createdAt || '', tc: { ...tc, name: name || 'tool', args: mergedArgs }, fallbackText: tcs.length === 1 ? step.text || '' : '' });
    });
    if (liveTool && !tcs.length) pushTask(`raw:${step.idx}`, { stepIdx: step.idx, status: step.status, createdAt: step.createdAt || '', tc: { name: 'runCommand', args: step.text || '' }, fallbackText: step.text || '' });
  }

  const convoById = new Map((Array.isArray(state?.conversations) ? state.conversations : []).filter((c) => c?.id).map((c) => [c.id, c]));
  const runningSubagents = [], seenSubIds = new Set();
  for (const sub of Array.isArray(convo?.runningSubagents) ? convo.runningSubagents : []) {
    if (!sub?.id || seenSubIds.has(sub.id)) continue;
    const live = convoById.get(sub.id);
    if (live && !isSubagentActive(live)) continue;
    seenSubIds.add(sub.id); runningSubagents.push(live ? toRunningSubagent(live, sub.title || live.id.slice(0, 8)) : sub);
  }
  for (const c of convoById.values()) {
    if (c.parentConversationId === cid && isSubagentActive(c) && !seenSubIds.has(c.id)) { seenSubIds.add(c.id); runningSubagents.push(toRunningSubagent(c, c.id.slice(0, 8))); }
  }
  return { runningTasks, runningSubagents, latestFocus, latestChecklist, isThinking };
}

export function renderLiveExecutionPanel({ cid, isLiveRunning, backgroundRunning = false, lastToolCategory, runningTasks, runningSubagents, latestFocus, latestChecklist, isThinking = false, onSelectConversation }) {
  const activeCount = runningTasks.length + runningSubagents.length, hasChecklist = Boolean(latestChecklist?.items?.length);
  if (!isLiveRunning && !backgroundRunning && !activeCount) return null;

  const headline = !isLiveRunning && (activeCount > 0 || backgroundRunning) ? (activeCount > 0 ? `后台运行中 · ${activeCount} 个任务` : '后台任务运行中')
    : activeCount > 0 ? `正在执行 ${activeCount} 个任务`
    : isThinking ? '正在思考…' : lastToolCategory ? `正在执行中 · ${lastToolCategory}` : '正在执行中，等待宿主返回步骤…';

  if (!activeCount && !latestFocus && !hasChecklist) return div('rc-live-status-row', span('rc-pulse'), span('rc-live-status-text', headline));

  const subagentOnlyBg = !isLiveRunning && !runningTasks.length && runningSubagents.length > 0;
  const subHint = runningTasks[0]?.terminalTitle || (subagentOnlyBg ? runningSubagents[0]?.title || '' : latestFocus || (hasChecklist ? `进度 ${latestChecklist.done}/${latestChecklist.total}` : ''));

  const body = div('rc-live-tasks-body',
    latestFocus && !subagentOnlyBg ? div('rc-live-focus-row', span('rc-live-focus-label', '当前焦点'), span('rc-live-focus-text', latestFocus)) : null,
    runningTasks.length ? div('rc-live-task-list', ...runningTasks.map((task) => {
      if (task.terminalTitle) return div('rc-live-task-sum', span('rc-pulse rc-tool-pulse'), pill('后台', 'info', 'rc-live-task-cat'), span('rc-live-task-title', task.terminalTitle));
      const cat = humanizeToolCategory(task.tc?.name), preview = extractToolPreview(task.tc, task.fallbackText) || cat;
      return makeTrackedDetails({ className: 'rc-live-task-item' }, `live-task:${task.key}`, cid,
        el('summary.rc-live-task-sum', span('rc-pulse rc-tool-pulse'), pill(cat, 'info', 'rc-live-task-cat'), span('rc-live-task-title', preview),
          task.stepIdx != null ? span('rc-tool-step-idx', `#${task.stepIdx}`) : null, task.createdAt ? span('rc-step-time', formatTime(task.createdAt)) : null),
        () => {
          const nodes = buildFormattedToolBody(task.tc, task.fallbackText);
          return div('rc-live-task-detail', ...(nodes.length ? nodes : [span('rc-convo-meta', '任务正在后台运行，等待输出…')]));
        });
    })) : null,
    runningSubagents.length ? div('rc-live-sub-list', ...runningSubagents.map((sub) =>
      div('rc-live-sub-row', span('rc-pulse rc-tool-pulse'), pill('子代理', 'info'), span('rc-live-task-title', sub.title || sub.id.slice(0, 8)), span('rc-convo-meta', `${sub.stepCount ?? 0} 步`), btnSm('', '跟踪', () => onSelectConversation?.(sub.id))))) : null,
    hasChecklist ? div('rc-live-checklist-wrap', div('rc-live-checklist-head', span('', '执行进度清单'), pill(`${latestChecklist.done}/${latestChecklist.total}`, 'info')), buildChecklistNode(latestChecklist)) : null);

  return makeTrackedDetails({ className: 'rc-live-tasks-panel' }, 'live-tasks-panel', cid,
    el('summary.rc-live-tasks-summary',
      span('rc-live-tasks-sum-left', null, null, span('rc-pulse'), span('rc-live-tasks-headline', headline), subHint ? span('rc-live-tasks-sub', subHint) : null),
      span('rc-live-tasks-sum-right', null, null, activeCount > 0 ? pill(`${activeCount} 项详情`, 'info') : span('rc-live-tasks-toggle-hint', '详情'), span('rc-live-tasks-chevron', '▸'))),
    body);
}
