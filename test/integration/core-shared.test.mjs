import assert, { deepEqual, equal, notEqual, throws, ok, rejects, match, doesNotMatch } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path, { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { REPO } from '../helpers/repo.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';
import { getSafeCid, SAFE_CID_RE, sha1Short } from '../../core/shared/cid.mjs';
import { readJsonSafe, renameWithWinRetry, writeAtomicUtf8, writeJsonAtomic } from '../../core/shared/fs-atomic.mjs';
import { findGitRootsNoSpawn, resolveCommonGitDir, resolveCommonGitDirAsync, verifyLinkedWorktree } from '../../core/shared/git-paths.mjs';
import { redactSensitiveText } from '../../core/shared/redact.mjs';
import { getDatabaseSync, inspectSqliteFiles, isUncOrWslSqlitePath, isWinNonAsciiSqlitePath, needsTempCopyForSqlite, withReadOnlyDb, withReadOnlySqlite } from '../../core/shared/sqlite.mjs';
import { readTranscriptSnapshot, readTranscriptTailMap } from '../../core/daemon/stores/transcript-store.mjs';
import { fetchBaseWorktreeListAsync, readBranchStatus, readGitRef, readGitStatus } from '../../core/daemon/stores/git-service.mjs';
import { iterateTranscript, parseTranscriptLine, readTranscriptTail, readTranscriptTailSync, stripThinking, transcriptPaths } from '../../core/shared/transcript.mjs';
import { ALLOWED_MEDIA_MIMES, MAX_MEDIA_B64_ITEM, MAX_MEDIA_B64_TOTAL, MAX_MEDIA_ITEMS, PROTOCOL_VERSION, REMOTE_WRITE_ACTIONS, SILENT_RESUME_PROMPT, SILENT_RESUME_SENTINEL, isSafeNonTurboPreset, isTurboPreset, validateMediaItems } from '../../remote/shared/protocol.mjs';
import { buildRemotePwa, stripBlock } from '../../studio/build.mjs';
import { RPC_CONTRACT } from '../../studio/shared/rpc-contract.mjs';
import { HOOK_CORE_MANIFEST } from '../../studio/hook-core/manifest.mjs';
import { EventEmitter } from 'node:events';
import { DEFAULT_KILL_GRACE_MS, defaultIsPidAlive, killProcessTree, resolveCodexExecutable, resolveCodexSpawnSpec } from '../../core/shared/codex-process.mjs';
import { PROTECTED_BRANCHES, VALID_WORKFLOW_MODES, findNearestGitCandidateDir, getDefaultStateDir, gitExecEnv, hasValidLocalGuardrail, isForeignRepoForLocalHook, isInsideDir, readWorkflowPolicy, resolveEffectiveProjectPolicy, resolveExistingPrefixRealpath, resolveGitContext, resolveGitContextDetailed, resolveLocalHookCommonDirKey } from '../../core/shared/git-workflow-core.mjs';
import { DatabaseSync } from 'node:sqlite';
import { git as fixtureGit } from '../helpers/git.mjs';

const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
const { execGitAsync, hasInProgressGitOp, hasIndexLock, normalizeNumstatPath, parseNumstatZ,
  parsePorcelainDirtyFiles } = await import('../../core/daemon/git-exec.mjs');
const { collectUsageStatsAsync } = await import('../../core/daemon/services/usage-service.mjs');
const { createCompactController } = await import('../../user/src/modules/compact-controller.mjs');
const root = fileURLToPath(new URL('../../', import.meta.url));
const realpath = fs.realpathSync.native || fs.realpathSync;
const tempDir = t => makeTempDir('shared-core-', t);
const git = (cwd, ...args) => fixtureGit(cwd, args);
async function collect(iterable) { const entries = []; for await (const entry of iterable) entries.push(entry); return entries; }
function initGitRepo(repoDir) {
  ensureDir(repoDir); execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.local'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' }); fs.writeFileSync(join(repoDir, 'app.mjs'), 'export const x = 1;\n');
  execFileSync('git', ['-C', repoDir, 'add', 'app.mjs'], { stdio: 'ignore' }); execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
}

test('CID validation prevents path traversal and hashes preserve the requested width', () => {
  equal(getSafeCid('  conv_123-A  '), 'conv_123-A');
  for (const cid of ['../other', 'C:\\secret', 'a/bb', 'foo.json', 'abc', '', 1234, null, 'x'.repeat(129)]) { equal(getSafeCid(cid), ''); }
  equal(SAFE_CID_RE.test('A'.repeat(128)), true); equal(sha1Short('abc'), 'a9993e364706'); equal(sha1Short('abc', 16), 'a9993e364706816a');
  notEqual(sha1Short(0), sha1Short(''));
});

test('atomic UTF-8 and JSON writes replace contents and clean up on failure', (t) => {
  const dir = tempDir(t), file = join(dir, 'nested', 'state.json'); equal(readJsonSafe(file, 'missing'), 'missing'); writeAtomicUtf8(file, 'invalid');
  equal(readJsonSafe(file, 'invalid-json'), 'invalid-json'); writeJsonAtomic(file, { value: '测试' }, { mode: 0o600 });
  deepEqual(readJsonSafe(file), { value: '测试' }); equal(fs.readFileSync(file, 'utf8').at(-1), '\n');
  if (process.platform !== 'win32') equal(fs.statSync(file).mode & 0o777, 0o600);
  throws(() => writeAtomicUtf8(path.dirname(file), 'cannot replace a directory')); deepEqual(fs.readdirSync(dir), ['nested']);
  deepEqual(fs.readdirSync(path.dirname(file)), ['state.json']);
});

test('Windows rename retries EPERM, EBUSY and EACCES with bounded backoff', () => {
  const transient = ['EPERM', 'EBUSY', 'EACCES'], delays = [];
  let calls = 0;
  renameWithWinRetry('src', 'dest', { platform: 'win32', renameFn: (src, dest) => {
    deepEqual([src, dest], ['src', 'dest']);
    const code = transient[calls++];
    if (code) throw Object.assign(new Error(code), { code });
  }, sleepFn: (ms) => delays.push(ms) });
  equal(calls, 4); deepEqual(delays, [20, 30, 45]);
  for (const [platform, code, expected] of [['win32', 'ENOENT', 1], ['darwin', 'EBUSY', 1], ['win32', 'EPERM', 2]]) {
    calls = 0;
    const error = Object.assign(new Error(code), { code });
    throws(() => renameWithWinRetry('src', 'dest', { platform, maxAttempts: 2, sleepFn() {}, renameFn() { calls += 1; throw error; } }),
      (thrown) => thrown === error);
    equal(calls, expected);
  }
});

test('redaction removes tokens, embedded credentials and private key bodies', () => {
  const syntheticKey = ['sk', 'fakeABCDEFGHIJKLMNOPQRSTUVWXYZ'].join('-'), pemBegin = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
  const pemEnd = ['-----END', 'PRIVATE KEY-----'].join(' ');
  const raw = ['token=placeholder-token', 'Bearer aaaabbbbbccccdddd', 'https://user:pass@example.test/path', `key ${syntheticKey}`,
    `${pemBegin}\nexample-private-body\n${pemEnd}`].join('\n');
  equal(redactSensitiveText(raw), ['token=[REDACTED]', 'Bearer [REDACTED_TOKEN]', 'https://[REDACTED]@example.test/path', 'key [REDACTED_TOKEN]',
    '[REDACTED_KEY]'].join('\n'));
  equal(redactSensitiveText('normal status'), 'normal status');
});

test('SQLite reads active WAL and closes connections even when the callback throws', (t) => {
  const dbPath = join(tempDir(t), 'conversation #1.db'), DatabaseSync = getDatabaseSync(), writer = new DatabaseSync(dbPath);
  try {
    writer.exec("CREATE TABLE sample (name TEXT); INSERT INTO sample VALUES ('idle');"); equal(inspectSqliteFiles(dbPath).hasSidecars, false);
    equal(withReadOnlyDb(dbPath, (db) => db.prepare('SELECT count(*) AS count FROM sample').get().count), 1); equal(inspectSqliteFiles(dbPath).hasSidecars, false);
    fs.writeFileSync(`${dbPath}-journal`, ''); equal(inspectSqliteFiles(dbPath).hasSidecars, true);
    throws(() => withReadOnlyDb(dbPath, () => {}, { walTolerant: false }), /sqlite_sidecars_present/); fs.unlinkSync(`${dbPath}-journal`);
    writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO sample VALUES ('active');");
    ok(fs.existsSync(`${dbPath}-wal`)); ok(fs.existsSync(`${dbPath}-shm`)); equal(inspectSqliteFiles(dbPath).hasSidecars, true);
    const failure = new Error('callback failure');
    let captured;
    let callbacks = 0;
    throws(() => withReadOnlyDb(dbPath, (db) => {
      captured = db; callbacks += 1; equal(db.prepare('SELECT count(*) AS count FROM sample').get().count, 2);
      throws(() => db.exec("INSERT INTO sample VALUES ('blocked')"), /readonly/i);
      throw failure;
    }, { timeoutMs: 45 }), (error) => error === failure);
    equal(callbacks, 1); throws(() => captured.prepare('SELECT 1'), /not open|closed/i);
  } finally { writer.close(); }
  throws(() => withReadOnlyDb(join(path.dirname(dbPath), 'missing.db'), () => {}), /unable to open|ENOENT/i);
  throws(() => withReadOnlyDb(join(path.dirname(dbPath), 'missing.db'), () => {}, { tempCopyFallback: false }), /unable to open/i);
});

test('SQLite unified helper handles UNC/WSL eager temp-copy, win32 non-ASCII lazy classification, forceTempCopy, and -journal sidecar cleanup', (t) => {
  for (const [input, expected] of [['\\\\server\\share\\a.db', true], ['//server/share/a.db', true], ['/mnt/c/Users/dev/a.db', true], ['C:\\Users\\dev\\a.db',
    false]]) equal(isUncOrWslSqlitePath(input), expected);
  equal(isWinNonAsciiSqlitePath('C:\\Users\\测试\\a.db', 'win32'), true); equal(isWinNonAsciiSqlitePath('C:\\Users\\dev\\a.db', 'win32'), false);
  equal(isWinNonAsciiSqlitePath('C:\\Users\\测试\\a.db', 'darwin'), false); equal(isWinNonAsciiSqlitePath('\\\\server\\测试\\a.db', 'win32'), false);
  equal(needsTempCopyForSqlite('\\\\server\\share\\a.db', { platform: 'win32' }), true); equal(needsTempCopyForSqlite('//server/share/a.db'), true);
  equal(needsTempCopyForSqlite('/mnt/c/Users/dev/a.db'), true); equal(needsTempCopyForSqlite('C:\\Users\\测试\\a.db', { platform: 'win32' }), false);
  equal(needsTempCopyForSqlite('C:\\Users\\测试\\a.db', { platform: 'darwin' }), false);
  equal(needsTempCopyForSqlite('/tmp/local.db', { forceTempCopy: true }), true);
  const dir = tempDir(t), customTmpDir = join(dir, 'sq-tmp'); ensureDir(customTmpDir);
  const dbPath = join(dir, 'journaled.db'), DatabaseSync = getDatabaseSync(), writer = new DatabaseSync(dbPath);
  try { writer.exec("CREATE TABLE items (name TEXT); INSERT INTO items VALUES ('ok');"); } finally { writer.close(); }
  fs.writeFileSync(`${dbPath}-journal`, '');
  let openedPath = '';
  class SpyDatabaseSync extends DatabaseSync { constructor(loc, opts) { openedPath = String(loc); super(loc, opts); } }
  const count = withReadOnlyDb(dbPath, (db) => db.prepare('SELECT count(*) AS count FROM items').get().count, { forceTempCopy: true, tmpDir: customTmpDir,
    DatabaseSyncImpl: SpyDatabaseSync });
  equal(count, 1); equal(path.dirname(openedPath), customTmpDir); deepEqual(fs.readdirSync(customTmpDir), []);
  const countAlias = withReadOnlySqlite(dbPath, (db) => db.prepare('SELECT count(*) AS count FROM items').get().count, { forceTempCopy: true,
    tmpDir: customTmpDir });
  equal(countAlias, 1); deepEqual(fs.readdirSync(customTmpDir), []);
});

test('SQLite temp-copy skips stale -shm, recovers hot -journal read-write without mutating live DB, and defaults to unc fallback', (t) => {
  const dir = tempDir(t), customTmpDir = join(dir, 'sq-tmp'); ensureDir(customTmpDir);
  const DatabaseSync = getDatabaseSync(), walLivePath = join(dir, 'wal-live.db');
  const walSnapPath = join(dir, 'wal-stale-shm.db'), walWriter = new DatabaseSync(walLivePath);
  try {
    walWriter.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE kv (k TEXT, v TEXT); INSERT INTO kv VALUES ('a', 'from_wal');");
    fs.copyFileSync(walLivePath, walSnapPath); fs.copyFileSync(`${walLivePath}-wal`, `${walSnapPath}-wal`);
    fs.writeFileSync(`${walSnapPath}-shm`, Buffer.alloc(32768, 0xff));
  } finally { walWriter.close(); }
  let shmExistedAtOpen = null;
  let tempOpenReadOnly = null;
  class TempCopySpyDb extends DatabaseSync {
    constructor(loc, opts) { shmExistedAtOpen = fs.existsSync(`${loc}-shm`); tempOpenReadOnly = opts?.readOnly; super(loc, opts); }
  }
  const walVal = withReadOnlyDb(walSnapPath, (db) => db.prepare("SELECT v FROM kv WHERE k = 'a'").get()?.v, { forceTempCopy: true, tmpDir: customTmpDir,
    DatabaseSyncImpl: TempCopySpyDb });
  equal(walVal, 'from_wal'); equal(shmExistedAtOpen, false); equal(tempOpenReadOnly, false); deepEqual(fs.readdirSync(customTmpDir), []);
  const hotSrcPath = join(dir, 'hot-src.db'), hotDbPath = join(dir, 'hot-crash.db');
  const hotWriter = new DatabaseSync(hotSrcPath);
  try {
    hotWriter.exec('PRAGMA page_size = 4096; PRAGMA cache_size = 1; PRAGMA journal_mode = DELETE;');
    hotWriter.exec("CREATE TABLE items (name TEXT, pad BLOB); INSERT INTO items VALUES ('committed', zeroblob(4096));");
    hotWriter.exec('BEGIN IMMEDIATE;'); hotWriter.exec("INSERT INTO items VALUES ('uncommitted', randomblob(16384));");
    ok(fs.existsSync(`${hotSrcPath}-journal`) && fs.statSync(`${hotSrcPath}-journal`).size > 0); fs.copyFileSync(hotSrcPath, hotDbPath);
    fs.copyFileSync(`${hotSrcPath}-journal`, `${hotDbPath}-journal`); hotWriter.exec('ROLLBACK;');
  } finally { hotWriter.close(); }
  const origHotDbBytes = fs.readFileSync(hotDbPath), origHotJournalBytes = fs.readFileSync(`${hotDbPath}-journal`);
  const roProbe = new DatabaseSync(hotDbPath, { readOnly: true });
  try { throws(() => roProbe.prepare('SELECT name FROM items').all(), /readonly/i); } finally { roProbe.close(); }
  const recoveredNames = withReadOnlyDb(hotDbPath, (db) => db.prepare('SELECT name FROM items ORDER BY name').all().map((r) => r.name), { forceTempCopy: true,
    tmpDir: customTmpDir });
  deepEqual(recoveredNames, ['committed']); deepEqual(fs.readFileSync(hotDbPath), origHotDbBytes);
  deepEqual(fs.readFileSync(`${hotDbPath}-journal`), origHotJournalBytes); deepEqual(fs.readdirSync(customTmpDir), []);
  const nonAsciiPath = join(dir, '测试-win.db'), naWriter = new DatabaseSync(nonAsciiPath);
  try { naWriter.exec("CREATE TABLE t (n INT); INSERT INTO t VALUES (7);"); } finally { naWriter.close(); }
  const openedLocations = [];
  class LocationSpyDb extends DatabaseSync {
    constructor(loc, opts) { openedLocations.push({ loc: String(loc), readOnly: opts?.readOnly }); super(loc, opts); }
  }
  const directImmutableVal = withReadOnlyDb(nonAsciiPath, (db) => db.prepare('SELECT n FROM t').get().n, { platform: 'win32', tmpDir: customTmpDir,
    DatabaseSyncImpl: LocationSpyDb });
  equal(directImmutableVal, 7); equal(openedLocations.length, 1); equal(openedLocations.at(-1).loc, `${pathToFileURL(nonAsciiPath).href}?immutable=1`);
  equal(openedLocations.at(-1).readOnly, true); deepEqual(fs.readdirSync(customTmpDir), []);
  const directPlainVal = withReadOnlyDb(nonAsciiPath, (db) => db.prepare('SELECT n FROM t').get().n, { platform: 'win32', immutable: false, tmpDir: customTmpDir,
    DatabaseSyncImpl: LocationSpyDb });
  equal(directPlainVal, 7); equal(openedLocations.at(-1).loc, nonAsciiPath); equal(openedLocations.at(-1).readOnly, true);
  deepEqual(fs.readdirSync(customTmpDir), []);
  const fallbackOpenAttempts = [];
  class FailingDirectOpenSpyDb extends DatabaseSync {
    constructor(loc, opts) {
      const s = String(loc); fallbackOpenAttempts.push({ loc: s, readOnly: opts?.readOnly });
      if (path.dirname(s) !== customTmpDir) { throw new Error('unable to open database file'); }
      super(loc, opts);
    }
  }
  const lazyOpenFallbackVal = withReadOnlyDb(nonAsciiPath, (db) => {
    throws(() => db.exec('INSERT INTO t VALUES (99)'), /readonly/i, 'temp-copy DB must enforce PRAGMA query_only = ON');
    return db.prepare('SELECT n FROM t').get().n;
  }, { platform: 'win32', tmpDir: customTmpDir, DatabaseSyncImpl: FailingDirectOpenSpyDb });
  equal(lazyOpenFallbackVal, 7); equal(fallbackOpenAttempts.length, 3); equal(path.dirname(fallbackOpenAttempts.at(-1).loc), customTmpDir);
  equal(fallbackOpenAttempts.at(-1).readOnly, false); deepEqual(fs.readdirSync(customTmpDir), []);
  const queryFallbackAttempts = [];
  class QueryFallbackSpyDb extends DatabaseSync {
    constructor(loc, opts) { const s = String(loc); queryFallbackAttempts.push(s); super(loc, opts); this.__openedLoc = s; }
  }
  const lazyQueryFallbackVal = withReadOnlyDb(nonAsciiPath, (db) => {
    if (path.dirname(db.__openedLoc) !== customTmpDir) { throw new Error('database is locked'); }
    return db.prepare('SELECT n FROM t').get().n;
  }, { platform: 'win32', tmpDir: customTmpDir, DatabaseSyncImpl: QueryFallbackSpyDb });
  equal(lazyQueryFallbackVal, 7); equal(path.dirname(queryFallbackAttempts.at(-1)), customTmpDir); deepEqual(fs.readdirSync(customTmpDir), []);
  const nonRetryableBefore = openedLocations.length, appErr = new Error('callback app error');
  throws(() => withReadOnlyDb(nonAsciiPath, () => { throw appErr; }, { platform: 'win32', tmpDir: customTmpDir, DatabaseSyncImpl: LocationSpyDb }),
    (err) => err === appErr);
  equal(openedLocations.length, nonRetryableBefore + 1); notEqual(path.dirname(openedLocations.at(-1).loc), customTmpDir);
  let wslDirectOpenCalled = false;
  class NeverDirectOpenDb { constructor() { wslDirectOpenCalled = true; } }
  throws(() => withReadOnlyDb('/mnt/nonexistent-agy-test/a.db', () => {}, { tmpDir: customTmpDir, DatabaseSyncImpl: NeverDirectOpenDb }), /ENOENT/i);
  equal(wslDirectOpenCalled, false); fs.writeFileSync(`${nonAsciiPath}-journal`, '');
  try {
    throws(() => withReadOnlyDb(nonAsciiPath, () => {}, { platform: 'win32', walTolerant: false, tmpDir: customTmpDir }), /sqlite_sidecars_present/);
  } finally { fs.unlinkSync(`${nonAsciiPath}-journal`); }
  const optOutAttempts = [];
  class FailingOptOutSpyDb extends DatabaseSync {
    constructor(loc, opts) { optOutAttempts.push(String(loc)); throw new Error('unable to open database file'); }
  }
  throws(() => withReadOnlyDb(nonAsciiPath, () => {}, { tempCopyFallback: false, platform: 'win32', tmpDir: customTmpDir, DatabaseSyncImpl: FailingOptOutSpyDb }),
    /unable to open/i);
  ok(optOutAttempts.every((loc) => path.dirname(loc) !== customTmpDir)); deepEqual(fs.readdirSync(customTmpDir), []);
});

test('transcript readers preserve UTF-8 and offsets while dropping private reasoning', async (t) => {
  const brainDir = tempDir(t); equal(transcriptPaths('../escape', { brainDir }), null);
  const { full, compact } = transcriptPaths('conv-1', { brainDir }); equal(compact, join(brainDir, 'conv-1', '.system_generated', 'logs', 'transcript.jsonl'));
  ensureDir(path.dirname(full));
  const first = JSON.stringify({ type: 'USER_INPUT', content: '继续推进', thought: 'hidden' });
  const last = JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'done', thinking: 'hidden', detail: [{ rawThinking: 'hidden', status: 1 }] });
  const middle = 'truncated-json\n{"type":"THINKING","content":"secret"}\n'; fs.writeFileSync(full, `${first}\r\n${middle}${last}`);
  const entries = [{ type: 'USER_INPUT', content: '继续推进' }, { type: 'PLANNER_RESPONSE', content: 'done', detail: [{ status: 1 }] }];
  equal(parseTranscriptLine('[]'), null); equal(parseTranscriptLine('broken'), null);
  const original = { nested: { thought: 1, rawThinking: 2, message: 'safe' }, thinking: 'private' };
  deepEqual(stripThinking(original), { nested: { message: 'safe' } }); equal(original.thinking, 'private'); deepEqual(readTranscriptTailSync(full), entries);
  deepEqual(await readTranscriptTail(full), entries); deepEqual(readTranscriptTailSync(full, { maxLines: 1 }), entries.slice(-1));
  deepEqual(await readTranscriptTail(full, { maxBytes: Buffer.byteLength(last) }), entries.slice(-1));
  deepEqual(readTranscriptTailSync(full, { maxBytes: 16 }), []); deepEqual(await readTranscriptTail(compact), []);
  deepEqual(await collect(iterateTranscript(compact)), []); deepEqual(await collect(iterateTranscript(full)), entries);
  deepEqual(await collect(iterateTranscript(full, { fromByte: Buffer.byteLength(`${first}\r\n${middle}`) })), entries.slice(-1));
  deepEqual(await collect(iterateTranscript(full, { fromByte: Buffer.byteLength(first) - 15 })), entries.slice(-1));
  const controller = new AbortController(), stream = iterateTranscript(full, { signal: controller.signal }); deepEqual((await stream.next()).value, entries[0]);
  controller.abort(); await rejects(stream.next(), { name: 'AbortError' });
});

test('transcript store handles clipped UTF-8, corrupt rows, private fields, replacement and fresh evidence', (t) => {
  const file = join(tempDir(t), '对话.jsonl'), row = '{"step_index":2,"content":"中文","detail":{"rawThinking":"hidden"}}\r\n';
  fs.writeFileSync(file, 'broken\n{"type":"THINKING"}\n' + row);
  const tail = readTranscriptSnapshot(file); deepEqual(tail.entries, [{ step_index: 2, content: '中文', detail: {} }]); equal(readTranscriptSnapshot(file), tail);
  notEqual(readTranscriptSnapshot(file, { fresh: true }), tail); deepEqual([...readTranscriptTailMap(file, Buffer.byteLength(row)).values()], tail.entries);
  equal(readTranscriptTailMap(file, Buffer.byteLength(row) - 1).size, 0); fs.appendFileSync(file, '{"step_index":3,"content":"pending"}');
  equal(readTranscriptSnapshot(file, { maxLines: 1 }).entries[0].step_index, 3);
  deepEqual(readTranscriptSnapshot(file, { completeLinesOnly: true }).entries, tail.entries);
  const replacement = file + '.next'; fs.writeFileSync(replacement, fs.readFileSync(file, 'utf8').replace('中文', '替换'));
  const before = readTranscriptSnapshot(file); fs.utimesSync(replacement, before.stat.atime, before.stat.mtime); fs.renameSync(replacement, file);
  equal(readTranscriptSnapshot(file).entries[0].content, '替换'); fs.unlinkSync(file); equal(readTranscriptSnapshot(file), null);
});

test('Git store refreshes worktree identity and HEAD and counts a Unicode rename once', async (t) => {
  const dir = tempDir(t); git(dir, 'init', '-b', 'main'); git(dir, 'config', 'user.email', 'test@example.com'); git(dir, 'config', 'user.name', 'Test');
  fs.writeFileSync(join(dir, 'a.txt'), 'initial\n'); git(dir, 'add', 'a.txt'); git(dir, 'commit', '-m', 'initial');
  const first = await fetchBaseWorktreeListAsync(dir); equal(first.entries[0].branch, 'main');
  const head = await readGitRef(dir, 'HEAD'); git(dir, 'switch', '-c', 'feat/测试'); git(dir, 'mv', 'a.txt', '新 名.txt');
  const status = await readGitStatus(dir); deepEqual(status.files, [{ path: '新 名.txt', oldPath: 'a.txt', status: 'R' }]);
  const overview = await readBranchStatus(dir, execGitAsync); deepEqual(overview, { branch: 'feat/测试', files: status.files }); git(dir, 'commit', '-m', 'rename');
  const fresh = await fetchBaseWorktreeListAsync(dir, { force: true }); equal(fresh.entries[0].branch, 'feat/测试'); notEqual(fresh.entries[0].head, head);
  equal(fresh.entries[0].head, await readGitRef(dir, 'HEAD')); git(dir, 'switch', '--detach'); equal((await readBranchStatus(dir, execGitAsync)).branch, 'HEAD');
});

test('Git path helpers resolve real linked worktrees from nested paths', async (t) => {
  const dir = tempDir(t), primary = join(dir, 'primary repo'), worktree = join(dir, 'linked tree'); fs.mkdirSync(primary); git(primary, 'init', '-b', 'main');
  git(primary, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'fixture');
  git(primary, 'worktree', 'add', '-b', 'feature/fixture', worktree);
  const nested = join(worktree, 'src', 'nested'); ensureDir(nested); equal(resolveCommonGitDir(primary).isLinkedWorktree, false);
  const roots = resolveCommonGitDir(nested); equal(roots.topLevel, realpath(worktree)); equal(roots.mainRoot, primary);
  equal(roots.commonDir, realpath(join(primary, '.git'))); deepEqual(roots, await resolveCommonGitDirAsync(nested)); deepEqual(roots, findGitRootsNoSpawn(nested));
  ok(verifyLinkedWorktree(roots)); fs.writeFileSync(join(roots.gitDir, 'gitdir'), join(primary, '.git')); equal(verifyLinkedWorktree(roots), false);
});

test('Git reverse links compare native Windows paths case-insensitively and reject foreign links', () => {
  const commonDir = 'C:\\Project Files\\Main\\.git', gitDir = `${commonDir}\\worktrees\\feature`;
  const topLevel = 'C:\\Work Trees\\Feature', roots = { commonDir, gitDir, topLevel, isLinkedWorktree: true };
  const short = 'c:\\WORKTR~1\\FEATURE\\.git', symlink = 'C:\\Aliases\\worktree.git', canonical = `${topLevel}\\.git`;
  const aliases = new Map([[short, canonical.toUpperCase()], [symlink, 'C:\\Other\\Worktree\\.git']]);
  const fakeRealpath = () => { assert.fail('native realpath is required'); }; fakeRealpath.native = (p) => aliases.get(p) || p;
  let backlink = short;
  const fsImpl = { readFileSync(file) { equal(file, `${gitDir}\\gitdir`); return `${backlink}\n`; }, realpathSync: fakeRealpath };
  const options = { fsImpl, platform: 'win32' }; equal(verifyLinkedWorktree(roots, options), true); backlink = symlink;
  equal(verifyLinkedWorktree(roots, options), false); aliases.set(gitDir, 'C:\\Other\\worktrees\\feature'); backlink = short;
  equal(verifyLinkedWorktree(roots, options), false);
});

test('Remote protocol models fail closed and media validation enforces every limit', () => {
  equal(PROTOCOL_VERSION, 'maga-remote/1'); equal(SILENT_RESUME_SENTINEL, '\u2063\u200B\u2063'); ok(SILENT_RESUME_PROMPT.startsWith(SILENT_RESUME_SENTINEL));
  ok(REMOTE_WRITE_ACTIONS.has('convo.send') && REMOTE_WRITE_ACTIONS.has('file.prepareUpload')); throws(() => REMOTE_WRITE_ACTIONS.add('test.mutate'), TypeError);
  equal(ALLOWED_MEDIA_MIMES.size, 4);
  for (const preset of [1, 2, ' 1 ', '02']) equal(isSafeNonTurboPreset(preset), true);
  for (const preset of [null, undefined, true, 3, '1.0', '0x1', [1], Symbol('unknown')]) equal(isTurboPreset(preset), true);
  const item = { mimeType: ' IMAGE/PNG ', dataBase64: ' abcd ' };
  deepEqual(validateMediaItems([item]), { ok: true, items: [{ mimeType: 'image/png', dataBase64: 'abcd', name: 'remote-image.png' }] });
  deepEqual(validateMediaItems(null), { ok: true, items: [] });
  const invalid = [[{}, 'invalid_media'], [[null], 'invalid_media_item'], [[{ ...item, mimeType: 'text/plain' }], 'unsupported_media_mime'], [[{ ...item,
    dataBase64: '😸' }], 'invalid_media_data'], [Array(MAX_MEDIA_ITEMS + 1).fill(item), 'too_many_media_items'], [[{ ...item, dataBase64: 'a'.repeat(
    MAX_MEDIA_B64_ITEM + 1) }], 'invalid_media_data'], [Array(3).fill({ ...item, dataBase64: 'a'.repeat(Math.floor(MAX_MEDIA_B64_TOTAL / 3) + 1) }),
    'media_payload_too_large']];
  for (const [value, error] of invalid) deepEqual(validateMediaItems(value), { ok: false, error });
});

test('RPC contract contains only canonical Desktop actions with valid timeouts', () => {
  for (const spec of Object.values(RPC_CONTRACT)) deepEqual(Object.keys(spec), ['timeoutMs']);
  deepEqual(RPC_CONTRACT['codex.status'], { timeoutMs: 15000 }); deepEqual(RPC_CONTRACT['studio.fastIo.sync'], { timeoutMs: 5000 });
  for (const [name, { timeoutMs }] of Object.entries(RPC_CONTRACT)) {
    match(name, /^(?:[a-z]+\.[a-z]\w*\.[a-z][a-zA-Z0-9]*|codex\.status)$/); ok(Number.isSafeInteger(timeoutMs) && timeoutMs > 0);
  }
});

test('generated hook bundles are current, LF-delimited and use only Node built-ins', () => {
  const result = execFileSync(process.execPath, ['studio/build-hooks.mjs', '--check'], { cwd: root, encoding: 'utf8' });
  const bundles = Object.entries(HOOK_CORE_MANIFEST).flatMap(([plugin, specs]) => specs.map(({ output }) => `studio/plugin/${plugin}/${output}`));
  match(result, new RegExp(`Verified ${bundles.length} hook bundles`));
  for (const filename of bundles) {
    const source = fs.readFileSync(join(root, filename), 'utf8'); match(source, /^\/\/ @generated from core\/shared@[0-9a-f]{40} DO NOT EDIT\n/);
    ok(source.endsWith('\n')); ok(!source.includes('\r')); doesNotMatch(source, /(?:^import\s+|\bfrom\s+)['"](?!node:)[^'"\n]+['"]/m);
  }
});

test('compact-controller detects trajectorySlice & DOM compact states, enforces draft guard, and cleans up on dispose', async () => {
  const dom = new JSDOM(`<!doctype html><html><body>
      <div data-testid="autoscroll-viewport"></div>
      <div id="antigravity.agentSidePanelInputBox"><div data-lexical-editor="true"></div></div>
    </body></html>`, {
    url: 'http://127.0.0.1/c/11111111-2222-3333-4444-555555555555' });
  const keys = ['window', 'document'], prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  try {
    let submittedArgs = null;
    let isRunning = false;
    const viewport = dom.window.document.querySelector('[data-testid="autoscroll-viewport"]');
    const inputBox = dom.window.document.getElementById('antigravity.agentSidePanelInputBox');
    const editor = inputBox.querySelector('[data-lexical-editor="true"]');
    let steps = [{ type: 14, step: { case: 'userInput', value: { userResponse: 'hello' } } }, { type: 23, status: 3, step: { case: 'checkpoint', value: {} },
      metadata: { modelUsage: { inputTokens: 80000, cacheReadTokens: 20000, responseOutputTokens: 4500 } } }];
    viewport.__reactFiber$vp = { memoizedProps: { trajectorySlice: { conversationId: '11111111-2222-3333-4444-555555555555', get stepsInSlice() { return steps;
    } } }, return: null };
    inputBox.__reactFiber$box = { memoizedProps: { cascadeId: '11111111-2222-3333-4444-555555555555', get isRunning() { return isRunning;
    }, slashCommandItems: [{ title: 'compact', info: { name: 'compact' } }], handleSubmit: async (items) => { submittedArgs = items; } }, return: null };
    let ringCalls = 0;
    const ctrl = createCompactController({ FEAT: { contextRing: true, overviewPanel: false }, state: { disposed: false, latestCtxState: { hasData: true,
      ratioText: '100k/200k', outText: '4.5k', pct: 50 }, manualCompactPending: { cascadeId: '', startedAt: 0 }, quotaPopoverOpen: false }, inlineUndo: {
      composerHasExistingDraft: () => false } }, { fmtCompactTokens: (n) => `${(n / 1000).toFixed(1)}k`, onRingVisuals: () => { ringCalls += 1; } });
    equal(ctrl.detectCompactStatus(), 'compacted');
    const labels = ctrl.extractCompactLabels({ ratioText: '100k/200k' }); expectFields(labels, { preUsed: '100.0k', summaryLabel: '4.5k', summaryPct: 2 });
    steps = [...steps, { type: 14, step: { case: 'userInput', value: { userResponse: 'next turn' } } }, { type: 15, step: { case: 'plannerResponse',
      value: {} } }];
    equal(ctrl.detectCompactStatus(), 'idle'); editor.textContent = 'unsent user draft';
    equal(await ctrl.triggerConversationCompact({ requireEmptyDraft: true }), false); editor.textContent = '';
    equal(await ctrl.triggerConversationCompact({ requireEmptyDraft: true }), true);
    ok(Array.isArray(submittedArgs) && submittedArgs[0].chunk.value.scopeItem.case === 'slashCommand'); ok(ringCalls >= 1); ctrl.dispose();
  } finally {
    for (const [k, d] of prev) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; }
    dom.window.close();
  }
});

test('usage-service handles empty inputs and custom conversationsDir aggregations cleanly', async (t) => {
  const emptyIds = await collectUsageStatsAsync({ conversationIds: [] }); expectFields(emptyIds, { ok: true, conversationCount: 0, globalTotalTokens: 0 });
  const emptyGroups = await collectUsageStatsAsync({ projectGroups: { p1: [] } });
  expectFields(emptyGroups, { ok: true, byProject: { p1: { totalTokens: 0, requests: 0 } } });
  const convDir = makeTempDir('agy-usage-dir-', t);
  const res = await collectUsageStatsAsync({ conversationsDir: convDir, conversationIds: ['cid-missing-1'] });
  expectFields(res, { ok: true, conversationCount: 1, globalTotalTokens: 0 });
});

test('git-exec handles non-ASCII/space cwd, marker detection, and porcelain/numstat parsing', async (t) => {
  const gitRoot = makeTempDir('agy-git-exec-测试 (1)-', t), gitDir = join(gitRoot, '.git');
  execFileSync('git', ['init', '-b', 'main', gitRoot], { stdio: 'ignore' });
  execFileSync('git', ['-C', gitRoot, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', gitRoot, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' }); fs.writeFileSync(join(gitRoot, 'a.txt'), 'hello\n');
  execFileSync('git', ['-C', gitRoot, 'add', 'a.txt'], { stdio: 'ignore' }); execFileSync('git', ['-C', gitRoot, 'commit', '-m', 'init'], { stdio: 'ignore' });
  equal((await execGitAsync(gitRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim(), 'main');
  equal(await execGitAsync(join(gitRoot, 'does-not-exist'), ['status']), null); equal(hasIndexLock(gitDir), false);
  fs.writeFileSync(join(gitDir, 'index.lock'), ''); equal(hasIndexLock(gitDir), true); equal(hasInProgressGitOp(gitDir), '');
  fs.writeFileSync(join(gitDir, 'MERGE_HEAD'), '0'.repeat(40)); equal(hasInProgressGitOp(gitDir), 'MERGE_HEAD');
  equal(normalizeNumstatPath('src/{old => new}/file.mjs'), 'src/new/file.mjs'); equal(normalizeNumstatPath('a.mjs => b.mjs'), 'b.mjs');
  const numstat = parseNumstatZ('3\t1\tsrc/a.mjs\x005\t0\t\x00old.mjs\x00new.mjs\x00');
  deepEqual(numstat, [{ path: 'src/a.mjs', added: 3, deleted: 1 }, { path: 'new.mjs', added: 5, deleted: 0 }]);
  const dirty = parsePorcelainDirtyFiles(' M src/a.mjs\0?? untracked.txt\0', new Map([['src/a.mjs', { added: 3, deleted: 1 }]]));
  deepEqual(dirty, [{ path: 'src/a.mjs', status: 'M', added: 3, deleted: 1 }, { path: 'untracked.txt', status: '?', added: 0, deleted: 0 }]);
});

test('core/install/state recovers from corrupt install-state.json via base/backup dirs in isolated HOME', (t) => {
  const fakeHome = makeTempDir('agy-state-home-', t), stateDir = join(fakeHome, '.gemini', 'antigravity', 'anti-claude');
  const baseDir = join(stateDir, 'base'), backupDir = join(stateDir, 'backup'); ensureDir(baseDir); ensureDir(backupDir);
  fs.writeFileSync(join(baseDir, 'custom.css'), '/* base */\n'); fs.writeFileSync(join(backupDir, 'custom.css'), '/* user backup */\n');
  fs.writeFileSync(join(stateDir, 'install-state.json'), '{corrupt json');
  const script = `
    import assert from 'node:assert/strict';
    import { loadState } from './core/install/state.mjs';
    const recovered = loadState();
    assert.ok(recovered && recovered.files['custom.css'].existedBefore === true);
    assert.ok(recovered.files['custom.css'].deployedSha.length === 64);
    console.log('RECOVERED_OK');
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: REPO, env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome,
    APPDATA: join(fakeHome, 'AppData', 'Roaming'), LOCALAPPDATA: join(fakeHome, 'AppData', 'Local'), ANTI_CLAUDE_NO_LAUNCHD: '1' }, encoding: 'utf8',
    windowsHide: true });
  match(out, /RECOVERED_OK/);
  const corruptCopies = fs.readdirSync(stateDir).filter((f) => f.startsWith('install-state.corrupt-')); equal(corruptCopies.length, 1);
});

test('studio/build helpers: stripBlock edge cases, and prebuilt PWA fast-path', async (t) => {
  equal(stripBlock('plain content\n', '/*B*/', '/*E*/'), 'plain content\n'); equal(stripBlock('/*E*/ middle /*B*/', '/*B*/', '/*E*/'), '/*E*/ middle /*B*/');
  equal(stripBlock('before\n\n/*B*/\nold\n/*E*/\n\nafter', '/*B*/', '/*E*/'), 'before\n\nafter\n');
  equal(stripBlock('before\n\n/*B*/\nold\n/*E*/\n', '/*B*/', '/*E*/'), 'before\n');
  const tmpRoot = makeTempDir('agy-build-unit-', t), prebuiltDir = join(tmpRoot, 'prebuilt-dist'); ensureDir(prebuiltDir);
  const fixtureFiles = { 'index.html': '<!doctype html><html><body>ok</body></html>\n', 'app.js': 'globalThis.__prebuiltPwa = true;\n',
    'styles.css': 'body { margin: 0; }\n', 'manifest.webmanifest': '{"name":"AGY"}\n', 'sw.js': "const CACHE_NAME = 'maga-remote-shell-test';\n" };
  for (const [name, content] of Object.entries(fixtureFiles)) { fs.writeFileSync(join(prebuiltDir, name), content); }
  const prevPrebuiltEnv = process.env.MAGA_USE_PREBUILT; process.env.MAGA_USE_PREBUILT = '1';
  try {
    const res = await buildRemotePwa({ outDir: prebuiltDir, allowPrebuilt: true }); expectFields(res, { ok: true, prebuilt: true });
    equal(res.outDir, prebuiltDir);
    for (const [name, content] of Object.entries(fixtureFiles)) { equal(res.files[name], Buffer.byteLength(content, 'utf8')); }
  } finally {
    if (prevPrebuiltEnv === undefined) delete process.env.MAGA_USE_PREBUILT; else process.env.MAGA_USE_PREBUILT = prevPrebuiltEnv;
  }
});

test('core/shared/codex-process.mjs: executable resolution, win32 cmd shim quoting, pid liveness & process tree kill', async () => {
  equal(DEFAULT_KILL_GRACE_MS, 1500);
  equal(resolveCodexExecutable('codex', { platform: 'darwin', env: { CODEX_BIN: '/opt/bin/codex' } }), '/opt/bin/codex');
  equal(resolveCodexExecutable('/custom/codex', { platform: 'darwin', env: { CODEX_BIN: '/opt/bin/codex' } }), '/custom/codex');
  const fakeExe = 'C:\\Users\\Dev\\AppData\\Local\\Programs\\codex\\codex.exe';
  const fakeCmd = 'C:\\Users\\Dev Name\\AppData\\Roaming\\npm\\codex.cmd', mockFsExe = { existsSync: (p) => p === fakeExe };
  equal(resolveCodexExecutable('codex', { platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\Dev\\AppData\\Local', APPDATA: 'C:\\Users\\Dev\\AppData\\Roaming',
    PATH: '' }, fsMod: mockFsExe }), fakeExe);
  const directSpec = resolveCodexSpawnSpec('codex', ['exec', 'hi'], { platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\Dev\\AppData\\Local', PATH: '' },
    fsMod: mockFsExe });
  equal(directSpec.usedCmdShim, false); equal(directSpec.command, fakeExe);
  const mockFsCmd = { existsSync: (p) => p === fakeCmd };
  const shimSpec = resolveCodexSpawnSpec('codex', ['review', '--prompt', 'hello "world" & ok'], { platform: 'win32', env: {
    APPDATA: 'C:\\Users\\Dev Name\\AppData\\Roaming', ComSpec: 'C:\\Windows\\System32\\cmd.exe', PATH: '' }, fsMod: mockFsCmd });
  expectFields(shimSpec, { usedCmdShim: true, command: 'C:\\Windows\\System32\\cmd.exe' }); equal(shimSpec.spawnOptsPatch.windowsVerbatimArguments, true);
  equal(shimSpec.args[0], '/d'); match(shimSpec.args[3], /codex\.cmd/); equal(defaultIsPidAlive(-1), false); equal(defaultIsPidAlive(0), false);
  equal(defaultIsPidAlive(1234, () => {}), true);
  equal(defaultIsPidAlive(1234, () => { const e = new Error('eperm'); e.code = 'EPERM'; throw e; }), true);
  equal(defaultIsPidAlive(1234, () => { const e = new Error('esrch'); e.code = 'ESRCH'; throw e; }), false);
  deepEqual(await killProcessTree(0), { killed: false, reason: 'invalid_pid' });
  const goneRes = await killProcessTree(4242, { platform: 'darwin', killFn: () => { const e = new Error('gone'); e.code = 'ESRCH'; throw e; } });
  deepEqual(goneRes, { killed: true, method: 'already_exited' });
  const signals = [], fakeChild = new EventEmitter();
  const termPromise = killProcessTree(4243, { platform: 'darwin', child: fakeChild, killGraceMs: 500, killFn: (target, sig) => signals.push([target, sig]) });
  fakeChild.emit('close'); deepEqual(await termPromise, { killed: true, method: 'sigterm_group' }); deepEqual(signals, [[-4243, 'SIGTERM']]);
  const escalSignals = [];
  const escalRes = await killProcessTree(4244, { platform: 'darwin', killGraceMs: 1, killFn: (target, sig) => escalSignals.push([target, sig]) });
  expectFields(escalRes, { killed: true, method: 'sigkill_escalation' }); deepEqual(escalSignals, [[-4244, 'SIGTERM'], [-4244, 'SIGKILL']]);
  const winRes = await killProcessTree(5555, { platform: 'win32', spawnFn: () => { const proc = new EventEmitter(); queueMicrotask(() => proc.emit('close', 0));
  return proc; } });
  deepEqual(winRes, { killed: true, method: 'taskkill', code: 0 });
});

test('core/shared/git-workflow-core.mjs: repo discovery, context, policy resolution & local guardrail validation', (t) => {
  ok(PROTECTED_BRANCHES.has('main')); ok(VALID_WORKFLOW_MODES.includes('worktree-only')); equal(gitExecEnv().GIT_OPTIONAL_LOCKS, '0');
  const tmp = makeTempDir('agy-git-core-', t); equal(getDefaultStateDir(join(tmp, 'st')), path.resolve(tmp, 'st'));
  const plainDir = join(tmp, 'plain'); ensureDir(plainDir); equal(findNearestGitCandidateDir(plainDir).hasGitHint, false);
  equal(resolveGitContext(plainDir), null);
  const futureFile = join(plainDir, 'nested', 'new.txt'); equal(isInsideDir(futureFile, plainDir), true); equal(isInsideDir(tmp, plainDir), false);
  equal(resolveExistingPrefixRealpath(futureFile), join(plainDir, 'nested', 'new.txt'));
  const repoDir = join(tmp, 'repo-main'), wtDir = join(tmp, 'repo-wt'); initGitRepo(repoDir);
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-b', 'feat/core-test', wtDir, 'main'], { stdio: 'ignore' });
  const mainDetail = resolveGitContextDetailed(repoDir); equal(mainDetail.error, null); expectFields(mainDetail.ctx, { branch: 'main', isLinkedWorktree: false });
  const wtCtx = resolveGitContext(wtDir); expectFields(wtCtx, { branch: 'feat/core-test', isLinkedWorktree: true });
  equal(wtCtx.commonDirKey, mainDetail.ctx.commonDirKey);
  const missingPol = readWorkflowPolicy({ stateDir: join(tmp, 'empty-state') }); equal(missingPol.defaultMode, 'observe');
  const corruptPath = join(tmp, 'corrupt.json'); fs.writeFileSync(corruptPath, '{bad json');
  equal(readWorkflowPolicy({ policyFile: corruptPath }).defaultMode, 'observe');
  const validPolPath = join(tmp, 'policy.json');
  fs.writeFileSync(validPolPath, JSON.stringify({ defaultMode: 'protect-main', blockPushTags: true, projects: { [mainDetail.ctx.commonDirKey]: {
    mode: 'worktree-only', localOnlyPaths: ['AGENTS.md'] } } }));
  const loadedPol = readWorkflowPolicy({ policyFile: validPolPath }); expectFields(loadedPol, { defaultMode: 'protect-main', blockPushTags: true });
  const eff = resolveEffectiveProjectPolicy(wtCtx, loadedPol); expectFields(eff, { mode: 'worktree-only', localOnlyPaths: ['AGENTS.md'] });
  const otherRepo = join(tmp, 'other-repo'); initGitRepo(otherRepo);
  const otherCtx = resolveGitContext(otherRepo), localOpts = { isLocalRepoHook: true, localRepoRoot: repoDir };
  equal(resolveLocalHookCommonDirKey(localOpts), mainDetail.ctx.commonDirKey); equal(isForeignRepoForLocalHook(wtCtx, localOpts), false);
  equal(isForeignRepoForLocalHook(otherCtx, localOpts), true); equal(hasValidLocalGuardrail(repoDir), false); ensureDir(join(repoDir, '.agents', 'hooks'));
  const localHookScript = join(repoDir, '.agents', 'hooks', 'guard.mjs');
  fs.writeFileSync(localHookScript, '// delegates to studio/plugin/maga-git-workflow/hooks/git-guard.mjs\n');
  fs.writeFileSync(join(repoDir, '.agents', 'hooks.json'), JSON.stringify({ 'maga-git-guardrail': { PreToolUse: [{ hooks: [{
    command: 'node ./hooks/guard.mjs' }] }] } }));
  equal(hasValidLocalGuardrail(repoDir), true); fs.writeFileSync(localHookScript, 'console.log("noop");\n'); equal(hasValidLocalGuardrail(repoDir), false);
});
