#!/usr/bin/env node
/**
 * Fail-closed verifier for GitHub Actions `v*` release tags (`scripts/ci/verify-tag-reuse.mjs`).
 * Determines whether the exact tagged commit SHA has ALREADY passed the full cross-platform
 * macOS + Windows matrix and prebuilt archive smoke in canonical `.github/workflows/ci.yml`
 * on a `main` push, allowing the tag run to skip duplicate full-matrix tests while still
 * running fresh `stranded-branches`, `preflight`, and `release` jobs.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { isDirectEntryExecution } from '../../core/daemon/env.mjs';

export const CANONICAL_WORKFLOW_PATH = '.github/workflows/ci.yml';

export const REQUIRED_FULL_MATRIX_JOBS = Object.freeze([
  {
    name: 'preflight',
    requiredSteps: [
      'Run L0 static & behavioral invariants',
      'Check JS/ESM syntax across tracked sources',
    ],
  },
  {
    name: 'test (macos-latest, 22)',
    requiredSteps: [
      'Run full test suite (macOS)',
      'Smoke check prebuilt release archive & CLI entrypoints',
      'Verify tests leave git working tree clean',
    ],
  },
  {
    name: 'test (windows-latest, 22)',
    requiredSteps: [
      'Run full test suite under Windows non-ASCII + space paths',
      'Smoke check prebuilt release archive & CLI entrypoints',
      'Verify tests leave git working tree clean',
    ],
  },
  {
    name: 'ci-gate',
    requiredSteps: ['Verify required CI tier succeeded'],
  },
]);

function normalizeSha(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return /^[0-9a-f]{40}$/.test(s) ? s : '';
}

export function defaultIsMainAncestor(sha, { cwd = process.cwd() } = {}) {
  const clean = normalizeSha(sha);
  if (!clean) return false;
  try {
    execFileSync('git', ['-C', cwd, 'merge-base', '--is-ancestor', clean, 'origin/main'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

export function evaluateTagReuseCandidate({
  run,
  jobs,
  targetSha,
  workflowPath = CANONICAL_WORKFLOW_PATH,
} = {}) {
  const expectedSha = normalizeSha(targetSha);
  if (!expectedSha) return { ok: false, reason: 'invalid_target_sha' };
  if (!run || typeof run !== 'object') return { ok: false, reason: 'missing_run' };
  if (run.event !== 'push') return { ok: false, reason: `unexpected_event:${run.event || 'unknown'}` };
  if (run.head_branch !== 'main') return { ok: false, reason: `unexpected_branch:${run.head_branch || 'unknown'}` };
  if (normalizeSha(run.head_sha) !== expectedSha) return { ok: false, reason: 'sha_mismatch' };
  if (run.status !== 'completed' || run.conclusion !== 'success') {
    return { ok: false, reason: `run_not_successful:${run.status || 'unknown'}/${run.conclusion || 'none'}` };
  }
  if (String(run.path || '').trim() !== workflowPath) {
    return { ok: false, reason: `unexpected_workflow_path:${run.path || 'missing'}` };
  }
  if (!Array.isArray(jobs) || jobs.length === 0) return { ok: false, reason: 'missing_jobs' };

  const byName = new Map();
  for (const job of jobs) {
    if (job && typeof job.name === 'string') {
      byName.set(job.name, job);
    }
  }

  for (const req of REQUIRED_FULL_MATRIX_JOBS) {
    const job = byName.get(req.name);
    if (!job) return { ok: false, reason: `missing_job:${req.name}` };
    if (job.status !== 'completed' || job.conclusion !== 'success') {
      return { ok: false, reason: `job_not_success:${req.name}:${job.conclusion || job.status || 'unknown'}` };
    }
    const steps = Array.isArray(job.steps) ? job.steps : [];
    for (const stepName of req.requiredSteps) {
      const step = steps.find((s) => s && s.name === stepName);
      if (!step || step.conclusion !== 'success') {
        return { ok: false, reason: `step_not_success:${req.name}:${stepName}` };
      }
    }
  }

  return {
    ok: true,
    runId: run.id ?? null,
    runAttempt: run.run_attempt ?? 1,
    htmlUrl: run.html_url || '',
  };
}

async function fetchGithubJson(url, token, fetchImpl) {
  const res = await fetchImpl(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'agy-studio-ci',
    },
  });
  if (!res || !res.ok) {
    throw new Error(`GitHub API ${res?.status ?? 'ERR'} for ${url}`);
  }
  return res.json();
}

export async function verifyTagReuse({
  repo = process.env.GITHUB_REPOSITORY || '',
  sha = process.env.GITHUB_SHA || '',
  ref = process.env.GITHUB_REF || '',
  eventName = process.env.GITHUB_EVENT_NAME || '',
  token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '',
  apiBase = process.env.GITHUB_API_URL || 'https://api.github.com',
  workflowPath = CANONICAL_WORKFLOW_PATH,
  fetchImpl = globalThis.fetch,
  isMainAncestorFn = defaultIsMainAncestor,
} = {}) {
  if (eventName !== 'push' || !String(ref).startsWith('refs/tags/v')) {
    return { reusable: false, reason: 'not_release_tag_push' };
  }
  const targetSha = normalizeSha(sha);
  if (!targetSha) return { reusable: false, reason: 'invalid_sha' };
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(String(repo))) {
    return { reusable: false, reason: 'invalid_repo' };
  }
  if (!token) return { reusable: false, reason: 'missing_token' };
  if (typeof fetchImpl !== 'function') return { reusable: false, reason: 'missing_fetch' };

  let onMain = false;
  try {
    onMain = Boolean(await isMainAncestorFn(targetSha));
  } catch {
    onMain = false;
  }
  if (!onMain) return { reusable: false, reason: 'not_on_origin_main' };

  const workflowFile = workflowPath.split('/').pop() || 'ci.yml';
  const base = String(apiBase).replace(/\/+$/, '');
  const runsUrl =
    `${base}/repos/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs` +
    `?head_sha=${targetSha}&branch=main&event=push&status=completed&per_page=20`;

  let runsPayload;
  try {
    runsPayload = await fetchGithubJson(runsUrl, token, fetchImpl);
  } catch (err) {
    return { reusable: false, reason: `api_runs_error:${err?.message || 'unknown'}` };
  }

  const runs = Array.isArray(runsPayload?.workflow_runs) ? runsPayload.workflow_runs : [];
  const candidates = runs.filter(
    (r) =>
      r &&
      r.event === 'push' &&
      r.head_branch === 'main' &&
      r.status === 'completed' &&
      r.conclusion === 'success' &&
      normalizeSha(r.head_sha) === targetSha &&
      String(r.path || '').trim() === workflowPath
  );
  if (candidates.length === 0) {
    return { reusable: false, reason: 'no_matching_main_ci_run' };
  }

  let lastFailure = 'no_full_matrix_candidate';
  for (const run of candidates) {
    const attempt = Number.isInteger(run.run_attempt) && run.run_attempt > 0 ? run.run_attempt : 1;
    const jobsUrl = `${base}/repos/${repo}/actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=100`;
    let jobsPayload;
    try {
      jobsPayload = await fetchGithubJson(jobsUrl, token, fetchImpl);
    } catch (err) {
      lastFailure = `api_jobs_error:${err?.message || 'unknown'}`;
      continue;
    }
    const jobs = Array.isArray(jobsPayload?.jobs) ? jobsPayload.jobs : [];
    const check = evaluateTagReuseCandidate({ run, jobs, targetSha, workflowPath });
    if (check.ok) {
      return {
        reusable: true,
        reason: 'verified_main_full_matrix',
        sourceRunId: String(check.runId ?? ''),
        sourceRunAttempt: check.runAttempt,
        sourceRunUrl: check.htmlUrl,
      };
    }
    lastFailure = check.reason;
  }

  return { reusable: false, reason: lastFailure };
}

function writeGithubOutputs(outputFile, result) {
  if (!outputFile) return;
  const clean = (val) => String(val ?? '').replace(/[\r\n]+/g, ' ').trim();
  const lines = [
    `reusable=${result.reusable ? 'true' : 'false'}`,
    `reason=${clean(result.reason)}`,
    `source_run_id=${clean(result.sourceRunId || '')}`,
  ];
  fs.appendFileSync(outputFile, `${lines.join('\n')}\n`, 'utf8');
}

if (isDirectEntryExecution(import.meta.url)) {
  const result = await verifyTagReuse();
  writeGithubOutputs(process.env.GITHUB_OUTPUT || '', result);
  console.log(JSON.stringify(result));
}
