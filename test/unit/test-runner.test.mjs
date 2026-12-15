import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  TEST_TIERS,
  discoverTestFiles,
  parseCliArgs,
  planAffectedTests,
  selectBuildTargets,
} from '../../scripts/ci/test-runner.mjs';

test('test-runner discovers invariants/unit/integration tiers deterministically across OSes', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tr-discover-')));
  try {
    for (const tier of TEST_TIERS) {
      fs.mkdirSync(path.join(root, 'test', tier), { recursive: true });
    }
    fs.writeFileSync(path.join(root, 'test', 'invariants', 'a.test.mjs'), '', 'utf8');
    fs.writeFileSync(path.join(root, 'test', 'unit', 'b.test.mjs'), '', 'utf8');
    fs.writeFileSync(path.join(root, 'test', 'integration', 'c.test.mjs'), '', 'utf8');
    fs.writeFileSync(path.join(root, 'test', 'unit', 'helper.mjs'), '', 'utf8');

    assert.deepEqual(discoverTestFiles(root, 'invariants'), ['test/invariants/a.test.mjs']);
    assert.deepEqual(discoverTestFiles(root, 'unit'), ['test/unit/b.test.mjs']);
    assert.deepEqual(discoverTestFiles(root, 'integration'), ['test/integration/c.test.mjs']);
    assert.deepEqual(discoverTestFiles(root, 'all'), [
      'test/integration/c.test.mjs',
      'test/invariants/a.test.mjs',
      'test/unit/b.test.mjs',
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('planAffectedTests traces transitive ESM imports, escalates foundation edits, and routes domain fallbacks', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tr-plan-')));
  try {
    for (const dir of [
      'core/daemon',
      'core/shared',
      'studio/styles',
      'test/invariants',
      'test/unit',
      'test/integration',
    ]) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    fs.writeFileSync(path.join(root, 'core', 'daemon', 'leaf.mjs'), 'export const x = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(root, 'core', 'daemon', 'mid.mjs'),
      "import { x } from './leaf.mjs';\nexport const y = x + 1;\n",
      'utf8'
    );
    fs.writeFileSync(path.join(root, 'core', 'daemon', 'untested.mjs'), 'export const z = 2;\n', 'utf8');
    fs.writeFileSync(path.join(root, 'core', 'shared', 'common.mjs'), 'export const c = 3;\n', 'utf8');
    fs.writeFileSync(path.join(root, 'studio', 'styles', '01-theme.css'), ':root {}\n', 'utf8');
    fs.writeFileSync(path.join(root, 'test', 'invariants', 'inv.test.mjs'), 'export {};\n', 'utf8');
    fs.writeFileSync(
      path.join(root, 'test', 'unit', 'mid.test.mjs'),
      "import { y } from '../../core/daemon/mid.mjs';\nvoid y;\n",
      'utf8'
    );
    fs.writeFileSync(path.join(root, 'test', 'unit', 'desktop-appearance.test.mjs'), 'export {};\n', 'utf8');
    fs.writeFileSync(path.join(root, 'test', 'integration', 'other.test.mjs'), 'export {};\n', 'utf8');

    // 1. Transitive import: leaf.mjs -> mid.mjs -> test/unit/mid.test.mjs (+ invariants)
    const leafPlan = planAffectedTests({ repoRoot: root, changedFiles: ['core/daemon/leaf.mjs'] });
    assert.equal(leafPlan.mode, 'affected');
    assert.equal(leafPlan.winRequired, false);
    assert.deepEqual(leafPlan.buildTargets, []);
    assert.deepEqual(leafPlan.testFiles, ['test/invariants/inv.test.mjs', 'test/unit/mid.test.mjs']);

    // 2. Foundation change escalates to full suite + full build + winRequired
    const foundationPlan = planAffectedTests({ repoRoot: root, changedFiles: ['core/shared/common.mjs'] });
    assert.equal(foundationPlan.mode, 'full');
    assert.equal(foundationPlan.escalateReason, 'foundation_changed:core/shared/common.mjs');
    assert.equal(foundationPlan.winRequired, true);
    assert.deepEqual(foundationPlan.buildTargets, ['build:hooks', 'build:user', 'build:remote']);
    assert.equal(foundationPlan.testFiles.length, 4);

    // 3. CSS domain fallback routes to desktop-appearance & triggers only build:user
    const cssPlan = planAffectedTests({ repoRoot: root, changedFiles: ['studio/styles/01-theme.css'] });
    assert.equal(cssPlan.mode, 'affected');
    assert.deepEqual(cssPlan.buildTargets, ['build:user']);
    assert.deepEqual(cssPlan.testFiles, [
      'test/invariants/inv.test.mjs',
      'test/unit/desktop-appearance.test.mjs',
    ]);

    // 4. Unmapped source file safely falls back to invariants + all unit tests
    const unmappedPlan = planAffectedTests({ repoRoot: root, changedFiles: ['core/daemon/untested.mjs'] });
    assert.equal(unmappedPlan.mode, 'unit_fallback');
    assert.deepEqual(unmappedPlan.testFiles, [
      'test/invariants/inv.test.mjs',
      'test/unit/desktop-appearance.test.mjs',
      'test/unit/mid.test.mjs',
    ]);

    // 5. Docs-only change runs invariants_only with zero build
    const docsPlan = planAffectedTests({ repoRoot: root, changedFiles: ['docs/guide.md'] });
    assert.equal(docsPlan.mode, 'invariants_only');
    assert.deepEqual(docsPlan.buildTargets, []);
    assert.deepEqual(docsPlan.testFiles, ['test/invariants/inv.test.mjs']);

    fs.writeFileSync(path.join(root, 'studio', 'build-hooks.mjs'), '', 'utf8');
    const cold = planAffectedTests({ repoRoot: root, changedFiles: ['docs/guide.md'] });
    assert.deepEqual(cold.buildTargets, ['build:hooks']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('selectBuildTargets and parseCliArgs handle Windows backslashes and selective builds', () => {
  assert.deepEqual(selectBuildTargets(['test\\unit\\foo.test.mjs']), []);
  assert.deepEqual(selectBuildTargets(['remote\\pwa\\src\\app.mjs']), ['build:remote']);
  assert.deepEqual(selectBuildTargets(['studio/plugin/maga-codex/hooks.json']), ['build:hooks']);
  assert.deepEqual(selectBuildTargets(['desktop/entry.mjs']), ['build:user']);

  const parsed = parseCliArgs(['--changed', '--base', 'origin/main', '--files', 'a.mjs, b.mjs', '--dry-run', '--json', '--skip-build']);
  assert.deepEqual(parsed, {
    tier: '',
    changed: true,
    base: 'origin/main',
    files: ['a.mjs', 'b.mjs'],
    skipBuild: true,
    dryRun: true,
    json: true,
  });

  // Missing gitignored build outputs are auto-scheduled on fresh checkouts/CI runners
  const freshRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tr-fresh-')));
  try {
    fs.mkdirSync(path.join(freshRoot, 'desktop'), { recursive: true });
    fs.mkdirSync(path.join(freshRoot, 'remote', 'pwa', 'src'), { recursive: true });
    fs.writeFileSync(path.join(freshRoot, 'desktop', 'entry.mjs'), '', 'utf8');
    fs.writeFileSync(path.join(freshRoot, 'remote', 'pwa', 'src', 'app.mjs'), '', 'utf8');
    assert.deepEqual(selectBuildTargets(['test/unit/ui.test.mjs'], { repoRoot: freshRoot }), ['build:user', 'build:remote']);
  } finally {
    fs.rmSync(freshRoot, { recursive: true, force: true });
  }

  // Dual-OS parity: never spawn npm.cmd (triggers EINVAL on Node 22 win32)
  const runnerSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'scripts', 'ci', 'test-runner.mjs'), 'utf8');
  assert.equal(/spawnSync\s*\(\s*npmBin|['"]npm\.cmd['"]/.test(runnerSrc), false);
});

test('planAffectedTests covers unified desktop/ fallback, consolidated plugin suites, and update-worker winRequired', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tr-refactor-')));
  try {
    for (const dir of [
      'desktop/modules',
      'core/daemon/services',
      'studio/plugin/maga-anchors/rules',
      'studio/plugin/maga-codex/rules',
      'test/invariants',
      'test/unit',
      'test/integration',
    ]) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    fs.writeFileSync(path.join(root, 'desktop', 'modules', 'orphan.mjs'), 'export const o = 1;\n', 'utf8');
    fs.writeFileSync(path.join(root, 'core', 'daemon', 'services', 'update-worker.mjs'), 'export const u = 1;\n', 'utf8');
    fs.writeFileSync(path.join(root, 'studio', 'plugin', 'maga-anchors', 'rules', 'AGENTS.md'), '# rules\n', 'utf8');
    fs.writeFileSync(path.join(root, 'studio', 'plugin', 'maga-codex', 'rules', 'AGENTS.md'), '# rules\n', 'utf8');
    fs.writeFileSync(path.join(root, 'test', 'invariants', 'inv.test.mjs'), 'export {};\n', 'utf8');
    fs.writeFileSync(path.join(root, 'test', 'unit', 'sample.test.mjs'), 'export {};\n', 'utf8');
    fs.writeFileSync(path.join(root, 'test', 'integration', 'unified-memory-rules.test.mjs'), 'export {};\n', 'utf8');
    fs.writeFileSync(path.join(root, 'test', 'integration', 'codex-review-and-guards.test.mjs'), 'export {};\n', 'utf8');

    const desktopUnmapped = planAffectedTests({ repoRoot: root, changedFiles: ['desktop/modules/orphan.mjs'] });
    assert.equal(desktopUnmapped.mode, 'unit_fallback');
    assert.deepEqual(desktopUnmapped.testFiles, ['test/invariants/inv.test.mjs', 'test/unit/sample.test.mjs']);

    const anchorsPlan = planAffectedTests({ repoRoot: root, changedFiles: ['studio/plugin/maga-anchors/rules/AGENTS.md'] });
    assert.equal(anchorsPlan.mode, 'affected');
    assert.equal(anchorsPlan.testFiles.includes('test/integration/unified-memory-rules.test.mjs'), true);

    const codexPlan = planAffectedTests({ repoRoot: root, changedFiles: ['studio/plugin/maga-codex/rules/AGENTS.md'] });
    assert.equal(codexPlan.mode, 'affected');
    assert.equal(codexPlan.testFiles.includes('test/integration/codex-review-and-guards.test.mjs'), true);

    const winPlan = planAffectedTests({ repoRoot: root, changedFiles: ['core/daemon/services/update-worker.mjs'] });
    assert.equal(winPlan.winRequired, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
