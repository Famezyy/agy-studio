#!/usr/bin/env node
/**
 * Read-Only Real-Corpus Shadow E2E Verifier (`npm run probe:shadow`).
 * Audits `~/.gemini/antigravity/` (or a hermetic `--empty-corpus` / custom dir)
 * without mutating `stateDir`, `brainDir`, `conversationsDir`, or `plugin_data`:
 *   1. `<stateDir>/rule-proposals.jsonl` JSONL schema & path-traversal sanity
 *   2. `<stateDir>/memory-journal.jsonl` JSONL schema sanity
 *   3. `maga-anchors` `plugin_data/maga-anchors/sessions/*.md` & JSON validity
 *   4. Zero-CoT organic adoption scan across recent transcripts (`parseTranscriptLine`)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getSafeCid } from '../core/shared/cid.mjs';
import { writeJsonAtomic } from '../core/shared/fs-atomic.mjs';
import { parseTranscriptLine, transcriptPaths } from '../core/shared/transcript.mjs';

const __filename = fileURLToPath(import.meta.url);
const realpathNative = fs.realpathSync.native || fs.realpathSync;
const normExecPath = (p) => (process.platform === 'win32' ? String(p || '').toLowerCase() : String(p || ''));

const DEFAULT_SAMPLE_SESSIONS = 30;
const MAX_SAMPLE_SESSIONS = 100;
const MAX_SESSIONS_MD_SAMPLE = 60;
const TRANSCRIPT_TAIL_BYTES = 512 * 1024;
const VALID_RULE_TARGET_RE = /^(?:AGENTS\.md|GEMINI\.md|\.agents\/rules\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.md)$/;
const VALID_PROPOSAL_STATUS = new Set(['pending', 'applied', 'dismissed', 'undone']);

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function clampInt(raw, fallback, min, max) {
  const n = parseInt(String(raw ?? ''), 10);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

function parseJsonObj(raw) {
  let obj = raw;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch { return null; }
  }
  return isPlainObject(obj) ? obj : null;
}

function isAnchorsToolCall(tc) {
  if (!isPlainObject(tc)) return false;
  const name = String(tc.name || '').trim();
  if (!name) return false;
  if (/(?:^|[_:/-])(?:anchor|anchor_record|memory_note|rule_propose)$/i.test(name)) return true;
  if (name === 'call_mcp_tool') {
    const args = parseJsonObj(tc.args ?? tc.arguments);
    const server = String(args?.ServerName || args?.serverName || '').trim();
    const tool = String(args?.ToolName || args?.toolName || '').trim();
    return server === 'maga-anchors' && /^(?:anchor|anchor_record|memory_note|rule_propose)$/.test(tool);
  }
  return false;
}

function readBoundedTailLines(filePath) {
  let fd = null;
  try {
    const st = filePath ? fs.statSync(filePath, { throwIfNoEntry: false }) : null;
    if (!st || !st.isFile() || st.size <= 0) return [];
    fd = fs.openSync(filePath, 'r');
    const start = Math.max(0, st.size - TRANSCRIPT_TAIL_BYTES);
    const len = st.size - start;
    const buf = Buffer.allocUnsafe(len);
    const n = fs.readSync(fd, buf, 0, len, start);
    let text = buf.subarray(0, n).toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    return text.split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch {}
  }
}

function checkRuleProposals(stateDir) {
  const filePath = path.join(stateDir, 'rule-proposals.jsonl');
  const failures = [];
  const warnings = [];
  if (!fs.existsSync(filePath)) {
    return { present: false, ok: true, count: 0, pendingCount: 0, failures, warnings };
  }
  let count = 0;
  let pendingCount = 0;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter((l) => l.trim());
  for (let i = 0; i < lines.length; i += 1) {
    let rec = null;
    try { rec = JSON.parse(lines[i]); } catch { failures.push(`rule_proposals_invalid_json(line:${i + 1})`); continue; }
    if (!isPlainObject(rec)) { failures.push(`rule_proposals_not_object(line:${i + 1})`); continue; }
    count += 1;
    const target = String(rec.target || '').trim().replace(/\\/g, '/');
    const status = String(rec.status || 'pending').trim();
    if (!VALID_RULE_TARGET_RE.test(target) || target.includes('..')) {
      failures.push(`rule_proposals_invalid_target(line:${i + 1})`);
    }
    if (!VALID_PROPOSAL_STATUS.has(status)) {
      failures.push(`rule_proposals_invalid_status(line:${i + 1}:${status.slice(0, 24)})`);
    }
    if (typeof rec.diff !== 'string' || !rec.diff.trim()) {
      failures.push(`rule_proposals_empty_diff(line:${i + 1})`);
    }
    if (status === 'pending') pendingCount += 1;
  }
  return { present: true, ok: failures.length === 0, count, pendingCount, failures, warnings };
}

function checkMemoryJournal(stateDir) {
  const filePath = path.join(stateDir, 'memory-journal.jsonl');
  const failures = [];
  const warnings = [];
  if (!fs.existsSync(filePath)) {
    return { present: false, ok: true, count: 0, activeCount: 0, failures, warnings };
  }
  let count = 0;
  let activeCount = 0;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter((l) => l.trim());
  for (let i = 0; i < lines.length; i += 1) {
    let rec = null;
    try { rec = JSON.parse(lines[i]); } catch { failures.push(`memory_journal_invalid_json(line:${i + 1})`); continue; }
    if (!isPlainObject(rec)) { failures.push(`memory_journal_not_object(line:${i + 1})`); continue; }
    count += 1;
    const topic = String(rec.topic || rec.relPath || '').trim();
    const text = String(rec.text || '').trim();
    if (!topic || topic.includes('..') || !text) {
      failures.push(`memory_journal_malformed_entry(line:${i + 1})`);
    }
    if (rec.undone !== true && rec.status !== 'undone') activeCount += 1;
  }
  return { present: true, ok: failures.length === 0, count, activeCount, failures, warnings };
}

function checkSessionAnchorsMarkdown(pluginDataDir) {
  const sessionsDir = path.join(pluginDataDir, 'maga-anchors', 'sessions');
  const failures = [];
  const warnings = [];
  if (!fs.existsSync(sessionsDir)) {
    return { present: false, ok: true, scannedCount: 0, anchorCount: 0, failures, warnings };
  }
  let entries = [];
  try {
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.md'));
  } catch {
    return { present: true, ok: true, scannedCount: 0, anchorCount: 0, failures, warnings };
  }
  const sampled = entries.slice(0, MAX_SESSIONS_MD_SAMPLE);
  let anchorCount = 0;
  for (const ent of sampled) {
    const stem = path.basename(ent.name, '.md');
    if (!getSafeCid(stem)) {
      failures.push(`session_anchors_invalid_cid(${ent.name})`);
      continue;
    }
    const raw = fs.readFileSync(path.join(sessionsDir, ent.name), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#') || t.startsWith('<!--')) continue;
      if (/^[-*]\s*\*{0,2}\[(?:veto|user_veto|dead_end|verified_dead_end|quant|quant_anchor)\]\*{0,2}\s*:?\s*\S/i.test(t)) {
        anchorCount += 1;
      } else {
        failures.push(`session_anchors_malformed_line(${ent.name})`);
        break;
      }
    }
  }
  return { present: true, ok: failures.length === 0, scannedCount: sampled.length, anchorCount, failures, warnings };
}

function checkAnchorsAdoption({ brainDir, sampleSessions = DEFAULT_SAMPLE_SESSIONS }) {
  const failures = [];
  const warnings = [];
  const candidates = [];
  try {
    for (const ent of fs.readdirSync(brainDir, { withFileTypes: true })) {
      if (!ent?.isDirectory()) continue;
      const cid = getSafeCid(ent.name);
      if (!cid) continue;
      const tfPath = transcriptPaths(cid, { brainDir })?.full || '';
      const st = tfPath ? fs.statSync(tfPath, { throwIfNoEntry: false }) : null;
      if (st?.isFile() && st.size > 0) candidates.push({ cid, tfPath, mtimeMs: Number(st.mtimeMs || 0) });
    }
  } catch {}
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.cid.localeCompare(b.cid));

  let sampledSessions = 0;
  let sessionsWithCalls = 0;
  let totalToolCalls = 0;
  for (const cand of candidates) {
    if (sampledSessions >= sampleSessions) break;
    const lines = readBoundedTailLines(cand.tfPath);
    let sessionCalls = 0;
    let isChild = false;
    for (const line of lines) {
      const step = parseTranscriptLine(line);
      if (!step) continue;
      if (step.type === 'USER_INPUT' && /^\[Message\]\s*timestamp=/i.test(String(step.content || '').trim())) {
        isChild = true;
        break;
      }
      if (step.type === 'PLANNER_RESPONSE' && Array.isArray(step.tool_calls)) {
        for (const tc of step.tool_calls) if (isAnchorsToolCall(tc)) sessionCalls += 1;
      }
    }
    if (isChild) continue;
    sampledSessions += 1;
    if (sessionCalls > 0) {
      sessionsWithCalls += 1;
      totalToolCalls += sessionCalls;
    }
  }
  if (sampledSessions > 0 && totalToolCalls === 0) {
    warnings.push(`anchors_zero_organic_adoption_in_sample(0/${sampledSessions})`);
  }
  return {
    ok: true,
    sampledSessions,
    sessionsWithCalls,
    totalToolCalls,
    adoptionRate: sampledSessions > 0 ? Number((sessionsWithCalls / sampledSessions).toFixed(4)) : 0,
    failures,
    warnings,
  };
}

export function parseShadowArgs(argv = []) {
  let antigravityDir = '';
  let stateDir = '';
  let brainDir = '';
  let pluginDataDir = '';
  let conversationsDir = '';
  let sampleSessions = DEFAULT_SAMPLE_SESSIONS;
  let emptyCorpus = false;
  let outPath = '';

  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i += 1) {
    const raw = String(args[i] ?? '');
    const eqIdx = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const takeValue = () => (eqIdx > 0 ? raw.slice(eqIdx + 1) : i + 1 < args.length ? String(args[++i] ?? '') : '');
    if (flag === '--antigravity-dir') antigravityDir = takeValue().trim();
    else if (flag === '--state-dir') stateDir = takeValue().trim();
    else if (flag === '--brain-dir') brainDir = takeValue().trim();
    else if (flag === '--plugin-data-dir') pluginDataDir = takeValue().trim();
    else if (flag === '--conversations-dir') conversationsDir = takeValue().trim();
    else if (flag === '--sample-sessions') sampleSessions = clampInt(takeValue(), DEFAULT_SAMPLE_SESSIONS, 1, MAX_SAMPLE_SESSIONS);
    else if (flag === '--empty-corpus') emptyCorpus = true;
    else if (flag === '--out') outPath = takeValue().trim();
  }
  return { antigravityDir, stateDir, brainDir, pluginDataDir, conversationsDir, sampleSessions, emptyCorpus, outPath };
}

export function runShadowCorpusE2E(opts = {}) {
  const emptyCorpus = Boolean(opts.emptyCorpus);
  const sampleSessions = clampInt(opts.sampleSessions, DEFAULT_SAMPLE_SESSIONS, 1, MAX_SAMPLE_SESSIONS);
  const outPath = String(opts.outPath || opts.out || '').trim();
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();

  let tempEmptyRoot = '';
  try {
    let antigravityDir;
    let stateDir;
    let brainDir;
    let pluginDataDir;
    if (emptyCorpus) {
      tempEmptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shadow-empty-'));
      antigravityDir = tempEmptyRoot;
      stateDir = path.join(tempEmptyRoot, 'anti-claude');
      brainDir = path.join(tempEmptyRoot, 'brain');
      pluginDataDir = path.join(tempEmptyRoot, 'plugin_data');
    } else {
      antigravityDir = path.resolve(opts.antigravityDir || process.env.ANTI_CLAUDE_ANTIGRAVITY_DIR || path.join(os.homedir(), '.gemini', 'antigravity'));
      stateDir = path.resolve(opts.stateDir || path.join(antigravityDir, 'anti-claude'));
      brainDir = path.resolve(opts.brainDir || path.join(antigravityDir, 'brain'));
      pluginDataDir = path.resolve(opts.pluginDataDir || path.join(antigravityDir, 'plugin_data'));
    }

    const ruleProposals = checkRuleProposals(stateDir);
    const memoryJournal = checkMemoryJournal(stateDir);
    const sessions = checkSessionAnchorsMarkdown(pluginDataDir);
    const anchorsAdoption = checkAnchorsAdoption({ brainDir, sampleSessions });
    const failures = [...ruleProposals.failures, ...memoryJournal.failures, ...sessions.failures, ...anchorsAdoption.failures];
    const warnings = [...ruleProposals.warnings, ...memoryJournal.warnings, ...sessions.warnings, ...anchorsAdoption.warnings];

    const report = {
      ok: failures.length === 0,
      mode: emptyCorpus ? 'empty_corpus' : 'real_corpus',
      checkedAt: new Date(now).toISOString(),
      checks: { ruleProposals, memoryJournal, sessions, anchorsAdoption },
      failures,
      warnings,
    };
    if (outPath) {
      const absOut = path.resolve(outPath);
      writeJsonAtomic(absOut, report);
      report.outputPath = absOut;
    }
    return report;
  } finally {
    if (tempEmptyRoot) try { fs.rmSync(tempEmptyRoot, { recursive: true, force: true }); } catch {}
  }
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    if (import.meta.url === pathToFileURL(process.argv[1]).href) return true;
    return normExecPath(realpathNative(path.resolve(process.argv[1]))) === normExecPath(realpathNative(__filename));
  } catch { return false; }
})();

if (isMain) {
  try {
    const report = runShadowCorpusE2E(parseShadowArgs(process.argv.slice(2)));
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
  } catch (err) {
    console.error('[AGY Studio probe:shadow]', err?.message || err);
    process.exit(1);
  }
}
