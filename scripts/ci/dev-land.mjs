#!/usr/bin/env node
/**
 * Mechanical `dev` Branch Landing Gate (`npm run dev:land`).
 *
 * Fail-closed verification pipeline before pushing `origin/dev`:
 *   1. Git preconditions (`dev` branch only, clean tree, no in-flight merge/rebase, linear history).
 *   2. Cross-model `APPROVE` receipt chain covering every non-doc commit in `merge-base(origin/dev, HEAD)..HEAD`
 *      (same-base requires exact `tree_sha`; cross-base rebase requires exact 3-way `merge-tree` replay === `curTree`).
 *   3. Selective build + architecture invariants + affected tests with strictly 0 failures.
 *   4. Host contract probe when runtime/host/desktop/plugin files changed.
 *   5. Human-eye holds for visual/UI/animation (`--confirm-ui`) and governance/infra (`--confirm-governance`).
 *   6. Drift re-checks before & after `git fetch origin dev` + clean `git rebase origin/dev` (auto-abort on conflict;
 *      full post-rebase re-classification & re-gating) + pinned non-force `git push origin <finalHead>:refs/heads/dev`.
 *
 * Usage:
 *   node scripts/ci/dev-land.mjs [--check] [--no-fetch] [--confirm-ui] [--confirm-governance] [--state-dir <path>]
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STATE_DIR, isDirectEntryExecution } from '../../core/daemon/env.mjs';
import {
  normalizeRepoKey,
  replayReviewedTreeOntoBase,
  resolveGitCommonDir,
} from '../../core/shared/review-snapshot.mjs';
import { runHostContractProbe } from '../../studio/probe-host.mjs';

const __filename = fileURLToPath(import.meta.url);
export const REPO_ROOT = fs.realpathSync.native(path.resolve(path.dirname(__filename), '..', '..'));
export const MAX_LAND_RECEIPT_AGE_MS = 24 * 60 * 60 * 1000;

const HEX_SHA_RE = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i;
const PATCH_DIGEST_RE = /^[a-f0-9]{64}$/i;
const VALID_APPROVAL_REVIEWERS = new Set(['codex', 'carbon', 'opus']);
const GIT_TIMEOUT_MS = 15_000;
const GIT_PUSH_TIMEOUT_MS = 60_000;

export const GOVERNANCE_PATTERNS = Object.freeze([
  /^(?:AGENTS|GEMINI|CLAUDE)\.md$/,
  /^\.agents\/(?:rules|skills)\//,
  /^\.githooks\//,
  /^\.github\/workflows\//,
  /^(?:install|uninstall)\.(?:mjs|sh|ps1)$/,
  /^core\/install\//,
  /^studio\/plugin\/[^/]+\/(?:rules|skills)\//,
  /^studio\/plugin\/[^/]+\/hooks\.json$/,
  /^scripts\/ci\/(?:dev-land|release(?:-check)?|verify-tag-reuse)\.mjs$/,
]);

export const VISUAL_REVIEW_PATTERNS = Object.freeze([
  /^vendor\/agy-capsule\//,
  /^studio\/styles\//,
  /^user\/custom\.css$/,
  /^desktop\/(?:entry\.mjs|modules\/|core\/(?:dom|composer-dom)\.mjs)/,
  /^remote\/pwa\/src\//,
  /^remote\/android\//,
  /^docs-site\/\.vitepress\/theme\//,
]);

const VISUAL_EXT_RE = /\.(?:css|scss|sass|less|html|svg|tsx|jsx|vue|svelte)$/i;
export const PURE_DOC_PATTERNS = Object.freeze([
  /^(?:README(?:\.zh-CN)?|CHANGELOG|CONTRIBUTING|INSTALL)\.md$/,
  /^docs\//,
  /^docs-site\/.*\.md$/,
]);
const HOST_PROBE_PATTERNS = Object.freeze([
  /^(?:desktop|studio|core\/daemon|core\/shared|core\/install|user|vendor\/agy-capsule)\//,
]);

function toPosixRel(rel) {
  return String(rel || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

export function defaultExecGit(repoRoot, args, { timeoutMs = GIT_TIMEOUT_MS, allowFailure = false } = {}) {
  const res = spawnSync('git', ['-C', repoRoot, ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ok = res.status === 0 && !res.error;
  if (!ok && !allowFailure) {
    const detail = String(res.stderr || res.error?.message || res.stdout || '').trim();
    throw new Error(`git ${args.join(' ')} failed${detail ? `: ${detail.slice(0, 300)}` : ''}`);
  }
  return { ok, status: res.status ?? 1, stdout: String(res.stdout || ''), stderr: String(res.stderr || '') };
}

/** List both deleted source and added destination paths (`--no-renames -z`). */
export function listDiffFilesNoRenames(repoRoot, fromRef, toRef, execGitFn = defaultExecGit) {
  const res = execGitFn(repoRoot, ['diff', '--no-renames', '--name-only', '-z', `${fromRef}..${toRef}`], { allowFailure: true });
  return res.ok ? res.stdout.split('\0').map(toPosixRel).filter(Boolean) : null;
}

/**
 * Union per-commit `--no-renames -z` paths across every commit in `baseSha..headSha` so an
 * intermediate commit introducing and later deleting a sensitive/governance file is never hidden.
 */
export function listRangeChangedFilesNoRenames(repoRoot, baseSha, headSha, execGitFn = defaultExecGit) {
  const revRes = execGitFn(repoRoot, ['rev-list', '--reverse', `${baseSha}..${headSha}`], { allowFailure: true });
  if (!revRes.ok) return null;
  const commits = revRes.stdout.split(/\r?\n/).map((s) => s.trim().toLowerCase()).filter((s) => HEX_SHA_RE.test(s));
  if (commits.length === 0) return [];
  const chain = [String(baseSha).trim().toLowerCase(), ...commits];
  const seen = new Set();
  for (let i = 1; i < chain.length; i += 1) {
    const files = listDiffFilesNoRenames(repoRoot, chain[i - 1], chain[i], execGitFn);
    if (!files) return null;
    for (const rel of files) seen.add(rel);
  }
  return Array.from(seen).sort();
}

function parseRawDiffTreeMap(repoRoot, fromTree, toTree, execGitFn) {
  const res = execGitFn(repoRoot, ['diff-tree', '-r', '--no-renames', '--raw', '-z', fromTree, toTree], { allowFailure: true });
  if (!res.ok) return null;
  const parts = res.stdout.split('\0');
  const map = new Map();
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i];
    const rel = toPosixRel(parts[i + 1]);
    if (!meta || !rel) continue;
    const cols = meta.replace(/^:/, '').trim().split(/\s+/);
    if (cols.length < 5) continue;
    map.set(rel, { dstMode: cols[1], dstOid: cols[3].toLowerCase() });
  }
  return map;
}

/** Classify changed files into governance holds, visual/UI review holds, pure docs, and host probe need. */
export function classifyDevLandFiles(changedFiles = []) {
  const normalized = Array.from(new Set(changedFiles.map(toPosixRel).filter(Boolean))).sort();
  const governanceFiles = [];
  const visualFiles = [];
  let needsHostProbe = false;

  for (const rel of normalized) {
    if (GOVERNANCE_PATTERNS.some((re) => re.test(rel))) governanceFiles.push(rel);
    if (VISUAL_REVIEW_PATTERNS.some((re) => re.test(rel)) || (!rel.startsWith('test/') && VISUAL_EXT_RE.test(rel))) {
      visualFiles.push(rel);
    }
    if (HOST_PROBE_PATTERNS.some((re) => re.test(rel))) needsHostProbe = true;
  }

  const docOnly =
    normalized.length > 0 &&
    governanceFiles.length === 0 &&
    visualFiles.length === 0 &&
    normalized.every((rel) => PURE_DOC_PATTERNS.some((re) => re.test(rel)));

  return { changedFiles: normalized, governanceFiles, visualFiles, docOnly, needsHostProbe: !docOnly && needsHostProbe };
}

function readJsonlRows(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    const rows = [];
    for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) rows.push(parsed);
      } catch {}
    }
    return rows;
  } catch {
    return [];
  }
}

/** Load fresh cross-model `APPROVE` receipts bound to `repoCommonDir`. */
export function loadApprovalReceipts({
  stateDir = STATE_DIR,
  repoCommonDir = '',
  now = Date.now(),
  maxAgeMs = MAX_LAND_RECEIPT_AGE_MS,
  platform = process.platform,
} = {}) {
  const targetRepoKey = normalizeRepoKey(repoCommonDir, { platform });
  if (!stateDir || !targetRepoKey) return [];

  const sources = [
    { file: path.join(stateDir, 'codex-review-receipts.jsonl'), defaultReviewer: 'codex' },
    { file: path.join(stateDir, 'opus-gate-data', 'review-approvals.jsonl'), defaultReviewer: '' },
  ];

  const valid = [];
  for (const src of sources) {
    for (const r of readJsonlRows(src.file)) {
      const mode = String(r.mode || '').trim().toLowerCase();
      const verdict = String(r.verdict || '').trim().toUpperCase();
      const blocking = Number(r.blocking_count ?? 0);
      const reviewer = String(r.reviewer || src.defaultReviewer || '').trim().toLowerCase();
      const ts = Number(r.ts);
      const treeSha = String(r.tree_sha || '').trim().toLowerCase();
      const baseSha = String(r.reviewed_base_sha || '').trim().toLowerCase();
      const patchId = String(r.reviewed_patch_id || '').trim().toLowerCase();
      const receiptCommon = normalizeRepoKey(r.repo_common_dir, { platform });

      if (mode !== 'code_review' || verdict !== 'APPROVE') continue;
      if (!Number.isFinite(blocking) || blocking !== 0) continue;
      if (!VALID_APPROVAL_REVIEWERS.has(reviewer)) continue;
      if (!Number.isFinite(ts) || now - ts > maxAgeMs || ts > now + 5 * 60 * 1000) continue;
      if (!HEX_SHA_RE.test(treeSha) || !HEX_SHA_RE.test(baseSha) || !PATCH_DIGEST_RE.test(patchId)) continue;
      if (!receiptCommon || receiptCommon !== targetRepoKey) continue;

      valid.push({
        job_id: String(r.job_id || '').trim(),
        reviewer,
        tree_sha: treeSha,
        reviewed_base_sha: baseSha,
        reviewed_patch_id: patchId,
        scoped_files: Array.isArray(r.scoped_files) ? r.scoped_files.map(toPosixRel).filter(Boolean) : [],
        ts,
      });
    }
  }
  return valid.sort((a, b) => b.ts - a.ts);
}

/**
 * Verify every commit in linear chain `baseSha..headSha` via a forward state machine:
 *   - Match A (exact base): `r.reviewed_base_sha === chain[fromIdx] && r.tree_sha === curTree`.
 *   - Match B (verified 3-way replay): at `fromIdx === 0`, allowed only for strict ancestors of `baseSha`;
 *     at `fromIdx > 0`, allowed only when `r.reviewed_base_sha^{tree}` matches the verified original tree
 *     mapped to `chain[fromIdx]`. Requires exact `merge-tree --write-tree` output === `curTree`.
 */
export function verifyReviewCoverage({ repoRoot, baseSha, headSha, receipts = [], execGitFn = defaultExecGit } = {}) {
  const revOut = execGitFn(repoRoot, ['rev-list', '--reverse', `${baseSha}..${headSha}`]);
  const commits = revOut.stdout.split(/\r?\n/).map((s) => s.trim().toLowerCase()).filter((s) => HEX_SHA_RE.test(s));
  if (commits.length === 0) return { ok: true, coveredBy: [], unreviewedCommits: [] };

  const chain = [String(baseSha).trim().toLowerCase(), ...commits];
  const targetIdx = chain.length - 1;
  const treeCache = new Map();
  const ancestorCache = new Map();
  const diffFilesCache = new Map();
  const replayCache = new Map();

  const getTree = (sha) => {
    if (!treeCache.has(sha)) {
      const res = execGitFn(repoRoot, ['rev-parse', '--verify', '--quiet', `${sha}^{tree}`], { allowFailure: true });
      treeCache.set(sha, res.ok ? res.stdout.trim().toLowerCase() : '');
    }
    return treeCache.get(sha);
  };
  const isAncestor = (anc, desc) => {
    const key = `${anc}:${desc}`;
    if (!ancestorCache.has(key)) {
      ancestorCache.set(key, execGitFn(repoRoot, ['merge-base', '--is-ancestor', anc, desc], { allowFailure: true }).ok);
    }
    return ancestorCache.get(key);
  };
  const getDiffFiles = (fromSha, toSha) => {
    const key = `${fromSha}:${toSha}`;
    if (!diffFilesCache.has(key)) diffFilesCache.set(key, listDiffFilesNoRenames(repoRoot, fromSha, toSha, execGitFn));
    return diffFilesCache.get(key);
  };
  const getReplayedTree = (reviewedBaseSha, reviewedTreeSha, candidateBaseSha) => {
    const key = `${reviewedBaseSha}:${reviewedTreeSha}:${candidateBaseSha}`;
    if (!replayCache.has(key)) {
      replayCache.set(key, replayReviewedTreeOntoBase(repoRoot, { reviewedBaseSha, reviewedTreeSha, candidateBaseSha }));
    }
    return replayCache.get(key);
  };
  const coversScopedFiles = (receipt, fromSha, toSha) => {
    if (!receipt.scoped_files || receipt.scoped_files.length === 0) return true;
    const files = getDiffFiles(fromSha, toSha);
    if (!files || files.length === 0) return false;
    const allowed = new Set(receipt.scoped_files);
    return files.every((rel) => allowed.has(rel));
  };
  const splitPurityCache = new Map();
  const isCleanIntermediateSplit = (fromIdx, toIdx) => {
    if (toIdx - fromIdx <= 1) return true;
    const key = `${fromIdx}:${toIdx}`;
    if (splitPurityCache.has(key)) return splitPurityCache.get(key);
    const fromTree = getTree(chain[fromIdx]);
    const toTree = getTree(chain[toIdx]);
    const spanMap = fromTree && toTree ? parseRawDiffTreeMap(repoRoot, fromTree, toTree, execGitFn) : null;
    if (!spanMap) {
      splitPurityCache.set(key, false);
      return false;
    }
    let clean = true;
    for (let k = fromIdx + 1; k < toIdx; k += 1) {
      const midTree = getTree(chain[k]);
      const midMap = midTree ? parseRawDiffTreeMap(repoRoot, fromTree, midTree, execGitFn) : null;
      if (!midMap) { clean = false; break; }
      for (const [rel, entry] of midMap.entries()) {
        const expected = spanMap.get(rel);
        if (!expected || expected.dstMode !== entry.dstMode || expected.dstOid !== entry.dstOid) {
          clean = false;
          break;
        }
      }
      if (!clean) break;
    }
    splitPurityCache.set(key, clean);
    return clean;
  };

  const queue = [{ idx: 0, origTree: '', path: [] }];
  const visited = new Set(['0:']);
  let maxReachedIdx = 0;
  let bestPartialPath = [];

  while (queue.length > 0) {
    const { idx: fromIdx, origTree, path: curPath } = queue.shift();
    const fromSha = chain[fromIdx];

    for (let toIdx = targetIdx; toIdx > fromIdx; toIdx -= 1) {
      const curSha = chain[toIdx];
      const curTree = getTree(curSha);
      if (!curTree) continue;
      if (!isCleanIntermediateSplit(fromIdx, toIdx)) continue;

      for (const r of receipts) {
        let matchKind = '';
        if (r.reviewed_base_sha === fromSha && r.tree_sha === curTree && coversScopedFiles(r, fromSha, curSha)) {
          matchKind = 'tree';
        } else {
          const replayEligible =
            fromIdx === 0
              ? r.reviewed_base_sha !== fromSha && isAncestor(r.reviewed_base_sha, fromSha)
              : Boolean(origTree) && r.reviewed_base_sha !== fromSha && getTree(r.reviewed_base_sha) === origTree;
          if (replayEligible) {
            const replayedTree = getReplayedTree(r.reviewed_base_sha, r.tree_sha, fromSha);
            if (replayedTree && replayedTree === curTree && coversScopedFiles(r, fromSha, curSha)) {
              matchKind = 'tree_replay';
            }
          }
        }
        if (!matchKind) continue;

        const nextPath = [
          ...curPath,
          { from: fromSha, to: curSha, reviewer: r.reviewer, jobId: r.job_id, matchKind },
        ];
        if (toIdx === targetIdx) {
          return { ok: true, coveredBy: nextPath, unreviewedCommits: [] };
        }
        const stateKey = `${toIdx}:${r.tree_sha}`;
        if (!visited.has(stateKey)) {
          visited.add(stateKey);
          if (toIdx > maxReachedIdx) {
            maxReachedIdx = toIdx;
            bestPartialPath = nextPath;
          }
          queue.push({ idx: toIdx, origTree: r.tree_sha, path: nextPath });
        }
      }
    }
  }

  return { ok: false, coveredBy: bestPartialPath, unreviewedCommits: chain.slice(maxReachedIdx + 1) };
}

function defaultRunAffectedTests(repoRoot, baseRef) {
  const runnerPath = path.join(repoRoot, 'scripts', 'ci', 'test-runner.mjs');
  const res = spawnSync(process.execPath, [runnerPath, '--changed', '--base', baseRef], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ok = res.status === 0 && !res.error;
  const tail = `${res.stdout || ''}\n${res.stderr || ''}`.trim().split(/\r?\n/).slice(-20).join('\n');
  return { ok, status: res.status ?? 1, tail };
}

function assertCleanDevHead(repoRoot, expectedHeadSha, execGitFn) {
  const branchRes = execGitFn(repoRoot, ['symbolic-ref', '--short', 'HEAD'], { allowFailure: true });
  const branch = branchRes.ok ? branchRes.stdout.trim() : '';
  if (branch !== 'dev') {
    return {
      ok: false,
      blocked: 'head_drifted_during_verification',
      expectedHead: expectedHeadSha,
      branch: branch || '(detached)',
      message: `Branch changed during verification (expected 'dev', got '${branch || 'detached'}').`,
    };
  }
  const statusRes = execGitFn(repoRoot, ['status', '--porcelain=v1'], { allowFailure: true });
  if (!statusRes.ok || statusRes.stdout.trim().length > 0) {
    return {
      ok: false,
      blocked: 'head_drifted_during_verification',
      expectedHead: expectedHeadSha,
      message: 'Working tree became dirty during verification; operation aborted.',
    };
  }
  const headRes = execGitFn(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { allowFailure: true });
  const currentHead = headRes.ok ? headRes.stdout.trim().toLowerCase() : '';
  if (!currentHead || currentHead !== expectedHeadSha) {
    return {
      ok: false,
      blocked: 'head_drifted_during_verification',
      expectedHead: expectedHeadSha,
      currentHead,
      message: `Local dev HEAD drifted during verification (${expectedHeadSha.slice(0, 8)} -> ${currentHead.slice(0, 8) || 'unknown'}); re-run dev:land.`,
    };
  }
  return { ok: true };
}

function checkGitPreconditions(repoRoot, { execGitFn, skipFetch }) {
  const branchRes = execGitFn(repoRoot, ['symbolic-ref', '--short', 'HEAD'], { allowFailure: true });
  const branch = branchRes.ok ? branchRes.stdout.trim() : '';
  if (branch !== 'dev') {
    return { ok: false, blocked: 'wrong_branch', branch: branch || '(detached)', message: `dev:land only operates on branch 'dev' (current: '${branch || 'detached'}').` };
  }

  const gitDirRes = execGitFn(repoRoot, ['rev-parse', '--git-dir'], { allowFailure: true });
  if (!gitDirRes.ok || !gitDirRes.stdout.trim()) {
    return { ok: false, blocked: 'not_a_git_repo', message: 'Failed to resolve .git directory.' };
  }
  const absGitDir = path.resolve(repoRoot, gitDirRes.stdout.trim());
  for (const sentinel of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'BISECT_LOG']) {
    if (fs.existsSync(path.join(absGitDir, sentinel))) {
      return { ok: false, blocked: 'git_operation_in_progress', sentinel, message: `Git operation in progress (${sentinel}); resolve before running dev:land.` };
    }
  }

  if (execGitFn(repoRoot, ['status', '--porcelain=v1']).stdout.trim().length > 0) {
    return { ok: false, blocked: 'dirty_working_tree', message: 'Working tree must be completely clean before running dev:land.' };
  }

  if (!skipFetch) {
    const fetchRes = execGitFn(repoRoot, ['fetch', 'origin', 'dev'], { timeoutMs: GIT_PUSH_TIMEOUT_MS, allowFailure: true });
    if (!fetchRes.ok) return { ok: false, blocked: 'fetch_failed', message: `git fetch origin dev failed: ${fetchRes.stderr.trim().slice(0, 240)}` };
  }

  const originRes = execGitFn(repoRoot, ['rev-parse', '--verify', '--quiet', 'origin/dev^{commit}'], { allowFailure: true });
  const headRes = execGitFn(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { allowFailure: true });
  if (!originRes.ok || !headRes.ok) return { ok: false, blocked: 'missing_origin_dev', message: 'Could not resolve origin/dev or HEAD commit.' };

  const originSha = originRes.stdout.trim().toLowerCase();
  const headSha = headRes.stdout.trim().toLowerCase();
  const mbRes = execGitFn(repoRoot, ['merge-base', originSha, headSha], { allowFailure: true });
  if (!mbRes.ok || !HEX_SHA_RE.test(mbRes.stdout.trim())) {
    return { ok: false, blocked: 'unrelated_history', message: 'Could not compute merge-base between origin/dev and HEAD.' };
  }
  const mergeBase = mbRes.stdout.trim().toLowerCase();
  const aheadCount = parseInt(execGitFn(repoRoot, ['rev-list', '--count', `${mergeBase}..${headSha}`]).stdout.trim(), 10);
  if (!Number.isFinite(aheadCount) || aheadCount <= 0) {
    return { ok: true, upToDate: true, branch, originSha, headSha, mergeBase, aheadCount: 0 };
  }

  const mergeCount = parseInt(execGitFn(repoRoot, ['rev-list', '--merges', '--count', `${mergeBase}..${headSha}`]).stdout.trim(), 10);
  if (mergeCount > 0) {
    return { ok: false, blocked: 'non_linear_history', mergeCount, message: `Found ${mergeCount} merge commit(s) in origin/dev..HEAD; consolidate to linear commits first.` };
  }
  return { ok: true, upToDate: false, branch, originSha, headSha, mergeBase, aheadCount };
}

async function verifyRangeGates({
  repoRoot, baseSha, headSha, aheadCount, branch, repoCommonDir, stateDir, now, maxAgeMs,
  confirmUi, confirmGovernance, execGitFn, runTestsFn, hostProbeFn, testBaseRef,
}) {
  const changed = listRangeChangedFilesNoRenames(repoRoot, baseSha, headSha, execGitFn);
  if (!changed) return { ok: false, blocked: 'diff_failed', message: `Failed to list changed files across ${baseSha.slice(0, 8)}..${headSha.slice(0, 8)}.` };
  const classification = classifyDevLandFiles(changed);

  let reviewCoverage = { ok: true, skipped: 'docs_only', coveredBy: [], unreviewedCommits: [] };
  if (!classification.docOnly) {
    const receipts = loadApprovalReceipts({ stateDir, repoCommonDir, now, maxAgeMs });
    reviewCoverage = verifyReviewCoverage({ repoRoot, baseSha, headSha, receipts, execGitFn });
    if (!reviewCoverage.ok) {
      return {
        ok: false, blocked: 'review_approval_missing', branch, aheadCount, classification, reviewCoverage,
        message: `Missing cross-model APPROVE receipt coverage for ${reviewCoverage.unreviewedCommits.length} commit(s) in origin/dev..HEAD.`,
      };
    }
  }

  const testRes = await runTestsFn(repoRoot, testBaseRef);
  if (!testRes?.ok) {
    return {
      ok: false, blocked: 'tests_failed', branch, aheadCount, classification, reviewCoverage,
      testStatus: testRes?.status ?? 1, testTail: testRes?.tail || '',
      message: 'Build, invariants, or affected tests failed; 0 failures required for dev:land.',
    };
  }

  let hostProbe = { ok: true, skipped: true };
  if (classification.needsHostProbe) {
    hostProbe = await hostProbeFn();
    if (!hostProbe?.ok) {
      return { ok: false, blocked: 'host_probe_failed', branch, aheadCount, classification, reviewCoverage, hostProbe, message: 'Host contract probe failed.' };
    }
  }

  if (classification.governanceFiles.length > 0 && !confirmGovernance) {
    return {
      ok: false, blocked: 'governance_confirm_required', allTechnicalGatesPassed: true, branch, aheadCount,
      governanceFiles: classification.governanceFiles, visualFiles: classification.visualFiles,
      reviewCoverage, hostProbeOk: Boolean(hostProbe.ok),
      message: 'Governance/infra files changed; present diff and obtain explicit confirmation before passing --confirm-governance.',
    };
  }

  if (classification.visualFiles.length > 0 && !confirmUi) {
    return {
      ok: false, blocked: 'ui_visual_review_required', allTechnicalGatesPassed: true, branch, aheadCount,
      visualFiles: classification.visualFiles, reviewCoverage, hostProbeOk: Boolean(hostProbe.ok),
      message: 'Visual/UI/animation files changed; let user inspect local preview and confirm before passing --confirm-ui.',
    };
  }

  return { ok: true, classification, reviewCoverage, hostProbe };
}

/** Execute the full deterministic `dev:land` gate pipeline. */
export async function runDevLand(opts = {}) {
  const repoRoot = fs.realpathSync.native(path.resolve(opts.repoRoot || REPO_ROOT));
  const stateDir = opts.stateDir || STATE_DIR;
  const checkOnly = Boolean(opts.check);
  const noFetch = Boolean(opts.noFetch && checkOnly);
  const confirmUi = Boolean(opts.confirmUi);
  const confirmGovernance = Boolean(opts.confirmGovernance);
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const maxAgeMs = Number(opts.maxReceiptAgeMs) > 0 ? Number(opts.maxReceiptAgeMs) : MAX_LAND_RECEIPT_AGE_MS;
  const execGitFn = opts.execGitFn || defaultExecGit;
  const runTestsFn = opts.runTestsFn || defaultRunAffectedTests;
  const hostProbeFn = opts.hostProbeFn || (() => runHostContractProbe({ offline: false, requireLiveCdp: false }));

  const pre = checkGitPreconditions(repoRoot, { execGitFn, skipFetch: noFetch });
  if (!pre.ok) return pre;
  if (pre.upToDate) return { ok: true, status: 'up_to_date', pushed: false, branch: pre.branch, headSha: pre.headSha };

  const repoCommonDir = resolveGitCommonDir(repoRoot);
  const initialGates = await verifyRangeGates({
    repoRoot, baseSha: pre.mergeBase, headSha: pre.headSha, aheadCount: pre.aheadCount, branch: pre.branch,
    repoCommonDir, stateDir, now, maxAgeMs, confirmUi, confirmGovernance, execGitFn, runTestsFn, hostProbeFn,
    testBaseRef: pre.mergeBase,
  });
  if (!initialGates.ok) return initialGates;

  if (checkOnly) {
    return {
      ok: true, dryRun: true, readyToPush: true, pushed: false, branch: pre.branch, aheadCount: pre.aheadCount,
      classification: initialGates.classification, reviewCoverage: initialGates.reviewCoverage,
      hostProbeOk: Boolean(initialGates.hostProbe.ok),
    };
  }

  const preFetchDrift = assertCleanDevHead(repoRoot, pre.headSha, execGitFn);
  if (!preFetchDrift.ok) return preFetchDrift;

  const fetchRes = execGitFn(repoRoot, ['fetch', 'origin', 'dev'], { timeoutMs: GIT_PUSH_TIMEOUT_MS, allowFailure: true });
  if (!fetchRes.ok) return { ok: false, blocked: 'fetch_failed', message: `git fetch origin dev failed: ${fetchRes.stderr.trim().slice(0, 240)}` };

  // Re-verify immediately after network fetch so a branch switch during fetch can never rebase another branch.
  const postFetchDrift = assertCleanDevHead(repoRoot, pre.headSha, execGitFn);
  if (!postFetchDrift.ok) return postFetchDrift;

  const behindCount = parseInt(execGitFn(repoRoot, ['rev-list', '--count', `${pre.headSha}..origin/dev`]).stdout.trim(), 10);
  let rebased = false;
  let finalHead = pre.headSha;
  let finalGates = initialGates;

  if (Number.isFinite(behindCount) && behindCount > 0) {
    const rebaseRes = execGitFn(repoRoot, ['rebase', 'origin/dev'], { timeoutMs: GIT_PUSH_TIMEOUT_MS, allowFailure: true });
    if (!rebaseRes.ok) {
      execGitFn(repoRoot, ['rebase', '--abort'], { allowFailure: true });
      return { ok: false, blocked: 'rebase_conflict', message: 'Rebase onto origin/dev hit conflicts and was cleanly aborted. Resolve manually and re-review.' };
    }
    rebased = true;
    const newOrigin = execGitFn(repoRoot, ['rev-parse', 'origin/dev^{commit}']).stdout.trim().toLowerCase();
    finalHead = execGitFn(repoRoot, ['rev-parse', 'HEAD^{commit}']).stdout.trim().toLowerCase();
    const postAhead = parseInt(execGitFn(repoRoot, ['rev-list', '--count', `${newOrigin}..${finalHead}`]).stdout.trim(), 10);
    if (!Number.isFinite(postAhead) || postAhead <= 0) {
      return { ok: true, status: 'up_to_date', pushed: false, branch: pre.branch, headSha: finalHead, rebased };
    }

    finalGates = await verifyRangeGates({
      repoRoot, baseSha: newOrigin, headSha: finalHead, aheadCount: postAhead, branch: pre.branch,
      repoCommonDir, stateDir, now, maxAgeMs, confirmUi, confirmGovernance, execGitFn, runTestsFn, hostProbeFn,
      testBaseRef: newOrigin,
    });
    if (!finalGates.ok) return { ...finalGates, rebased: true };
  }

  const finalDrift = assertCleanDevHead(repoRoot, finalHead, execGitFn);
  if (!finalDrift.ok) return finalDrift;

  const pushRes = execGitFn(repoRoot, ['push', 'origin', `${finalHead}:refs/heads/dev`], { timeoutMs: GIT_PUSH_TIMEOUT_MS, allowFailure: true });
  if (!pushRes.ok) {
    return { ok: false, blocked: 'push_failed', message: `git push origin ${finalHead}:refs/heads/dev failed: ${pushRes.stderr.trim().slice(0, 300)}` };
  }

  return {
    ok: true, pushed: true, remote: 'origin/dev', branch: pre.branch, headSha: finalHead, rebased,
    aheadCount: pre.aheadCount, reviewCoverage: finalGates.reviewCoverage, hostProbeOk: Boolean(finalGates.hostProbe.ok),
  };
}

export function parseCliArgs(argv = []) {
  const opts = { check: false, noFetch: false, confirmUi: false, confirmGovernance: false, stateDir: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = String(argv[i] || '');
    if (tok === '--check') opts.check = true;
    else if (tok === '--no-fetch') opts.noFetch = true;
    else if (tok === '--confirm-ui') opts.confirmUi = true;
    else if (tok === '--confirm-governance') opts.confirmGovernance = true;
    else if (tok === '--state-dir' && argv[i + 1]) opts.stateDir = argv[++i];
    else if (tok.startsWith('--state-dir=')) opts.stateDir = tok.slice('--state-dir='.length);
    else if (tok.startsWith('-')) throw new Error(`Unknown or disallowed flag for dev:land: '${tok}'`);
  }
  return opts;
}

if (isDirectEntryExecution(import.meta.url)) {
  try {
    const result = await runDevLand(parseCliArgs(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(result.ok ? 0 : 1);
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ ok: false, blocked: 'invalid_args', message: String(err?.message || err) }, null, 2)}\n`);
    process.exit(1);
  }
}
