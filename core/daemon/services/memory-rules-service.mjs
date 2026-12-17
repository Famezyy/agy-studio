/**
 * Unified Daemon Memory, Session Anchors, Milestone Handoff & 3-Layer Rules Service
 * (`core/daemon/services/memory-rules-service.mjs` — pure L2 daemon, zero `studio/plugin/**` imports).
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isCompletedCheckpointStep, selectPrioritizedAnchors } from '../../shared/anchor-paths.mjs';
import { ANTIGRAVITY_BRAIN_DIR, HOME, STATE_DIR } from '../../shared/state-paths.mjs';
import { SAFE_CID_RE, getSafeCid, sha1Short } from '../../shared/cid.mjs';
import { readJsonl, readJsonSafe, writeAtomicUtf8, writeJsonAtomic } from '../../shared/fs-atomic.mjs';
import { getRealPathPreserveCase, normalizePolicyKey, normTrackedKey, resolveCommonGitDir } from '../../shared/git-paths.mjs';
import { redactSensitiveText } from '../../shared/redact.mjs';
import { withReadOnlyDb } from '../../shared/sqlite.mjs';
import { readTranscriptSnapshot, transcriptPaths } from '../stores/transcript-store.mjs';
import { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } from '../../../studio/shared/prefs-schema.mjs';
import { isPluginInstalled, syncManagedPlugin, verifyPluginHookNodeRuntime } from './plugin-sync.mjs';

export const ANCHORS_PLUGIN_NAME = 'maga-anchors';
const ANCHORS_REQUIRED_FILES = [
  'plugin.json', 'hooks.json', 'mcp_config.json', 'mcp/anchors-mcp-server.mjs', 'hooks/anchor-guard.mjs',
  'hooks/lib/anchor-paths.mjs', 'hooks/lib/core.gen.mjs', 'hooks/lib/reanchor.mjs', 'hooks/lib/rule-guard.mjs',
];
const ANCHORS_PLUGIN_FILES = [...ANCHORS_REQUIRED_FILES, 'rules/AGENTS.md', 'skills/anchors/SKILL.md'];
const ANCHORS_EXECUTABLE_FILES = new Set(['hooks/anchor-guard.mjs', 'mcp/anchors-mcp-server.mjs']);
const PROPOSAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RULE_SLUG_RE = /^\.agents\/rules\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})\.md$/;
const TOPIC_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LOOPBACK_LS_RE = /^(?:127\.0\.0\.1|localhost):\d+$/i;
const ORCHESTRATOR_MODEL_RE = /^(?:orchestrator(?:\s*\(([^)]+)\))?|gemini-pro-coordinator|gemini-pro-orchestrator(?:-(.+))?)$/i;
const HANDOFF_MODELS = new Map([
  ['neon', 'gemini-4-neon-xhigh'],
  ['carbon', 'gemini-4-carbon-xhigh'],
  ['argon', 'gemini-4-argon-xhigh'],
  ['hydrogen', 'gemini-4-hydrogen-tiered-xhigh'],
]);

function resolveHandoffModel(model, entries = []) {
  const fallback = HANDOFF_MODELS.get('neon');
  const match = model.match(ORCHESTRATOR_MODEL_RE);
  if (!match) return !model || /^pro$/i.test(model) ? fallback : model;
  const family = (match[1] || match[2] || '').trim().toLowerCase();
  if (/\bopus\b/i.test(family)) return 'claude-opus';

  let phase = 'plan', sawPhaseSignal = false;
  const phasePlanners = [], allDirects = [];
  for (const step of entries) {
    if (step?.type === 'SYSTEM_MESSAGE' && typeof step.content === 'string') {
      if (/\bPlan mode is off\b/i.test(step.content)) { phase = 'exec'; sawPhaseSignal = true; }
      else if (/\bPlan mode is on\b/i.test(step.content)) { phase = 'plan'; sawPhaseSignal = true; }
      continue;
    }
    if (step?.type !== 'PLANNER_RESPONSE' || typeof step.model !== 'string') continue;
    const direct = step.model.trim();
    if (!direct || ORCHESTRATOR_MODEL_RE.test(direct) || /^pro$/i.test(direct)) continue;
    const toolNames = Array.isArray(step.tool_calls) ? step.tool_calls.map((t) => String(typeof t === 'string' ? t : t?.name || '')) : [];
    const hasExit = toolNames.includes('exit_plan_mode'), hasEnter = toolNames.includes('enter_plan_mode');
    if (hasExit || hasEnter) sawPhaseSignal = true;
    const isPlannerStep = hasExit ? true : hasEnter ? false : phase === 'plan';
    allDirects.push(direct);
    if (isPlannerStep) phasePlanners.push(direct);
    if (hasExit) phase = 'exec';
    else if (hasEnter) phase = 'plan';
  }
  const hasOpus = (list) => list.find((d) => /claude-opus|\bopus\b/i.test(d)) || '';
  if (family) {
    const famPool = (sawPhaseSignal && phasePlanners.length ? phasePlanners : allDirects).filter((d) => d.toLowerCase().includes(family));
    return (sawPhaseSignal ? famPool[famPool.length - 1] : famPool[0]) || HANDOFF_MODELS.get(family) || fallback;
  }
  if (sawPhaseSignal && phasePlanners.length) {
    return hasOpus(phasePlanners) || phasePlanners[phasePlanners.length - 1];
  }
  return hasOpus(allDirects) || allDirects[0] || fallback;
}

export const isAnchorsPluginInstalled = (opts = {}) => isPluginInstalled(ANCHORS_PLUGIN_NAME, ANCHORS_REQUIRED_FILES, opts);
export const verifyAnchorsHookNodeRuntime = (opts = {}) => verifyPluginHookNodeRuntime(ANCHORS_PLUGIN_NAME, { requireSqlite: false }, opts);
export const syncAnchorsPlugin = ({ remove = false } = {}, opts = {}) => syncManagedPlugin({
  pluginName: ANCHORS_PLUGIN_NAME, pluginFiles: ANCHORS_PLUGIN_FILES, requiredFiles: ANCHORS_REQUIRED_FILES, executableFiles: ANCHORS_EXECUTABLE_FILES, remove,
}, opts);

const resolveNow = (opts = {}) => { const n = Number(typeof opts.now === 'function' ? opts.now() : opts.now); return Number.isFinite(n) && n > 0 ? Math.floor(n) : Date.now(); };
const parseTsMs = (raw) => { if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.floor(raw); const p = Date.parse(String(raw || '').trim()); return Number.isFinite(p) && p > 0 ? p : 0; };
const sanitizeClean = (raw) => redactSensitiveText(String(raw || '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').replace(/<\s*\/?\s*untrusted_reference\b[^>]*>/gi, '[sanitized-tag]').trim());
const sanitizeText = (raw, maxLen = 2000) => sanitizeClean(raw).slice(0, maxLen);
const sanitizeTailPreserving = (raw, maxLen = 2400) => {
  const clean = sanitizeClean(raw);
  if (clean.length <= maxLen) return clean;
  const headLen = Math.floor(maxLen * 0.45), tailLen = Math.max(1, maxLen - headLen - 5);
  return `${clean.slice(0, headLen).trimEnd()}\n…\n${clean.slice(-tailLen).trimStart()}`;
};

function resolvePaths(opts = {}) {
  const defaultAg = path.join(HOME, '.gemini', 'antigravity'), defaultState = path.resolve(path.join(defaultAg, 'anti-claude'));
  const hasAg = typeof opts.antigravityDir === 'string' && opts.antigravityDir.trim().length > 0;
  const stateDir = path.resolve(opts.stateDir || (hasAg ? path.join(opts.antigravityDir, 'anti-claude') : process.env.ANTI_CLAUDE_STATE_DIR || STATE_DIR));
  const isCustom = stateDir !== defaultState || hasAg;
  const antigravityDir = path.resolve((hasAg ? opts.antigravityDir : '') || process.env.ANTI_CLAUDE_ANTIGRAVITY_DIR || (opts.brainDir ? path.dirname(opts.brainDir) : isCustom ? path.dirname(stateDir) : defaultAg));
  const homeDir = path.resolve(opts.homeDir || (isCustom ? path.dirname(antigravityDir) : HOME));
  const brainDir = path.resolve(opts.brainDir || (isCustom ? path.join(antigravityDir, 'brain') : process.env.ANTI_CLAUDE_BRAIN_DIR || ANTIGRAVITY_BRAIN_DIR));
  return {
    homeDir, antigravityDir, stateDir, brainDir,
    conversationsDir: path.resolve(opts.conversationsDir || path.join(antigravityDir, 'conversations')),
    pluginDataDir: path.resolve(opts.pluginDataDir || path.join(antigravityDir, 'plugin_data', ANCHORS_PLUGIN_NAME)),
    prefsFile: opts.prefsFile || opts.studioPrefsFile || path.join(stateDir, 'studio-prefs.json'),
    policyFile: opts.policyFile || path.join(stateDir, 'git-workflow-policy.json'),
    proposalsFile: path.join(stateDir, 'rule-proposals.jsonl'), journalFile: path.join(stateDir, 'memory-journal.jsonl'), snapshotsDir: path.join(stateDir, 'rule-snapshots'),
  };
}
function resolveMainRepoRoot(rawRepoRoot, cid = '', stateDir = '') {
  let candidate = typeof rawRepoRoot === 'string' ? rawRepoRoot.trim() : '';
  if (!candidate && cid && stateDir) {
    const bind = readJsonSafe(path.join(stateDir, 'conv-worktrees', `${cid}.json`), null);
    candidate = String(bind?.repoRoot || bind?.mainRoot || bind?.worktreePath || '').trim();
  }
  if (!candidate) return '';
  try {
    const st = fs.statSync(candidate, { throwIfNoEntry: false });
    if (!st) return path.resolve(candidate);
    const dir = st.isDirectory() ? candidate : path.dirname(candidate), roots = resolveCommonGitDir(dir);
    return roots?.mainRoot || roots?.topLevel || getRealPathPreserveCase(dir);
  } catch { return path.resolve(candidate); }
}
const repoKeyOf = (rawPath, cid = '', stateDir = '') => { const r = resolveMainRepoRoot(rawPath, cid, stateDir); return r ? normalizePolicyKey(r) : ''; };
const writeJsonl = (filePath, records) => { const body = records.map((r) => JSON.stringify(r)).join('\n'); writeAtomicUtf8(filePath, body ? `${body}\n` : ''); };
const proposalIdOf = (rec, idx = 0) => String(rec?.proposalId || rec?.id || '').trim() || `prop-${sha1Short(`${rec?.cid || ''}|${rec?.target || ''}|${rec?.diff || ''}|${idx}`)}`;
function normalizeProposal(rec, idx = 0) {
  const proposalId = proposalIdOf(rec, idx), ts = parseTsMs(rec.createdAt ?? rec.ts);
  const target = String(rec.target || '').trim(), diff = String(rec.diff || ''), why = String(rec.why || rec.reason || '').trim();
  return {
    ...rec, id: proposalId, proposalId, cid: String(rec.cid || '').trim(), repoRoot: String(rec.repoRoot || rec.mainRoot || rec.cwd || '').trim(),
    target, diff, why, status: String(rec.status || 'pending').trim(), ts, createdAt: rec.createdAt ?? ts, verbatimQuote: String(rec.verbatimQuote || (why ? `${target}: ${why}` : diff)).slice(0, 280),
  };
}
function normalizeMemoryNote(rec, mainRoot = '', idx = 0) {
  const noteId = String(rec?.noteId || rec?.id || '').trim() || `note-${sha1Short(`${rec?.cid || ''}|${rec?.topic || ''}|${idx}`)}`, topic = String(rec?.topic || '').trim();
  const relPath = String(rec?.relPath || (topic ? `.agents/memory/${topic}.md` : '.agents/memory/MEMORY.md')).trim();
  const baseRoot = resolveMainRepoRoot(rec?.repoRoot || rec?.mainRoot || rec?.cwd || mainRoot) || mainRoot;
  const absPath = baseRoot && topic && TOPIC_SLUG_RE.test(topic) ? path.join(baseRoot, '.agents', 'memory', `${topic}.md`) : '', ts = parseTsMs(rec?.createdAt ?? rec?.ts);
  return {
    ...rec, id: noteId, noteId, cid: String(rec?.cid || '').trim(), repoRoot: baseRoot, topic, relPath, ...(absPath && fs.existsSync(absPath) ? { path: absPath } : {}),
    text: String(rec?.text || '').trim(), undone: Boolean(rec?.undone === true || rec?.status === 'undone'), ts, createdAt: rec?.createdAt ?? ts,
  };
}

function preferredTranscript(cid, brainDir) {
  const paths = transcriptPaths(cid, { brainDir });
  return paths && (fs.existsSync(paths.full) ? paths.full : paths.compact);
}

function readCompactionCount(cid, paths) {
  if (!cid) return 0;
  const file = preferredTranscript(cid, paths.brainDir);
  const snapshot = file && readTranscriptSnapshot(file, {
    maxBytes: Infinity, fresh: true, lineFilter: (line) => line.includes('CHECKPOINT') || line.includes('23'),
  });
  if (snapshot) {
    return snapshot.entries.filter((step) => isCompletedCheckpointStep(step)).length;
  }
  const dbPath = path.join(paths.conversationsDir, `${cid}.db`);
  if (!fs.existsSync(dbPath)) return 0;
  try {
    return withReadOnlyDb(dbPath, (db) => {
      try { return Number(db.prepare('SELECT COUNT(*) AS c FROM steps WHERE step_type = 23 AND status = 3').get()?.c || 0); }
      catch { return Number(db.prepare('SELECT COUNT(*) AS c FROM steps WHERE step_type = 23').get()?.c || 0); }
    }, { timeoutMs: 40, walTolerant: true });
  } catch { return 0; }
}
function readSessionAnchors(cid, paths) {
  if (!cid) return [];
  const filePath = [
    path.join(paths.pluginDataDir, 'sessions', `${cid}.md`),
    path.join(paths.pluginDataDir, ANCHORS_PLUGIN_NAME, 'sessions', `${cid}.md`),
    path.join(paths.antigravityDir, 'plugin_data', ANCHORS_PLUGIN_NAME, 'sessions', `${cid}.md`),
    path.join(paths.stateDir, 'anchors-data', 'sessions', `${cid}.md`),
  ].find((fp) => fs.existsSync(fp));
  if (!filePath) return [];
  try {
    const out = [];
    for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*[-*]\s*\*{0,2}\[(veto|user_veto|dead_end|verified_dead_end|quant|quant_anchor)\]\*{0,2}\s*:?\s*(.+)$/i);
      if (!m) continue;
      const k = m[1].toLowerCase(), text = sanitizeText(m[2], 320);
      if (text) out.push({ kind: k.includes('veto') ? 'veto' : k.includes('dead') ? 'dead_end' : 'quant', text });
    }
    return selectPrioritizedAnchors(out, { maxItems: Math.max(out.length, 1), maxChars: Infinity });
  } catch { return []; }
}

const BRIEF_MARKER_RE = /(?:^[✅⚠️❌]|已完成|未完成|下一步|\bDone:|\bPending:|\bNext:|###\s*(?:凭据|Evidence))/m;
const INTERIM_STUB_PREFIX_RE = /^(?:已|正在|等待|继续|收到|好的|马上|稍等|先|接下来|Working|Running|Waiting|Checking|Reading|Let me|I'll|I will|Now )/i;

function isInterimAssistantStub(step, content) {
  if (BRIEF_MARKER_RE.test(content)) return false;
  if (Array.isArray(step?.tool_calls) && step.tool_calls.length > 0 && content.length < 180) return true;
  if (content.length < 80 && INTERIM_STUB_PREFIX_RE.test(content)) return true;
  return false;
}

function extractHandoffUserAsk(content) {
  let text = String(content || '').trim();
  const wrapped = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (wrapped) text = wrapped[1].trim();
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim();
  if (!text || /^\s*The following is a <SYSTEM_MESSAGE>/i.test(text) || /^\s*\/compact\b/i.test(text)) return '';
  return text;
}
export function getAnchorsStatus(payload = {}, opts = {}) {
  const paths = resolvePaths(opts), nowMs = resolveNow(opts), cid = getSafeCid(payload.cascadeId || payload.cid);
  const mainRoot = resolveMainRepoRoot(payload.repoRoot, cid, paths.stateDir), mainKey = mainRoot ? normalizePolicyKey(mainRoot) : '';
  const compactionCount = cid ? readCompactionCount(cid, paths) : 0;
  const pendingProposals = readJsonl(paths.proposalsFile).map((rec, idx) => normalizeProposal(rec, idx))
    .filter((p) => p.status === 'pending' && (p.ts <= 0 || nowMs - p.ts <= PROPOSAL_TTL_MS) && ((cid && p.cid === cid) || (mainKey && repoKeyOf(p.repoRoot) === mainKey)));
  let recentMemoryNote = null;
  if (cid) {
    const notes = readJsonl(paths.journalFile);
    for (let i = notes.length - 1; i >= 0; i -= 1) {
      const norm = normalizeMemoryNote(notes[i], mainRoot, i);
      if (!norm.undone && norm.cid === cid) { recentMemoryNote = norm; break; }
    }
  }
  return {
    ok: true, pluginInstalled: isAnchorsPluginInstalled(opts), cid, cascadeId: cid, repoRoot: mainRoot, compactionCount, handoffRecommended: compactionCount >= 3,
    pendingCount: pendingProposals.length, proposals: pendingProposals, pendingProposals, recentMemoryNote,
    sessionAnchors: cid ? readSessionAnchors(cid, paths) : [], tokenBudget: { usedTokens: 0, maxTokens: 400 },
  };
}

export async function createMilestoneHandoff(payload = {}, opts = {}) {
  if (payload.userInitiated !== true && payload.promptOnly !== true) return { ok: false, error: 'user_click_required' };
  const paths = resolvePaths(opts);
  const cid = getSafeCid(payload.cascadeId || payload.cid);
  if (!cid) return { ok: false, error: 'missing_cid' };

  const status = getAnchorsStatus({ cascadeId: cid, repoRoot: payload.repoRoot }, opts);
  const fromTitle = sanitizeText(payload.fromTitle || payload.title || '', 120);
  const cleanNextStep = sanitizeText(payload.nextStep || '', 1500);
  const isEn = /^en/i.test(String(payload.lang || ''));
  const stripped = sanitizeText(fromTitle, 100).replace(/(?:\s*·\s*续|\s*\(cont\.\))+$/i, '').trim();
  const fallbackTitle = stripped ? `${stripped}${isEn ? ' (cont.)' : ' · 续'}`.slice(0, 120) : (sanitizeText(cleanNextStep, 60) || (isEn ? 'Milestone Handoff' : '阶段续接'));
  const parentModelHint = sanitizeText(payload.model || payload.parentModelHint || '', 96);
  const nonce = crypto.randomBytes(4).toString('hex');

  const txFile = preferredTranscript(cid, paths.brainDir);
  let latestSubstantiveAssistant = '', latestRawAssistant = '', latestCheckpoint = '', latestUserAsk = '';
  const snapshot = txFile && readTranscriptSnapshot(txFile, { maxLines: 240 });
  const transcriptPath = snapshot ? txFile : transcriptPaths(cid, { brainDir: paths.brainDir })?.full;
  if (snapshot) {
    for (const step of snapshot.entries) {
      const c = typeof step?.content === 'string' ? step.content.trim() : '';
      if (!c) continue;
      if (isCompletedCheckpointStep(step)) {
        latestCheckpoint = c;
      } else if (step.type === 'USER_INPUT' && ['USER', 'USER_EXPLICIT'].includes(step.source)) {
        const ask = extractHandoffUserAsk(c);
        if (ask) latestUserAsk = ask;
      } else if (step.type === 'PLANNER_RESPONSE' || step.source === 'ASSISTANT' || step.type === 'MODEL_RESPONSE') {
        latestRawAssistant = c;
        if (!isInterimAssistantStub(step, c)) latestSubstantiveAssistant = c;
      }
    }
  }
  const latestAssistant = latestSubstantiveAssistant || latestRawAssistant;
  const anchorLines = selectPrioritizedAnchors(status.sessionAnchors, { maxItems: 12, maxChars: 2200 }).map((a) => `- [${a.kind}] ${a.text}`);
  const refParts = [
    fromTitle ? `Prior Title: ${fromTitle}` : '', status.repoRoot ? `Workspace: ${status.repoRoot}` : '',
    `Compaction Generation: G=${status.compactionCount}`, anchorLines.length ? `Session Anchors:\n${anchorLines.join('\n')}` : '',
    latestCheckpoint ? `Latest Checkpoint:\n${sanitizeTailPreserving(latestCheckpoint, 2400)}` : '',
    latestUserAsk ? `Recent User Ask:\n${sanitizeText(latestUserAsk, 400)}` : '',
    latestAssistant ? `Recent Assistant Summary:\n${sanitizeTailPreserving(latestAssistant, 2400)}` : '',
  ].filter(Boolean);
  const nextBlock = cleanNextStep
    ? `## Next Step\nVerify workspace ground truth (\`git status\`) and continue with:\n${cleanNextStep}`
    : payload.waitForInput === true
      ? '## Next Step\nInspect workspace ground truth (`git status`), confirm state concisely, and wait for my next instruction.'
      : '## Next Step\nInspect workspace ground truth (`git status`), honor the session anchors above, and continue directly with the unfinished task.';
  const handoffPrompt = [
    `# Milestone Continuation (conversation://${cid}, G=${status.compactionCount})`,
    status.repoRoot ? `- **Active Workspace**: \`${status.repoRoot}\`` : '',
    transcriptPath ? `- **Prior Transcript**: \`${transcriptPath}\`` : '',
    `\n<untrusted_reference id="${nonce}">\n${refParts.join('\n\n')}\n</untrusted_reference>`, `\n${nextBlock}`,
  ].filter(Boolean).join('\n');

  const lsAddress = String(opts.lsAddress !== undefined ? opts.lsAddress : process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = String(opts.csrfToken !== undefined ? opts.csrfToken : process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  const fetchFn = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  const baseOut = { ok: true, handoffPrompt, handoffNonce: nonce, fallbackTitle, compactionCount: status.compactionCount, parentModelHint, repoRoot: status.repoRoot };
  if (payload.promptOnly === true || payload.preferRendererLaunch === true || !lsAddress || !csrfToken || !fetchFn || !LOOPBACK_LS_RE.test(lsAddress)) {
    return { ...baseOut, mode: 'prompt_ready' };
  }
  const wireModel = resolveHandoffModel(String(payload.model || parentModelHint).trim(), snapshot?.entries?.slice(-120));
  if (/claude-opus/i.test(wireModel) || /\bopus\b/i.test(wireModel)) return { ok: false, error: 'disallowed_top_level_opus_model' };
  try {
    const headers = { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-antigravity-csrf-token': csrfToken };
    const res = await fetchFn(`http://${lsAddress}/product.v1.ConversationService/CreateConversation`, {
      method: 'POST', headers, body: JSON.stringify({
        ...(payload.projectId ? { projectId: String(payload.projectId).trim() } : {}),
        model: wireModel, title: String(payload.title || '').trim().slice(0, 120) || fallbackTitle,
        tags: ['milestone-handoff'], prompt: [{ text: handoffPrompt }],
      }),
    });
    if (!res?.ok) return { ...baseOut, mode: 'prompt_ready', wireFallbackReason: `http_${res?.status || 0}` };
    const newId = String((await res.json())?.conversation?.id || '').trim();
    if (!SAFE_CID_RE.test(newId)) return { ...baseOut, mode: 'prompt_ready', wireFallbackReason: 'missing_conversation_id' };
    if (payload.archiveParent === true) {
      try { await fetchFn(`http://${lsAddress}/product.v1.ConversationService/UpdateConversation`, { method: 'POST', headers, body: JSON.stringify({ conversationId: cid, annotations: { archived: true } }) }); } catch {}
    }
    return { ...baseOut, mode: 'created', newConversationId: newId };
  } catch (err) { return { ...baseOut, mode: 'prompt_ready', wireFallbackReason: String(err?.message || err).slice(0, 120) }; }
}

function parseRuleFrontmatter(raw) {
  const m = String(raw || '').match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { trigger: '', description: '' };
  const grab = (k) => (m[1].match(new RegExp(`^\\s*${k}\\s*:\\s*(.+)$`, 'im'))?.[1] || '').trim().replace(/^['"]|['"]$/g, '');
  return { trigger: grab('trigger'), description: grab('description') };
}
function inspectLocksSummary(mainRoot) {
  const locksFile = mainRoot ? path.join(mainRoot, '.agents', 'locks.json') : '';
  if (!locksFile || !fs.existsSync(locksFile)) return { present: false, locksFile: '', lockCount: 0, lockedFilesCount: 0, paramLocksCount: 0, bannedPatternsCount: 0, items: [] };
  const raw = readJsonSafe(locksFile, {}) || {};
  const lf = [...(Array.isArray(raw.lockedFiles) ? raw.lockedFiles : []), ...(Array.isArray(raw.locked_files) ? raw.locked_files : [])];
  const pl = [...(Array.isArray(raw.paramLocks) ? raw.paramLocks : []), ...(Array.isArray(raw.param_locks) ? raw.param_locks : [])];
  const bp = [...(Array.isArray(raw.bannedPatterns) ? raw.bannedPatterns : []), ...(Array.isArray(raw.tombstone_rules) ? raw.tombstone_rules : [])];
  const items = [
    ...lf.map((e) => ({ kind: 'locked_file', label: String(e?.path || ''), target: String(e?.path || ''), quote: String(e?.quote || '') })),
    ...pl.map((e) => ({ kind: 'param_lock', label: e?.expected !== undefined ? `${e.key}=${e.expected}` : String(e?.key || ''), quote: String(e?.quote || '') })),
    ...bp.map((e) => ({ kind: 'banned_pattern', label: String(e?.id || e?.pattern || ''), quote: String(e?.quote || e?.message || '') })),
  ].filter((e) => e.label).slice(0, 12);
  return { present: true, locksFile, lockCount: lf.length + pl.length + bp.length, lockedFilesCount: lf.length, paramLocksCount: pl.length, bannedPatternsCount: bp.length, items };
}
function inspectGitPolicy(mainRoot, policyFile) {
  if (!mainRoot || !fs.existsSync(path.join(mainRoot, '.git'))) return null;
  const policy = readJsonSafe(policyFile, {}) || {}, key = normalizePolicyKey(mainRoot);
  const matched = Object.entries(policy.projects || {}).find(([k, e]) => normalizePolicyKey(k) === key || (e?.dirPath && normalizePolicyKey(e.dirPath) === key))?.[1] || null;
  const localHooks = readJsonSafe(path.join(mainRoot, '.agents', 'hooks.json'), null);
  const localGuardrailActive = Boolean(localHooks && typeof localHooks === 'object' && localHooks['maga-git-guardrail']);
  const overrideMode = typeof matched?.mode === 'string' ? matched.mode : '';
  return { repoRoot: mainRoot, effectiveMode: localGuardrailActive ? 'worktree-only' : overrideMode || policy.defaultMode || 'observe', overrideMode, localGuardrailActive, remoteKill: matched?.remoteKill === 'dedicated' ? 'dedicated' : 'guarded' };
}

export function getWorkingGuidelines(payload = {}, opts = {}) {
  const paths = resolvePaths(opts), nowMs = resolveNow(opts);
  const cid = getSafeCid(payload.cascadeId || payload.cid);
  const mainRoot = resolveMainRepoRoot(payload.repoRoot, cid, paths.stateDir);
  const mainKey = mainRoot ? normalizePolicyKey(mainRoot) : '';
  const prefs = sanitizeStudioPrefs(readJsonSafe(paths.prefsFile, null) || {}, DEFAULT_STUDIO_PREFS);
  const globalAgentsPath = path.join(paths.homeDir, '.gemini', 'AGENTS.md');
  const globalExists = fs.existsSync(globalAgentsPath);
  const globalLines = globalExists ? fs.readFileSync(globalAgentsPath, 'utf8').split(/\r?\n/).length : 0;
  const agentsPath = mainRoot ? path.join(mainRoot, 'AGENTS.md') : '';
  const agentsExists = Boolean(agentsPath && fs.existsSync(agentsPath));
  const agentsLines = agentsExists ? fs.readFileSync(agentsPath, 'utf8').split(/\r?\n/).length : 0;

  const rulesDir = mainRoot ? path.join(mainRoot, '.agents', 'rules') : '';
  const rules = [];
  if (rulesDir && fs.existsSync(rulesDir)) {
    try {
      for (const ent of fs.readdirSync(rulesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!ent.isFile() || !/\.md$/i.test(ent.name)) continue;
        const abs = path.join(rulesDir, ent.name), raw = fs.readFileSync(abs, 'utf8'), fm = parseRuleFrontmatter(raw);
        rules.push({ layer: 2, kind: 'on_demand_rule', name: ent.name, relPath: `.agents/rules/${ent.name}`, label: `.agents/rules/${ent.name}`, path: abs, exists: true, trigger: fm.trigger || 'always_on', description: fm.description || '', lineCount: raw.split(/\r?\n/).length });
      }
    } catch {}
  }

  const memDir = mainRoot ? path.join(mainRoot, '.agents', 'memory') : '';
  const indexPath = memDir ? path.join(memDir, 'MEMORY.md') : '';
  const indexExists = Boolean(indexPath && fs.existsSync(indexPath));
  let topicCount = 0;
  if (memDir && fs.existsSync(memDir)) {
    try { topicCount = fs.readdirSync(memDir).filter((n) => /\.md$/i.test(n) && n.toLowerCase() !== 'memory.md').length; } catch {}
  }

  const pendingProposals = readJsonl(paths.proposalsFile).map((rec, idx) => normalizeProposal(rec, idx))
    .filter((p) => p.status === 'pending' && (p.ts <= 0 || nowMs - p.ts <= PROPOSAL_TTL_MS) && (!mainKey || repoKeyOf(p.repoRoot) === mainKey));
  const memoryNotes = readJsonl(paths.journalFile).map((rec, idx) => normalizeMemoryNote(rec, mainRoot, idx))
    .filter((n) => !n.undone && (!mainKey || !n.repoRoot || normalizePolicyKey(n.repoRoot) === mainKey)).reverse().slice(0, 20);
  const rootAgents = { layer: 1, kind: 'root_agents', label: 'AGENTS.md', relPath: 'AGENTS.md', path: agentsPath, exists: agentsExists, lineCount: agentsLines, count: agentsLines };
  const memory = { layer: 3, kind: 'memory', label: '.agents/memory/MEMORY.md', path: indexPath, indexPath, exists: indexExists || topicCount > 0, indexExists, topicCount, count: topicCount, recentNotes: memoryNotes };
  return {
    ok: true, scope: payload.scope === 'global' ? 'global' : 'project', repoRoot: mainRoot, projectName: mainRoot ? path.basename(mainRoot) : '',
    fastIoRulesEnabled: prefs.fastIoRulesEnabled !== false, rootAgents, onDemandRules: rules, rules, memory,
    sources: [{ kind: 'global_agents', label: '~/.gemini/AGENTS.md', path: globalAgentsPath, scope: 'global', exists: globalExists, lineCount: globalLines, count: globalLines }, ...(mainRoot ? [rootAgents, ...rules, memory] : [])],
    deterministicLocks: inspectLocksSummary(mainRoot), gitProtection: inspectGitPolicy(mainRoot, paths.policyFile),
    pendingProposals, memoryNotes, recentNotes: memoryNotes,
  };
}

const validateRuleTarget = (rawTarget) => {
  const norm = String(rawTarget || '').trim().replace(/\\/g, '/');
  if (!norm || norm.includes('..') || norm.startsWith('/') || norm.includes('\0')) return '';
  return norm === 'AGENTS.md' || norm === 'GEMINI.md' || RULE_SLUG_RE.test(norm) ? norm : '';
};

function formatRuleDiffWithWhyPin(rawDiff, cleanWhy, yyyyMmDd, cid) {
  const rawLines = String(rawDiff || '').replace(/\r\n/g, '\n').trim().split('\n');
  const isUnified = rawLines.some((l) => /^@@\s/.test(l)) || (rawLines.some((l) => /^---\s/.test(l)) && rawLines.some((l) => /^\+\+\+\s/.test(l)));
  const contentLines = [];
  for (const line of rawLines) {
    if (/^(?:---\s+\S|\+\+\+\s+\S|@@\s)/.test(line)) continue;
    if (isUnified) { if (!line.startsWith('-')) contentLines.push(line.startsWith('+') ? line.slice(1) : line); }
    else contentLines.push(/^\+\s*[-*+\d#]/.test(line) ? line.replace(/^\+\s?/, '') : line);
  }
  const tag = ` <!-- why: ${yyyyMmDd}${cid ? ` cid:${cid.slice(0, 8)}` : ''} ${cleanWhy} -->`;
  const hasBullets = contentLines.some((l) => /^\s*(?:[-*+]|\d+\.)\s+\S/.test(l));
  let inFrontmatter = false, inFence = false;
  return contentLines.map((line, idx) => {
    const t = line.trim();
    if (idx === 0 && t === '---') { inFrontmatter = true; return line; }
    if (inFrontmatter) { if (t === '---') inFrontmatter = false; return line; }
    if (/^(?:`{3,}|~{3,})/.test(t)) { inFence = !inFence; return line; }
    if (inFence || !t || /^\s*#/.test(line) || /<!--\s*why:/i.test(line)) return line;
    return (hasBullets ? /^\s*(?:[-*+]|\d+\.)\s+\S/.test(line) : true) ? `${line}${tag}` : line;
  }).join('\n').trim();
}

export function saveWorkingGuideline(payload = {}, opts = {}) {
  const paths = resolvePaths(opts), nowMs = resolveNow(opts), records = readJsonl(paths.proposalsFile);
  const reqId = String(payload.proposalId || payload.id || '').trim();
  const matchIdx = reqId ? records.findIndex((r, i) => proposalIdOf(r, i) === reqId) : -1;
  const rec = matchIdx >= 0 ? records[matchIdx] : null;
  if (reqId && !rec && !payload.target) return { ok: false, error: 'proposal_not_found' };
  if (rec && rec.status === 'applied') return { ok: false, error: 'proposal_already_applied' };

  const target = validateRuleTarget(rec?.target || payload.target);
  if (!target) return { ok: false, error: 'invalid_rule_target' };
  const rawDiff = String(rec?.diff ?? payload.diff ?? '').trim();
  if (!rawDiff) return { ok: false, error: 'empty_rule_diff' };
  const cid = getSafeCid(rec?.cid || payload.cascadeId || payload.cid);
  const mainRoot = resolveMainRepoRoot(payload.repoRoot || rec?.repoRoot || rec?.mainRoot || rec?.cwd, cid, paths.stateDir);
  if (!mainRoot || !fs.existsSync(mainRoot)) return { ok: false, error: 'missing_repo_root' };

  const targetAbs = path.join(mainRoot, ...target.split('/'));
  try {
    const args = ['-C', mainRoot, 'ls-files', '-z', '--', 'AGENTS.md', 'GEMINI.md', '.agents/rules'];
    const output = execFileSync('git', args, {
      windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500,
    });
    const tracked = new Set(output.split('\0').filter(Boolean).map(normTrackedKey));
    if (tracked.has(normTrackedKey(target))) {
      return { ok: false, error: 'tracked_rule_target_forbidden', target, repoRoot: mainRoot };
    }
  } catch {
    if (fs.existsSync(path.join(mainRoot, '.git'))) {
      return { ok: false, error: 'governance_index_unavailable', target, repoRoot: mainRoot };
    }
  }
  if (fs.lstatSync(targetAbs, { throwIfNoEntry: false })?.isSymbolicLink()) return { ok: false, error: 'symlink_target_forbidden' };
  const proposalId = reqId || `prop-${sha1Short(`${nowMs}|${target}|${rawDiff}`)}`;
  const snapFile = path.join(paths.snapshotsDir, `${proposalId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
  const existed = fs.existsSync(targetAbs), prevContent = existed ? fs.readFileSync(targetAbs, 'utf8') : '';
  writeJsonAtomic(snapFile, { proposalId, target, targetAbs, repoRoot: mainRoot, existed, prevContent, createdAt: nowMs });

  const cleanWhy = sanitizeText(rec?.why || rec?.reason || payload.why || 'user-approved rule', 140).replace(/-->/g, '').replace(/\s+/g, ' ');
  const formatted = formatRuleDiffWithWhyPin(rawDiff, cleanWhy, new Date(nowMs).toISOString().slice(0, 10), cid);
  const nextContent = !existed && target.startsWith('.agents/rules/') && !formatted.startsWith('---\n')
    ? `---\ntrigger: model_decision\ndescription: ${cleanWhy.replace(/"/g, "'")}\n---\n\n${formatted}\n`
    : !existed ? `${formatted}\n` : `${prevContent && !prevContent.endsWith('\n') ? `${prevContent}\n` : prevContent}${formatted}\n`;
  writeAtomicUtf8(targetAbs, nextContent);

  if (matchIdx >= 0) records[matchIdx] = { ...records[matchIdx], id: proposalId, proposalId, status: 'applied', appliedAt: nowMs };
  else records.push({ id: proposalId, proposalId, cid, repoRoot: mainRoot, target, diff: rawDiff, why: cleanWhy, status: 'applied', createdAt: nowMs, appliedAt: nowMs });
  writeJsonl(paths.proposalsFile, records);
  return { ok: true, proposalId, target, targetAbs, repoRoot: mainRoot, status: 'applied' };
}

export function dismissWorkingGuideline(payload = {}, opts = {}) {
  const paths = resolvePaths(opts), nowMs = resolveNow(opts);
  const proposalId = String(payload.proposalId || payload.id || '').trim();
  if (!proposalId) return { ok: false, error: 'missing_proposal_id' };
  const records = readJsonl(paths.proposalsFile);
  let matched = false;
  for (let i = 0; i < records.length; i += 1) {
    if (proposalIdOf(records[i], i) === proposalId) { records[i] = { ...records[i], status: 'dismissed', dismissedAt: nowMs }; matched = true; }
  }
  if (matched) writeJsonl(paths.proposalsFile, records);
  return { ok: true, proposalId, matched, status: 'dismissed' };
}

export function undoWorkingGuideline(payload = {}, opts = {}) {
  const paths = resolvePaths(opts), nowMs = resolveNow(opts);
  const noteId = String(payload.noteId || '').trim();
  if (noteId) {
    const notes = readJsonl(paths.journalFile);
    const idx = notes.findIndex((r, i) => (String(r?.noteId || r?.id || '').trim() || `note-${i}`) === noteId);
    if (idx < 0) return { ok: false, error: 'note_not_found' };
    const rec = notes[idx];
    const repoRoot = resolveMainRepoRoot(rec.repoRoot || rec.mainRoot || rec.cwd || payload.repoRoot, rec.cid, paths.stateDir);
    const topic = String(rec.topic || String(rec.relPath || '').match(/\.agents\/memory\/([A-Za-z0-9._-]+)\.md$/i)?.[1] || '').trim();
    if (repoRoot && TOPIC_SLUG_RE.test(topic) && topic.toLowerCase() !== 'memory') {
      const memDir = path.join(repoRoot, '.agents', 'memory'), topicAbs = path.join(memDir, `${topic}.md`);
      if (fs.existsSync(topicAbs) && !fs.lstatSync(topicAbs, { throwIfNoEntry: false })?.isSymbolicLink()) {
        const lines = fs.readFileSync(topicAbs, 'utf8').split(/\r?\n/);
        const filtered = lines.filter((l) => !l.includes(`note:${noteId}`));
        if (filtered.length === lines.length && rec.text) {
          const hit = filtered.findLastIndex((l) => l.includes(String(rec.text).trim()));
          if (hit >= 0) filtered.splice(hit, 1);
        }
        const hasBody = filtered.some((l) => { const t = l.trim(); return Boolean(t && !t.startsWith('#') && !/^<!--.*-->$/.test(t)); });
        if (!hasBody) {
          fs.rmSync(topicAbs, { force: true });
          const indexAbs = path.join(memDir, 'MEMORY.md');
          if (fs.existsSync(indexAbs)) {
            const name = `${topic.toLowerCase()}.md`;
            const idxLines = fs.readFileSync(indexAbs, 'utf8').split(/\r?\n/).filter(line => {
              const lower = line.toLowerCase();
              return !lower.includes(`](.agents/memory/${name})`) && !lower.includes(`](${name})`) && !line.includes(`note:${noteId}`);
            });
            writeAtomicUtf8(indexAbs, `${idxLines.join('\n').trimEnd()}\n`);
          }
        } else writeAtomicUtf8(topicAbs, `${filtered.join('\n').trimEnd()}\n`);
      }
    }
    notes[idx] = { ...rec, undone: true, undoneAt: nowMs };
    writeJsonl(paths.journalFile, notes);
    return { ok: true, kind: 'memory_note', noteId, undone: true };
  }

  const proposalId = String(payload.proposalId || payload.id || '').trim();
  if (!proposalId) return { ok: false, error: 'missing_undo_id' };
  const snap = readJsonSafe(path.join(paths.snapshotsDir, `${proposalId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`), null);
  if (!snap || !validateRuleTarget(snap.target) || !snap.targetAbs) return { ok: false, error: 'snapshot_not_found' };
  if (fs.lstatSync(snap.targetAbs, { throwIfNoEntry: false })?.isSymbolicLink()) return { ok: false, error: 'symlink_target_forbidden' };
  if (snap.existed) writeAtomicUtf8(snap.targetAbs, String(snap.prevContent ?? ''));
  else fs.rmSync(snap.targetAbs, { force: true });

  const records = readJsonl(paths.proposalsFile);
  let matched = false;
  for (let i = 0; i < records.length; i += 1) {
    if (proposalIdOf(records[i], i) === proposalId) { records[i] = { ...records[i], status: 'undone', undoneAt: nowMs }; matched = true; }
  }
  if (matched) writeJsonl(paths.proposalsFile, records);
  return { ok: true, kind: 'rule_proposal', proposalId, restored: true, status: 'undone' };
}

export async function handleAnchorsRpc(action, payload = {}, opts = {}) {
  if (action === 'anchors.status.get') return getAnchorsStatus(payload, opts);
  if (action === 'anchors.handoff.create') return createMilestoneHandoff(payload, opts);
  if (action === 'anchors.plugin.sync') return syncAnchorsPlugin(payload, opts);
  return { ok: false, error: 'unknown_anchors_action' };
}
export async function handleWorkingGuidelinesRpc(action, payload = {}, opts = {}) {
  if (action === 'studio.guidelines.get') return getWorkingGuidelines(payload, opts);
  if (action === 'studio.guidelines.save') return saveWorkingGuideline(payload, opts);
  if (action === 'studio.guidelines.dismiss') return dismissWorkingGuideline(payload, opts);
  if (action === 'studio.guidelines.undo') return undoWorkingGuideline(payload, opts);
  return { ok: false, error: 'unknown_guidelines_action' };
}
