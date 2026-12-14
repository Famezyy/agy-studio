import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HOOK_CORE_MANIFEST } from '../../studio/hook-core/manifest.mjs';
import { REPO, gitLsFiles, readSrc } from '../helpers/repo.mjs';

function countLines(rel) {
  return readSrc(rel).replace(/\r\n/g, '\n').split('\n').length;
}

test('Foundation Dedup 1: maga-codex consolidates warm-core.gen.mjs into a single mcp/lib/core.gen.mjs bundle', () => {
  const warmGenAbs = path.join(REPO, 'studio', 'plugin', 'maga-codex', 'mcp', 'lib', 'warm-core.gen.mjs');
  assert.equal(fs.existsSync(warmGenAbs), false, 'studio/plugin/maga-codex/mcp/lib/warm-core.gen.mjs must be deleted');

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

test('Foundation Dedup 2: maga-opus-gate escalation.mjs delegates shell parsing to core/shared/shell-parser.mjs via core.gen.mjs', () => {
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

test('Foundation Dedup 3: receipt-transcript.mjs reuses core/shared/shell-parser.mjs instead of hand-rolling wrapper stripping', () => {
  const rel = 'studio/daemon/receipt-transcript.mjs';
  const src = readSrc(rel);
  assert.match(src, /from\s+['"]\.\.\/\.\.\/core\/shared\/shell-parser\.mjs['"]/, `${rel} must import from core/shared/shell-parser.mjs`);
  assert.doesNotMatch(src, /\bfunction\s+stripLeadingEnvAndWrappers\b/, `${rel} must not define duplicate stripLeadingEnvAndWrappers`);

  const lines = countLines(rel);
  assert.ok(lines <= 840, `${rel} must shrink to <= 840 lines after shell-parser reuse (got ${lines})`);
});

test('Foundation Dedup 4: studio/daemon/lib/proto-wire.mjs re-export shim is deleted and callers import core/shared/proto-wire.mjs directly', () => {
  const shimAbs = path.join(REPO, 'studio', 'daemon', 'lib', 'proto-wire.mjs');
  assert.equal(fs.existsSync(shimAbs), false, 'studio/daemon/lib/proto-wire.mjs shim must be deleted');

  for (const rel of gitLsFiles(['studio/daemon']).filter((f) => f.endsWith('.mjs'))) {
    assert.doesNotMatch(
      readSrc(rel),
      /from\s+['"]\.\/lib\/proto-wire\.mjs['"]/,
      `${rel} must import directly from ../../core/shared/proto-wire.mjs`
    );
  }
});
