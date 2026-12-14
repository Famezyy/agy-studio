import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { REPO } from '../helpers/repo.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';
import { getSafeCid, SAFE_CID_RE, sha1Short } from '../../core/shared/cid.mjs';
import { readJsonSafe, renameWithWinRetry, writeAtomicUtf8, writeJsonAtomic } from '../../core/shared/fs-atomic.mjs';
import { findGitRootsNoSpawn, resolveCommonGitDir, resolveCommonGitDirAsync, verifyLinkedWorktree } from '../../core/shared/git-paths.mjs';
import { redactSensitiveText } from '../../core/shared/redact.mjs';
import {
  getDatabaseSync,
  inspectSqliteFiles,
  isUncOrWslSqlitePath,
  isWinNonAsciiSqlitePath,
  needsTempCopyForSqlite,
  withReadOnlyDb,
  withReadOnlySqlite,
} from '../../core/shared/sqlite.mjs';
import { readTranscriptSnapshot, readTranscriptTailMap } from '../../core/daemon/stores/transcript-store.mjs';
import { fetchBaseWorktreeListAsync, readBranchStatus, readGitRef, readGitStatus } from '../../core/daemon/stores/git-service.mjs';
import { iterateTranscript, parseTranscriptLine, readTranscriptTail, readTranscriptTailSync, stripThinking, transcriptPaths } from '../../core/shared/transcript.mjs';
import {
  ALLOWED_MEDIA_MIMES,
  MAX_MEDIA_B64_ITEM,
  MAX_MEDIA_B64_TOTAL,
  MAX_MEDIA_ITEMS,
  PROTOCOL_VERSION,
  REMOTE_WRITE_ACTIONS,
  SILENT_RESUME_PROMPT,
  SILENT_RESUME_SENTINEL,
  isSafeNonTurboPreset,
  isTurboPreset,
  validateMediaItems,
} from '../../remote/shared/protocol.mjs';
import { buildRemotePwa, stripBlock } from '../../studio/build.mjs';
import { RPC_CONTRACT } from '../../studio/shared/rpc-contract.mjs';
import { HOOK_CORE_MANIFEST } from '../../studio/hook-core/manifest.mjs';

const {
  execGitAsync,
  hasInProgressGitOp,
  hasIndexLock,
  normalizeNumstatPath,
  parseNumstatZ,
  parsePorcelainDirtyFiles,
} = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'git-exec.mjs')).href);

const { collectUsageStatsAsync } = await import(
  pathToFileURL(path.join(REPO, 'core', 'daemon', 'services', 'usage-service.mjs')).href
);

const { createCompactController } = await import(
  pathToFileURL(path.join(REPO, 'user', 'src', 'modules', 'compact-controller.mjs')).href
);

const root = fileURLToPath(new URL('../../', import.meta.url));
const realpath = fs.realpathSync.native || fs.realpathSync;

function tempDir(t) {
  const dir = realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'wave2-core-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

async function collect(iterable) {
  const entries = [];
  for await (const entry of iterable) entries.push(entry);
  return entries;
}

test('CID validation prevents path traversal and hashes preserve the requested width', () => {
  assert.equal(getSafeCid('  conv_123-A  '), 'conv_123-A');
  for (const cid of ['../other', 'C:\\secret', 'a/bb', 'foo.json', 'abc', '', 1234, null, 'x'.repeat(129)]) {
    assert.equal(getSafeCid(cid), '');
  }
  assert.equal(SAFE_CID_RE.test('A'.repeat(128)), true);
  assert.equal(sha1Short('abc'), 'a9993e364706');
  assert.equal(sha1Short('abc', 16), 'a9993e364706816a');
  assert.notEqual(sha1Short(0), sha1Short(''));
});

test('atomic UTF-8 and JSON writes replace contents and clean up on failure', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'nested', 'state.json');
  assert.equal(readJsonSafe(file, 'missing'), 'missing');
  writeAtomicUtf8(file, 'invalid');
  assert.equal(readJsonSafe(file, 'invalid-json'), 'invalid-json');
  writeJsonAtomic(file, { value: '测试' }, { mode: 0o600 });
  assert.deepEqual(readJsonSafe(file), { value: '测试' });
  assert.equal(fs.readFileSync(file, 'utf8').at(-1), '\n');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.throws(() => writeAtomicUtf8(path.dirname(file), 'cannot replace a directory'));
  assert.deepEqual(fs.readdirSync(dir), ['nested']);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['state.json']);
});

test('Windows rename retries EPERM, EBUSY and EACCES with bounded backoff', () => {
  const transient = ['EPERM', 'EBUSY', 'EACCES'];
  const delays = [];
  let calls = 0;
  renameWithWinRetry('src', 'dest', {
    platform: 'win32',
    renameFn: (src, dest) => {
      assert.deepEqual([src, dest], ['src', 'dest']);
      const code = transient[calls++];
      if (code) throw Object.assign(new Error(code), { code });
    },
    sleepFn: (ms) => delays.push(ms),
  });
  assert.equal(calls, 4);
  assert.deepEqual(delays, [20, 30, 45]);
  for (const [platform, code, expected] of [['win32', 'ENOENT', 1], ['darwin', 'EBUSY', 1], ['win32', 'EPERM', 2]]) {
    calls = 0;
    const error = Object.assign(new Error(code), { code });
    assert.throws(() => renameWithWinRetry('src', 'dest', {
      platform, maxAttempts: 2, sleepFn() {}, renameFn() { calls += 1; throw error; },
    }), (thrown) => thrown === error);
    assert.equal(calls, expected);
  }
});

test('redaction removes tokens, embedded credentials and private key bodies', () => {
  const syntheticKey = ['sk', 'fakeABCDEFGHIJKLMNOPQRSTUVWXYZ'].join('-');
  const pemBegin = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
  const pemEnd = ['-----END', 'PRIVATE KEY-----'].join(' ');
  const raw = [
    'token=placeholder-token', 'Bearer aaaabbbbbccccdddd',
    'https://user:pass@example.test/path', `key ${syntheticKey}`,
    `${pemBegin}\nexample-private-body\n${pemEnd}`,
  ].join('\n');
  assert.equal(redactSensitiveText(raw), [
    'token=[REDACTED]', 'Bearer [REDACTED_TOKEN]', 'https://[REDACTED]@example.test/path',
    'key [REDACTED_TOKEN]', '[REDACTED_KEY]',
  ].join('\n'));
  assert.equal(redactSensitiveText('normal status'), 'normal status');
});

test('SQLite reads active WAL and closes connections even when the callback throws', (t) => {
  const dbPath = path.join(tempDir(t), 'conversation #1.db');
  const DatabaseSync = getDatabaseSync();
  const writer = new DatabaseSync(dbPath);
  try {
    writer.exec("CREATE TABLE sample (name TEXT); INSERT INTO sample VALUES ('idle');");
    assert.equal(inspectSqliteFiles(dbPath).hasSidecars, false);
    assert.equal(withReadOnlyDb(dbPath, (db) => db.prepare('SELECT count(*) AS count FROM sample').get().count), 1);
    assert.equal(inspectSqliteFiles(dbPath).hasSidecars, false);

    fs.writeFileSync(`${dbPath}-journal`, '');
    assert.equal(inspectSqliteFiles(dbPath).hasSidecars, true);
    assert.throws(() => withReadOnlyDb(dbPath, () => {}, { walTolerant: false }), /sqlite_sidecars_present/);
    fs.unlinkSync(`${dbPath}-journal`);
    writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO sample VALUES ('active');");
    assert.ok(fs.existsSync(`${dbPath}-wal`));
    assert.ok(fs.existsSync(`${dbPath}-shm`));
    assert.equal(inspectSqliteFiles(dbPath).hasSidecars, true);
    const failure = new Error('callback failure');
    let captured;
    let callbacks = 0;
    assert.throws(() => withReadOnlyDb(dbPath, (db) => {
      captured = db;
      callbacks += 1;
      assert.equal(db.prepare('SELECT count(*) AS count FROM sample').get().count, 2);
      assert.throws(() => db.exec("INSERT INTO sample VALUES ('blocked')"), /readonly/i);
      throw failure;
    }, { timeoutMs: 45 }), (error) => error === failure);
    assert.equal(callbacks, 1);
    assert.throws(() => captured.prepare('SELECT 1'), /not open|closed/i);
  } finally {
    writer.close();
  }
  assert.throws(() => withReadOnlyDb(path.join(path.dirname(dbPath), 'missing.db'), () => {}), /unable to open|ENOENT/i);
  assert.throws(
    () => withReadOnlyDb(path.join(path.dirname(dbPath), 'missing.db'), () => {}, { tempCopyFallback: false }),
    /unable to open/i
  );
});

test('SQLite unified helper handles UNC/WSL eager temp-copy, win32 non-ASCII lazy classification, forceTempCopy, and -journal sidecar cleanup', (t) => {
  assert.equal(isUncOrWslSqlitePath('\\\\server\\share\\a.db'), true);
  assert.equal(isUncOrWslSqlitePath('//server/share/a.db'), true);
  assert.equal(isUncOrWslSqlitePath('/mnt/c/Users/dev/a.db'), true);
  assert.equal(isUncOrWslSqlitePath('C:\\Users\\dev\\a.db'), false);
  assert.equal(isWinNonAsciiSqlitePath('C:\\Users\\测试\\a.db', 'win32'), true);
  assert.equal(isWinNonAsciiSqlitePath('C:\\Users\\dev\\a.db', 'win32'), false);
  assert.equal(isWinNonAsciiSqlitePath('C:\\Users\\测试\\a.db', 'darwin'), false);
  assert.equal(isWinNonAsciiSqlitePath('\\\\server\\测试\\a.db', 'win32'), false);
  assert.equal(needsTempCopyForSqlite('\\\\server\\share\\a.db', { platform: 'win32' }), true);
  assert.equal(needsTempCopyForSqlite('//server/share/a.db'), true);
  assert.equal(needsTempCopyForSqlite('/mnt/c/Users/dev/a.db'), true);
  assert.equal(needsTempCopyForSqlite('C:\\Users\\测试\\a.db', { platform: 'win32' }), false);
  assert.equal(needsTempCopyForSqlite('C:\\Users\\测试\\a.db', { platform: 'darwin' }), false);
  assert.equal(needsTempCopyForSqlite('/tmp/local.db', { forceTempCopy: true }), true);

  const dir = tempDir(t);
  const customTmpDir = path.join(dir, 'sq-tmp');
  fs.mkdirSync(customTmpDir, { recursive: true });
  const dbPath = path.join(dir, 'journaled.db');
  const DatabaseSync = getDatabaseSync();
  const writer = new DatabaseSync(dbPath);
  try {
    writer.exec("CREATE TABLE items (name TEXT); INSERT INTO items VALUES ('ok');");
  } finally {
    writer.close();
  }
  fs.writeFileSync(`${dbPath}-journal`, '');

  let openedPath = '';
  class SpyDatabaseSync extends DatabaseSync {
    constructor(loc, opts) {
      openedPath = String(loc);
      super(loc, opts);
    }
  }
  const count = withReadOnlyDb(
    dbPath,
    (db) => db.prepare('SELECT count(*) AS count FROM items').get().count,
    { forceTempCopy: true, tmpDir: customTmpDir, DatabaseSyncImpl: SpyDatabaseSync }
  );
  assert.equal(count, 1);
  assert.equal(path.dirname(openedPath), customTmpDir);
  assert.deepEqual(fs.readdirSync(customTmpDir), [], 'temp-copy DB and -wal/-shm/-journal sidecars must be cleaned up');

  const countAlias = withReadOnlySqlite(
    dbPath,
    (db) => db.prepare('SELECT count(*) AS count FROM items').get().count,
    { forceTempCopy: true, tmpDir: customTmpDir }
  );
  assert.equal(countAlias, 1);
  assert.deepEqual(fs.readdirSync(customTmpDir), []);
});

test('SQLite temp-copy skips stale -shm, recovers hot -journal read-write without mutating live DB, and defaults to unc fallback', (t) => {
  const dir = tempDir(t);
  const customTmpDir = path.join(dir, 'sq-tmp');
  fs.mkdirSync(customTmpDir, { recursive: true });
  const DatabaseSync = getDatabaseSync();

  // 1. Stale/corrupt -shm alongside active -wal: temp-copy skips -shm and SQLite rebuilds it cleanly
  const walLivePath = path.join(dir, 'wal-live.db');
  const walSnapPath = path.join(dir, 'wal-stale-shm.db');
  const walWriter = new DatabaseSync(walLivePath);
  try {
    walWriter.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE kv (k TEXT, v TEXT); INSERT INTO kv VALUES ('a', 'from_wal');");
    fs.copyFileSync(walLivePath, walSnapPath);
    fs.copyFileSync(`${walLivePath}-wal`, `${walSnapPath}-wal`);
    // Poison -shm with garbage bytes to prove temp-copy skips copying -shm
    fs.writeFileSync(`${walSnapPath}-shm`, Buffer.alloc(32768, 0xff));
  } finally {
    walWriter.close();
  }

  let shmExistedAtOpen = null;
  let tempOpenReadOnly = null;
  class TempCopySpyDb extends DatabaseSync {
    constructor(loc, opts) {
      shmExistedAtOpen = fs.existsSync(`${loc}-shm`);
      tempOpenReadOnly = opts?.readOnly;
      super(loc, opts);
    }
  }
  const walVal = withReadOnlyDb(
    walSnapPath,
    (db) => db.prepare("SELECT v FROM kv WHERE k = 'a'").get()?.v,
    { forceTempCopy: true, tmpDir: customTmpDir, DatabaseSyncImpl: TempCopySpyDb }
  );
  assert.equal(walVal, 'from_wal');
  assert.equal(shmExistedAtOpen, false, 'withTempCopyDb must NOT copy stale -shm sidecar');
  assert.equal(tempOpenReadOnly, false, 'disposable temp copy must open readOnly: false for recovery/-shm rebuild');
  assert.deepEqual(fs.readdirSync(customTmpDir), [], 'all temp-copy files (-db/-wal/-shm/-journal) must be removed in finally');

  // 2. Genuine hot rollback -journal: temp-copy recovers cleanly while live DB + -journal stay untouched
  const hotSrcPath = path.join(dir, 'hot-src.db');
  const hotDbPath = path.join(dir, 'hot-crash.db');
  const hotWriter = new DatabaseSync(hotSrcPath);
  try {
    hotWriter.exec('PRAGMA page_size = 4096; PRAGMA cache_size = 1; PRAGMA journal_mode = DELETE;');
    hotWriter.exec("CREATE TABLE items (name TEXT, pad BLOB); INSERT INTO items VALUES ('committed', zeroblob(4096));");
    hotWriter.exec('BEGIN IMMEDIATE;');
    hotWriter.exec("INSERT INTO items VALUES ('uncommitted', randomblob(16384));");
    assert.ok(fs.existsSync(`${hotSrcPath}-journal`) && fs.statSync(`${hotSrcPath}-journal`).size > 0, 'fixture must create a hot rollback journal');
    fs.copyFileSync(hotSrcPath, hotDbPath);
    fs.copyFileSync(`${hotSrcPath}-journal`, `${hotDbPath}-journal`);
    hotWriter.exec('ROLLBACK;');
  } finally {
    hotWriter.close();
  }
  const origHotDbBytes = fs.readFileSync(hotDbPath);
  const origHotJournalBytes = fs.readFileSync(`${hotDbPath}-journal`);

  // Confirm the fixture genuinely fails under readOnly: true (proving readOnly: false temp-copy recovery is required)
  const roProbe = new DatabaseSync(hotDbPath, { readOnly: true });
  try {
    assert.throws(() => roProbe.prepare('SELECT name FROM items').all(), /readonly/i);
  } finally {
    roProbe.close();
  }

  const recoveredNames = withReadOnlyDb(
    hotDbPath,
    (db) => db.prepare('SELECT name FROM items ORDER BY name').all().map((r) => r.name),
    { forceTempCopy: true, tmpDir: customTmpDir }
  );
  assert.deepEqual(recoveredNames, ['committed'], 'temp-copy must roll back hot -journal cleanly');
  assert.deepEqual(fs.readFileSync(hotDbPath), origHotDbBytes, 'live DB must never be mutated');
  assert.deepEqual(fs.readFileSync(`${hotDbPath}-journal`), origHotJournalBytes, 'live -journal must never be mutated');
  assert.deepEqual(fs.readdirSync(customTmpDir), [], 'all temp files must be cleaned up after hot-journal recovery');

  // 3. Local win32 non-ASCII paths open directly WITHOUT temp-copying when direct open works,
  //    and lazily fall back to withTempCopyDb only when direct open or retryable query fails.
  const nonAsciiPath = path.join(dir, '测试-win.db');
  const naWriter = new DatabaseSync(nonAsciiPath);
  try {
    naWriter.exec("CREATE TABLE t (n INT); INSERT INTO t VALUES (7);");
  } finally {
    naWriter.close();
  }
  const openedLocations = [];
  class LocationSpyDb extends DatabaseSync {
    constructor(loc, opts) {
      openedLocations.push({ loc: String(loc), readOnly: opts?.readOnly });
      super(loc, opts);
    }
  }
  // 3a. Direct open (immutable URI) succeeds with zero temp-copying
  const directImmutableVal = withReadOnlyDb(
    nonAsciiPath,
    (db) => db.prepare('SELECT n FROM t').get().n,
    { platform: 'win32', tmpDir: customTmpDir, DatabaseSyncImpl: LocationSpyDb }
  );
  assert.equal(directImmutableVal, 7);
  assert.equal(openedLocations.length, 1);
  assert.equal(openedLocations.at(-1).loc, `${pathToFileURL(nonAsciiPath).href}?immutable=1`);
  assert.equal(openedLocations.at(-1).readOnly, true);
  assert.deepEqual(fs.readdirSync(customTmpDir), []);

  // 3b. Direct open (non-immutable) receives the exact original non-ASCII path with zero temp-copying
  const directPlainVal = withReadOnlyDb(
    nonAsciiPath,
    (db) => db.prepare('SELECT n FROM t').get().n,
    { platform: 'win32', immutable: false, tmpDir: customTmpDir, DatabaseSyncImpl: LocationSpyDb }
  );
  assert.equal(directPlainVal, 7);
  assert.equal(openedLocations.at(-1).loc, nonAsciiPath);
  assert.equal(openedLocations.at(-1).readOnly, true);
  assert.deepEqual(fs.readdirSync(customTmpDir), []);

  // 3c. Lazy fallback when direct open throws on local win32 non-ASCII path
  const fallbackOpenAttempts = [];
  class FailingDirectOpenSpyDb extends DatabaseSync {
    constructor(loc, opts) {
      const s = String(loc);
      fallbackOpenAttempts.push({ loc: s, readOnly: opts?.readOnly });
      if (path.dirname(s) !== customTmpDir) {
        throw new Error('unable to open database file');
      }
      super(loc, opts);
    }
  }
  const lazyOpenFallbackVal = withReadOnlyDb(
    nonAsciiPath,
    (db) => {
      assert.throws(() => db.exec('INSERT INTO t VALUES (99)'), /readonly/i, 'temp-copy DB must enforce PRAGMA query_only = ON');
      return db.prepare('SELECT n FROM t').get().n;
    },
    { platform: 'win32', tmpDir: customTmpDir, DatabaseSyncImpl: FailingDirectOpenSpyDb }
  );
  assert.equal(lazyOpenFallbackVal, 7);
  assert.equal(fallbackOpenAttempts.length, 3, 'immutable URI -> direct path -> lazy temp-copy fallback');
  assert.equal(path.dirname(fallbackOpenAttempts.at(-1).loc), customTmpDir, 'lazy fallback must open temp copy in tmpDir');
  assert.equal(fallbackOpenAttempts.at(-1).readOnly, false);
  assert.deepEqual(fs.readdirSync(customTmpDir), []);

  // 3d. Lazy fallback when retryable query error happens during fn(db) on local win32 non-ASCII path
  const queryFallbackAttempts = [];
  class QueryFallbackSpyDb extends DatabaseSync {
    constructor(loc, opts) {
      const s = String(loc);
      queryFallbackAttempts.push(s);
      super(loc, opts);
      this.__openedLoc = s;
    }
  }
  const lazyQueryFallbackVal = withReadOnlyDb(
    nonAsciiPath,
    (db) => {
      if (path.dirname(db.__openedLoc) !== customTmpDir) {
        throw new Error('database is locked');
      }
      return db.prepare('SELECT n FROM t').get().n;
    },
    { platform: 'win32', tmpDir: customTmpDir, DatabaseSyncImpl: QueryFallbackSpyDb }
  );
  assert.equal(lazyQueryFallbackVal, 7);
  assert.equal(path.dirname(queryFallbackAttempts.at(-1)), customTmpDir);
  assert.deepEqual(fs.readdirSync(customTmpDir), []);

  // 3e. Non-retryable callback error on direct DB rethrows immediately without temp-copying
  const nonRetryableBefore = openedLocations.length;
  const appErr = new Error('callback app error');
  assert.throws(
    () => withReadOnlyDb(nonAsciiPath, () => { throw appErr; }, { platform: 'win32', tmpDir: customTmpDir, DatabaseSyncImpl: LocationSpyDb }),
    (err) => err === appErr
  );
  assert.equal(openedLocations.length, nonRetryableBefore + 1);
  assert.notEqual(path.dirname(openedLocations.at(-1).loc), customTmpDir);

  // 3f. WSL path still eagerly enters withTempCopyDb before attempting direct DbCtor open
  let wslDirectOpenCalled = false;
  class NeverDirectOpenDb {
    constructor() {
      wslDirectOpenCalled = true;
    }
  }
  assert.throws(
    () => withReadOnlyDb('/mnt/nonexistent-agy-test/a.db', () => {}, { tmpDir: customTmpDir, DatabaseSyncImpl: NeverDirectOpenDb }),
    /ENOENT/i
  );
  assert.equal(wslDirectOpenCalled, false, 'WSL path must eagerly attempt temp copy before invoking DbCtor');

  // 3g. walTolerant: false must still throw sqlite_sidecars_present on win32 non-ASCII paths before opening
  fs.writeFileSync(`${nonAsciiPath}-journal`, '');
  try {
    assert.throws(
      () => withReadOnlyDb(nonAsciiPath, () => {}, { platform: 'win32', walTolerant: false, tmpDir: customTmpDir }),
      /sqlite_sidecars_present/
    );
  } finally {
    fs.unlinkSync(`${nonAsciiPath}-journal`);
  }

  // 3h. Explicit tempCopyFallback: false never temp-copies even when direct open throws
  const optOutAttempts = [];
  class FailingOptOutSpyDb extends DatabaseSync {
    constructor(loc, opts) {
      optOutAttempts.push(String(loc));
      throw new Error('unable to open database file');
    }
  }
  assert.throws(
    () => withReadOnlyDb(nonAsciiPath, () => {}, {
      tempCopyFallback: false,
      platform: 'win32',
      tmpDir: customTmpDir,
      DatabaseSyncImpl: FailingOptOutSpyDb,
    }),
    /unable to open/i
  );
  assert.ok(optOutAttempts.every((loc) => path.dirname(loc) !== customTmpDir), 'tempCopyFallback: false must never temp-copy even on error');
  assert.deepEqual(fs.readdirSync(customTmpDir), []);
});

test('transcript readers preserve UTF-8 and offsets while dropping private reasoning', async (t) => {
  const brainDir = tempDir(t);
  assert.equal(transcriptPaths('../escape', { brainDir }), null);
  const { full, compact } = transcriptPaths('conv-1', { brainDir });
  assert.equal(compact, path.join(brainDir, 'conv-1', '.system_generated', 'logs', 'transcript.jsonl'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const first = JSON.stringify({ type: 'USER_INPUT', content: '继续推进', thought: 'hidden' });
  const last = JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'done', thinking: 'hidden', detail: [{ rawThinking: 'hidden', status: 1 }] });
  const middle = 'truncated-json\n{"type":"THINKING","content":"secret"}\n';
  fs.writeFileSync(full, `${first}\r\n${middle}${last}`);
  const entries = [{ type: 'USER_INPUT', content: '继续推进' }, { type: 'PLANNER_RESPONSE', content: 'done', detail: [{ status: 1 }] }];
  assert.equal(parseTranscriptLine('[]'), null);
  assert.equal(parseTranscriptLine('broken'), null);
  const original = { nested: { thought: 1, rawThinking: 2, message: 'safe' }, thinking: 'private' };
  assert.deepEqual(stripThinking(original), { nested: { message: 'safe' } });
  assert.equal(original.thinking, 'private');
  assert.deepEqual(readTranscriptTailSync(full), entries);
  assert.deepEqual(await readTranscriptTail(full), entries);
  assert.deepEqual(readTranscriptTailSync(full, { maxLines: 1 }), entries.slice(-1));
  assert.deepEqual(await readTranscriptTail(full, { maxBytes: Buffer.byteLength(last) }), entries.slice(-1));
  assert.deepEqual(readTranscriptTailSync(full, { maxBytes: 16 }), []);
  assert.deepEqual(await readTranscriptTail(compact), []);
  assert.deepEqual(await collect(iterateTranscript(compact)), []);
  assert.deepEqual(await collect(iterateTranscript(full)), entries);
  assert.deepEqual(await collect(iterateTranscript(full, { fromByte: Buffer.byteLength(`${first}\r\n${middle}`) })), entries.slice(-1));
  assert.deepEqual(await collect(iterateTranscript(full, { fromByte: Buffer.byteLength(first) - 15 })), entries.slice(-1));
  const controller = new AbortController();
  const stream = iterateTranscript(full, { signal: controller.signal });
  assert.deepEqual((await stream.next()).value, entries[0]);
  controller.abort();
  await assert.rejects(stream.next(), { name: 'AbortError' });
});

test('transcript store handles clipped UTF-8, corrupt rows, private fields, replacement and fresh evidence', (t) => {
  const file = path.join(tempDir(t), '对话.jsonl');
  const row = '{"step_index":2,"content":"中文","detail":{"rawThinking":"hidden"}}\r\n';
  fs.writeFileSync(file, 'broken\n{"type":"THINKING"}\n' + row);
  const tail = readTranscriptSnapshot(file);
  assert.deepEqual(tail.entries, [{ step_index: 2, content: '中文', detail: {} }]);
  assert.equal(readTranscriptSnapshot(file), tail);
  assert.notEqual(readTranscriptSnapshot(file, { fresh: true }), tail);
  assert.deepEqual([...readTranscriptTailMap(file, Buffer.byteLength(row)).values()], tail.entries);
  assert.equal(readTranscriptTailMap(file, Buffer.byteLength(row) - 1).size, 0);
  fs.appendFileSync(file, '{"step_index":3,"content":"pending"}');
  assert.equal(readTranscriptSnapshot(file, { maxLines: 1 }).entries[0].step_index, 3);
  assert.deepEqual(readTranscriptSnapshot(file, { completeLinesOnly: true }).entries, tail.entries);
  const replacement = file + '.next';
  fs.writeFileSync(replacement, fs.readFileSync(file, 'utf8').replace('中文', '替换'));
  const before = readTranscriptSnapshot(file);
  fs.utimesSync(replacement, before.stat.atime, before.stat.mtime);
  fs.renameSync(replacement, file);
  assert.equal(readTranscriptSnapshot(file).entries[0].content, '替换');
  fs.unlinkSync(file);
  assert.equal(readTranscriptSnapshot(file), null);
});

test('Git store refreshes worktree identity and HEAD and counts a Unicode rename once', async (t) => {
  const dir = tempDir(t);
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'initial\n');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-m', 'initial');
  const first = await fetchBaseWorktreeListAsync(dir);
  assert.equal(first.entries[0].branch, 'main');
  const head = await readGitRef(dir, 'HEAD');
  git(dir, 'switch', '-c', 'feat/测试');
  git(dir, 'mv', 'a.txt', '新 名.txt');
  const status = await readGitStatus(dir);
  assert.deepEqual(status.files, [{ path: '新 名.txt', oldPath: 'a.txt', status: 'R' }]);
  const overview = await readBranchStatus(dir, execGitAsync);
  assert.deepEqual(overview, { branch: 'feat/测试', files: status.files });
  git(dir, 'commit', '-m', 'rename');
  const fresh = await fetchBaseWorktreeListAsync(dir, { force: true });
  assert.equal(fresh.entries[0].branch, 'feat/测试');
  assert.notEqual(fresh.entries[0].head, head);
  assert.equal(fresh.entries[0].head, await readGitRef(dir, 'HEAD'));
  git(dir, 'switch', '--detach');
  assert.equal((await readBranchStatus(dir, execGitAsync)).branch, 'HEAD');
});

test('Git path helpers resolve real linked worktrees from nested paths', async (t) => {
  const dir = tempDir(t);
  const primary = path.join(dir, 'primary repo');
  const worktree = path.join(dir, 'linked tree');
  fs.mkdirSync(primary);
  git(primary, 'init', '-b', 'main');
  git(primary, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'fixture');
  git(primary, 'worktree', 'add', '-b', 'feature/fixture', worktree);
  const nested = path.join(worktree, 'src', 'nested');
  fs.mkdirSync(nested, { recursive: true });
  assert.equal(resolveCommonGitDir(primary).isLinkedWorktree, false);
  const roots = resolveCommonGitDir(nested);
  assert.equal(roots.topLevel, realpath(worktree));
  assert.equal(roots.mainRoot, primary);
  assert.equal(roots.commonDir, realpath(path.join(primary, '.git')));
  assert.deepEqual(roots, await resolveCommonGitDirAsync(nested));
  assert.deepEqual(roots, findGitRootsNoSpawn(nested));
  assert.ok(verifyLinkedWorktree(roots));
  fs.writeFileSync(path.join(roots.gitDir, 'gitdir'), path.join(primary, '.git'));
  assert.equal(verifyLinkedWorktree(roots), false);
});

test('Git reverse links compare native Windows paths case-insensitively and reject foreign links', () => {
  const commonDir = 'C:\\Project Files\\Main\\.git';
  const gitDir = `${commonDir}\\worktrees\\feature`;
  const topLevel = 'C:\\Work Trees\\Feature';
  const roots = { commonDir, gitDir, topLevel, isLinkedWorktree: true };
  const short = 'c:\\WORKTR~1\\FEATURE\\.git';
  const symlink = 'C:\\Aliases\\worktree.git';
  const canonical = `${topLevel}\\.git`;
  const aliases = new Map([[short, canonical.toUpperCase()], [symlink, 'C:\\Other\\Worktree\\.git']]);
  const fakeRealpath = () => { assert.fail('native realpath is required'); };
  fakeRealpath.native = (p) => aliases.get(p) || p;
  let backlink = short;
  const fsImpl = {
    readFileSync(file) { assert.equal(file, `${gitDir}\\gitdir`); return `${backlink}\n`; },
    realpathSync: fakeRealpath,
  };
  const options = { fsImpl, platform: 'win32' };
  assert.equal(verifyLinkedWorktree(roots, options), true);
  backlink = symlink;
  assert.equal(verifyLinkedWorktree(roots, options), false);
  aliases.set(gitDir, 'C:\\Other\\worktrees\\feature');
  backlink = short;
  assert.equal(verifyLinkedWorktree(roots, options), false);
});

test('Remote protocol models fail closed and media validation enforces every limit', () => {
  assert.equal(PROTOCOL_VERSION, 'maga-remote/1');
  assert.equal(SILENT_RESUME_SENTINEL, '\u2063\u200B\u2063');
  assert.ok(SILENT_RESUME_PROMPT.startsWith(SILENT_RESUME_SENTINEL));
  assert.ok(REMOTE_WRITE_ACTIONS.has('convo.send') && REMOTE_WRITE_ACTIONS.has('file.prepareUpload'));
  assert.throws(() => REMOTE_WRITE_ACTIONS.add('test.mutate'), TypeError);
  assert.equal(ALLOWED_MEDIA_MIMES.size, 4);
  for (const preset of [1, 2, ' 1 ', '02']) assert.equal(isSafeNonTurboPreset(preset), true);
  for (const preset of [null, undefined, true, 3, '1.0', '0x1', [1], Symbol('unknown')]) assert.equal(isTurboPreset(preset), true);
  const item = { mimeType: ' IMAGE/PNG ', dataBase64: ' abcd ' };
  assert.deepEqual(validateMediaItems([item]), { ok: true, items: [{ mimeType: 'image/png', dataBase64: 'abcd', name: 'remote-image.png' }] });
  assert.deepEqual(validateMediaItems(null), { ok: true, items: [] });
  const invalid = [
    [{}, 'invalid_media'], [[null], 'invalid_media_item'], [[{ ...item, mimeType: 'text/plain' }], 'unsupported_media_mime'],
    [[{ ...item, dataBase64: '😸' }], 'invalid_media_data'], [Array(MAX_MEDIA_ITEMS + 1).fill(item), 'too_many_media_items'],
    [[{ ...item, dataBase64: 'a'.repeat(MAX_MEDIA_B64_ITEM + 1) }], 'invalid_media_data'],
    [Array(3).fill({ ...item, dataBase64: 'a'.repeat(Math.floor(MAX_MEDIA_B64_TOTAL / 3) + 1) }), 'media_payload_too_large'],
  ];
  for (const [value, error] of invalid) assert.deepEqual(validateMediaItems(value), { ok: false, error });
});

test('RPC contract contains only canonical Desktop actions with valid timeouts', () => {
  for (const spec of Object.values(RPC_CONTRACT)) assert.deepEqual(Object.keys(spec), ['timeoutMs']);
  assert.deepEqual(RPC_CONTRACT['codex.status'], { timeoutMs: 15000 });
  assert.deepEqual(RPC_CONTRACT['studio.fastIo.sync'], { timeoutMs: 5000 });
  for (const [name, { timeoutMs }] of Object.entries(RPC_CONTRACT)) {
    assert.match(name, /^(?:[a-z]+\.[a-z]\w*\.[a-z][a-zA-Z0-9]*|codex\.status)$/);
    assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs > 0);
  }
});

test('generated hook bundles are current, LF-delimited and use only Node built-ins', () => {
  const result = execFileSync(process.execPath, ['studio/build-hooks.mjs', '--check'], { cwd: root, encoding: 'utf8' });
  const bundles = Object.entries(HOOK_CORE_MANIFEST).flatMap(([plugin, specs]) => specs.map(({ output }) => `studio/plugin/${plugin}/${output}`));
  assert.match(result, new RegExp(`Verified ${bundles.length} hook bundles`));
  for (const filename of bundles) {
    const source = fs.readFileSync(path.join(root, filename), 'utf8');
    assert.match(source, /^\/\/ @generated from core\/shared@[0-9a-f]{40} DO NOT EDIT\n/);
    assert.ok(source.endsWith('\n'));
    assert.ok(!source.includes('\r'));
    assert.doesNotMatch(source, /(?:^import\s+|\bfrom\s+)['"](?!node:)[^'"\n]+['"]/m);
  }
});

test('compact-controller detects trajectorySlice & DOM compact states, enforces draft guard, and cleans up on dispose', async () => {
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div data-testid="autoscroll-viewport"></div>
      <div id="antigravity.agentSidePanelInputBox"><div data-lexical-editor="true"></div></div>
    </body></html>`,
    { url: 'http://127.0.0.1/c/11111111-2222-3333-4444-555555555555' }
  );
  const keys = ['window', 'document'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;

  try {
    let submittedArgs = null;
    let isRunning = false;
    const viewport = dom.window.document.querySelector('[data-testid="autoscroll-viewport"]');
    const inputBox = dom.window.document.getElementById('antigravity.agentSidePanelInputBox');
    const editor = inputBox.querySelector('[data-lexical-editor="true"]');

    let steps = [
      { type: 14, step: { case: 'userInput', value: { userResponse: 'hello' } } },
      {
        type: 23,
        status: 3,
        step: { case: 'checkpoint', value: {} },
        metadata: { modelUsage: { inputTokens: 80000, cacheReadTokens: 20000, responseOutputTokens: 4500 } },
      },
    ];

    viewport.__reactFiber$vp = {
      memoizedProps: {
        trajectorySlice: {
          conversationId: '11111111-2222-3333-4444-555555555555',
          get stepsInSlice() {
            return steps;
          },
        },
      },
      return: null,
    };
    inputBox.__reactFiber$box = {
      memoizedProps: {
        cascadeId: '11111111-2222-3333-4444-555555555555',
        get isRunning() {
          return isRunning;
        },
        slashCommandItems: [{ title: 'compact', info: { name: 'compact' } }],
        handleSubmit: async (items) => {
          submittedArgs = items;
        },
      },
      return: null,
    };

    let ringCalls = 0;
    const ctrl = createCompactController(
      {
        FEAT: { contextRing: true, overviewPanel: false },
        state: {
          disposed: false,
          latestCtxState: { hasData: true, ratioText: '100k/200k', outText: '4.5k', pct: 50 },
          manualCompactPending: { cascadeId: '', startedAt: 0 },
          quotaPopoverOpen: false,
        },
        inlineUndo: { composerHasExistingDraft: () => false },
      },
      { fmtCompactTokens: (n) => `${(n / 1000).toFixed(1)}k`, onRingVisuals: () => { ringCalls += 1; } }
    );

    assert.equal(ctrl.detectCompactStatus(), 'compacted');
    const labels = ctrl.extractCompactLabels({ ratioText: '100k/200k' });
    assert.equal(labels.preUsed, '100.0k');
    assert.equal(labels.summaryLabel, '4.5k');
    assert.equal(labels.summaryPct, 2);

    // Move past compacted state by adding a new planner turn, then test live draft protection + clean submit
    steps = [
      ...steps,
      { type: 14, step: { case: 'userInput', value: { userResponse: 'next turn' } } },
      { type: 15, step: { case: 'plannerResponse', value: {} } },
    ];
    assert.equal(ctrl.detectCompactStatus(), 'idle');

    editor.textContent = 'unsent user draft';
    assert.equal(await ctrl.triggerConversationCompact({ requireEmptyDraft: true }), false);

    editor.textContent = '';
    assert.equal(await ctrl.triggerConversationCompact({ requireEmptyDraft: true }), true);
    assert.ok(Array.isArray(submittedArgs) && submittedArgs[0].chunk.value.scopeItem.case === 'slashCommand');
    assert.ok(ringCalls >= 1);

    ctrl.dispose();
  } finally {
    for (const [k, d] of prev) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
    dom.window.close();
  }
});

test('usage-service handles empty inputs and custom conversationsDir aggregations cleanly', async (t) => {
  const emptyIds = await collectUsageStatsAsync({ conversationIds: [] });
  assert.equal(emptyIds.ok, true);
  assert.equal(emptyIds.conversationCount, 0);
  assert.equal(emptyIds.globalTotalTokens, 0);

  const emptyGroups = await collectUsageStatsAsync({ projectGroups: { p1: [] } });
  assert.equal(emptyGroups.ok, true);
  assert.deepEqual(emptyGroups.byProject, { p1: { totalTokens: 0, requests: 0 } });

  const convDir = makeTempDir('agy-usage-dir-', t);
  const res = await collectUsageStatsAsync({
    conversationsDir: convDir,
    conversationIds: ['cid-missing-1'],
  });
  assert.equal(res.ok, true);
  assert.equal(res.conversationCount, 1);
  assert.equal(res.globalTotalTokens, 0);
});

test('git-exec handles non-ASCII/space cwd, marker detection, and porcelain/numstat parsing', async (t) => {
  const gitRoot = makeTempDir('agy-git-exec-测试 (1)-', t);
  const gitDir = path.join(gitRoot, '.git');
  execFileSync('git', ['init', '-b', 'main', gitRoot], { stdio: 'ignore' });
  execFileSync('git', ['-C', gitRoot, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', gitRoot, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(gitRoot, 'a.txt'), 'hello\n', 'utf8');
  execFileSync('git', ['-C', gitRoot, 'add', 'a.txt'], { stdio: 'ignore' });
  execFileSync('git', ['-C', gitRoot, 'commit', '-m', 'init'], { stdio: 'ignore' });

  assert.equal((await execGitAsync(gitRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim(), 'main');
  assert.equal(await execGitAsync(path.join(gitRoot, 'does-not-exist'), ['status']), null);

  assert.equal(hasIndexLock(gitDir), false);
  fs.writeFileSync(path.join(gitDir, 'index.lock'), '', 'utf8');
  assert.equal(hasIndexLock(gitDir), true);

  assert.equal(hasInProgressGitOp(gitDir), '');
  fs.writeFileSync(path.join(gitDir, 'MERGE_HEAD'), '0'.repeat(40), 'utf8');
  assert.equal(hasInProgressGitOp(gitDir), 'MERGE_HEAD');

  assert.equal(normalizeNumstatPath('src/{old => new}/file.mjs'), 'src/new/file.mjs');
  assert.equal(normalizeNumstatPath('a.mjs => b.mjs'), 'b.mjs');
  const numstat = parseNumstatZ('3\t1\tsrc/a.mjs\x005\t0\t\x00old.mjs\x00new.mjs\x00');
  assert.deepEqual(numstat, [
    { path: 'src/a.mjs', added: 3, deleted: 1 },
    { path: 'new.mjs', added: 5, deleted: 0 },
  ]);
  const dirty = parsePorcelainDirtyFiles(' M src/a.mjs\0?? untracked.txt\0', new Map([['src/a.mjs', { added: 3, deleted: 1 }]]));
  assert.deepEqual(dirty, [
    { path: 'src/a.mjs', status: 'M', added: 3, deleted: 1 },
    { path: 'untracked.txt', status: '?', added: 0, deleted: 0 },
  ]);
});

test('core/install/state recovers from corrupt install-state.json via base/backup dirs in isolated HOME', (t) => {
  const fakeHome = makeTempDir('agy-state-home-', t);
  const stateDir = path.join(fakeHome, '.gemini', 'antigravity', 'anti-claude');
  const baseDir = path.join(stateDir, 'base');
  const backupDir = path.join(stateDir, 'backup');
  fs.mkdirSync(baseDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  fs.writeFileSync(path.join(baseDir, 'custom.css'), '/* base */\n', 'utf8');
  fs.writeFileSync(path.join(backupDir, 'custom.css'), '/* user backup */\n', 'utf8');
  fs.writeFileSync(path.join(stateDir, 'install-state.json'), '{corrupt json', 'utf8');

  const script = `
    import assert from 'node:assert/strict';
    import { loadState } from './core/install/state.mjs';
    const recovered = loadState();
    assert.ok(recovered && recovered.files['custom.css'].existedBefore === true);
    assert.ok(recovered.files['custom.css'].deployedSha.length === 64);
    console.log('RECOVERED_OK');
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO,
    env: {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
      ANTI_CLAUDE_NO_LAUNCHD: '1',
    },
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.match(out, /RECOVERED_OK/);
  const corruptCopies = fs.readdirSync(stateDir).filter((f) => f.startsWith('install-state.corrupt-'));
  assert.equal(corruptCopies.length, 1, 'corrupt state file preserved before recovery');
});

test('studio/build helpers: stripBlock edge cases, and prebuilt PWA fast-path', async (t) => {
  // 1. stripBlock branches: missing markers, inverted markers, middle block, EOF block
  assert.equal(stripBlock('plain content\n', '/*B*/', '/*E*/'), 'plain content\n');
  assert.equal(stripBlock('/*E*/ middle /*B*/', '/*B*/', '/*E*/'), '/*E*/ middle /*B*/');
  assert.equal(
    stripBlock('before\n\n/*B*/\nold\n/*E*/\n\nafter', '/*B*/', '/*E*/'),
    'before\n\nafter\n'
  );
  assert.equal(stripBlock('before\n\n/*B*/\nold\n/*E*/\n', '/*B*/', '/*E*/'), 'before\n');

  // 2. buildRemotePwa prebuilt fast-path in isolated dist dir
  const tmpRoot = makeTempDir('agy-build-unit-', t);
  const prebuiltDir = path.join(tmpRoot, 'prebuilt-dist');
  fs.mkdirSync(prebuiltDir, { recursive: true });
  const fixtureFiles = {
    'index.html': '<!doctype html><html><body>ok</body></html>\n',
    'app.js': 'globalThis.__prebuiltPwa = true;\n',
    'styles.css': 'body { margin: 0; }\n',
    'manifest.webmanifest': '{"name":"AGY"}\n',
    'sw.js': "const CACHE_NAME = 'maga-remote-shell-test';\n",
  };
  for (const [name, content] of Object.entries(fixtureFiles)) {
    fs.writeFileSync(path.join(prebuiltDir, name), content, 'utf8');
  }

  const prevPrebuiltEnv = process.env.MAGA_USE_PREBUILT;
  process.env.MAGA_USE_PREBUILT = '1';
  try {
    const res = await buildRemotePwa({ outDir: prebuiltDir, allowPrebuilt: true });
    assert.equal(res.ok, true);
    assert.equal(res.prebuilt, true);
    assert.equal(res.outDir, prebuiltDir);
    for (const [name, content] of Object.entries(fixtureFiles)) {
      assert.equal(res.files[name], Buffer.byteLength(content, 'utf8'));
    }
  } finally {
    if (prevPrebuiltEnv === undefined) delete process.env.MAGA_USE_PREBUILT;
    else process.env.MAGA_USE_PREBUILT = prevPrebuiltEnv;
  }
});
