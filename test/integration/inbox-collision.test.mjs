/**
 * Hermetic regression suite for Decision Inbox Worktree Collision Precision & Clustering:
 * - True `git merge-base` fork-point diffing (stacked & sibling worktrees produce 0 false alarms)
 * - Identical blob SHA filtering (`git diff --raw --no-abbrev -z`, cherry-pick/squash dedup)
 * - In-memory `git merge-tree --write-tree` real-conflict verification (auto-mergeable edits produce 0 alarms)
 * - Connected-component clustering (N colliding worktrees collapse into 1 inbox card)
 * - Subset-stable dismissal (resolving a file stays dismissed; new colliding file resurfaces)
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const realpathNative = fs.realpathSync.native || fs.realpathSync;

const {
  buildDecisionInbox,
  resetInboxGitCache,
  sanitizeInboxForRemote,
} = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'services', 'inbox-service.mjs')).href);

const {
  parseDiffRawZ,
  parseMergeTreeConflictPaths,
  scanInboxGitLayerAsync,
} = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'services', 'inbox-git-scan.mjs')).href);

function gitSync(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_OPTIONAL_LOCKS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

test('parseDiffRawZ & parseMergeTreeConflictPaths handle renames, copies, deletions & NUL paths', () => {
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const rawOut = [
    `:100644 100644 ${shaA} ${shaB} M\0src/app.cs\0`,
    `:100644 100644 ${shaA} ${shaB} R100\0old.cs\0new.cs\0`,
    `:100644 100644 ${shaA} ${shaB} C095\0orig.cs\0copy.cs\0`,
    `:100644 000000 ${shaA} ${'0'.repeat(40)} D\0gone.cs\0`,
  ].join('');
  const parsedRaw = parseDiffRawZ(rawOut);
  assert.deepEqual(parsedRaw.get('src/app.cs'), { status: 'M', newSha: shaB });
  assert.deepEqual(parsedRaw.get('old.cs'), { status: 'D', newSha: '0'.repeat(40) });
  assert.deepEqual(parsedRaw.get('new.cs'), { status: 'R', newSha: shaB });
  assert.deepEqual(parsedRaw.get('copy.cs'), { status: 'C', newSha: shaB });
  assert.deepEqual(parsedRaw.get('gone.cs'), { status: 'D', newSha: '0'.repeat(40) });

  assert.deepEqual(parseMergeTreeConflictPaths(`${shaA}\0src/a.cs\0src/b.cs\0\0msg`), ['src/a.cs', 'src/b.cs']);
  assert.deepEqual(parseMergeTreeConflictPaths(`${shaA}\0`), []);
  assert.equal(parseMergeTreeConflictPaths('invalid-header\0'), null);
});

test('Worktree collisions: stacked/sibling/identical/auto-mergeable emit 0 alarms, real conflicts cluster into 1 card & subset dismissal holds', async () => {
  resetInboxGitCache();
  const root = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inbox-col-')));
  const repoDir = path.join(root, 'lumedesk');
  const stateDir = path.join(root, 'state');
  const nativeProjectsDir = path.join(root, 'native-projects');
  const convWtDir = path.join(stateDir, 'conv-worktrees');
  const brainDir = path.join(root, 'brain');
  const conversationsDir = path.join(root, 'conversations');
  for (const d of [repoDir, stateDir, nativeProjectsDir, convWtDir, brainDir, conversationsDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  try {
    gitSync(repoDir, ['init', '-b', 'main']);
    gitSync(repoDir, ['config', 'user.name', 'Test User']);
    gitSync(repoDir, ['config', 'user.email', 'test@example.com']);
    const baseLines = Array.from({ length: 30 }, (_, i) => `line-${i + 1}`).join('\n') + '\n';
    fs.writeFileSync(path.join(repoDir, 'App.cs'), baseLines, 'utf8');
    fs.writeFileSync(path.join(repoDir, 'Config.cs'), 'v0\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'Shared.cs'), 'shared-0\n', 'utf8');
    gitSync(repoDir, ['add', '.']);
    gitSync(repoDir, ['commit', '-m', 'init']);

    fs.writeFileSync(
      path.join(nativeProjectsDir, 'proj-lume.json'),
      JSON.stringify({ id: 'proj-lume', name: 'LumeDesk', folderUris: [pathToFileURL(repoDir).href] }),
      'utf8'
    );

    // Stacked chain: main -> m1 -> m2 -> m3 -> (m3-track-3, m3-track-4)
    const wtM1 = path.join(root, 'wt-m1');
    const wtM2 = path.join(root, 'wt-m2');
    const wtM3 = path.join(root, 'wt-m3');
    const wtT3 = path.join(root, 'wt-t3');
    const wtT4 = path.join(root, 'wt-t4');

    gitSync(repoDir, ['worktree', 'add', '-b', 'refactor/m1', wtM1, 'main']);
    fs.writeFileSync(path.join(wtM1, 'Config.cs'), 'v1-m1\n', 'utf8');
    fs.writeFileSync(path.join(wtM1, 'Shared.cs'), 'shared-m1\n', 'utf8');
    gitSync(wtM1, ['add', '.']);
    gitSync(wtM1, ['commit', '-m', 'm1']);

    gitSync(repoDir, ['worktree', 'add', '-b', 'refactor/m2', wtM2, 'refactor/m1']);
    fs.writeFileSync(path.join(wtM2, 'Config.cs'), 'v2-m2\n', 'utf8');
    gitSync(wtM2, ['add', '.']);
    gitSync(wtM2, ['commit', '-m', 'm2']);

    gitSync(repoDir, ['worktree', 'add', '-b', 'refactor/m3', wtM3, 'refactor/m2']);
    fs.writeFileSync(path.join(wtM3, 'M3.cs'), 'm3\n', 'utf8');
    gitSync(wtM3, ['add', '.']);
    gitSync(wtM3, ['commit', '-m', 'm3']);

    // Two sibling tracks forked from m3:
    // - Identical edit to Config.cs (cherry-pick / squash duplicate -> 0 conflict)
    // - Non-conflicting edits to App.cs (line-1 vs line-30 -> clean merge-tree -> 0 conflict)
    gitSync(repoDir, ['worktree', 'add', '-b', 'refactor/m3-track-3', wtT3, 'refactor/m3']);
    fs.writeFileSync(path.join(wtT3, 'Config.cs'), 'v3-identical\n', 'utf8');
    fs.writeFileSync(path.join(wtT3, 'App.cs'), baseLines.replace('line-1\n', 'line-1-track3\n'), 'utf8');
    gitSync(wtT3, ['add', '.']);
    gitSync(wtT3, ['commit', '-m', 'track 3']);

    gitSync(repoDir, ['worktree', 'add', '-b', 'refactor/m3-track-4', wtT4, 'refactor/m3']);
    fs.writeFileSync(path.join(wtT4, 'Config.cs'), 'v3-identical\n', 'utf8');
    fs.writeFileSync(path.join(wtT4, 'App.cs'), baseLines.replace('line-30\n', 'line-30-track4\n'), 'utf8');
    gitSync(wtT4, ['add', '.']);
    gitSync(wtT4, ['commit', '-m', 'track 4']);

    const scanOpts = {
      authorizedDirs: [repoDir],
      nativeProjectsDir,
      convWtDir,
      brainDir,
      conversationsDir,
      stateDir,
      now: 1_760_000_100_000,
    };

    // A) 5 stacked/sibling/identical/auto-mergeable worktrees -> ZERO false collisions!
    const cleanScan = await scanInboxGitLayerAsync({ ...scanOpts, force: true });
    assert.equal(cleanScan.collisions.length, 0, 'stacked, sibling, identical-blob & clean-mergeable worktrees must emit 0 collisions');

    // B) Parent m3 starts dirty-editing App.cs (modified by both tracks after m3) -> collapses into 1 live_dirty cluster!
    fs.writeFileSync(path.join(wtM3, 'App.cs'), baseLines.replace('line-15\n', 'line-15-m3-dirty\n'), 'utf8');
    resetInboxGitCache();
    const dirtyParentScan = await scanInboxGitLayerAsync({ ...scanOpts, now: scanOpts.now + 10_000, force: true });
    assert.equal(dirtyParentScan.collisions.length, 1, 'parent dirty edit overlapping both tracks collapses into 1 cluster');
    assert.deepEqual(dirtyParentScan.collisions[0].collisionBranches, [
      'refactor/m3',
      'refactor/m3-track-3',
      'refactor/m3-track-4',
    ]);
    assert.deepEqual(dirtyParentScan.collisions[0].collisionFiles, ['App.cs']);
    assert.equal(dirtyParentScan.collisions[0].collisionMode, 'live_dirty');

    // C) Clean m3, then introduce REAL conflicting committed edits across 4 branches (6 pairs -> 1 cluster card)
    gitSync(wtM3, ['checkout', '--', 'App.cs']);
    fs.writeFileSync(path.join(wtT3, 'Shared.cs'), 'track-3-conflict\n', 'utf8');
    gitSync(wtT3, ['add', 'Shared.cs']);
    gitSync(wtT3, ['commit', '-m', 't3 conflict']);
    fs.writeFileSync(path.join(wtT4, 'Shared.cs'), 'track-4-conflict\n', 'utf8');
    gitSync(wtT4, ['add', 'Shared.cs']);
    gitSync(wtT4, ['commit', '-m', 't4 conflict']);

    const wtC = path.join(root, 'wt-c');
    const wtD = path.join(root, 'wt-d');
    gitSync(repoDir, ['worktree', 'add', '-b', 'feat/c', wtC, 'refactor/m3']);
    fs.writeFileSync(path.join(wtC, 'Shared.cs'), 'c-conflict\n', 'utf8');
    fs.writeFileSync(path.join(wtC, '.env'), 'C_VAL=1\n', 'utf8');
    gitSync(wtC, ['add', '.']);
    gitSync(wtC, ['commit', '-m', 'c conflict']);

    gitSync(repoDir, ['worktree', 'add', '-b', 'feat/d', wtD, 'refactor/m3']);
    fs.writeFileSync(path.join(wtD, 'Shared.cs'), 'd-conflict\n', 'utf8');
    fs.writeFileSync(path.join(wtD, '.env'), 'D_VAL=2\n', 'utf8');
    gitSync(wtD, ['add', '.']);
    gitSync(wtD, ['commit', '-m', 'd conflict']);

    resetInboxGitCache();
    const clusterInbox = await buildDecisionInbox(
      { liveConversations: [], force: true },
      { ...scanOpts, now: scanOpts.now + 20_000 }
    );
    const colItems = clusterInbox.items.filter((it) => it.kind === 'swarm_alert' && it.meta.alertType === 'collision');
    assert.equal(colItems.length, 1, '4 mutually conflicting branches (6 pairs) must collapse into 1 cluster item');
    assert.equal(colItems[0].meta.collisionBranches.length, 4);
    assert.equal(colItems[0].meta.collisionPairCount, 6);
    assert.equal(colItems[0].meta.collisionMode, 'merge_conflict');
    assert.ok(colItems[0].title.includes('(4 branches)'));
    assert.equal(colItems[0].meta.collisionFiles[0], 'Shared.cs', 'hottest shared file ranked first');
    assert.ok(colItems[0].meta.collisionFiles.includes('.env'));

    // Remote sanitizer preserves clustered metadata while redacting sensitive filenames
    const remoteCluster = sanitizeInboxForRemote(clusterInbox, { homeDir: root });
    const remoteCol = remoteCluster.items.find((it) => it.kind === 'swarm_alert' && it.meta.alertType === 'collision');
    assert.ok(remoteCol);
    assert.equal(remoteCol.meta.collisionBranches.length, 4);
    assert.equal(remoteCol.meta.collisionMode, 'merge_conflict');
    assert.equal(remoteCol.meta.collisionFiles.includes('.env'), false);
    assert.ok(remoteCol.meta.collisionFiles.some((f) => f.includes('[sensitive:.env]')));

    // D) Subset-stable dismissal: persisted suppression on [Shared.cs, .env], resolve .env -> stays dismissed; new conflict resurfaces!
    fs.writeFileSync(
      path.join(stateDir, 'inbox-dismissals.json'),
      JSON.stringify({
        schema: 1,
        updatedAt: scanOpts.now + 21_000,
        entries: {
          [colItems[0].id]: {
            dismissedAt: scanOpts.now + 21_000,
            fingerprint: colItems[0].fingerprint,
            kind: 'swarm_alert',
            suppressedFiles: colItems[0].meta.collisionFiles,
          },
        },
      }),
      'utf8'
    );

    fs.writeFileSync(path.join(wtD, '.env'), 'C_VAL=1\n', 'utf8');
    gitSync(wtD, ['add', '.env']);
    gitSync(wtD, ['commit', '-m', 'align env']);
    resetInboxGitCache();
    const afterShrink = await buildDecisionInbox(
      { liveConversations: [], force: true },
      { ...scanOpts, now: scanOpts.now + 30_000 }
    );
    assert.equal(afterShrink.counts.swarm_alert, 0, 'resolving one colliding file must NOT resurface dismissed cluster');

    fs.writeFileSync(path.join(wtC, 'Config.cs'), 'c-new-conflict\n', 'utf8');
    fs.writeFileSync(path.join(wtD, 'Config.cs'), 'd-new-conflict\n', 'utf8');
    resetInboxGitCache();
    const afterExpand = await buildDecisionInbox(
      { liveConversations: [], force: true },
      { ...scanOpts, now: scanOpts.now + 40_000 }
    );
    assert.equal(afterExpand.counts.swarm_alert, 1, 'new colliding file must resurface dismissed cluster');
  } finally {
    resetInboxGitCache();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
