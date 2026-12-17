/**
 * Pure normalization, proto-encoding & sanitization helpers for Remote Tap.
 * Zero DOM access, zero side effects.
 */
import { decodeFileUri, asList, asText, hasWindow, isArray, isCallable, isFiniteNumber, isNumeric, isRecord, isString, lowerText, readText, trimText, indexesOf } from '../core/env.mjs';
import { messageChunk, scopeItem } from '../core/runtime-ctx.mjs';
import {
  ALLOWED_MEDIA_MIMES, MAX_MEDIA_B64_ITEM, MAX_MEDIA_B64_TOTAL, MAX_MEDIA_ITEMS, REMOTE_WRITE_ACTIONS,
  REMOTE_READONLY_CAPABILITIES, parseRemoteConversationRef, isSafeNonTurboPreset, isTurboPreset, validateMediaItems,
} from '../../remote/shared/protocol.mjs';
import { splitHallucinatedSystemTail } from '../../studio/shared/eos-leak-guard.mjs';
import {
  MAX_FIELD_CHARS, buildWaitingStepCanonicalKey, isNonEmptyToolArgs, normalizeGlobalPreset, normalizeStepStatus,
  normalizeStepType, truncateText as truncateStr,
} from '../../remote/shared/step-normalize.mjs';

export {
  ALLOWED_MEDIA_MIMES, MAX_FIELD_CHARS, MAX_MEDIA_B64_ITEM, MAX_MEDIA_B64_TOTAL, MAX_MEDIA_ITEMS,
  REMOTE_WRITE_ACTIONS, isSafeNonTurboPreset, isTurboPreset, normalizeGlobalPreset, normalizeStepStatus,
  normalizeStepType, truncateStr, validateMediaItems,
};

export const MAX_SLASH_COMMANDS = 64;

export const CANONICAL_COMPACT_SLASH_INFO = Object.freeze({
  $typeName: 'exa.codeium_common_pb.SlashCommandInfo', name: 'compact', modelFacingText: '', type: 1,
  icon: 'collapse_all', displayName: '', logo: '',
});

export const DEFAULT_SLASH_COMMANDS = Object.freeze([
  ['compact', '压缩上下文'], ['plan', '先规划再执行'], ['goal', '设定长任务目标'], ['grill-me', '深度追问需求边界'], ['boost', '深度思考与严密验证'],
  ['teamwork', '多代理协同推进'], ['schedule', '定时或循环任务'], ['learn', '沉淀规则或经验'],
].map(([name, desc]) => ({ name, cmd: '/' + name, desc, kind: 'builtin', trailingSpace: name !== 'compact' })));

const NO_TRAILING_SPACE_CMDS = new Set(['compact', 'clear', 'help']);

export function toJsonSafe(val, depth = 0) {
  if (val === null || val === undefined) return val === undefined ? null : val;
  const t = typeof val;
  if (t === 'bigint') return Number.isSafeInteger(Number(val)) ? Number(val) : val.toString();
  if (t === 'string' || t === 'number' || t === 'boolean') return val;
  if (t === 'function' || t === 'symbol') return undefined;
  if (depth > 8) return null;
  if (isArray(val)) {
    const out = [];
    for (let i = 0; i < val.length; i++) out.push(toJsonSafe(val[i], depth + 1));
    return out;
  }
  if (val instanceof Set) return Array.from(val).map((x) => toJsonSafe(x, depth + 1));
  if (val instanceof Map) {
    const obj = {};
    for (const [k, v] of val.entries()) obj[String(k)] = toJsonSafe(v, depth + 1);
    return obj;
  }
  const out = {};
  for (const k of Object.keys(val)) {
    if (k === '$typeName') continue;
    const cleaned = toJsonSafe(val[k], depth + 1);
    if (cleaned !== undefined) out[k] = cleaned;
  }
  return out;
}

export function toIsoTime(ts) {
  if (!ts) return '';
  if (isString(ts)) return ts;
  if (isNumeric(ts) || typeof ts === 'bigint') {
    const n = Number(ts);
    if (!isFiniteNumber(n) || n <= 0) return '';
    const ms = n > 1e12 ? n : n * 1000;
    return new Date(ms).toISOString();
  }
  if (ts.seconds !== undefined && ts.seconds !== null) {
    const sec = Number(ts.seconds), ns = Number(ts.nanos || 0);
    if (!isFiniteNumber(sec) || sec <= 0) return '';
    return new Date(sec * 1000 + Math.floor(ns / 1e6)).toISOString();
  }
  return '';
}

export function toEpochSeconds(ts) {
  if (!ts) return 0;
  if (isNumeric(ts) || typeof ts === 'bigint') {
    const n = Number(ts);
    if (!isFiniteNumber(n) || n <= 0) return 0;
    return n > 1e12 ? n / 1000 : n;
  }
  if (isString(ts)) { const ms = Date.parse(ts); return isFiniteNumber(ms) && ms > 0 ? ms / 1000 : 0; }
  if (ts.seconds !== undefined && ts.seconds !== null) {
    const sec = Number(ts.seconds), ns = Number(ts.nanos || 0);
    if (!isFiniteNumber(sec) || sec <= 0) return 0;
    return sec + (isFiniteNumber(ns) && ns > 0 ? ns / 1e9 : 0);
  }
  return 0;
}

export function isSummaryDesktopUnread(
  cid,
  sum,
  {
    turnActive = false, backgroundRunning = false, waitingSteps = [], localLastViewedTimes = null, activeDesktopCid = '',
    windowFocused = false,
  } = {}
) {
  if (!isRecord(sum)) return false;
  if (turnActive || backgroundRunning || sum.notFullyIdle) return false;
  if (isArray(waitingSteps) && waitingSteps.length > 0) return false;
  if (asText(sum.trajectoryMetadata?.parentConversationId || sum.parentConversationId)) return false;
  const annotations = sum.annotations || {};
  if (annotations.markedAsUnread) return true;
  if (activeDesktopCid && activeDesktopCid === cid && windowFocused) return false;
  const lastModSec = toEpochSeconds(sum.lastModifiedTime);
  if (lastModSec <= 0) return false;
  const remoteViewSec = toEpochSeconds(annotations.lastUserViewTime);
  const localViewSec = Number((localLastViewedTimes && cid ? localLastViewedTimes[cid] : 0) || 0);
  return lastModSec > Math.max(remoteViewSec, isFiniteNumber(localViewSec) ? localViewSec : 0);
}

export function buildMarkReadAnnotationPatch(rawSum = null, nowMs = Date.now()) {
  const marked = Boolean(rawSum?.annotations?.markedAsUnread);
  const lastModSec = toEpochSeconds(rawSum?.lastModifiedTime);
  const remoteViewSec = toEpochSeconds(rawSum?.annotations?.lastUserViewTime);
  if (rawSum && !marked && (lastModSec <= 0 || remoteViewSec >= lastModSec)) { return null; }
  const safeNowMs = isFiniteNumber(Number(nowMs)) && Number(nowMs) > 0 ? Number(nowMs) : Date.now();
  const nowSec = Math.floor(safeNowMs / 1000);
  const minSec = lastModSec > 0 ? Math.floor(lastModSec) + 1 : 0;
  const targetSec = Math.max(nowSec, minSec);
  const targetNanos = targetSec === nowSec ? Math.max(0, Math.floor((safeNowMs - nowSec * 1000) * 1e6)) : 0;
  return {
    markedAsUnread: false,
    lastUserViewTime: { seconds: typeof BigInt === 'function' ? BigInt(targetSec) : targetSec, nanos: targetNanos },
  };
}

export function isSummaryTurnActive(sum) {
  if (!sum || sum.killed) return false;
  if (isArray(sum.waitingSteps) && sum.waitingSteps.length > 0) return true;
  const s = sum.status;
  if (isString(s)) { return /RUNNING|IN_PROGRESS|ACTIVE|WAIT/i.test(s); }
  return s === 2 || s === 3 || s === 4;
}

export function isSummaryBackgroundRunning(sum) {
  if (!sum || sum.killed) return false;
  return Boolean(
    sum.notFullyIdle || sum.hasRunningSubagents || sum.hasActiveChildren || Number(sum.backgroundTaskCount || 0) > 0
  );
}

export function normalizeSummaryStatus(sum) {
  if (!sum) return 'IDLE';
  if (sum.killed) return 'KILLED';
  if (isArray(sum.waitingSteps) && sum.waitingSteps.length > 0) return 'WAITING';
  const s = sum.status;
  if (isString(s)) {
    if (/RUNNING|IN_PROGRESS|ACTIVE/i.test(s)) return 'RUNNING';
    if (/CANCEL/i.test(s)) return 'CANCELED';
    if (/ERROR|FAIL/i.test(s)) return 'ERROR';
    if (/WAIT/i.test(s)) return 'WAITING';
    if (sum.error || sum.lastError || sum.errorMessage) return 'ERROR';
    return 'IDLE';
  }
  if (s === 2 || s === 3 || s === 4) return 'RUNNING';
  if (s === 5) return 'CANCELED';
  if (s === 6 || s === 7 || sum.error || sum.lastError || sum.errorMessage) return 'ERROR';
  return 'IDLE';
}

export function normalizeAskQuestionList(rawQuestions) {
  if (!isArray(rawQuestions)) return [];
  const list = [];
  for (const q of rawQuestions) {
    if (!isRecord(q)) continue;
    const question = trimText(q.question || q.Question);
    if (!question) continue;
    const isMultiSelect = Boolean(q.isMultiSelect || q.is_multi_select || q.IsMultiSelect);
    const rawOpts = isArray(q.options) ? q.options : asList(q.Options);
    const options = [];
    for (let idx = 0; idx < rawOpts.length; idx++) {
      const opt = rawOpts[idx];
      if (isString(opt)) { if (opt.trim()) options.push({ id: String(idx + 1), text: opt }); } else if (opt && typeof opt === 'object') {
        const text = trimText(opt.text || opt.Text || opt.id || opt.Id);
        if (text) options.push({ id: String(opt.id || opt.Id || idx + 1), text });
      }
    }
    list.push({ question, isMultiSelect, options, ...(q.isSecret || q.is_secret || q.IsSecret ? { isSecret: true } : {}) });
    if (list.length >= 12) break;
  }
  return list;
}

export function extractAskQuestionsFromStep(step) {
  if (!isRecord(step)) return [];
  const reqInt = step?.requestedInteraction?.interaction;
  if (reqInt?.case === 'askQuestion' && isArray(reqInt.value?.questions)) {
    const parsed = normalizeAskQuestionList(reqInt.value.questions);
    if (parsed.length > 0) return parsed;
  }
  if (step?.step?.case === 'askQuestion' && isArray(step.step.value?.questions)) {
    const parsed = normalizeAskQuestionList(step.step.value.questions);
    if (parsed.length > 0) return parsed;
  }
  const tc = step?.metadata?.toolCall || {}, rawTool = asText(tc.name || step?.step?.case);
  const shortTool = rawTool.includes(':') ? rawTool.split(':').pop() : rawTool;
  const isAskTool = shortTool === 'ask_question' || shortTool === 'askQuestion' || reqInt?.case === 'askQuestion';
  if (!isAskTool) return [];
  const sources = [];
  if (isString(tc.argumentsJson) && tc.argumentsJson) sources.push(tc.argumentsJson);
  const args = step?.step?.value?.args;
  if (args && typeof args === 'object') {
    for (const k of ['questions', 'Questions', 'Arguments', 'ArgumentsJson']) {
      if (args[k] !== undefined) sources.push(args[k]);
    }
  }
  for (const src of sources) {
    try {
      const obj = isString(src) ? JSON.parse(src) : src;
      const arr = isArray(obj) ? obj : isArray(obj?.questions) ? obj.questions : null;
      const parsed = normalizeAskQuestionList(arr);
      if (parsed.length > 0) return parsed;
    } catch {}
  }
  return [];
}

export function normalizeWaitingSteps(cid, rawList) {
  if (!isArray(rawList) || rawList.length === 0) return [];
  const out = [];
  for (let i = 0; i < rawList.length; i++) {
    const w = rawList[i];
    if (!isRecord(w)) continue;
    const step = w.step || w, info = step?.metadata?.sourceTrajectoryStepInfo || {};
    const stepIndex = Number.isInteger(Number(w.stepIndex))
      ? Number(w.stepIndex)
      : Number.isInteger(Number(info.stepIndex)) ? Number(info.stepIndex) : i;
    const trajectoryId = asText(info.trajectoryId), reqInt = step?.requestedInteraction?.interaction;
    const interactionCase = asText(reqInt?.case), permRes = reqInt?.value?.resource || null;
    const tc = step?.metadata?.toolCall || {};
    let argsObj = {};
    if (isString(tc.argumentsJson) && tc.argumentsJson) { try { argsObj = JSON.parse(tc.argumentsJson); } catch {} }
    const rawToolName = asText(tc.name || step?.step?.case);
    const toolName = rawToolName.includes(':') ? rawToolName.split(':').pop() : rawToolName;
    const action = asText(permRes?.action || step?.metadata?.toolAction || interactionCase);
    const commandLine = asText(step?.step?.value?.commandLine || reqInt?.value?.commandLine ||
        (action === 'command' ? permRes?.target : '') ||
        argsObj?.CommandLine ||
        argsObj?.command ||
        permRes?.target);
    const questions = extractAskQuestionsFromStep(step);
    const effectiveCase =
      interactionCase || (questions.length > 0 || toolName === 'ask_question' || toolName === 'askQuestion' ? 'askQuestion' : '');
    const item = { stepIndex, toolName, action, commandLine, trajectoryId, interactionCase: effectiveCase };
    if (questions.length > 0) item.questions = questions;
    out.push(item);
  }
  return out;
}

export function buildProjectLookupFromState(st, orderOverride = null) {
  const projByCid = new Map(), projectNameById = new Map(), projects = [];
  const rawProjects = asList(st?.sidebarProjects?.projects), uriToProj = new Map();
  for (const p of rawProjects) {
    if (!p || !p.id || p.id === 'outside-of-project' || p.archived) continue;
    const id = String(p.id);
    const name = id === 'default-cli-project' ? 'CLI 项目' : trimText(p.name) || id;
    projectNameById.set(id, name);
    const uris = asList(p.folderUris);
    let firstPath = '';
    for (const u of uris) {
      if (isString(u) && u.trim()) {
        if (!firstPath) firstPath = decodeFileUri(u, { nativeWindows: true });
        const key = u.trim().replace(/\/+$/, '').toLowerCase();
        uriToProj.set(key, { id, name });
      }
    }
    projects.push({ id, name, ...(firstPath ? { rootPath: firstPath, shortPath: firstPath } : {}) });
  }
  let orderedProjects = projects;
  const projectSortMode = readText(orderOverride?.mode), orderIds = asList(orderOverride?.orderIds);
  if (orderIds.length > 0 && projects.length > 1) {
    const byId = new Map(projects.map((p) => [p.id, p]));
    const placed = new Set(), reordered = [];
    for (const id of orderIds) {
      const hit = byId.get(asText(id));
      if (hit && !placed.has(hit.id)) { placed.add(hit.id); reordered.push(hit); }
    }
    for (const p of projects) { if (!placed.has(p.id)) reordered.push(p); }
    orderedProjects = reordered;
  }
  const byProject = indexesOf(st)?.byProject;
  if (byProject && typeof byProject === 'object') {
    for (const [pid, rawIds] of Object.entries(byProject)) {
      if (!pid || pid === 'outside-of-project' || !rawIds) continue;
      const ids =
        rawIds instanceof Set
          ? Array.from(rawIds)
          : isArray(rawIds) ? rawIds : typeof rawIds === 'object' ? Object.keys(rawIds).filter((k) => Boolean(rawIds[k])) : [];
      for (const cid of ids) { if (cid && !projByCid.has(cid)) projByCid.set(cid, pid); }
    }
  }
  return { projByCid, projectNameById, uriToProj, projects: orderedProjects, projectSortMode };
}

export function resolveSummaryProjectMeta(cid, sum, projectCtx = null) {
  const meta = sum?.trajectoryMetadata || {};
  const remote = parseRemoteConversationRef(cid);
  let pid = trimText((remote && sum?.projectId) || meta.projectId || sum?.projectId);
  if (pid === 'outside-of-project') pid = '';
  const wsUris = [];
  if (isArray(meta.workspaceUris)) { for (const u of meta.workspaceUris) if (isString(u) && u.trim()) wsUris.push(u.trim()); }
  const rawWsList = asList(sum?.workspaces).concat(asList(meta.workspaces));
  for (const ws of rawWsList) {
    const rawUri = isString(ws) ? ws : ws?.workspaceFolderAbsoluteUri || ws?.uri || (remote && ws?.path) || '';
    if (isString(rawUri) && rawUri.trim()) wsUris.push(rawUri.trim());
  }
  if (remote) {
    let displayPath = trimText(wsUris[0] || sum?.workspaceUris?.[0]).replace(/^file:\/\//i, '');
    try { displayPath = decodeURIComponent(displayPath); } catch {}
    displayPath = displayPath.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
    const remoteProjectId = pid.slice(0, 128);
    return {
      projectId: '', projectName: (displayPath.split(/[\\/]/).filter(Boolean).pop() || remoteProjectId).slice(0, 160),
      remoteProjectPath: displayPath.slice(0, 160), remoteProjectId,
    };
  }
  if (!pid && projectCtx?.projByCid?.has(cid)) { pid = trimText(projectCtx.projByCid.get(cid)); }
  if (!pid && wsUris.length > 0 && projectCtx?.uriToProj) {
    for (const u of wsUris) {
      const key = trimText(u).replace(/\/+$/, '').toLowerCase();
      const hit = key ? projectCtx.uriToProj.get(key) : null;
      if (hit) { return { projectId: hit.id, projectName: hit.name }; }
    }
  }
  let projectName = pid && projectCtx?.projectNameById?.has(pid) ? projectCtx.projectNameById.get(pid) : '';
  if (!projectName && wsUris.length > 0) {
    const firstUri = trimText(wsUris[0]);
    if (firstUri) {
      try { projectName = decodeURIComponent(firstUri.split('/').filter(Boolean).pop() || ''); } catch { projectName = firstUri.split('/').filter(Boolean).pop() || ''; }
    }
  }
  return { projectId: pid, projectName: trimText(projectName) };
}

export function normalizeSummaryItem(cid, sum, pinnedRankMap = null, projectCtx = null, readCtx = null) {
  const meta = sum.trajectoryMetadata || {}, annotations = sum.annotations || {};
  const title = String(annotations.title || sum.summary || cid).trim();
  const waitingSteps = normalizeWaitingSteps(cid, sum.waitingSteps);
  const rankFromIdx = isCallable(pinnedRankMap?.get) ? pinnedRankMap.get(cid) : undefined;
  const pinned = Boolean(annotations.pinned || rankFromIdx !== undefined);
  const pinnedOrder = pinned ? (Number.isInteger(rankFromIdx) ? rankFromIdx : 9999) : null;
  const archived = Boolean(annotations.archived), turnActive = isSummaryTurnActive(sum);
  const backgroundRunning = isSummaryBackgroundRunning(sum);
  const unread = isSummaryDesktopUnread(cid, sum, {
    turnActive, backgroundRunning, waitingSteps,
    ...(isRecord(readCtx) ? readCtx : {}),
  });
  const projMeta = resolveSummaryProjectMeta(cid, sum, projectCtx);
  const remote = parseRemoteConversationRef(cid), createdTime = toIsoTime(sum.createdTime);
  const parentConversationId = asText(meta.parentConversationId || sum.parentConversationId);
  const spec = sum.subagentSpec;
  const subagentLabel = trimText(isString(spec) ? spec : spec?.role || spec?.type || spec?.name || spec?.label).slice(0, 64);
  const tasks = Number(sum.backgroundTaskCount || 0);
  return {
    id: remote?.ref || cid, title, summary: trimText(sum.summary), status: normalizeSummaryStatus(sum), turnActive,
    ...(remote ? {
      isRemote: true, readOnly: true, remoteHostId: remote.hostId, remoteRef: remote.ref,
      offlineCache: Boolean(sum.offlineRemoteControlCache), capabilities: { ...REMOTE_READONLY_CAPABILITIES },
      ...(projMeta.remoteProjectPath ? { remoteProjectPath: projMeta.remoteProjectPath } : {}),
      ...(projMeta.remoteProjectId ? { remoteProjectId: projMeta.remoteProjectId } : {}),
    } : {}),
    ...(createdTime ? { createdTime } : {}),
    hasRunningSubagents: Boolean(sum.hasRunningSubagents),
    backgroundTaskCount: isFiniteNumber(tasks) ? Math.max(0, Math.floor(tasks)) : 0,
    isSubagent: Boolean(parentConversationId || spec), ...(subagentLabel ? { subagentLabel } : {}),
    backgroundRunning, unread, stepCount: Number(sum.stepCount || 0),
    lastModifiedTime: toIsoTime(sum.lastModifiedTime), projectId: projMeta.projectId,
    ...(projMeta.projectName ? { projectName: projMeta.projectName } : {}),
    parentConversationId, pinned,
    ...(pinnedOrder !== null ? { pinnedOrder } : {}),
    ...(archived ? { archived: true } : {}),
    waitingSteps,
  };
}

export function normalizeIndexKeys(idxCol) {
  if (!idxCol) return [];
  if (isCallable(idxCol.keys) && idxCol instanceof Set) return Array.from(idxCol);
  if (isArray(idxCol)) return idxCol.slice();
  if (typeof idxCol === 'object') return Object.keys(idxCol).filter((k) => Boolean(idxCol[k]));
  return [];
}

export function normalizeByParent(byParent) {
  const out = {};
  if (!isRecord(byParent)) return out;
  for (const parentId of Object.keys(byParent)) {
    const rawChildren = byParent[parentId];
    if (!rawChildren) continue;
    if (isArray(rawChildren)) out[parentId] = rawChildren.slice();
    else if (isCallable(rawChildren[Symbol.iterator])) out[parentId] = Array.from(rawChildren);
    else if (typeof rawChildren === 'object') out[parentId] = Object.keys(rawChildren);
  }
  return out;
}

export function computeSummarySig(item) {
  const wSig = (asList(item.waitingSteps))
    .map((w) => `${w.trajectoryId}:${w.stepIndex}:${w.interactionCase}:${w.toolName}:${w.commandLine}`)
    .join(',');
  const rSubSig = (asList(item.runningSubagents)) .map((s) => `${s.id}:${s.status}`) .join(',');
  const wSubSig = (asList(item.waitingSubagents)) .map((s) => `${s.id}:${isArray(s.waitingSteps) ? s.waitingSteps.length : 0}`)
    .join(',');
  const remoteSig = [item.isRemote, item.remoteHostId, item.offlineCache, item.hasRunningSubagents,
    item.backgroundTaskCount, item.remoteProjectPath, item.remoteProjectId, item.isSubagent, item.subagentLabel].join('|');
  return `${remoteSig}|${item.status}|${item.turnActive ? 1 : 0}|${item.backgroundRunning ? 1 : 0}|${item.unread ? 1 : 0}|${item.stepCount}|${item.lastModifiedTime}|${item.title}|${item.parentConversationId}|${item.projectId}|${item.projectName || ''}|${item.pinned ? 1 : 0}|${item.pinnedOrder ?? ''}|${item.archived ? 1 : 0}|${wSig}|${rSubSig}|${wSubSig}`;
}

export function extractStepRecord(s, idx) {
  const stepCase = s?.step?.case || '', val = s?.step?.value || {};
  const type = normalizeStepType(s?.type, stepCase), status = normalizeStepStatus(s?.status);
  const createdAt = toIsoTime(s?.metadata?.createdAt);
  let text = '', thinking = '';
  const toolCalls = [];
  let mediaCount = 0, mediaNames = null, eosLeak = null;
  let mediaImages = [], artifactFeedback = [];
  if (stepCase === 'userInput' || type === 'USER_INPUT') {
    if (isString(val.userResponse) && val.userResponse) { text = val.userResponse; } else if (isArray(val.items)) {
      text = val.items .filter((it) => it?.chunk?.case === 'text') .map((it) => it.chunk.value || '') .join('');
    }
    const rawComments = asList(val.artifactComments), seenFb = new Set();
    for (const c of rawComments) {
      const uri = trimText(c?.artifactUri);
      if (!uri) continue;
      const localPath = decodeFileUri(uri) || uri;
      const fileName = localPath.split(/[\\/]/).filter(Boolean).pop() || 'artifact.md';
      const title =
        fileName .replace(/\.(?:md|markdown|txt)$/i, '') .replace(/[_-]+/g, ' ') .replace(/\b[a-z]/g, (ch) => ch.toUpperCase())
          .trim() || fileName;
      const stRaw = c?.approvalStatus;
      const approved = stRaw === 1 || /APPROVED/i.test(asText(stRaw));
      const comment = trimText(c?.comment);
      const key = `${uri.toLowerCase()}|${approved ? 1 : 0}|${comment}`;
      if (seenFb.has(key)) continue;
      seenFb.add(key);
      artifactFeedback.push({
        uri, path: localPath, fileName, title, approved,
        ...(comment ? { comment: truncateStr(comment, 512) } : {}),
      });
      if (artifactFeedback.length >= 8) break;
    }
    if (isArray(val.media) && val.media.length > 0) {
      mediaCount = val.media.length;
      mediaNames = val.media .slice(0, 6) .map((m) => String(m?.description || m?.displayName || 'image').slice(0, 80));
      mediaImages = val.media .slice(0, 6)
        .map((m, idx) => {
          const uri = trimText(m?.uri || m?.path || m?.fileUri);
          return uri ? { path: uri, name: mediaNames[idx] || 'image' } : null;
        })
        .filter(Boolean);
    }
  } else if (stepCase === 'plannerResponse' || type === 'PLANNER_RESPONSE') {
    const rawResponseText = asText(val.modifiedResponse || val.response);
    const split = splitHallucinatedSystemTail(rawResponseText);
    text = split.cleanText;
    if (split.hasLeak) {
      eosLeak = { lines: Math.max(1, Number(split.leakedLines || 1)), preview: truncateStr(split.leakedText, 2048), };
    }
    thinking = asText(val.thinking || val.rawThinking);
    if (isArray(val.toolCalls)) {
      for (const tc of val.toolCalls) {
        if (!tc) continue;
        const rawName = asText(tc.name);
        toolCalls.push({
          id: asText(tc.id), name: rawName.includes(':') ? rawName.split(':').pop() : rawName,
          args: truncateStr(tc.argumentsJson || '', 4096),
        });
      }
    }
  } else if (stepCase === 'errorMessage' || type === 'ERROR_MESSAGE') {
    const errObj = val.error && typeof val.error === 'object' ? val.error : null;
    text = asText(errObj?.userErrorMessage || errObj?.shortError || errObj?.fullError || errObj?.message || val.userMessage ||
        val.message ||
        s?.errorDetails?.message);
  } else if (stepCase === 'systemMessage' || type === 'SYSTEM_MESSAGE') { text = asText(val.message); } else {
    const tc = s?.metadata?.toolCall || {}, rawName = asText(tc.name || stepCase);
    const name = rawName.includes(':') ? rawName.split(':').pop() : rawName;
    const askQuestions = extractAskQuestionsFromStep(s);
    let outText = val?.combinedOutput?.full || val?.stdout || val?.result?.output || val?.result?.text || val?.commandLine || '';
    if (!outText && askQuestions.length > 0) {
      const completed = s?.completedInteraction?.interaction;
      const responses =
        completed?.case === 'askQuestion' && isArray(completed.value?.responses) ? completed.value.responses : [];
      const lines = askQuestions.map((q, qIdx) => {
        const r = responses[qIdx];
        let ansText = '';
        if (r) {
          if (r.skipped) { ansText = '（已跳过）'; } else {
            const selIds = isArray(r.selectedOptionIds) ? r.selectedOptionIds.map(String) : [];
            const selLabels = selIds.map((id) => q.options.find((o) => o.id === id)?.text || id);
            if (r.writeInResponse) selLabels.push(String(r.writeInResponse));
            ansText = selLabels.join(' / ');
          }
        }
        return `${qIdx + 1}. ${q.question}${ansText ? `\n→ ${ansText}` : ''}`;
      });
      outText = lines.join('\n\n');
    }
    if (name || tc.id || outText) {
      const hasRealJson = (str) => isString(str) && isNonEmptyToolArgs(str);
      let fallbackArgs = '';
      if (!hasRealJson(tc.argumentsJson)) {
        const safeValArgs = val?.args && typeof val.args === 'object' ? toJsonSafe(val.args) : null;
        if (safeValArgs && typeof safeValArgs === 'object' && Object.keys(safeValArgs).length > 0) {
          fallbackArgs = JSON.stringify(safeValArgs);
        } else if (isArray(val?.steps) && val.steps.length > 0) {
          fallbackArgs = JSON.stringify({ steps: toJsonSafe(val.steps) });
        } else if (isString(val?.focus) && val.focus) { fallbackArgs = JSON.stringify({ focus: val.focus }); } else if (isString(val?.commandLine) && val.commandLine) {
          fallbackArgs = JSON.stringify({ CommandLine: val.commandLine });
        } else if (val?.input && typeof val.input === 'object') {
          const safeIn = toJsonSafe(val.input);
          if (safeIn && Object.keys(safeIn).length > 0) fallbackArgs = JSON.stringify(safeIn);
        }
      }
      const chosenArgs = hasRealJson(tc.argumentsJson) ? tc.argumentsJson : fallbackArgs;
      toolCalls.push({
        id: asText(tc.id), name: name || 'tool', args: truncateStr(chosenArgs, 4096),
        output: truncateStr(isString(outText) ? outText : JSON.stringify(toJsonSafe(outText)), 8192),
      });
    }
    if (isString(val?.commandLine) && val.commandLine) { text = val.commandLine; }
  }
  const fallbackErrObj =
    (stepCase === 'errorMessage' || type === 'ERROR_MESSAGE') && val.error && typeof val.error === 'object' ? val.error : null;
  const error = s?.errorDetails
    ? toJsonSafe(s.errorDetails)
    : fallbackErrObj
      ? toJsonSafe(fallbackErrObj)
      : text && (stepCase === 'errorMessage' || type === 'ERROR_MESSAGE') ? { message: truncateStr(text, 2048) } : null;
  return {
    idx, type, status, createdAt, text: truncateStr(text), thinking: truncateStr(thinking), toolCalls,
    ...(artifactFeedback.length > 0 ? { artifactFeedback } : {}),
    ...(mediaCount > 0 ? { mediaCount, mediaNames, ...(mediaImages.length > 0 ? { images: mediaImages } : {}) } : {}),
    ...(eosLeak ? { eosLeak } : {}),
    error,
  };
}

export async function computeWaitingStepHashAsync(cascadeId, step) {
  const raw = buildWaitingStepCanonicalKey(cascadeId, step);
  const subtle =
    (typeof globalThis !== 'undefined' && globalThis.crypto?.subtle) || (hasWindow() && window.crypto?.subtle) || null;
  if (!subtle || typeof TextEncoder === 'undefined') return '';
  const buf = await subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')) .join('') .slice(0, 16);
}

export function isValidActionsCtx(cand) {
  return Boolean(cand && typeof cand === 'object' && isCallable(cand.updateConversationAnnotations));
}

export function sanitizeSlashCommands(rawList = []) {
  const defaultDescMap = new Map(DEFAULT_SLASH_COMMANDS.map((d) => [d.name, d.desc]));
  const out = [], seen = new Set();
  if (isArray(rawList)) {
    for (const item of rawList) {
      if (!isRecord(item)) continue;
      const info = item.info && typeof item.info === 'object' ? item.info : item;
      const name = trimText(info.name || item.title);
      if (!name || !/^[a-zA-Z0-9_-]{1,64}$/.test(name)) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const rawDesc = asText(item.description || info.description || info.displayName || defaultDescMap.get(key))
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);
      const numType = Number(info.type);
      const kind = numType === 1 || defaultDescMap.has(key) ? 'builtin' : 'skill';
      out.push({
        name, cmd: `/${name}`, desc: rawDesc || (kind === 'skill' ? '已安装技能' : '内置指令'), kind,
        trailingSpace: !NO_TRAILING_SPACE_CMDS.has(key),
      });
      if (out.length >= MAX_SLASH_COMMANDS) break;
    }
  }
  if (out.length === 0) { return DEFAULT_SLASH_COMMANDS.map((x) => ({ ...x })); }
  return out;
}

export function buildSlashCommandItems(slashInfo, rest = '', sep = ' ') {
  return [
    messageChunk('item', scopeItem('slashCommand', {
      $typeName: 'exa.codeium_common_pb.SlashCommandScopeItem', argumentValues: {}, info: slashInfo,
    })),
    messageChunk('text', rest ? `${sep || ' '}${rest}` : ' '),
  ];
}

export function buildMessageItemsWithSlashCommands(text, slashList = []) {
  if (!text) return { items: [], matchedSlash: '' };
  const m = /^\s*\/([a-zA-Z0-9_-]{1,64})(?:(\s+)([\s\S]*))?$/.exec(text);
  if (m) {
    const wanted = m[1].toLowerCase(), sep = m[2] || '', rest = m[3] || '';
    const list = asList(slashList);
    const slashDef = list.find((x) => { const name = lowerText(x?.info?.name || x?.title); return name === wanted; });
    const resolvedInfo = slashDef && slashDef.info ? slashDef.info : wanted === 'compact' ? CANONICAL_COMPACT_SLASH_INFO : null;
    if (resolvedInfo) {
      const matchedName = String(resolvedInfo.name || m[1]);
      return { matchedSlash: matchedName, items: buildSlashCommandItems(resolvedInfo, rest, sep) };
    }
  }
  return { matchedSlash: '', items: [{ chunk: { case: 'text', value: text } }] };
}

export const DELIVERY_STRATEGY_UNSPECIFIED = 0;
export const DELIVERY_STRATEGY_NEXT_INVOCATION = 1;
export const DELIVERY_STRATEGY_WHEN_IDLE = 2;

export const MAX_QUEUED_MESSAGES = 32;
let sharedUtf8Decoder = null;

function decodeUtf8Safe(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return '';
  try {
    if (typeof TextDecoder === 'function') {
      if (!sharedUtf8Decoder) sharedUtf8Decoder = new TextDecoder('utf-8', { fatal: false });
      return sharedUtf8Decoder.decode(bytes);
    }
    if (typeof Buffer !== 'undefined') { return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8'); }
  } catch {}
  return '';
}

function parsePbWireFields(raw) {
  const out = new Map();
  if (!(raw instanceof Uint8Array) || raw.length === 0) return out;
  const len = raw.length;
  let pos = 0;
  const readVarint = () => {
    let val = 0, mul = 1, count = 0;
    while (pos < len && count < 10) {
      const b = raw[pos++];
      val += (b & 0x7f) * mul;
      if ((b & 0x80) === 0) return val;
      mul *= 128;
      count += 1;
    }
    return null;
  };
  while (pos < len) {
    const tag = readVarint();
    if (tag === null || tag <= 0) break;
    const fieldNo = Math.floor(tag / 8), wireType = tag & 7;
    if (fieldNo <= 0) break;
    let list = out.get(fieldNo);
    if (!list) { list = []; out.set(fieldNo, list); }
    if (wireType === 0) {
      const v = readVarint();
      if (v === null) break;
      list.push(v);
    } else if (wireType === 2) {
      const n = readVarint();
      if (n === null || n < 0 || pos + n > len) break;
      list.push(raw.subarray(pos, pos + n));
      pos += n;
    } else if (wireType === 5) { if (pos + 4 > len) break; pos += 4; } else if (wireType === 1) { if (pos + 8 > len) break; pos += 8; } else { break; }
  }
  return out;
}

function decodeProtoMediaBytes(mediaBytes) {
  const m = parsePbWireFields(mediaBytes), mimeType = decodeUtf8Safe((m.get(1) || [])[0]).trim();
  const inlineData = (m.get(2) || [])[0] instanceof Uint8Array ? (m.get(2) || [])[0] : null;
  const description = decodeUtf8Safe((m.get(4) || [])[0]).trim();
  const uri = decodeUtf8Safe((m.get(5) || [])[0]).trim();
  const thumbnail = (m.get(6) || [])[0] instanceof Uint8Array ? (m.get(6) || [])[0] : null;
  const displayName = decodeUtf8Safe((m.get(9) || [])[0]).trim();
  if (!mimeType && !inlineData && !uri) return null;
  return mediaMessage(mimeType || 'image/png', description, inlineData && new Uint8Array(inlineData),
    new Uint8Array(thumbnail || inlineData || 0), uri, displayName);
}

export function mediaMessage(mimeType, description, bytes, thumbnail = bytes, uri = '', displayName = '') {
  const zeroTs = typeof BigInt === 'function' ? BigInt(0) : 0;
  return {
    $typeName: 'exa.codeium_common_pb.Media', mimeType, description,
    payload: bytes ? { case: 'inlineData', value: bytes } : { case: undefined, value: undefined },
    uri, thumbnail, durationSeconds: 0, mediaId: '', displayName, startTimeMs: zeroTs, endTimeMs: zeroTs, fps: 0,
    mediaResolution: 0, contentLayers: [], documentContentLayers: [], visibleCells: '',
    spreadsheetContentLayers: [],
  };
}

function extractScopeItemFallbackText(scopeBytes) {
  const sm = parsePbWireFields(scopeBytes);
  for (const vals of sm.values()) {
    for (const v of vals) {
      if (!(v instanceof Uint8Array) || v.length === 0) continue;
      const inner = parsePbWireFields(v);
      // SlashCommandScopeItem -> field 1 or nested SlashCommandInfo -> field 1 name
      for (const ivs of inner.values()) {
        for (const iv of ivs) {
          if (!(iv instanceof Uint8Array) || iv.length === 0) continue;
          const info = parsePbWireFields(iv), nameBytes = (info.get(1) || [])[0];
          const nameStr = decodeUtf8Safe(nameBytes).trim();
          if (nameStr && /^[a-zA-Z0-9_-]{1,64}$/.test(nameStr)) { return `/${nameStr}`; }
        }
      }
    }
  }
  return '';
}

export function decodePendingAgentStepDetail(stepBytes) {
  if (!(stepBytes instanceof Uint8Array) || stepBytes.length === 0) { return { text: '', media: [], tags: [], createdAt: '' }; }
  const stepMap = parsePbWireFields(stepBytes);
  let createdAt = '';
  const metaBytes = (stepMap.get(5) || [])[0];
  if (metaBytes instanceof Uint8Array) {
    const metaMap = parsePbWireFields(metaBytes), tsBytes = (metaMap.get(1) || [])[0];
    if (tsBytes instanceof Uint8Array) {
      const tsMap = parsePbWireFields(tsBytes), sec = (tsMap.get(1) || [])[0];
      const nanos = (tsMap.get(2) || [])[0] || 0;
      if (isFiniteNumber(sec) && sec > 0) createdAt = toIsoTime({ seconds: sec, nanos });
    }
  }
  const userInputBytes = (stepMap.get(19) || [])[0];
  if (!(userInputBytes instanceof Uint8Array)) { return { text: '', media: [], tags: [], createdAt }; }
  const uiMap = parsePbWireFields(userInputBytes), parts = [];
  for (const itemBytes of uiMap.get(3) || []) {
    if (!(itemBytes instanceof Uint8Array)) continue;
    const im = parsePbWireFields(itemBytes), txtBytes = (im.get(1) || [])[0];
    if (txtBytes instanceof Uint8Array) { parts.push(decodeUtf8Safe(txtBytes)); } else {
      const scopeBytes = (im.get(2) || [])[0];
      if (scopeBytes instanceof Uint8Array) { const fb = extractScopeItemFallbackText(scopeBytes); if (fb) parts.push(fb); }
    }
  }
  let text = parts.join('');
  if (!text.trim()) { text = decodeUtf8Safe((uiMap.get(2) || [])[0]) || decodeUtf8Safe((uiMap.get(1) || [])[0]) || ''; }
  const media = [];
  for (const mb of uiMap.get(9) || []) {
    if (!(mb instanceof Uint8Array)) continue;
    const dec = decodeProtoMediaBytes(mb);
    if (dec) media.push(dec);
  }
  const tags = (uiMap.get(16) || []) .filter((b) => b instanceof Uint8Array) .map((b) => decodeUtf8Safe(b).trim())
    .filter(Boolean);
  return { text: truncateStr(text, MAX_FIELD_CHARS), media, tags, createdAt };
}

export function extractPendingAgentMessageDetails(agentState) {
  const rawList = asList(agentState?.pendingAgentMessages);
  if (rawList.length === 0) return [];
  const out = [];
  for (const msg of rawList) {
    if (!isRecord(msg)) continue;
    if (msg.hideFromUser === true) continue;
    const id = readText(msg.id);
    if (!id || id.startsWith('opt-')) continue;
    const strategy = Number(msg.deliveryStrategy ?? DELIVERY_STRATEGY_UNSPECIFIED);
    if (strategy !== DELIVERY_STRATEGY_WHEN_IDLE) continue;
    let text = '', media = [], createdAt = toIsoTime(msg.timestamp);
    if (msg.payload?.case === 'stepPayload' && msg.payload.value instanceof Uint8Array) {
      const dec = decodePendingAgentStepDetail(msg.payload.value);
      if (dec.tags.includes('voice_turn')) continue;
      text = dec.text;
      media = dec.media;
      if (!createdAt && dec.createdAt) createdAt = dec.createdAt;
    } else if (msg.payload?.case === 'content' && isString(msg.payload.value)) {
      text = truncateStr(msg.payload.value, MAX_FIELD_CHARS);
    } else if (isString(msg.content) && msg.content.trim()) { text = truncateStr(msg.content, MAX_FIELD_CHARS); }
    if (!text.trim() && media.length === 0) continue;
    out.push({ id, text, deliveryStrategy: strategy, mediaCount: media.length, media, createdAt });
    if (out.length >= MAX_QUEUED_MESSAGES) break;
  }
  return out;
}

export function extractPendingAgentMessages(agentState) {
  return extractPendingAgentMessageDetails(agentState).map(({ id, text, deliveryStrategy, mediaCount, media, createdAt }) => ({
    id, text, deliveryStrategy, mediaCount,
    ...(mediaCount ? { mediaNames: media.map((m) => m.displayName || m.description || '图片') } : {}),
    createdAt,
  }));
}

export function computeQueuedMessagesSig(list) {
  if (!isArray(list) || list.length === 0) return '';
  return list.map((m) => `${m.id}:${m.deliveryStrategy}:${m.mediaCount}:${m.text.length}:${m.text.slice(0, 64)}`).join('|');
}

export const errorResult = error => ({ ok: false, error });
