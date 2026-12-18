import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as pause } from 'node:timers/promises';
import { summarizeUsage } from '../../../vendor/agy-capsule/usage_history.mjs';
import { findGitRootsNoSpawn } from '../../shared/git-paths.mjs';
import { normalizeGitRemoteUrl } from '../projects.mjs';

function defaultDirectories() {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  return [path.join(home, 'sessions'), path.join(home, 'archived_sessions')];
}

const text = value => typeof value === 'string' ? value.trim() : '';
const capitalize = word => word.charAt(0).toUpperCase() + word.slice(1);

function displayModel(model, effort) {
  const family = (text(model) || 'Codex').split('-')
    .map(part => /^gpt$/i.test(part) ? 'GPT' : capitalize(part)).join('-');
  const tier = text(effort).toLowerCase();
  return tier ? family + ' (' + (tier === 'xhigh' ? 'XHigh' : capitalize(tier)) + ')' : family;
}

function normalizeDir(value) {
  const dir = text(value).replace(/\\/g, '/');
  if (!dir || !path.isAbsolute(dir)) return '';
  const resolved = path.resolve(dir).replace(/\\/g, '/');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function remoteKey(value) {
  const remote = normalizeGitRemoteUrl(text(value).replace(/\/+$/, ''));
  return remote?.url.replace(/^https?:\/\//, '').toLowerCase() || '';
}

function originKey(config) {
  let origin = false;
  for (const line of config.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) origin = /^\s*\[remote\s+"origin"\s*\]/i.test(line);
    if (origin) {
      const match = line.match(/^\s*url\s*=\s*"?([^"\s]+)"?/i);
      if (match) return remoteKey(match[1]);
    }
  }
  return '';
}

function createOriginResolver() {
  const cache = new Map();
  return (dir, cacheKey = normalizeDir(dir)) => {
    try {
      const rawDir = text(dir);
      if (!rawDir || !cacheKey) return '';
      const fsDir = path.resolve(rawDir);
      const marker = path.join(fsDir, '.git');
      const stat = fs.lstatSync(marker);
      const common = stat.isDirectory() ? marker : findGitRootsNoSpawn(fsDir, { maxDepth: 1 })?.commonDir;
      if (!common) return '';
      const file = path.join(common, 'config');
      const stamp = fs.lstatSync(file);
      if (!stamp.isFile()) return '';
      const fileKey = normalizeDir(file);
      const cached = cache.get(cacheKey);
      if (cached?.fileKey === fileKey && cached.mtimeMs === stamp.mtimeMs && cached.size === stamp.size) {
        return cached.url;
      }
      const url = originKey(fs.readFileSync(file, 'utf8'));
      cache.set(cacheKey, { fileKey, mtimeMs: stamp.mtimeMs, size: stamp.size, url });
      return url;
    } catch {
      return '';
    }
  };
}

function linkedRoot(cwd) {
  try {
    if (!fs.lstatSync(cwd).isDirectory()) return '';
    const roots = findGitRootsNoSpawn(cwd);
    return roots?.isLinkedWorktree ? normalizeDir(roots.mainRoot) : '';
  } catch {
    return '';
  }
}

function matchesProjectDir(session, projectDir, projectRemoteNorm, roots) {
  if (!projectDir) return false;
  const { cwd, repoUrl } = session;
  if (projectRemoteNorm && repoUrl === projectRemoteNorm) return true;
  if (!cwd) return false;
  if (cwd === projectDir || cwd.startsWith(projectDir.endsWith('/') ? projectDir : projectDir + '/')
    || cwd === projectDir + '-wt' || cwd.startsWith(projectDir + '-wt/')) return true;
  if (!roots.has(cwd)) roots.set(cwd, linkedRoot(cwd));
  return roots.get(cwd) === projectDir;
}

const fields = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'total_tokens'];
function counters(raw) {
  if (!raw || !fields.some(key => raw[key] != null)) return null;
  const result = {};
  for (const key of fields) {
    const n = typeof raw[key] === 'string' ? Number(raw[key]) : raw[key];
    result[key] = Number.isSafeInteger(n) && n > 0 ? n : 0;
  }
  if (raw.total_tokens == null) result.total_tokens = result.input_tokens + result.output_tokens;
  return result;
}

function tokenIncrement(info, previous) {
  const total = counters(info?.total_token_usage);
  let delta;
  if (total && !fields.some(key => total[key] < previous[key])) {
    delta = {};
    for (const key of fields) delta[key] = total[key] - previous[key];
  } else {
    delta = counters(info?.last_token_usage) || total;
  }
  if (!delta) return null;
  // Advance the baseline across last-only events so the next snapshot won't replay them.
  for (const key of fields) previous[key] = total ? total[key] : previous[key] + delta[key];
  const cacheRead = delta.cached_input_tokens;
  const cacheWrite = delta.cache_write_input_tokens;
  const uncached = Math.max(0, delta.input_tokens - cacheRead - cacheWrite);
  // Codex output already includes reasoning.
  const output = delta.output_tokens;
  return uncached + cacheRead + cacheWrite + output ? { uncached, cacheRead, cacheWrite, output } : null;
}

async function parseSession(file) {
  const session = { id: '', cwd: '', repoUrl: '', requests: [], totalTokens: 0 };
  const previous = Object.fromEntries(fields.map(key => [key, 0]));
  let model = 'Codex';
  function consume(line) {
    // Skip bulky tool results and message bodies without decoding their JSON.
    if (!line.includes('"token_count"') && !line.includes('"turn_context"') && !line.includes('"session_meta"')) return;
    let event;
    try { event = JSON.parse(line); } catch { return; }
    const payload = event?.payload;
    if (!payload) return;
    if (event.type === 'session_meta') {
      session.id = text(payload.id) || text(payload.session_id);
      session.cwd = normalizeDir(payload.cwd) || session.cwd;
      session.repoUrl = remoteKey(payload.git?.repository_url);
    } else if (event.type === 'turn_context') {
      model = displayModel(payload.model, payload.effort);
      session.cwd ||= normalizeDir(payload.cwd);
    } else if (event.type === 'event_msg' && payload.type === 'token_count') {
      const delta = tokenIncrement(payload.info, previous);
      if (!delta) return;
      const at = Date.parse(text(event.timestamp));
      session.requests.push({ at: Number.isFinite(at) ? at : null, model, ...delta });
      session.totalTokens += delta.uncached + delta.cacheRead + delta.cacheWrite + delta.output;
    }
  }

  let pending = '';
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  for await (const chunk of fs.createReadStream(file, { encoding: 'utf8', flags })) {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    for (const line of lines) consume(line);
  }
  if (pending) consume(pending);
  return session;
}

function* sessionFiles(dir) {
  let entries;
  try {
    if (!fs.lstatSync(dir).isDirectory()) return;
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch { return; }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* sessionFiles(file);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) yield file;
  }
}

export function createCodexUsageHistory({ directories = defaultDirectories(), gitRemoteResolver } = {}) {
  const resolveOrigin = gitRemoteResolver ? (_dir, key) => remoteKey(gitRemoteResolver(key)) : createOriginResolver();
  let files = new Map();
  let sessions = [];
  let globalTotalTokens = 0;
  let totals = null;
  let scanning = null;

  async function scan() {
    const next = new Map();
    let changed = !totals;
    let unread = 0;
    for (const dir of directories) {
      for (const file of sessionFiles(dir)) {
        if (next.has(file)) continue;
        try {
          const stat = fs.lstatSync(file);
          if (!stat.isFile()) continue;
          const { size, mtimeMs } = stat;
          let record = files.get(file);
          if (record?.size !== size || record.mtimeMs !== mtimeMs) {
            record = { size, mtimeMs, session: await parseSession(file) };
            changed = true;
          }
          next.set(file, record);
        } catch {
          unread++;
        }
        if (next.size % 64 === 0) await pause();
      }
    }
    if (changed || next.size !== files.size) {
      const unique = new Map();
      for (const [file, record] of next) {
        const id = record.session.id || file;
        const known = unique.get(id);
        if (!known || record.mtimeMs > known.mtimeMs ||
            (record.mtimeMs === known.mtimeMs && record.size > known.size)) {
          unique.set(id, record);
        }
      }
      files = next;
      sessions = [...unique.values()].map(record => record.session);
      globalTotalTokens = sessions.reduce((sum, session) => sum + session.totalTokens, 0);
      totals = summarizeUsage(sessions.flatMap(session => session.requests));
    }
    return { ...totals, unread };
  }

  function matching(dir, roots) {
    const projectDir = normalizeDir(dir);
    if (!projectDir || !sessions.length) return [];
    const remote = resolveOrigin(dir, projectDir);
    return sessions.filter(session => matchesProjectDir(session, projectDir, remote, roots));
  }

  return {
    read() {
      scanning ??= scan().finally(() => { scanning = null; });
      return scanning;
    },
    summarizeForDir(dir) {
      const requests = matching(dir, new Map()).flatMap(session => session.requests);
      return { ...summarizeUsage(requests), globalTotalTokens };
    },
    summarizeForProjectDirs(projectDirs = {}) {
      const roots = new Map();
      const byProject = {};
      for (const [pid, dir] of Object.entries(projectDirs)) {
        const tally = { totalTokens: 0, requests: 0 };
        for (const session of matching(dir, roots)) {
          tally.totalTokens += session.totalTokens;
          tally.requests += session.requests.length;
        }
        byProject[pid] = tally;
      }
      return { globalTotalTokens, byProject };
    },
  };
}
