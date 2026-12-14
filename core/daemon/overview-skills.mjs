/**
 * Local Skills, Custom Agents, Git Status & Overview Snapshot
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  execGitAsync,
  invalidateOverviewGitCache,
  normalizeNumstatPath,
  parseNumstatPerFile,
  parseNumstatZ,
  parsePorcelainDirtyFiles,
  readOverviewGitStatusAsync,
} from './git-exec.mjs';
import { listRepoWorktreesAsync, normalizeRealPath, resolveConversationWorktreeAsync } from './worktrees.mjs';
import { getProjectWorkflowPolicyBadgeAsync } from '../../studio/daemon/git-workflow-service.mjs';
import {
  ALLOWED_AGENT_TOOLS, GLOBAL_AGENTS_DIR, GLOBAL_SKILLS_DIR, HOME, RESERVED_AGENT_NAMES,
  readJsonOrFallback, setBounded, writeAtomicUtf8,
} from './env.mjs';
import { isPathInsideDir, normalizeGitRemoteUrl, resolveLocalProjectDir } from './projects.mjs';

function formatYamlScalar(raw, alwaysQuote = false) {
  const s = String(raw ?? '').replace(/\r?\n/g, ' ').trim();
  if (
    !alwaysQuote &&
    /^[A-Za-z0-9_\u4e00-\u9fff][A-Za-z0-9._\-\s\u4e00-\u9fff]*$/.test(s) &&
    !/[:#\[\]{}&*!|>'"%@`,?\\]/.test(s) &&
    !/^(?:true|false|null|yes|no|on|off|~)$/i.test(s)
  ) {
    return s;
  }
  return JSON.stringify(s);
}

export function sanitizeSkillFolderName(rawName) {
  const cleaned = String(rawName || '')
    .trim()
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (!cleaned || cleaned === '.' || cleaned === '..') return '';
  return cleaned;
}

export function createLocalSkill(payload, { skillsDir = GLOBAL_SKILLS_DIR } = {}) {
  const rawName = String(payload?.name || '').trim();
  const description = String(payload?.description || '').trim();
  const instructions = String(payload?.instructions || '').replace(/\r\n/g, '\n').trim();
  if (!rawName || !description || !instructions) {
    return { ok: false, error: 'required_fields_missing' };
  }
  const folderName = sanitizeSkillFolderName(rawName);
  if (!folderName) return { ok: false, error: 'invalid_skill_name' };
  fs.mkdirSync(skillsDir, { recursive: true });
  const targetDir = path.join(skillsDir, folderName);
  if (!isPathInsideDir(skillsDir, targetDir)) return { ok: false, error: 'invalid_skill_path' };
  if (fs.existsSync(targetDir) && !payload?.overwrite) {
    return { ok: false, error: 'skill_already_exists' };
  }
  fs.mkdirSync(targetDir, { recursive: true });
  const yamlName = formatYamlScalar(rawName, false);
  const yamlDesc = formatYamlScalar(description, true);
  const content = `---\nname: ${yamlName}\ndescription: ${yamlDesc}\n---\n\n${instructions}\n`;
  const skillMdPath = path.join(targetDir, 'SKILL.md');
  writeAtomicUtf8(skillMdPath, content);
  return { ok: true, name: rawName, folderName, dirPath: targetDir, skillMdPath };
}

export function createLocalAgent(payload, { agentsDir = GLOBAL_AGENTS_DIR } = {}) {
  const rawName = String(payload?.name || '').trim();
  const description = String(payload?.description || '').trim();
  const systemPrompt = String(payload?.systemPrompt || '').replace(/\r\n/g, '\n').trim();
  if (!rawName || !description || !systemPrompt) {
    return { ok: false, error: 'required_fields_missing' };
  }
  const fileSlug = sanitizeSkillFolderName(rawName);
  if (!fileSlug) return { ok: false, error: 'invalid_agent_name' };
  if (RESERVED_AGENT_NAMES.has(fileSlug.toLowerCase())) {
    return { ok: false, error: 'reserved_agent_name' };
  }
  fs.mkdirSync(agentsDir, { recursive: true });
  const targetFile = path.join(agentsDir, `${fileSlug}.md`);
  if (!isPathInsideDir(agentsDir, targetFile)) return { ok: false, error: 'invalid_agent_path' };
  if (fs.existsSync(targetFile) && !payload?.overwrite) {
    return { ok: false, error: 'agent_already_exists' };
  }

  const roleMode = String(payload?.roleMode || 'subagent');
  const subagent = roleMode !== 'main_only';
  const mainAgent = roleMode === 'both' || roleMode === 'main_only';
  const rawTools = Array.isArray(payload?.tools) ? payload.tools : ['read_file', 'search_web'];
  const tools = rawTools.filter((t) => ALLOWED_AGENT_TOOLS.includes(t));
  const finalTools = tools.length ? tools : ['read_file'];

  const yamlName = formatYamlScalar(fileSlug, false);
  const yamlDesc = formatYamlScalar(description, true);
  const content = [
    '---',
    `name: ${yamlName}`,
    `description: ${yamlDesc}`,
    `subagent: ${subagent ? 'true' : 'false'}`,
    `mainAgent: ${mainAgent ? 'true' : 'false'}`,
    `tools: [${finalTools.join(', ')}]`,
    '---',
    '',
    systemPrompt,
    ''
  ].join('\n');
  writeAtomicUtf8(targetFile, content);
  return { ok: true, name: fileSlug, filePath: targetFile, dirPath: agentsDir };
}

const CONNECTOR_DISPLAY_OVERRIDES = {
  'chrome-devtools': 'Chrome devtools',
  'chrome-devtools_chrome-devtools': 'Chrome devtools',
  github: 'GitHub',
  gitlab: 'GitLab',
  playwright: 'Playwright',
  perplexity: 'Perplexity',
  gdrive: 'Google Drive',
  gcalendar: 'Google Calendar'
};

function prettifyConnectorName(rawId) {
  const s = String(rawId || '').trim();
  if (!s) return '';
  const lower = s.toLowerCase();
  if (CONNECTOR_DISPLAY_OVERRIDES[lower]) return CONNECTOR_DISPLAY_OVERRIDES[lower];
  const spaced = s.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : s;
}

const projectWorkspaceCache = new Map();
const projectWorkspaceInFlight = new Map();
const recentCommitsCache = new Map();
const commitDetailCache = new Map();

export { normalizeNumstatPath, parseNumstatZ, readOverviewGitStatusAsync };

export function invalidateProjectWorkspaceCache(dirPath = '') {
  const dir = dirPath ? normalizeRealPath(String(dirPath).trim()) : '';
  for (const cache of [projectWorkspaceCache, projectWorkspaceInFlight]) {
    for (const key of cache.keys()) {
      if (!dir || key.split('::').some((part) => normalizeRealPath(part) === dir)) cache.delete(key);
    }
  }
}

export async function readGitCommitDetailAsync(rawDir, rawHash) {
  const absDir = resolveLocalProjectDir(rawDir);
  if (!absDir) return { ok: false, error: 'invalid_project_dir' };
  const hash = String(rawHash || '').trim();
  if (!/^[0-9a-f]{4,40}$/i.test(hash)) return { ok: false, error: 'invalid_commit_hash' };
  const cacheKey = `${absDir}:${hash.toLowerCase()}`;
  const cached = commitDetailCache.get(cacheKey);
  if (cached) return cached;

  const commitRev = `${hash}^{commit}`;
  const [metaOut, statOut] = await Promise.all([
    execGitAsync(absDir, ['show', '--no-patch', '--format=%H%x1f%h%x1f%an%x1f%ad%x1f%s%x1f%b', '--date=short', commitRev], 1200),
    execGitAsync(absDir, ['show', '--numstat', '-z', '--format=', commitRev], 1200)
  ]);
  if (!metaOut) return { ok: false, error: 'commit_not_found' };
  const [fullHash = '', shortHash = hash, author = '', date = '', subject = '', body = ''] = metaOut.split('\x1f');
  if (!fullHash.trim()) return { ok: false, error: 'commit_not_found' };

  const allFiles = parseNumstatZ(statOut);
  const res = {
    ok: true,
    fullHash: fullHash.trim(),
    hash: shortHash.trim(),
    author: author.trim(),
    date: date.trim(),
    subject: subject.trim(),
    body: body.trim().slice(0, 600),
    files: allFiles.slice(0, 30),
    totalFiles: allFiles.length
  };
  setBounded(commitDetailCache, cacheKey, res, 64);
  return res;
}

export async function readProjectWorkspaceStatusAsync(rawDir, { force = false, worktreePath = '', convWtDir } = {}) {
  const absDir = resolveLocalProjectDir(rawDir);
  if (!absDir) return { ok: false, error: 'invalid_project_dir' };

  const wtListRes = await listRepoWorktreesAsync(absDir, { force, includeStats: true, convWtDir });
  let targetDir = absDir;
  if (worktreePath && wtListRes.ok && Array.isArray(wtListRes.worktrees)) {
    const wantedNorm = normalizeRealPath(worktreePath);
    const matched = wtListRes.worktrees.find(
      (w) => !w.prunable && (normalizeRealPath(w.realPath) === wantedNorm || normalizeRealPath(w.path) === wantedNorm)
    );
    if (matched) targetDir = matched.realPath;
  }

  const cacheKey = `${absDir}::${targetDir}`;
  if (force) {
    for (const k of Array.from(projectWorkspaceCache.keys())) {
      if (k === absDir || k.startsWith(`${absDir}::`)) projectWorkspaceCache.delete(k);
    }
    invalidateOverviewGitCache(targetDir);
  }
  const now = Date.now();
  const cached = projectWorkspaceCache.get(cacheKey);
  if (!force && cached && now - cached.ts < 8000) return cached.data;
  if (projectWorkspaceInFlight.has(cacheKey)) return projectWorkspaceInFlight.get(cacheKey);

  const task = (async () => {
    let git = null;
    const recentCommits = [];
    let latestTag = null;
    let remoteUrl = '';
    let remoteLabel = '';
    let dirtyFiles = [];
    try {
      const [gitRes, logOut, semverTagOut, anyTagOut, remoteOut, porcelainZ] = await Promise.all([
        readOverviewGitStatusAsync(targetDir, { force }),
        execGitAsync(targetDir, ['log', '-n', '3', '--format=%h%x1f%H%x1f%s%x1f%cr'], 2000),
        execGitAsync(targetDir, ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*'], 800),
        execGitAsync(targetDir, ['describe', '--tags', '--abbrev=0'], 800),
        execGitAsync(targetDir, ['config', '--get', 'remote.origin.url'], 800),
        execGitAsync(targetDir, ['status', '--porcelain=v1', '-z'], 1200)
      ]);
      const tagOut = (semverTagOut && semverTagOut.trim()) ? semverTagOut : anyTagOut;
      git = gitRes || null;
      if (logOut !== null) {
        for (const line of logOut.split(/\r?\n/)) {
          if (!line.trim()) continue;
          const [hash = '', fullHash = '', subject = '', relTime = ''] = line.split('\x1f');
          if (hash) {
            recentCommits.push({
              hash: hash.trim(),
              fullHash: fullHash.trim() || hash.trim(),
              subject: subject.trim(),
              relTime: relTime.trim()
            });
          }
        }
        setBounded(recentCommitsCache, targetDir, recentCommits.slice(), 32);
      } else if (fs.existsSync(path.join(targetDir, '.git'))) {
        const prevCommits = recentCommitsCache.get(targetDir);
        if (Array.isArray(prevCommits) && prevCommits.length > 0) {
          recentCommits.push(...prevCommits);
        }
      }
      if (tagOut && tagOut.trim()) latestTag = tagOut.trim();
      const parsedRemote = normalizeGitRemoteUrl(remoteOut);
      if (parsedRemote) {
        remoteUrl = parsedRemote.url;
        remoteLabel = parsedRemote.label;
      }
      if (porcelainZ) {
        let numstatZ = await execGitAsync(targetDir, ['diff', 'HEAD', '--numstat', '-z'], 1200);
        if (numstatZ === null) {
          const [unstaged, staged] = await Promise.all([
            execGitAsync(targetDir, ['diff', '--numstat', '-z'], 1000),
            execGitAsync(targetDir, ['diff', '--cached', '--numstat', '-z'], 1000)
          ]);
          numstatZ = `${unstaged || ''}\0${staged || ''}`;
        }
        dirtyFiles = parsePorcelainDirtyFiles(porcelainZ, parseNumstatPerFile(numstatZ));
      }
    } catch {}

    let pkgVersion = null;
    let scripts = [];
    try {
      const pkgPath = path.join(targetDir, 'package.json');
      const st = fs.statSync(pkgPath, { throwIfNoEntry: false });
      if (st && st.isFile() && st.size > 0 && st.size < 65536) {
        const pkg = readJsonOrFallback(pkgPath, null);
        if (pkg && typeof pkg === 'object') {
          if (typeof pkg.version === 'string' && pkg.version.trim()) pkgVersion = pkg.version.trim();
          if (pkg.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts)) {
            scripts = Object.keys(pkg.scripts).slice(0, 16);
          }
        }
      }
    } catch {}

    let workflowPolicy = null;
    try {
      workflowPolicy = await getProjectWorkflowPolicyBadgeAsync(
        wtListRes.mainDirPath || absDir,
        force ? { forceProbe: true } : {}
      );
    } catch {}

    const data = {
      ok: true,
      dirPath: absDir,
      activeWorktreePath: targetDir,
      mainDirPath: wtListRes.mainDirPath || absDir,
      worktrees: wtListRes.worktrees || [],
      git,
      recentCommits,
      latestTag,
      pkgVersion,
      scripts,
      remoteUrl,
      remoteLabel,
      dirtyFiles,
      workflowPolicy,
      fetchedAt: Date.now()
    };
    if (projectWorkspaceInFlight.get(cacheKey) === task) {
      setBounded(projectWorkspaceCache, cacheKey, { ts: Date.now(), data }, 32);
    }
    return data;
  })().finally(() => {
    if (projectWorkspaceInFlight.get(cacheKey) === task) projectWorkspaceInFlight.delete(cacheKey);
  });

  projectWorkspaceInFlight.set(cacheKey, task);
  return task;
}

function scanSkillsDirectory(dirPath, source, skillMap) {
  if (!dirPath) return;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    if (ent.name.startsWith('.')) continue;
    const skillDir = path.join(dirPath, ent.name);
    const skillMd = path.join(skillDir, 'SKILL.md');
    const st = fs.statSync(skillMd, { throwIfNoEntry: false });
    if (!st || !st.isFile()) continue;
    if (!skillMap.has(ent.name)) {
      skillMap.set(ent.name, { name: ent.name, path: skillMd, source });
    }
  }
}

export function collectOverviewSnapshot(payload = {}, opts = {}) {
  const homeDir = opts.homeDir ? path.resolve(opts.homeDir) : HOME;
  const geminiDir = opts.geminiDir ? path.resolve(opts.geminiDir) : path.join(homeDir, '.gemini');
  const configDir = opts.configDir ? path.resolve(opts.configDir) : path.join(geminiDir, 'config');
  const skillsDir = opts.skillsDir ? path.resolve(opts.skillsDir) : GLOBAL_SKILLS_DIR;
  const agentsDir = opts.agentsDir ? path.resolve(opts.agentsDir) : GLOBAL_AGENTS_DIR;
  const builtinSkillsDir = opts.builtinSkillsDir
    ? path.resolve(opts.builtinSkillsDir)
    : path.join(geminiDir, 'antigravity', 'builtin', 'skills');

  let absDir = '';
  const rawDir = typeof payload?.dirPath === 'string' ? payload.dirPath.trim() : '';
  if (rawDir) {
    const resolved = resolveLocalProjectDir(rawDir);
    if (resolved) absDir = resolved;
  }

  const wtMeta = opts.worktreeMeta || null;
  const effectiveDir = opts.effectiveDir || absDir;
  const workspace = {
    dirPath: effectiveDir,
    mainDirPath: absDir,
    worktreePath: wtMeta ? wtMeta.worktreePath : effectiveDir,
    isWorktree: Boolean(wtMeta && wtMeta.isWorktree),
    worktreeSource: wtMeta ? wtMeta.source : 'default',
    worktreeCount: wtMeta ? wtMeta.worktreeCount : 0,
    collisionCids: wtMeta ? wtMeta.collisionCids : [],
    name: absDir ? path.basename(absDir) || absDir : '',
    git: opts.gitResolved !== undefined ? opts.gitResolved : null
  };

  const rootCfg = readJsonOrFallback(path.join(configDir, 'config.json'), {});
  const pluginsCfg = rootCfg && typeof rootCfg.plugins === 'object' && rootCfg.plugins ? rootCfg.plugins : {};
  const enabledPlugins = Object.entries(pluginsCfg)
    .filter(([, cfg]) => !cfg || cfg.enabled !== false)
    .map(([name, cfg]) => ({
      name,
      cfg: cfg && typeof cfg === 'object' ? cfg : {},
      dir: path.join(configDir, 'plugins', name)
    }))
    .filter((p) => {
      const st = fs.statSync(p.dir, { throwIfNoEntry: false });
      return Boolean(st && st.isDirectory());
    });

  const rules = [];
  const globalAgentsPath = path.join(geminiDir, 'AGENTS.md');
  const globalAst = fs.statSync(globalAgentsPath, { throwIfNoEntry: false });
  if (globalAst && globalAst.isFile()) {
    rules.push({
      label: '~/.gemini/AGENTS.md',
      path: globalAgentsPath,
      scope: 'global',
      bytes: globalAst.size
    });
  }
  if (absDir) {
    const projAgentsPath = path.join(absDir, 'AGENTS.md');
    const projAst = fs.statSync(projAgentsPath, { throwIfNoEntry: false });
    if (projAst && projAst.isFile()) {
      rules.push({
        label: 'AGENTS.md',
        path: projAgentsPath,
        scope: 'project',
        bytes: projAst.size
      });
    }
  }
  for (const pl of enabledPlugins) {
    const rulesDir = path.join(pl.dir, 'rules');
    let ruleFiles = [];
    try {
      ruleFiles = fs.readdirSync(rulesDir).filter((f) => /\.md$/i.test(f));
    } catch {}
    for (const file of ruleFiles) {
      const fp = path.join(rulesDir, file);
      const st = fs.statSync(fp, { throwIfNoEntry: false });
      if (st && st.isFile()) {
        rules.push({
          label: `${pl.name}/${file}`,
          path: fp,
          scope: 'plugin',
          bytes: st.size
        });
      }
    }
  }

  const skillMap = new Map();
  scanSkillsDirectory(skillsDir, 'user', skillMap);
  for (const pl of enabledPlugins) {
    scanSkillsDirectory(path.join(pl.dir, 'skills'), 'plugin', skillMap);
  }
  scanSkillsDirectory(builtinSkillsDir, 'builtin', skillMap);
  const rankSource = { user: 0, plugin: 1, builtin: 2 };
  const allSkills = Array.from(skillMap.values()).sort((a, b) => {
    const r = (rankSource[a.source] ?? 9) - (rankSource[b.source] ?? 9);
    return r !== 0 ? r : a.name.localeCompare(b.name);
  });
  const userCount = allSkills.filter((s) => s.source === 'user').length;
  const skills = {
    total: allSkills.length,
    userCount,
    items: allSkills.slice(0, 80)
  };

  const agentItems = [];
  const seenAgentNames = new Set();
  const collectAgentMd = (dirPath, source) => {
    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if ((!ent.isFile() && !ent.isSymbolicLink()) || !/\.md$/i.test(ent.name)) continue;
      const name = ent.name.replace(/\.md$/i, '');
      if (seenAgentNames.has(name)) continue;
      seenAgentNames.add(name);
      agentItems.push({ name, path: path.join(dirPath, ent.name), source });
    }
  };
  collectAgentMd(agentsDir, 'user');
  for (const pl of enabledPlugins) {
    collectAgentMd(path.join(pl.dir, 'agents'), 'plugin');
  }
  const agents = { total: agentItems.length, items: agentItems };

  const connectors = [];
  const seenConnIds = new Set();
  const rootMcpPath = path.join(configDir, 'mcp_config.json');
  const rootMcp = readJsonOrFallback(rootMcpPath, null);
  if (rootMcp && typeof rootMcp.mcpServers === 'object' && rootMcp.mcpServers) {
    for (const [id, def] of Object.entries(rootMcp.mcpServers)) {
      if (!def || def.disabled === true || seenConnIds.has(id)) continue;
      seenConnIds.add(id);
      connectors.push({ id, name: prettifyConnectorName(id), kind: 'mcp', configPath: rootMcpPath });
    }
  }
  for (const pl of enabledPlugins) {
    const plMcpPath = path.join(pl.dir, 'mcp_config.json');
    const plMcp = readJsonOrFallback(plMcpPath, null);
    if (plMcp && typeof plMcp.mcpServers === 'object' && plMcp.mcpServers) {
      for (const [id, def] of Object.entries(plMcp.mcpServers)) {
        if (!def || def.disabled === true || seenConnIds.has(id)) continue;
        seenConnIds.add(id);
        connectors.push({ id, name: prettifyConnectorName(id), kind: 'mcp', configPath: plMcpPath });
      }
    }
    const plJsonPath = path.join(pl.dir, 'plugin.json');
    const plJson = readJsonOrFallback(plJsonPath, null);
    const hasAuth = fs.existsSync(path.join(pl.dir, 'auth.json'));
    const isExternalConnector = Boolean(
      plJson && (pl.cfg.installedFrom || plJson.auth || plJson.cli || plJson.mcp || hasAuth)
    );
    if (isExternalConnector && !seenConnIds.has(pl.name)) {
      seenConnIds.add(pl.name);
      connectors.push({
        id: pl.name,
        name: String(plJson.displayName || plJson.name || prettifyConnectorName(pl.name)),
        kind: 'plugin',
        configPath: plJsonPath
      });
    }
  }

  return { ok: true, workspace, rules, skills, agents, connectors };
}

export async function collectOverviewSnapshotAsync(payload = {}, opts = {}) {
  const skipGit = Boolean(opts.skipGit);
  let absDir = '';
  const rawDir = typeof payload?.dirPath === 'string' ? payload.dirPath.trim() : '';
  if (rawDir) {
    const resolved = resolveLocalProjectDir(rawDir);
    if (resolved) absDir = resolved;
  }
  let worktreeMeta = null;
  let effectiveDir = absDir;
  if (absDir && payload?.cid) {
    worktreeMeta = await resolveConversationWorktreeAsync(absDir, payload.cid, opts);
    if (worktreeMeta && worktreeMeta.worktreePath) {
      effectiveDir = worktreeMeta.worktreePath;
    }
  }
  const gitResolved = effectiveDir && !skipGit ? await readOverviewGitStatusAsync(effectiveDir, { force: Boolean(payload?.force) }) : null;
  return collectOverviewSnapshot(payload, Object.assign({}, opts, { gitResolved, effectiveDir, worktreeMeta }));
}

export async function handleProjectRpcRequest(rawPayload, callerEntry = null) {
  let req;
  try {
    req = JSON.parse(String(rawPayload || '{}'));
  } catch {
    return null;
  }
  if (!req?.reqId || !req.action) return null;
  const { dispatchRpc } = await import('./rpc/dispatch.mjs');
  return dispatchRpc(req, callerEntry);
}
