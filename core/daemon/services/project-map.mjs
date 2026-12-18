/** Local project evidence only. Filesystem roots and authorization come from the daemon. */
import fs from 'node:fs';
import path from 'node:path';
import {
  createProjectMapCoverage, createProjectMapEdge, createProjectMapNode,
  createProjectMapV1, projectMapParents,
} from '../../../studio/shared/project-map-schema.mjs';
import { findGitRootsNoSpawn } from '../../shared/git-paths.mjs';
import { ANTIGRAVITY_BRAIN_DIR, resolveNow } from '../env.mjs';
import { execGitAsync } from '../git-exec.mjs';
import { isPathInsideDir, resolveLocalProjectDir } from '../projects.mjs';
import {
  isAuthorizedProjectDir, listRepoWorktreesAsync, normalizeRealPath, SAFE_CID_RE,
} from '../worktrees.mjs';

const MAX_CHATS = 200;
const MAX_COMMITS = 30;
const ARTIFACT_FILES = ['implementation_plan.md', 'task.md', 'walkthrough.md'];
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const clean = value => typeof value === 'string'
  ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 160) : '';
const time = value => Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
const localCid = value => typeof value === 'string' && SAFE_CID_RE.test(value);

async function artifactMetadata(dir, filename) {
  const file = path.join(dir, filename);
  let handle;
  try {
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.nlink !== 1) return null;
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const current = await handle.stat();
    if (!current.isFile() || current.ino !== stat.ino || current.dev !== stat.dev) return null;
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const heading = buffer.toString('utf8', 0, bytesRead).match(/^ {0,3}#{1,6}[ \t]+([^\r\n]+)/m);
    return { filename, title: clean(heading?.[1]) || filename, mtime: time(current.mtimeMs) };
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

async function collectArtifacts(brainDir, chats, nodes, edges, observedAt) {
  const root = await fs.promises.realpath(brainDir).catch(() => null);
  if (!root) return;
  for (const chat of chats) {
    const dir = path.join(root, chat.meta.cid);
    const stat = await fs.promises.lstat(dir).catch(() => null);
    if (!stat?.isDirectory()) continue;
    const real = await fs.promises.realpath(dir).catch(() => null);
    if (!real || !isPathInsideDir(root, real)) continue;
    const files = await Promise.all(ARTIFACT_FILES.map(name => artifactMetadata(real, name)));
    for (const meta of files) {
      if (!meta) continue;
      const id = 'artifact:' + chat.meta.cid + ':' + meta.filename;
      const evidence = { source: 'brain', evidenceId: id, observedAt };
      nodes.push(createProjectMapNode({ id, kind: 'artifact', label: meta.title, ts: meta.mtime, meta, ...evidence }));
      edges.push(createProjectMapEdge({ from: chat.id, to: id, kind: 'artifactRef', ...evidence }));
    }
  }
}

async function collectHistory(dir, worktrees, nodes, edges, coverage) {
  const detached = worktrees.filter(w => w.detached && SHA.test(w.head)).map(w => w.head);
  const log = await execGitAsync(dir, [
    '--no-optional-locks', '--no-replace-objects', 'log', '--branches', ...detached,
    '--max-count=' + MAX_COMMITS, '--date-order', '--no-color', '--no-show-signature',
    '--decorate=full', '--decorate-refs=refs/heads/main', '--decorate-refs=refs/tags/*',
    '-z', '--format=%H%x00%P%x00%ct%x00%D%x00%s', '--',
  ], 2500);
  if (log === null) {
    coverage.gitDegraded = true;
    return;
  }
  const fields = log.split('\0');
  const commits = new Map();
  let main = '';
  for (let i = 0; i + 4 < fields.length; i += 5) {
    const [sha, parentList, seconds, refs, subject] = fields.slice(i, i + 5);
    if (!SHA.test(sha)) {
      coverage.gitDegraded = true;
      break;
    }
    const parents = parentList.split(' ').filter(p => SHA.test(p));
    const decorations = refs.split(', ');
    if (decorations.some(ref => ref === 'refs/heads/main' || ref === 'HEAD -> refs/heads/main')) main = sha;
    const tags = decorations.filter(ref => ref.startsWith('tag: refs/tags/'))
      .map(ref => ref.slice('tag: refs/tags/'.length)).sort();
    const node = createProjectMapNode({
      id: 'commit:' + sha, kind: 'commit', label: clean(subject) || sha.slice(0, 10),
      ts: time(Number(seconds) * 1000), meta: { sha, parents, tags, isMain: false },
      source: 'git', evidenceId: sha, observedAt: coverage.observedAt,
    });
    commits.set(sha, node);
    nodes.push(node);
  }

  // Follow main's first parent, even when the requested checkout is on another branch.
  while (commits.has(main) && !commits.get(main).meta.isMain) {
    const { meta } = commits.get(main);
    meta.isMain = true;
    main = meta.parents[0];
  }
  for (const node of commits.values()) {
    for (const sha of node.meta.parents) {
      const parent = commits.get(sha);
      if (!parent) {
        coverage.truncated = true;
        continue;
      }
      edges.push(createProjectMapEdge({
        from: node.id, to: parent.id, kind: 'commitParent', source: 'git',
        evidenceId: node.meta.sha + ':' + sha, observedAt: coverage.observedAt,
      }));
    }
  }
}

async function collectGit(dir, convWtDir, nodes, edges, coverage) {
  const bindings = new Map();
  if (!findGitRootsNoSpawn(dir)) return bindings;
  coverage.hasGit = true;
  // listRepoWorktreesAsync uses loadConversationWorktreeMap and resolves manual
  // pins over hook records by normalized path. Never match by branch name.
  const list = await listRepoWorktreesAsync(dir, { convWtDir, force: true, includeStats: false });
  if (!list.ok || list.gitListFailed) {
    coverage.gitDegraded = true;
    return bindings;
  }
  const active = list.worktrees.filter(w => !w.bare && !w.prunable && fs.existsSync(w.realPath));
  coverage.hasWorktrees = active.some(w => !w.isMain);
  for (const wt of active) {
    const id = 'worktree:' + normalizeRealPath(wt.realPath);
    nodes.push(createProjectMapNode({
      id, kind: 'worktree', label: clean(wt.branch || path.basename(wt.realPath)) || id,
      meta: { path: wt.realPath, branch: wt.branch, head: wt.head, isMain: wt.isMain },
      source: 'git', evidenceId: id, observedAt: coverage.observedAt,
    }));
    for (const binding of wt.boundCids) bindings.set(binding.cid, { ...binding, id });
  }
  if (active.length) await collectHistory(dir, active, nodes, edges, coverage);
  return bindings;
}

function collectConversations(input, bindings, nodes, edges, coverage) {
  const rows = new Map();
  const chats = [];
  const parents = [];
  const { observedAt } = coverage;
  if (Array.isArray(input)) {
    if (input.length > MAX_CHATS) coverage.truncated = true;
    for (const row of input.slice(0, MAX_CHATS)) {
      const cid = row?.cid ?? row?.id;
      if (!localCid(cid) || row.isRemote || row.remoteHostId || row.offlineCache ||
          (row.machineKey && row.machineKey !== 'local')) continue;
      rows.set(cid, row);
    }
  }
  for (const cid of bindings.keys()) {
    if (rows.has(cid)) continue;
    if (rows.size >= MAX_CHATS) {
      coverage.truncated = true;
      break;
    }
    rows.set(cid, null);
  }
  for (const [cid, row] of rows) {
    const binding = bindings.get(cid);
    const id = 'conversation:' + cid;
    const status = row?.waiting ? 'waiting' : row?.running ? 'active' : clean(row?.statusKind || row?.status);
    const chat = createProjectMapNode({
      id, kind: 'conversation', label: clean(row?.title || row?.label) || cid, status: status || 'unknown',
      ts: time(row?.ts ?? row?.updatedAt) || time(row?.lastSec * 1000) || time(binding?.updatedAt),
      meta: { cid, topic: clean(row?.topic) },
      source: row ? 'renderer' : binding.source, evidenceId: cid, observedAt,
    });
    chats.push(chat);
    if (binding) {
      edges.push(createProjectMapEdge({
        from: id, to: binding.id, kind: 'boundTo', source: binding.source,
        evidenceId: cid + ':' + binding.id, observedAt,
      }));
    }
    const parent = row?.parentConversationId ?? row?.parentCid;
    if (localCid(parent) && parent !== cid && rows.has(parent)) {
      parents.push(createProjectMapEdge({
        from: 'conversation:' + parent, to: id, kind: 'parentOf', source: 'renderer',
        evidenceId: parent + ':' + cid, observedAt,
      }));
    }
  }
  nodes.push(...chats);
  edges.push(...projectMapParents(chats, parents));
  return chats;
}

export async function readProjectMap({ dirPath, conversations } = {}, options = {}) {
  const dir = resolveLocalProjectDir(dirPath);
  if (!dir) return { ok: false, error: 'invalid_project_dir' };
  if (!isAuthorizedProjectDir(dir, options)) return { ok: false, error: 'unregistered_project_dir' };

  const nodes = [], edges = [];
  const coverage = { observedAt: resolveNow(options) };
  const bindings = await collectGit(dir, options.convWtDir, nodes, edges, coverage);
  const chats = collectConversations(conversations, bindings, nodes, edges, coverage);
  await collectArtifacts(options.brainDir ?? ANTIGRAVITY_BRAIN_DIR, chats, nodes, edges, coverage.observedAt);
  coverage.hasArtifacts = nodes.some(n => n.kind === 'artifact');
  if (coverage.gitDegraded) coverage.mode = 'chronological';
  return { ok: true, ...createProjectMapV1({ nodes, edges, coverage: createProjectMapCoverage(coverage) }) };
}
