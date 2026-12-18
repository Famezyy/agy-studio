import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {
  buildAutoSmokeTaskBytes, buildAutoSmokeTaskXml, parseLsRemoteHeads, parseNvidiaComputeVramMiB,
  resolveBaseDir, selectCandidateTarget,
} from '../../scripts/ci/win-auto-smoke.mjs';

const sha = 'a'.repeat(40);
const ahead = 'b'.repeat(40);
const merged = 'c'.repeat(40);
const head = (branch, id) => ({ branch, ref: `refs/heads/${branch}`, sha: id });
const main = head('main', sha);
const dev = head('dev', 'f'.repeat(40));
const release = head('release/next', ahead);
const old = head('release/old', merged);
const lsRemote = (...heads) => heads.map(h => `${h.sha}\t${h.ref}`).join('\r\n');

test('parseLsRemoteHeads accepts only complete main, dev, and release head records', () => {
  const stdout = [
    lsRemote(main, dev, head('release/v2/rc', ahead.toUpperCase()), head('feature', sha)),
    `${sha}\tHEAD`, `${sha}\trefs/tags/v1`, `${sha}0 refs/heads/main`,
    `${sha.slice(1)} refs/heads/main`, `${'g'.repeat(40)} refs/heads/main`,
    `${sha} refs/heads/release/`, `${sha} refs/heads/main extra`, `${sha} refs/heads/release/../foo`,
  ].join('\n');
  assert.deepEqual(parseLsRemoteHeads(stdout), [main, dev, head('release/v2/rc', ahead)]);
});

test('selectCandidateTarget orders releases then dev then main, skips merged/terminal heads, and prevents downgrades', () => {
  const select = options => selectCandidateTarget({
    heads: [main, old, release],
    isAncestorFn: (base, tip) => (base === merged && tip === sha) || (base === sha && tip === ahead),
    ...options,
  });
  assert.deepEqual(select(), release);
  assert.deepEqual(select({ heads: [main, dev] }), dev);
  assert.deepEqual(select({ heads: [main, head('dev', sha)] }), main);
  assert.deepEqual(select({ heads: [main, dev], allowDevBranch: false }), main);
  assert.deepEqual(select({ heads: [main, release, head('release/alpha', 'd'.repeat(40))] }).branch, 'release/alpha');
  assert.deepEqual(select({ heads: [old, main, head('release/same', sha)] }), main);
  assert.deepEqual(select({ allowReleaseBranches: false }), main);
  const state = { shas: { [ahead]: { phase: 'verified' }, [sha]: { phase: 'failed' } } };
  assert.equal(select({ state }), null);
  assert.equal(select({ state: { shas: { [ahead]: { phase: 'failed' } }, lastDeployedSha: ahead } }), null);
  assert.deepEqual(select({ state: { ...state, lastDeployedSha: ahead }, forceSha: sha }), main);
  assert.deepEqual(select({ state, forceSha: ahead.toUpperCase() }), release);
  assert.equal(select({ forceSha: 'e'.repeat(40) }), null);
});

test('parseNvidiaComputeVramMiB sums numeric rows including names with commas', () => {
  assert.equal(parseNvidiaComputeVramMiB('1, train, 1024\r\n 2, job,name, 512\n3, app, [N/A]'), 1536);
  assert.equal(parseNvidiaComputeVramMiB('1, train, 1bad\n2, test, N/A\nnone\n'), 0);
  assert.equal(parseNvidiaComputeVramMiB(''), 0);
});

test('resolveBaseDir honors explicit, environment, Windows local data and POSIX home paths', () => {
  const opts = { platform: 'win32', homeDir: 'user', env: {} };
  assert.equal(resolveBaseDir(opts), path.join('user', 'AppData', 'Local', 'agy-studio-auto-smoke'));
  opts.env.LOCALAPPDATA = 'custom';
  assert.equal(resolveBaseDir(opts), path.join('custom', 'agy-studio-auto-smoke'));
  assert.equal(resolveBaseDir({ ...opts, platform: 'darwin' }), path.join('user', '.agy-studio-auto-smoke'));
  opts.env.AGY_WIN_AUTO_SMOKE_DIR = 'override';
  assert.equal(resolveBaseDir(opts), 'override');
  assert.equal(resolveBaseDir({ ...opts, baseDir: 'explicit' }), 'explicit');
});

test('buildAutoSmokeTaskXml escapes the hidden interactive headless task and clamps its interval', () => {
  const opts = { nodePath: 'C:\\N & N\\node.exe', scriptPath: 'S<1>.mjs', baseDir: 'A&B', userId: "D\\O'Neil" };
  const xml = buildAutoSmokeTaskXml(opts);
  for (const part of [
    '<Command>%SystemRoot%\\System32\\conhost.exe</Command>',
    '<Arguments>--headless &quot;C:\\N &amp; N\\node.exe&quot; &quot;S&lt;1&gt;.mjs&quot; tick --base-dir &quot;A&amp;B&quot;</Arguments>',
    '<WorkingDirectory>A&amp;B</WorkingDirectory>', '<UserId>D\\O&apos;Neil</UserId>',
    '<LogonTrigger>', '<TimeTrigger>', '<LogonType>InteractiveToken</LogonType>', '<RunLevel>LeastPrivilege</RunLevel>',
    '<Hidden>true</Hidden>', '<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '<ExecutionTimeLimit>PT30M</ExecutionTimeLimit>', '<Priority>7</Priority>', '<Interval>PT3M</Interval>',
  ]) assert.ok(xml.includes(part), part);
  for (const [intervalMinutes, result] of [[0, 1], [-2, 1], [80, 60], ['abc', 3]]) {
    assert.ok(buildAutoSmokeTaskXml({ ...opts, intervalMinutes }).includes(`<Interval>PT${result}M</Interval>`));
  }
  assert.equal(buildAutoSmokeTaskBytes(opts).toString('utf16le'), `\uFEFF${xml}`);
});
