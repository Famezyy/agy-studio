/**
 * Single-owner T0 Guard Consent State Machine & Executable Substitution Scanner
 * for AGY Studio (`maga-git-workflow`).
 *
 * Security invariants:
 *   1. Consent is ONLY granted after a fresh `PreToolUse` `force_ask` recorded a matching
 *      unexpired `pending` entry for the exact `(cwd, commandLine)` hash AND `PostToolUse`
 *      reports a definitively successful execution (`isSuccessfulToolResult`).
 *   2. Cached `PreToolUse` repeats NEVER create `pending` entries and NEVER extend an
 *      existing approval's `approvedAt` timestamp (hard 10-minute TTL from original approval).
 *   3. Commands containing executable substitutions (`$(...)`, backticks, `<(...)`, `>(...)`)
 *      or unbalanced/incomplete shell syntax are recursively scanned AND never eligible for
 *      reusable consent caching.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SAFE_CID_RE, writeAtomicUtf8 } from './worktree-core.mjs';

const FATIGUE_EVENTS_MAX = 200;
const FATIGUE_WINDOW_MS = 60 * 60 * 1000;
export const T0_CONSENT_TTL_MS = 10 * 60 * 1000;
export const T0_PENDING_TTL_MS = 5 * 60 * 1000;
const T0_CONSENT_MAX_ENTRIES = 32;
const T0_PENDING_MAX_ENTRIES = 8;
const T0_CONSENT_SKEW_MS = 60 * 1000;
const MAX_SUB_EXTRACT = 24;

const STANDALONE_REDIR_OP_RE = /^(?:\d*(?:>>?|<<?|<>)|&>>?)$/;
const INLINE_REDIR_TOKEN_RE = /^(?:\d*(?:>>?|<<?|<>)|&>>?)(?:&\d+|\S+)$/;
const CONCRETE_K8S_NAME_RE = /^[a-z0-9](?:[a-z0-9._-]{0,251}[a-z0-9])?$/i;
const KUBECTL_KIND_CANON = {
  all: 'all',
  pod: 'pod', pods: 'pod', po: 'pod',
  job: 'job', jobs: 'job',
  pytorchjob: 'pytorchjob', pytorchjobs: 'pytorchjob',
  vcjob: 'vcjob', vcjobs: 'vcjob',
  deployment: 'deployment', deployments: 'deployment', deploy: 'deployment',
  statefulset: 'statefulset', statefulsets: 'statefulset', sts: 'statefulset',
  namespace: 'namespace', namespaces: 'namespace', ns: 'namespace',
  pvc: 'pvc', pvcs: 'pvc', persistentvolumeclaim: 'pvc', persistentvolumeclaims: 'pvc',
};
const KUBECTL_IDENTITY_VALUE_FLAGS = new Set([
  '--as', '--as-group', '--as-uid', '--token', '--username', '--password',
  '--client-certificate', '--client-key', '--certificate-authority', '--tls-server-name',
]);

function hasDynamicShellToken(val) {
  const s = String(val || '');
  return s.includes('$') || s.includes('`');
}

const EXIT_CODE_RE = /(?:Command\s+exited\s+with\s+code|Exit\s+code:)\s*(-?\d+)/gi;
const SUCCESS_STATUS_RE = /^(?:ok|success|succeeded|completed|done)$/i;
const FAILURE_OUTPUT_RE =
  /(?:^|\n)\s*(?:Command\s+(?:denied|rejected|aborted|cancelled|failed)|Permission\s+denied\s+by\s+user|User\s+denied|Hook\s+denied|Timed?\s+out)\b/i;
const BACKGROUND_TASK_RE = /\bTool is running as a background task\b/i;

export function computeT0CommandHash(commandLine, cwd = '') {
  return crypto
    .createHash('sha256')
    .update(`${String(cwd || '').trim()}\0${String(commandLine || '')}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
}

/**
 * Strictly verifies that a `PostToolUse` payload represents a completed, successful
 * command execution. Fails closed on errors, denials, background/pending tasks, or
 * missing/ambiguous `toolResult` objects.
 */
export function isSuccessfulToolResult(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (
    payload.denied === true ||
    payload.rejected === true ||
    payload.aborted === true ||
    payload.cancelled === true ||
    payload.isError === true
  ) {
    return false;
  }
  const tr = payload.toolResult;
  if (!tr || typeof tr !== 'object' || Array.isArray(tr)) return false;
  if (
    tr.isError === true ||
    tr.error === true ||
    Boolean(tr.error) ||
    tr.denied === true ||
    tr.rejected === true ||
    tr.aborted === true ||
    tr.cancelled === true ||
    tr.ok === false ||
    tr.success === false
  ) {
    return false;
  }
  if (tr.taskId || tr.TaskId || tr.task_id) return false;

  for (const codeVal of [tr.exitCode, tr.exit_code, tr.code]) {
    if (typeof codeVal === 'number' && codeVal !== 0) return false;
  }
  if (typeof tr.status === 'string' && !SUCCESS_STATUS_RE.test(tr.status.trim())) {
    return false;
  }

  const outText =
    typeof tr.output === 'string'
      ? tr.output
      : typeof tr.stdout === 'string'
        ? tr.stdout
        : typeof payload.output === 'string'
          ? payload.output
          : '';
  if (BACKGROUND_TASK_RE.test(outText) || FAILURE_OUTPUT_RE.test(outText)) return false;

  let sawExitCode = false;
  let allZeroExit = true;
  EXIT_CODE_RE.lastIndex = 0;
  let m;
  while ((m = EXIT_CODE_RE.exec(outText)) !== null) {
    sawExitCode = true;
    if (parseInt(m[1], 10) !== 0) {
      allZeroExit = false;
      break;
    }
  }
  if (sawExitCode && !allZeroExit) return false;

  const hasExplicitSuccess =
    tr.exitCode === 0 ||
    tr.exit_code === 0 ||
    tr.code === 0 ||
    tr.ok === true ||
    tr.success === true ||
    (typeof tr.status === 'string' && SUCCESS_STATUS_RE.test(tr.status.trim())) ||
    (sawExitCode && allZeroExit);

  return hasExplicitSuccess;
}

function resolveT0ConsentFile(stateDir, cid) {
  const safeCid = String(cid || '').trim();
  if (!SAFE_CID_RE.test(safeCid)) return '';
  const dir = path.resolve(
    stateDir || process.env.ANTI_CLAUDE_STATE_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'anti-claude')
  );
  return path.join(dir, 't0-guard-consent', `${safeCid}.json`);
}

function readConsentDoc(file, tsNow) {
  const entries = {};
  const pending = [];
  try {
    if (!file || !fs.existsSync(file)) return { entries, pending };
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed?.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)) {
      for (const [k, rawTs] of Object.entries(parsed.entries)) {
        if (!k) continue;
        const ts = Number(rawTs);
        const age = tsNow - ts;
        if (ts > 0 && age >= -T0_CONSENT_SKEW_MS && age <= T0_CONSENT_TTL_MS) {
          entries[k] = ts;
        }
      }
    }
    if (Array.isArray(parsed?.pending)) {
      for (const item of parsed.pending) {
        if (!item || typeof item !== 'object') continue;
        const cmdHash = String(item.cmdHash || '').trim();
        const requestedAt = Number(item.requestedAt);
        const scopes = Array.isArray(item.scopes)
          ? item.scopes.map((s) => String(s || '').trim().slice(0, 256)).filter(Boolean)
          : [];
        const age = tsNow - requestedAt;
        if (cmdHash && scopes.length > 0 && requestedAt > 0 && age >= -T0_CONSENT_SKEW_MS && age <= T0_PENDING_TTL_MS) {
          pending.push({ cmdHash, scopes, requestedAt });
        }
      }
    }
  } catch {}
  return { entries, pending };
}

function writeConsentDoc(file, cid, tsNow, entriesMap, pendingList) {
  const sortedEntries = Object.entries(entriesMap)
    .sort((a, b) => b[1] - a[1])
    .slice(0, T0_CONSENT_MAX_ENTRIES);
  const boundedEntries = {};
  for (const [k, ts] of sortedEntries) boundedEntries[k] = ts;

  const boundedPending = pendingList
    .sort((a, b) => b.requestedAt - a.requestedAt)
    .slice(0, T0_PENDING_MAX_ENTRIES);

  writeAtomicUtf8(
    file,
    `${JSON.stringify({ schema: 2, cid: String(cid).trim(), updatedAt: tsNow, entries: boundedEntries, pending: boundedPending }, null, 2)}\n`
  );
  return { entries: boundedEntries, pending: boundedPending };
}

export function hasValidT0Consent(stateDir, cid, consentScope, now = Date.now()) {
  try {
    const scope = String(consentScope || '').trim();
    if (!scope) return false;
    const file = resolveT0ConsentFile(stateDir, cid);
    if (!file || !fs.existsSync(file)) return false;
    const tsNow = Number(now) > 0 ? Number(now) : Date.now();
    const { entries } = readConsentDoc(file, tsNow);
    return Object.prototype.hasOwnProperty.call(entries, scope);
  } catch {
    return false;
  }
}

export function hasAllValidT0Consents(stateDir, cid, scopes, now = Date.now()) {
  try {
    if (!Array.isArray(scopes) || scopes.length === 0) return false;
    const file = resolveT0ConsentFile(stateDir, cid);
    if (!file || !fs.existsSync(file)) return false;
    const tsNow = Number(now) > 0 ? Number(now) : Date.now();
    const { entries } = readConsentDoc(file, tsNow);
    return scopes.every((raw) => {
      const s = String(raw || '').trim();
      return Boolean(s) && Object.prototype.hasOwnProperty.call(entries, s);
    });
  } catch {
    return false;
  }
}

export function recordPendingT0Consent(stateDir, cid, cmdHash, scopes, now = Date.now()) {
  try {
    const hash = String(cmdHash || '').trim();
    const cleanScopes = Array.isArray(scopes)
      ? [...new Set(scopes.map((s) => String(s || '').trim().slice(0, 256)).filter(Boolean))]
      : [];
    if (!hash || cleanScopes.length === 0) return { ok: false, reason: 'empty_pending' };
    const file = resolveT0ConsentFile(stateDir, cid);
    if (!file) return { ok: false, reason: 'invalid_cid' };
    const tsNow = Number(now) > 0 ? Number(now) : Date.now();
    const { entries, pending } = readConsentDoc(file, tsNow);
    const filtered = pending.filter((p) => p.cmdHash !== hash);
    filtered.push({ cmdHash: hash, scopes: cleanScopes, requestedAt: tsNow });
    writeConsentDoc(file, cid, tsNow, entries, filtered);
    return { ok: true, cmdHash: hash, scopes: cleanScopes };
  } catch {
    return { ok: false };
  }
}

export function commitPendingT0Consent(stateDir, cid, cmdHash, expectedScopes, now = Date.now()) {
  try {
    const hash = String(cmdHash || '').trim();
    const expectedSet = new Set(
      (Array.isArray(expectedScopes) ? expectedScopes : [])
        .map((s) => String(s || '').trim().slice(0, 256))
        .filter(Boolean)
    );
    if (!hash || expectedSet.size === 0) return { ok: false, reason: 'empty_scope' };
    const file = resolveT0ConsentFile(stateDir, cid);
    if (!file || !fs.existsSync(file)) return { ok: false, reason: 'no_pending_confirmation' };
    const tsNow = Number(now) > 0 ? Number(now) : Date.now();
    const { entries, pending } = readConsentDoc(file, tsNow);
    const idx = pending.findIndex((p) => p.cmdHash === hash);
    if (idx < 0) return { ok: false, reason: 'no_pending_confirmation' };

    const matched = pending[idx];
    const remainingPending = pending.filter((_, i) => i !== idx);
    const committed = [];
    for (const s of matched.scopes) {
      if (!expectedSet.has(s)) continue;
      // Preserve original approvedAt timestamp if an unexpired entry already exists
      if (!Object.prototype.hasOwnProperty.call(entries, s)) {
        entries[s] = tsNow;
      }
      committed.push(s);
    }
    writeConsentDoc(file, cid, tsNow, entries, remainingPending);
    return { ok: committed.length > 0, committed, approvedAt: tsNow };
  } catch {
    return { ok: false };
  }
}

export function recordT0Consent(stateDir, cid, consentScope, now = Date.now()) {
  try {
    const scope = String(consentScope || '').trim().slice(0, 256);
    if (!scope) return { ok: false, reason: 'empty_scope' };
    const file = resolveT0ConsentFile(stateDir, cid);
    if (!file) return { ok: false, reason: 'invalid_cid' };
    const tsNow = Number(now) > 0 ? Number(now) : Date.now();
    const { entries, pending } = readConsentDoc(file, tsNow);
    if (!Object.prototype.hasOwnProperty.call(entries, scope)) {
      entries[scope] = tsNow;
    }
    const written = writeConsentDoc(file, cid, tsNow, entries, pending);
    return {
      ok: true,
      file,
      scope,
      approvedAt: written.entries[scope],
      count: Object.keys(written.entries).length,
    };
  } catch {
    return { ok: false };
  }
}

/**
 * Extracts executable shell substitutions (`$(...)`, backticks `` `...` ``, and unquoted
 * `<(...)` / `>(...)` process substitutions) from ordinary shell command text while
 * respecting single quotes (inert), double quotes (substitutions still execute), and
 * backslash escapes. Sets `incomplete: true` on unbalanced quotes/delimiters or truncation.
 */
export function extractExecutableSubstitutions(commandLine, platform = process.platform) {
  const substitutions = [];
  let hasSubstitution = false;
  let incomplete = false;
  if (!commandLine || typeof commandLine !== 'string') {
    return { substitutions, hasSubstitution, incomplete };
  }
  const isWin = platform === 'win32';
  let inSingle = false;
  let inDouble = false;

  const pushSub = (raw) => {
    hasSubstitution = true;
    const trimmed = String(raw || '').trim();
    if (!trimmed) return;
    if (substitutions.length < MAX_SUB_EXTRACT) {
      substitutions.push(trimmed);
    } else {
      incomplete = true;
    }
  };

  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (!isWin && ch === '\\') {
      if (i + 1 >= commandLine.length) {
        incomplete = true;
        break;
      }
      i += 1;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = !inDouble;
      continue;
    }

    const isDollarParen = ch === '$' && commandLine[i + 1] === '(';
    const isProcSub = !inDouble && (ch === '<' || ch === '>') && commandLine[i + 1] === '(';
    if (isDollarParen || isProcSub) {
      hasSubstitution = true;
      const isArith = isDollarParen && commandLine[i + 2] === '(';
      let depth = 1;
      let j = i + 2;
      let sInS = false;
      let sInD = false;
      let sEsc = false;
      while (j < commandLine.length && depth > 0) {
        const c = commandLine[j];
        if (sEsc) {
          sEsc = false;
          j += 1;
          continue;
        }
        if (sInS) {
          if (c === "'") sInS = false;
          j += 1;
          continue;
        }
        if (sInD) {
          if (!isWin && c === '\\') sEsc = true;
          else if (c === '"') sInD = false;
          j += 1;
          continue;
        }
        if (!isWin && c === '\\') {
          sEsc = true;
          j += 1;
          continue;
        }
        if (c === "'") sInS = true;
        else if (c === '"') sInD = true;
        else if (c === '(') depth += 1;
        else if (c === ')') depth -= 1;
        j += 1;
      }
      if (depth !== 0 || sInS || sInD || sEsc) {
        incomplete = true;
        pushSub(commandLine.slice(i + 2));
        break;
      }
      const inner = commandLine.slice(i + 2, j - 1);
      if (isArith) {
        // Arithmetic expansion `$(( ... ))` can still embed executable `$(...)` or backticks
        if (inner.includes('$(') || inner.includes('`')) {
          const nested = extractExecutableSubstitutions(inner, platform);
          if (nested.incomplete) incomplete = true;
          for (const ns of nested.substitutions) pushSub(ns);
        }
      } else {
        pushSub(inner);
      }
      i = j - 1;
      continue;
    }

    if (ch === '`') {
      hasSubstitution = true;
      let j = i + 1;
      let inner = '';
      let closed = false;
      while (j < commandLine.length) {
        const c = commandLine[j];
        if (!isWin && c === '\\') {
          const next = commandLine[j + 1];
          if (next === '`' || next === '$' || next === '\\' || (inDouble && next === '"')) {
            inner += next;
            j += 2;
            continue;
          }
        }
        if (c === '`') {
          closed = true;
          break;
        }
        inner += c;
        j += 1;
      }
      if (!closed) {
        incomplete = true;
        pushSub(inner);
        break;
      }
      pushSub(inner);
      i = j;
    }
  }

  if (inSingle || inDouble) incomplete = true;
  return { substitutions, hasSubstitution, incomplete };
}

export function evaluateKubectlKill(cmdTokens, scopeHost) {
  const passthroughValueFlags = new Set(['--user', '-o', '--output', '--grace-period', '--timeout', '--cascade', '--wait']);
  const positional = [];
  let namespace = '';
  let nsCount = 0;
  let allNamespaces = false;
  let hasBulkOrSelector = false;
  let ambiguous = false;
  let contextName = '';
  let clusterName = '';
  let kubeconfig = '';
  let serverUrl = '';
  let afterDD = false;
  for (let i = 1; i < cmdTokens.length; i += 1) {
    const tok = String(cmdTokens[i] || '');
    if (!tok) continue;
    if (STANDALONE_REDIR_OP_RE.test(tok)) { i += 1; continue; }
    if (INLINE_REDIR_TOKEN_RE.test(tok)) continue;
    if (!afterDD) {
      if (tok === '--') { afterDD = true; continue; }
      if (tok === '-A' || tok === '--all-namespaces' || /^--all-namespaces=(?:true|1)$/i.test(tok)) {
        allNamespaces = true;
        continue;
      }
      if (tok === '--all' || /^--all=(?:true|1)$/i.test(tok)) {
        hasBulkOrSelector = true;
        continue;
      }
      if (tok === '--dry-run' || tok.startsWith('--dry-run=')) {
        ambiguous = true;
        if (tok === '--dry-run' && i + 1 < cmdTokens.length && !String(cmdTokens[i + 1] || '').startsWith('-')) i += 1;
        continue;
      }
      if (KUBECTL_IDENTITY_VALUE_FLAGS.has(tok)) {
        ambiguous = true;
        if (i + 1 < cmdTokens.length) i += 1;
        continue;
      }
      if ([...KUBECTL_IDENTITY_VALUE_FLAGS].some((f) => tok.startsWith(`${f}=`))) {
        ambiguous = true;
        continue;
      }
      if (tok === '-l' || tok === '--selector' || tok === '--field-selector' || tok === '-f' || tok === '--filename' || tok === '-k' || tok === '--kustomize') {
        hasBulkOrSelector = true;
        if (i + 1 < cmdTokens.length) i += 1;
        continue;
      }
      if (
        tok.startsWith('--selector=') ||
        tok.startsWith('--field-selector=') ||
        tok.startsWith('--filename=') ||
        tok.startsWith('--kustomize=') ||
        (tok.startsWith('-l') && tok.length > 2) ||
        (tok.startsWith('-f') && tok.length > 2) ||
        (tok.startsWith('-k') && tok.length > 2)
      ) {
        hasBulkOrSelector = true;
        continue;
      }
      if (tok === '-n' || tok === '--namespace') {
        nsCount += 1;
        if (i + 1 >= cmdTokens.length) { ambiguous = true; continue; }
        namespace = String(cmdTokens[++i] || '').trim();
        if (!namespace) ambiguous = true;
        continue;
      }
      if (tok.startsWith('--namespace=')) {
        nsCount += 1;
        namespace = tok.slice('--namespace='.length).trim();
        if (!namespace) ambiguous = true;
        continue;
      }
      if (tok.startsWith('-n') && tok.length > 2) {
        nsCount += 1;
        namespace = tok.slice(2).replace(/^=/, '').trim();
        if (!namespace) ambiguous = true;
        continue;
      }
      if (tok === '--context') { if (i + 1 >= cmdTokens.length) { ambiguous = true; continue; } contextName = String(cmdTokens[++i] || '').trim(); continue; }
      if (tok.startsWith('--context=')) { contextName = tok.slice('--context='.length).trim(); continue; }
      if (tok === '--cluster') { if (i + 1 >= cmdTokens.length) { ambiguous = true; continue; } clusterName = String(cmdTokens[++i] || '').trim(); continue; }
      if (tok.startsWith('--cluster=')) { clusterName = tok.slice('--cluster='.length).trim(); continue; }
      if (tok === '--kubeconfig') { if (i + 1 >= cmdTokens.length) { ambiguous = true; continue; } kubeconfig = String(cmdTokens[++i] || '').trim(); continue; }
      if (tok.startsWith('--kubeconfig=')) { kubeconfig = tok.slice('--kubeconfig='.length).trim(); continue; }
      if (tok === '--server' || tok === '-s') { if (i + 1 >= cmdTokens.length) { ambiguous = true; continue; } serverUrl = String(cmdTokens[++i] || '').trim(); continue; }
      if (tok.startsWith('--server=')) { serverUrl = tok.slice('--server='.length).trim(); continue; }
      if (tok.startsWith('-s') && tok.length > 2) { serverUrl = tok.slice(2).replace(/^=/, '').trim(); continue; }
      if (passthroughValueFlags.has(tok)) { i += 1; continue; }
      if (tok.startsWith('-')) {
        if (!tok.startsWith('--') && tok.includes('A')) allNamespaces = true;
        continue;
      }
    }
    positional.push(tok.toLowerCase());
  }
  const sub = positional[0] || '';
  if (sub !== 'delete') return null;

  const targetSpec = positional[1] || '';
  const slashIdx = targetSpec.indexOf('/');
  const rawKindSpec = slashIdx >= 0 ? targetSpec.slice(0, slashIdx) : targetSpec;
  const kindParts = rawKindSpec.split(',').map((k) => k.trim()).filter(Boolean);
  const canonKinds = kindParts.map((k) => KUBECTL_KIND_CANON[k] || '').filter(Boolean);
  const isMultiKind = kindParts.length > 1;
  const canonKind = canonKinds[0] || '';
  const hitByFileOrBulk = !canonKind && (hasBulkOrSelector || allNamespaces) && targetSpec === '';
  if (!canonKind && !hitByFileOrBulk) return null;

  let concreteTargets = [];
  let hasConcreteTargets = false;
  if (!isMultiKind && canonKind && canonKind !== 'all' && canonKind !== 'namespace') {
    if (slashIdx >= 0) {
      const firstName = targetSpec.slice(slashIdx + 1);
      const restOk = positional.slice(2).every((p) => {
        const sIdx = p.indexOf('/');
        if (sIdx >= 0) {
          const k = KUBECTL_KIND_CANON[p.slice(0, sIdx)] || '';
          const n = p.slice(sIdx + 1);
          return k === canonKind && CONCRETE_K8S_NAME_RE.test(n);
        }
        return CONCRETE_K8S_NAME_RE.test(p);
      });
      if (CONCRETE_K8S_NAME_RE.test(firstName) && restOk) {
        concreteTargets = [firstName, ...positional.slice(2)];
        hasConcreteTargets = true;
      }
    } else if (positional.length >= 3) {
      const names = positional.slice(2);
      if (names.every((n) => !n.includes('/') && CONCRETE_K8S_NAME_RE.test(n))) {
        concreteTargets = names;
        hasConcreteTargets = true;
      }
    }
  }

  const effectiveNs = namespace || 'default';
  const extraTarget = [contextName, clusterName, kubeconfig, serverUrl].filter(Boolean).join('|');
  const dynamicMeta =
    hasDynamicShellToken(effectiveNs) ||
    hasDynamicShellToken(extraTarget) ||
    concreteTargets.some((t) => hasDynamicShellToken(t));
  const hostKey = scopeHost ? (extraTarget ? `${scopeHost}@${extraTarget.toLowerCase()}` : scopeHost) : '';
  const safeNs = effectiveNs.toLowerCase();
  const consentEligible =
    !allNamespaces &&
    !hasBulkOrSelector &&
    !ambiguous &&
    nsCount <= 1 &&
    !isMultiKind &&
    Boolean(canonKind) &&
    canonKind !== 'all' &&
    canonKind !== 'namespace' &&
    hasConcreteTargets &&
    !dynamicMeta &&
    Boolean(hostKey);
  const consentScope = consentEligible ? `kubectl:delete:${hostKey}:${safeNs}:${canonKind}:named` : undefined;
  return {
    ruleId: 't0_cluster_kill',
    decision: 'force_ask',
    reason: `[AGY Studio T0 Safety Guard] \`kubectl delete ${rawKindSpec || 'resources'}\` will terminate live cluster resources. Confirm target before approving.`,
    ...(consentScope ? { consentScope } : {}),
  };
}

/**
 * Lightweight ring-buffer telemetry tracking `force_ask` events per conversation per hour
 * so popup fatigue (> 1/hr in research flow) is measurable instead of invisible.
 */
export function recordForceAskTelemetry(event = {}, { stateDir = '' } = {}) {
  try {
    const dir = path.resolve(
      stateDir || process.env.ANTI_CLAUDE_STATE_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'anti-claude')
    );
    const file = path.join(dir, 'guard-fatigue-events.json');
    let events = [];
    try {
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (Array.isArray(parsed?.events)) events = parsed.events;
      }
    } catch {}
    const now = Number(event.ts) > 0 ? Number(event.ts) : Date.now();
    const cid = String(event.cid || '').slice(0, 64);
    const entry = {
      ts: now,
      cid,
      ruleId: String(event.ruleId || 'force_ask').slice(0, 64),
      tool: String(event.tool || '').slice(0, 32),
      repo: String(event.repo || '').slice(0, 120),
    };
    const next = [...events, entry].slice(-FATIGUE_EVENTS_MAX);
    writeAtomicUtf8(file, `${JSON.stringify({ schema: 1, updatedAt: now, events: next }, null, 2)}\n`);
    const cutoff = now - FATIGUE_WINDOW_MS;
    const count1h = cid ? next.filter((e) => e.cid === cid && Number(e.ts || 0) >= cutoff).length : 0;
    return { ok: true, count1h, fatigueAlert: count1h > 1 };
  } catch {
    return { ok: false, count1h: 0, fatigueAlert: false };
  }
}
