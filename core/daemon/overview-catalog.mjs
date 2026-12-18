/** Local skills, agents, connectors and overview snapshots. */
import fs from 'node:fs';
import path from 'node:path';
import { readOverviewGitStatusAsync } from './git-exec.mjs';
import { resolveConversationWorktreeAsync } from './worktrees.mjs';
import {
  ALLOWED_AGENT_TOOLS, GLOBAL_AGENTS_DIR, GLOBAL_SKILLS_DIR, HOME, RESERVED_AGENT_NAMES,
  readJsonOrFallback, writeAtomicUtf8,
} from './env.mjs';
import { isPathInsideDir, resolveLocalProjectDir } from './projects.mjs';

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
  if (!rawName || !description || !instructions) return { ok: false, error: 'required_fields_missing' };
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
  if (!rawName || !description || !systemPrompt) return { ok: false, error: 'required_fields_missing' };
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
  'chrome-devtools_chrome-devtools': 'Chrome devtools', github: 'GitHub',
  gitlab: 'GitLab', playwright: 'Playwright', perplexity: 'Perplexity', gdrive: 'Google Drive',
  gcalendar: 'Google Calendar',
};

function prettifyConnectorName(rawId) {
  const s = String(rawId || '').trim();
  if (!s) return '';
  const lower = s.toLowerCase();
  if (CONNECTOR_DISPLAY_OVERRIDES[lower]) return CONNECTOR_DISPLAY_OVERRIDES[lower];
  const spaced = s.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : s;
}

function scanSkillsDirectory(dirPath, source, skillMap) {
  if (!dirPath) return;
  let entries;
  try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { return; }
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

function discoverEnabledPlugins(pluginsDir, pluginsCfg) {
  let names;
  try { names = fs.readdirSync(pluginsDir); } catch { return []; }

  const enabledPlugins = [];
  for (const name of names.sort((a, b) => a.localeCompare(b))) {
    if (name.startsWith('.')) continue;
    const dir = path.join(pluginsDir, name);
    try {
      if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    } catch { continue; }

    let plJson = null;
    let plJsonPath;
    for (const subdir of ['', '.antigravity-plugin', '.gemini-plugin']) {
      plJsonPath = path.join(dir, subdir, 'plugin.json');
      plJson = readJsonOrFallback(plJsonPath, null);
      if (plJson) break;
    }
    // Explicitly configured legacy plugins may have no manifest.
    if (!plJson && !Object.hasOwn(pluginsCfg, name)) continue;
    const cfg = pluginsCfg[name] ?? {};
    const enabled = typeof cfg.enabled === 'boolean' ? cfg.enabled : plJson?.disabled !== true;
    if (enabled) enabledPlugins.push({ name, cfg, dir, plJson, plJsonPath });
  }
  return enabledPlugins;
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
    dirPath: effectiveDir, mainDirPath: absDir,
    worktreePath: wtMeta ? wtMeta.worktreePath : effectiveDir,
    isWorktree: Boolean(wtMeta && wtMeta.isWorktree),
    worktreeSource: wtMeta ? wtMeta.source : 'default', worktreeCount: wtMeta ? wtMeta.worktreeCount : 0,
    collisionCids: wtMeta ? wtMeta.collisionCids : [],
    name: absDir ? path.basename(absDir) || absDir : '',
    git: opts.gitResolved !== undefined ? opts.gitResolved : null,
  };

  const rootCfg = readJsonOrFallback(path.join(configDir, 'config.json'), {});
  const pluginsCfg = rootCfg && typeof rootCfg.plugins === 'object' && rootCfg.plugins ? rootCfg.plugins : {};
  const enabledPlugins = discoverEnabledPlugins(path.join(configDir, 'plugins'), pluginsCfg);

  const rules = [];
  const globalAgentsPath = path.join(geminiDir, 'AGENTS.md');
  const globalAst = fs.statSync(globalAgentsPath, { throwIfNoEntry: false });
  if (globalAst && globalAst.isFile()) {
    rules.push({
      label: '~/.gemini/AGENTS.md', path: globalAgentsPath, scope: 'global', bytes: globalAst.size,
    });
  }
  if (absDir) {
    const projAgentsPath = path.join(absDir, 'AGENTS.md');
    const projAst = fs.statSync(projAgentsPath, { throwIfNoEntry: false });
    if (projAst && projAst.isFile()) {
      rules.push({ label: 'AGENTS.md', path: projAgentsPath, scope: 'project', bytes: projAst.size });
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
        rules.push({ label: `${pl.name}/${file}`, path: fp, scope: 'plugin', bytes: st.size });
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
  const skills = { total: allSkills.length, userCount, items: allSkills.slice(0, 80) };

  const agentItems = [];
  const seenAgentNames = new Set();
  const collectAgentMd = (dirPath, source) => {
    let entries;
    try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { return; }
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
    const { plJson, plJsonPath } = pl;
    const hasAuth = fs.existsSync(path.join(pl.dir, 'auth.json'));
    const isExternalConnector = Boolean(
      plJson && (pl.cfg.installedFrom || plJson.auth || plJson.cli || plJson.mcp || hasAuth)
    );
    if (isExternalConnector && !seenConnIds.has(pl.name)) {
      seenConnIds.add(pl.name);
      connectors.push({
        id: pl.name,
        name: String(plJson.displayName || plJson.name || prettifyConnectorName(pl.name)),
        kind: 'plugin', configPath: plJsonPath,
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
