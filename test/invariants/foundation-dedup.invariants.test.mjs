import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HOOK_CORE_MANIFEST } from '../../studio/hook-core/manifest.mjs';
import { REPO, gitLsFiles, readSrc } from '../helpers/repo.mjs';

function countLines(rel) {
  return readSrc(rel).replace(/\r\n/g, '\n').split('\n').length;
}

test('Milestone 1 (W1): maga-codex consolidates warm-core.gen.mjs into a single mcp/lib/core.gen.mjs bundle', () => {
  const warmGenAbs = path.join(REPO, 'studio', 'plugin', 'maga-codex', 'mcp', 'lib', 'warm-core.gen.mjs');
  assert.equal(fs.existsSync(warmGenAbs), false, 'studio/plugin/maga-codex/mcp/lib/warm-core.gen.mjs must be deleted');

  const workflow = HOOK_CORE_MANIFEST['maga-git-workflow'];
  assert.deepEqual(workflow.map(({ output }) => output), ['lib/core.gen.mjs']);
  assert.match(readSrc('studio/plugin/maga-git-workflow/lib/core.gen.mjs'), /resolveGitContextDetailed/);
  assert.match(readSrc('studio/plugin/maga-codex/mcp/lib/core.gen.mjs'), /createCodexAppPool/);

  const codexSpecs = HOOK_CORE_MANIFEST['maga-codex'] || [];
  assert.equal(codexSpecs.length, 1, `Expected 1 HOOK_CORE_MANIFEST bundle for maga-codex, got ${codexSpecs.length}`);
  assert.equal(codexSpecs[0]?.output, 'mcp/lib/core.gen.mjs');

  for (const rel of gitLsFiles(['studio']).filter((f) => f.endsWith('.mjs') && !f.endsWith('.gen.mjs'))) {
    assert.equal(
      readSrc(rel).includes('warm-core.gen.mjs'),
      false,
      `${rel} must import from core.gen.mjs instead of deleted warm-core.gen.mjs`
    );
  }
});

test('Milestone 2 (W1): maga-opus-gate escalation.mjs delegates shell parsing to core/shared/shell-parser.mjs via core.gen.mjs', () => {
  const gateSpecs = HOOK_CORE_MANIFEST['maga-opus-gate'] || [];
  assert.ok(gateSpecs.length >= 1, 'Expected maga-opus-gate bundle in HOOK_CORE_MANIFEST');
  const gateEntry = gateSpecs.map((s) => s.entry).join('\n');
  assert.match(gateEntry, /shell-parser\.mjs/, 'HOOK_CORE_MANIFEST[maga-opus-gate] must export shared shell-parser.mjs helpers');

  const escRel = 'studio/plugin/maga-opus-gate/hooks/lib/escalation.mjs';
  const escSrc = readSrc(escRel);
  assert.match(escSrc, /from\s+['"]\.\/core\.gen\.mjs['"]/, `${escRel} must import shared shell helpers from ./core.gen.mjs`);
  assert.doesNotMatch(escSrc, /\bfunction\s+splitPipelineStages\b/, `${escRel} must not duplicate splitPipelineStages`);
  assert.doesNotMatch(escSrc, /\bfunction\s+extractInlineShellArg\b/, `${escRel} must not duplicate extractInlineShellArg`);
  assert.doesNotMatch(escSrc, /\bfunction\s+unwrapSshCommand\b/, `${escRel} must not duplicate unwrapSshCommand`);

  const lines = countLines(escRel);
  assert.ok(lines <= 820, `${escRel} must shrink to <= 820 lines after removing hand-rolled shell tokenizer (got ${lines})`);
});

test('Milestone 3 (W1): receipt-transcript.mjs reuses core/shared/shell-parser.mjs instead of hand-rolling wrapper stripping', () => {
  const rel = 'core/daemon/services/receipt-transcript.mjs';
  const src = readSrc(rel);
  assert.match(src, /from\s+['"]\.\.\/\.\.\/shared\/shell-parser\.mjs['"]/, `${rel} must import from core/shared/shell-parser.mjs`);
  assert.doesNotMatch(src, /\bfunction\s+stripLeadingEnvAndWrappers\b/, `${rel} must not define duplicate stripLeadingEnvAndWrappers`);
  assert.doesNotMatch(src, /\bfunction\s+splitShellTokens\b/, `${rel} must not define duplicate splitShellTokens`);

  const lines = countLines(rel);
  assert.ok(lines <= 780, `${rel} must shrink to <= 780 lines after shell-parser reuse (got ${lines})`);
});

test('Milestone 4 (W1): core/daemon/services/lib/proto-wire.mjs re-export shim is deleted and callers import core/shared/proto-wire.mjs directly', () => {
  const shimAbs = path.join(REPO, 'core', 'daemon', 'services', 'lib', 'proto-wire.mjs');
  assert.equal(fs.existsSync(shimAbs), false, 'core/daemon/services/lib/proto-wire.mjs shim must be deleted');

  for (const rel of gitLsFiles(['--cached', '--others', '--exclude-standard', 'core/daemon/services']).filter((f) => f.endsWith('.mjs'))) {
    assert.doesNotMatch(
      readSrc(rel),
      /from\s+['"]\.\/lib\/proto-wire\.mjs['"]/,
      `${rel} must import directly from ../../shared/proto-wire.mjs`
    );
  }
});

test('Milestone 5 (W2): host-tripwire.mjs is decoupled from 1,443-line install.mjs via a dedicated fingerprint leaf', () => {
  const tripwireRel = 'core/daemon/services/host-tripwire.mjs';
  assert.equal(
    readSrc(tripwireRel).includes('install.mjs'),
    false,
    `${tripwireRel} must not dynamically import install.mjs; extract getAntigravityAppFingerprint into core/install/`
  );
  const installLines = countLines('install.mjs');
  assert.ok(installLines <= 1400, `install.mjs must shrink to <= 1400 lines after extracting fingerprint leaf (got ${installLines})`);
});

test('Milestone 6 (W2): break dispatch -> effects -> overview-skills dynamic cycle and require zero cross-daemon imports', () => {
  const effectsSrc = readSrc('core/daemon/rpc/effects.mjs');
  const overviewSrc = readSrc('core/daemon/overview-skills.mjs');
  const hasCycle =
    /from\s+['"]\.\.\/overview-skills\.mjs['"]/.test(effectsSrc) &&
    /import\s*\(\s*['"]\.\/rpc\/dispatch\.mjs['"]\s*\)/.test(overviewSrc);
  assert.equal(hasCycle, false, 'Break the dynamic dispatch -> effects -> overview-skills -> dispatch cycle');

  const baseline = JSON.parse(readSrc('test/size-baseline.json'));
  assert.equal(baseline.daemonCrossImportEdgeMax, 0);
});

test('Daemon readers share Git and transcript stores without reversing the foundation dependency', () => {
  const stores = {
    'transcript-store': ['remote/disk-fallback', 'services/receipt-transcript', 'services/project-suggestions'],
    'git-service': ['git-exec', 'worktrees', 'remote/git-bridge', 'services/inbox-git-scan', 'services/receipt-landing'],
  };
  for (const [store, callers] of Object.entries(stores)) {
    const modulePath = 'stores/' + store + '.mjs';
    assert.ok(fs.existsSync(path.join(REPO, 'core/daemon', modulePath)));
    for (const caller of callers) {
      const source = readSrc('core/daemon/' + caller + '.mjs');
      assert.ok(source.includes(modulePath), caller + ' must share ' + modulePath);
      assert.doesNotMatch(source, /function (?:readTranscriptLinesSafe|readTranscriptTailMap|parsePorcelainZPaths|parsePorcelainWithRenames)\b/);
    }
  }
});

test('Milestone 7 (W3): slim maga-opus-gate git-landing.mjs (<=850L) and wait-estimator.mjs (<=880L) via shared helpers', () => {
  const gitLandingLines = countLines('studio/plugin/maga-opus-gate/hooks/lib/git-landing.mjs');
  const waitEstLines = countLines('studio/plugin/maga-opus-gate/hooks/lib/wait-estimator.mjs');
  assert.ok(gitLandingLines <= 850, `git-landing.mjs must shrink to <= 850 lines (got ${gitLandingLines})`);
  assert.ok(waitEstLines <= 880, `wait-estimator.mjs must shrink to <= 880 lines (got ${waitEstLines})`);
});

test('Milestone 8 (W3): decouple studio/build.mjs from 843-line vendor/agy-capsule/ui.mjs and delete unused ui.mjs', () => {
  assert.equal(
    readSrc('studio/build.mjs').includes('vendor/agy-capsule/ui.mjs'),
    false,
    'studio/build.mjs must import capsule labels from a tiny studio/shared/ module instead of vendor/agy-capsule/ui.mjs'
  );
  assert.equal(
    fs.existsSync(path.join(REPO, 'vendor', 'agy-capsule', 'ui.mjs')),
    false,
    'Unused 843-line vendor/agy-capsule/ui.mjs must be deleted (and removed from vendor/agy-capsule/VERSION.json)'
  );
});

test('Milestone 9 (W5): remote/pwa unifies normalizeStepStatus onto remote/shared and decomposes 1,401-line wallpaper.mjs', () => {
  const uiHelpersSrc = readSrc('remote/pwa/src/ui-helpers.mjs');
  assert.match(
    uiHelpersSrc,
    /from\s+['"]\.\.\/\.\.\/shared\/step-normalize\.mjs['"]/,
    'remote/pwa/src/ui-helpers.mjs must import normalizeStepStatus from remote/shared/step-normalize.mjs'
  );
  assert.doesNotMatch(
    uiHelpersSrc,
    /\bconst\s+UI_NUM_STEP_STATUS\b/,
    'remote/pwa/src/ui-helpers.mjs must delete duplicate UI_NUM_STEP_STATUS table'
  );

  const wallpaperLines = countLines('remote/pwa/src/wallpaper.mjs');
  assert.ok(
    wallpaperLines <= 500,
    `remote/pwa/src/wallpaper.mjs must be decomposed into focused sibling modules with facade <= 500 lines (got ${wallpaperLines})`
  );
});
