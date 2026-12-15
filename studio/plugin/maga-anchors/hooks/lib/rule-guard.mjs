import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CASE_INSENSITIVE_FS, findGitRootsNoSpawn, isInsideDirPath, normalizeRelCompare, sha1Short, writeAtomicText } from './anchor-paths.mjs';

export const CANONICAL_FILE_EDIT_TOOLS = new Set([
  'edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content',
]);

export function editTarget(payload) {
  const { name, args = {} } = payload.toolCall || {};
  if (!CANONICAL_FILE_EDIT_TOOLS.has(name)) return null;
  const file = args.Path || args.TargetFile || args.path || args.file_path;
  if (typeof file !== 'string' || !file) return null;
  return path.resolve(args.Cwd || args.cwd || payload.cwd || process.cwd(), file);
}

export function isProtectedRuleDocPath(absPath) {
  const file = path.posix.normalize(absPath.replace(/\\/g, '/'));
  return /(?:^|\/)(?:AGENTS|GEMINI|SKILL)\.md$/i.test(file) || /\/\.agents\/rules\/.+\.md$/i.test(file);
}

export function computePostEditContent(existingText, toolName, args = {}) {
  if (typeof existingText !== 'string' || !CANONICAL_FILE_EDIT_TOOLS.has(toolName)) return null;
  if (toolName === 'write_file' || toolName === 'write_to_file') {
    const content = args.Content ?? args.CodeContent;
    return typeof content === 'string' ? content : null;
  }
  const edits = toolName === 'multi_replace_file_content' ? args.ReplacementChunks : args.Edits ?? [args];
  if (!Array.isArray(edits) || !edits.length) return null;
  let text = existingText;
  for (const edit of edits) {
    const target = edit?.Target ?? edit?.TargetContent;
    const replacement = edit?.Replacement ?? edit?.ReplacementContent;
    if (typeof target !== 'string' || !target || typeof replacement !== 'string' || !text.includes(target)) return null;
    text = edit.AllowMultiple || args.AllowMultiple
      ? text.split(target).join(replacement) : text.replace(target, () => replacement);
  }
  return text;
}

function ruleFiles(root, allowedRoot = root) {
  const dir = path.join(root, '.agents', 'rules');
  if (!isInsideDirPath(dir, root) && !isInsideDirPath(dir, allowedRoot)) return [];
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && /\.md$/i.test(entry.name))
      .map(entry => path.join(dir, entry.name));
  } catch { return []; }
}

function readDoc(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function snapshot(paths, file, text, now) {
  const dir = path.join(paths.stateDir, 'rule-snapshots'), prefix = path.basename(file) + '-';
  writeAtomicText(path.join(dir, prefix + now + '.md'), text, { mode: 0o600 });
  const backups = fs.readdirSync(dir).filter(name =>
    name.startsWith(prefix) && /^\d+\.md$/.test(name.slice(prefix.length))
  ).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  for (const name of backups.slice(10)) fs.unlinkSync(path.join(dir, name));
}

const negative = /\b(?:never|must\s+not|forbidden|strictly\s+free)\b|严禁|禁止|不得|<=\s*\d+/i;
const whyPin = /<!--\s*why:\s*(.+?)\s*-->/i;
const core = text => text.replace(/<!--[\s\S]*?-->/g, '').replace(/^\s*(?:[-+#>]|\d+\.)\s+/gm, '')
  .replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

function missingRule(before, after, root, target, mainRoot = root) {
  const retained = new Set(after.split(/\r?\n/));
  const removed = before.split(/\r?\n/).filter(line => !retained.has(line) && (whyPin.test(line) || negative.test(line)));
  if (!removed.length) return;
  const siblings = [];
  const seen = new Set();
  for (const base of new Set([root, mainRoot])) {
    const docs = [path.join(base, 'AGENTS.md'), path.join(base, 'GEMINI.md'), ...ruleFiles(base, mainRoot)];
    for (const file of docs) {
      const rel = path.relative(base, file);
      if (seen.has(rel) || normalizeRelCompare(path.join(root, rel), target) === '') continue;
      if (!fs.existsSync(file)) continue;
      seen.add(rel);
      if (isInsideDirPath(file, base) || isInsideDirPath(file, mainRoot)) siblings.push(file);
    }
  }
  const tree = [
    after,
    ...siblings.map(readDoc),
  ].join('\n');
  const normalized = core(tree), tags = new Set(tree.replace(/<!--|-->/g, ' ').split(/[\s,]+/));
  for (const line of removed) {
    const why = whyPin.exec(line)?.[1]?.trim(), clause = core(line);
    if (clause && (!why || clause.length >= 24) && normalized.includes(clause)) continue;
    if (why) {
      const tokens = why.split(/[\s,]+/);
      const cid = tokens.find(token => /^cid:\S+$/i.test(token));
      const tag = tokens.at(-1);
      if ((cid && tags.has(cid)) || (!/^\d{4}-\d\d-\d\d$/.test(tag) && tags.has(tag))) continue;
    }
    return (why || line.trim()).slice(0, 200);
  }
}

export function evaluateRuleWhyPinGuard(payload, paths, opts = {}) {
  const allow = { decision: 'allow' }, file = editTarget(payload);
  if (!file || !isProtectedRuleDocPath(file)) return allow;
  const before = readDoc(file);
  if (before === null) return allow;
  const { name, args } = payload.toolCall;
  const after = computePostEditContent(before, name, args);
  const roots = findGitRootsNoSpawn(path.dirname(file));
  const root = roots?.topLevel || roots?.mainRoot || path.dirname(file);
  const mainRoot = roots?.mainRoot || root;
  if (after !== null && !/retire:\s*\S+/i.test(after + '\n' + JSON.stringify(args))) {
    const missing = missingRule(before, after, root, file, mainRoot);
    if (missing) return {
      decision: 'force_ask',
      reason: `[AGY Studio Why-Pin Guard] Deleting load-bearing rule from '${path.basename(file)}' (${missing}). Move it to .agents/rules/*.md, keep the constraint, or add <!-- retire: reason -->.`,
    };
  }
  if (!roots || file === path.join(os.homedir(), '.gemini', 'AGENTS.md')) {
    try { snapshot(paths, file, before, opts.now ?? Date.now()); } catch { /* Best-effort local history. */ }
  }
  return allow;
}

function patterns(text) {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
  if (!header) return [];
  const result = [];
  let inList = false;
  for (const line of header.split(/\r?\n/)) {
    const key = /^(?:globs|paths):\s*(.*)$/.exec(line), item = inList && /^\s*-\s+(.+)$/.exec(line);
    inList = Boolean(key || item);
    if (!inList) continue;
    const value = (key || item)[1].replace(/^\[(.*)\]$/, '$1');
    for (const token of value.match(/"[^"]+"|'[^']+'|(?:\{[^}]+\}|[^,{}])+/g) || []) {
      const glob = token.trim().replace(/^['"]|['"]$/g, '').replace(/^\.?\//, '');
      if (glob) result.push(glob);
    }
  }
  return result;
}

export function pathRuleIdentity(mainRoot, root, file, text) {
  const normMain = path.normalize(mainRoot || root || '').replace(/\\/g, '/');
  const mainKey = CASE_INSENSITIVE_FS ? normMain.toLowerCase() : normMain;
  const rel = path.relative(root, file).replace(/\\/g, '/');
  const relKey = CASE_INSENSITIVE_FS ? rel.toLowerCase() : rel;
  return `${mainKey}::${relKey}::${sha1Short(text, 12)}`;
}

export function collectMatchingPathRuleOnEdit(absTarget, state, paths) {
  const roots = findGitRootsNoSpawn(path.dirname(absTarget)), root = roots?.topLevel;
  const mainRoot = roots?.mainRoot || root;
  if (!root || !isInsideDirPath(absTarget, root)) return false;
  const relative = path.relative(root, absTarget).replace(/\\/g, '/');
  let changed = false;
  for (const file of ruleFiles(root, mainRoot)) {
    const text = readDoc(file);
    if (!text) continue;
    const identity = pathRuleIdentity(mainRoot, root, file, text);
    if (state.attachedPathRules?.includes(identity) || state.attachedPathRules?.includes(file)) continue;
    try {
      if (!patterns(text).some(glob => path.posix.matchesGlob(relative, glob))) continue;
    } catch { continue; }
    (state.attachedPathRules ??= []).push(identity);
    (state.pendingPathRuleInjections ??= []).push(text);
    changed = true;
  }
  return changed;
}
