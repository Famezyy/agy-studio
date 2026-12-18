import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  CANONICAL_WORKFLOW_PATH,
  REQUIRED_FULL_MATRIX_JOBS,
  evaluateTagReuseCandidate,
  verifyTagReuse,
} from '../../scripts/ci/verify-tag-reuse.mjs';
import {
  checkReleaseMetadata,
  setReleaseVersion,
} from '../../scripts/ci/release-check.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const SHA_A = 'd970c279ec231b9dc76d0cf324aa1c8fd973bf87';
const SHA_B = '1111111111111111111111111111111111111111';

function buildCompleteJobs() {
  return REQUIRED_FULL_MATRIX_JOBS.map((spec) => ({
    name: spec.name,
    status: 'completed',
    conclusion: 'success',
    steps: spec.requiredSteps.map((s) => ({ name: s, conclusion: 'success' })),
  }));
}

function buildMainRun(overrides = {}) {
  return {
    id: 49469082888,
    run_attempt: 1,
    event: 'push',
    head_branch: 'main',
    head_sha: SHA_A,
    status: 'completed',
    conclusion: 'success',
    path: CANONICAL_WORKFLOW_PATH,
    html_url: 'https://github.com/LiWithDream/agy-studio/actions/runs/49469082888',
    ...overrides,
  };
}

test('verifyTagReuse accepts only exact-SHA main full-matrix runs and fails closed on incomplete/spoofed evidence', async () => {
  const fullJobs = buildCompleteJobs();
  const okEval = evaluateTagReuseCandidate({ run: buildMainRun(), jobs: fullJobs, targetSha: SHA_A });
  assert.equal(okEval.ok, true);
  assert.equal(okEval.runId, 49469082888);

  // Docs-only or affected-only main runs must NOT authorize tag reuse (missing Windows/macOS full jobs)
  const affectedOnly = evaluateTagReuseCandidate({
    run: buildMainRun(),
    jobs: fullJobs.filter((j) => j.name === 'preflight' || j.name === 'ci-gate'),
    targetSha: SHA_A,
  });
  assert.equal(affectedOnly.ok, false);
  assert.match(affectedOnly.reason, /^missing_job:/);

  // Missing prebuilt smoke step on Windows must fail closed
  const missingWinSmoke = buildCompleteJobs().map((j) =>
    j.name === 'test (windows-latest, 22)'
      ? { ...j, steps: j.steps.filter((s) => !s.name.includes('Smoke check')) }
      : j
  );
  const noSmokeEval = evaluateTagReuseCandidate({ run: buildMainRun(), jobs: missingWinSmoke, targetSha: SHA_A });
  assert.equal(noSmokeEval.ok, false);
  assert.match(noSmokeEval.reason, /^step_not_success:test \(windows-latest, 22\):/);

  // Spoofed workflow file, PR event, wrong branch, or mismatched SHA must all be rejected
  assert.equal(evaluateTagReuseCandidate({ run: buildMainRun({ path: '.github/workflows/other.yml' }), jobs: fullJobs, targetSha: SHA_A }).ok, false);
  assert.equal(evaluateTagReuseCandidate({ run: buildMainRun({ event: 'pull_request' }), jobs: fullJobs, targetSha: SHA_A }).ok, false);
  assert.equal(evaluateTagReuseCandidate({ run: buildMainRun({ head_branch: 'release/v2.8.0' }), jobs: fullJobs, targetSha: SHA_A }).ok, false);
  assert.equal(evaluateTagReuseCandidate({ run: buildMainRun({ head_sha: SHA_B }), jobs: fullJobs, targetSha: SHA_A }).ok, false);

  // End-to-end verifyTagReuse with mocked fetch
  const okFetch = async (url) => ({
    ok: true,
    status: 200,
    json: async () => (url.includes('/jobs') ? { jobs: fullJobs } : { workflow_runs: [buildMainRun()] }),
  });
  const reused = await verifyTagReuse({
    repo: 'LiWithDream/agy-studio',
    sha: SHA_A,
    ref: 'refs/tags/v2.7.0',
    eventName: 'push',
    token: 'tok-test',
    fetchImpl: okFetch,
    isMainAncestorFn: () => true,
  });
  assert.equal(reused.reusable, true);
  assert.equal(reused.sourceRunId, '49469082888');

  // Non-main commit fails closed without calling GitHub API
  let fetched = false;
  const offMain = await verifyTagReuse({
    repo: 'LiWithDream/agy-studio',
    sha: SHA_A,
    ref: 'refs/tags/v2.7.0',
    eventName: 'push',
    token: 'tok-test',
    fetchImpl: async () => { fetched = true; return { ok: true, json: async () => ({}) }; },
    isMainAncestorFn: () => false,
  });
  assert.equal(offMain.reusable, false);
  assert.equal(offMain.reason, 'not_on_origin_main');
  assert.equal(fetched, false);

  // API error fails closed cleanly to reusable=false
  const apiErr = await verifyTagReuse({
    repo: 'LiWithDream/agy-studio',
    sha: SHA_A,
    ref: 'refs/tags/v2.7.0',
    eventName: 'push',
    token: 'tok-test',
    fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    isMainAncestorFn: () => true,
  });
  assert.equal(apiErr.reusable, false);
  assert.match(apiErr.reason, /^api_runs_error:/);

  // Non-tag push never reuses
  const nonTag = await verifyTagReuse({
    repo: 'LiWithDream/agy-studio',
    sha: SHA_A,
    ref: 'refs/heads/main',
    eventName: 'push',
    token: 'tok-test',
    fetchImpl: okFetch,
    isMainAncestorFn: () => true,
  });
  assert.equal(nonTag.reusable, false);
  assert.equal(nonTag.reason, 'not_release_tag_push');
});

test('release-check validates and synchronizes all 6 manifest/lockfile version slots, CHANGELOG, and host baseline', () => {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rel-chk-')));
  try {
    fs.mkdirSync(path.join(tmp, 'docs-site', 'zh'), { recursive: true });
    const writeJson = (rel, obj) => fs.writeFileSync(path.join(tmp, rel), `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
    writeJson('package.json', { name: 'agy-studio', version: '2.7.0' });
    writeJson('package-lock.json', { name: 'agy-studio', version: '2.7.0', packages: { '': { name: 'agy-studio', version: '2.7.0' } } });
    writeJson('docs-site/package.json', { name: 'agy-studio-docs', version: '2.7.0' });
    writeJson('docs-site/package-lock.json', { name: 'agy-studio-docs', version: '2.6.0', packages: { '': { name: 'agy-studio-docs', version: '2.6.0' } } });
    fs.writeFileSync(path.join(tmp, 'CHANGELOG.md'), '# Changelog\n\n## [2.7.0] - 2026-12-15\n\n- Shipped.\n', 'utf8');
    for (const rel of ['README.md', 'README.zh-CN.md', 'docs-site/index.md', 'docs-site/zh/index.md']) {
      fs.writeFileSync(path.join(tmp, rel), 'Verified on Antigravity 2.40.0.\n', 'utf8');
    }

    // Detects drifted docs-site lockfile before expensive tests run
    const drift = checkReleaseMetadata({ repoRoot: tmp, hostBaselineVersion: '2.40.0' });
    assert.equal(drift.ok, false);
    assert.equal(drift.errors.some((e) => e.includes('docs-site/package-lock.json')), true);

    // setReleaseVersion updates all 4 files (6 version slots) cleanly
    const synced = setReleaseVersion('2.8.0', { repoRoot: tmp });
    assert.equal(synced.ok, true);
    assert.equal(synced.version, '2.8.0');
    assert.equal(synced.updated.length, 4);

    // Missing CHANGELOG entry for 2.8.0 is caught
    const noChangelog = checkReleaseMetadata({ repoRoot: tmp, expectedVersion: 'v2.8.0', hostBaselineVersion: '2.40.0' });
    assert.equal(noChangelog.ok, false);
    assert.equal(noChangelog.errors.some((e) => e.includes('CHANGELOG.md')), true);

    // Once CHANGELOG has 2.8.0 notes, metadata passes cleanly
    fs.writeFileSync(path.join(tmp, 'CHANGELOG.md'), '# Changelog\n\n## [2.8.0] - 2026-12-20\n\n- Fast release.\n', 'utf8');
    const clean = checkReleaseMetadata({ repoRoot: tmp, expectedVersion: 'v2.8.0', hostBaselineVersion: '2.40.0' });
    assert.equal(clean.ok, true);
    assert.equal(clean.changelogHasNotes, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ci.yml isolates tag-reuse read permissions, gates ci-gate & release safely, skips duplicate preflight build, and isolates main/tag concurrency', () => {
  const yml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(
    yml,
    /group:\s*\$\{\{\s*\(github\.event_name == 'pull_request' \|\| github\.ref == 'refs\/heads\/dev' \|\| startsWith\(github\.ref, 'refs\/heads\/release\/'\)\) && format\('ci-\{0\}', github\.ref\) \|\| format\('ci-\{0\}-\{1\}', github\.ref, github\.run_id\)\s*\}\}/
  );
  assert.match(yml, /cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'pull_request' \|\| github\.ref == 'refs\/heads\/dev' \|\| startsWith\(github\.ref, 'refs\/heads\/release\/'\)\s*\}\}/);
  assert.match(yml, /npm run test:invariants -- --skip-build/);
  assert.match(yml, /verify-tag-reuse:[\s\S]*?permissions:\s*\n\s*actions:\s*read\s*\n\s*contents:\s*read/);
  assert.match(yml, /needs\.verify-tag-reuse\.outputs\.reusable != 'true'/);
  assert.match(
    yml,
    /ci-gate:[\s\S]*?needs:\s*\[[^\]]*stranded-branches[^\]]*\][\s\S]*?STRANDED_RESULT:\s*\$\{\{\s*needs\.stranded-branches\.result\s*\}\}[\s\S]*?if \[\[ "\$STRANDED_RESULT" != "success" \]\]; then/
  );
  assert.match(yml, /release:[\s\S]*?github\.event_name == 'push'[\s\S]*?startsWith\(github\.ref, 'refs\/tags\/v'\)[\s\S]*?needs\.stranded-branches\.result == 'success'[\s\S]*?needs\.preflight\.result == 'success'/);
  assert.match(yml, /needs\.verify-tag-reuse\.result == 'success'[\s\S]*?needs\.verify-tag-reuse\.outputs\.reusable == 'true'[\s\S]*?needs\.test\.result == 'skipped'/);
  assert.match(yml, /github\.event_name.*== "push" && .*github\.ref.*== "refs\/heads\/dev"[\s\S]*?FULL_MATRIX=false/);
  assert.match(yml, /github\.event_name.*== "push" && .*github\.ref.*== "refs\/heads\/main"[\s\S]*?FULL_MATRIX=true/);
});
