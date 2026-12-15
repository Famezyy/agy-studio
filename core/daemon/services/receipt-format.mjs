import path from 'node:path';
import { HOME } from '../env.mjs';
import { isSensitiveRepoPath } from '../remote/git-bridge.mjs';
import {
  MAX_RECEIPT_COMMANDS, escapeMdCell, formatRemoteSafePath, redactCommandText, sanitizeInline,
} from './receipt-transcript.mjs';

export const RECEIPT_SCHEMA_VERSION = 1;
export const MAX_DIFF_FILES = 40;
export const MAX_DIRTY_FILES = 60;

function numericFields(source, keys) {
  return Object.fromEntries(keys.map((key) => [key, Number(source?.[key] || 0)]));
}

/**
 * Strips absolute host filesystem paths and enforces strict read-only sanitization for Remote clients.
 * Zero thinking/CoT fields can ever pass through this explicit allowlist projection.
 */
export function sanitizeReceiptForRemote(receipt, { homeDir = HOME } = {}) {
  if (!receipt || typeof receipt !== 'object' || receipt.ok !== true) {
    return { ok: false, error: receipt?.error || 'receipt_unavailable' };
  }
  const repoName = receipt.repoRoot ? path.basename(receipt.repoRoot.replace(/\\/g, '/')) : '';
  const worktreeName = receipt.worktreePath
    ? receipt.isLinkedWorktree ? path.basename(receipt.worktreePath.replace(/\\/g, '/')) : 'main'
    : '';

  const redactFileEntry = (f) => {
    const sensitive = Boolean(f?.sensitive || isSensitiveRepoPath(f?.path || ''));
    return {
      path: sensitive ? `[sensitive:${path.basename(String(f?.path || ''))}]` : String(f?.path || ''),
      ...(f?.status ? { status: String(f.status) } : {}), added: Number(f?.added || 0),
      deleted: Number(f?.deleted || 0), ...(sensitive ? { sensitive: true } : {}),
    };
  };

  const redactAntiCheatItems = (items, fallbackLabel) =>
    (Array.isArray(items) ? items : []).slice(0, 8).map((v) => {
      const rawFile = String(v?.file || '');
      const sensitive = Boolean(rawFile && isSensitiveRepoPath(rawFile));
      const isAbsPath = path.isAbsolute(rawFile) || /^[A-Za-z]:[\\/]/.test(rawFile);
      const safeFile = sensitive
        ? `[sensitive:${path.basename(rawFile.replace(/\\/g, '/'))}]`
        : isAbsPath ? formatRemoteSafePath(rawFile, homeDir) : sanitizeInline(rawFile, 180);
      const safeDetail = sensitive
        ? sanitizeInline(`${String(v?.code || fallbackLabel)} in ${safeFile}`, 220)
        : redactCommandText(v?.detail || '', 220);
      return { code: String(v?.code || ''), file: safeFile, detail: safeDetail };
    });

  return {
    ok: true,
    schema: RECEIPT_SCHEMA_VERSION,
    fingerprint: String(receipt.fingerprint || ''),
    cid: String(receipt.cid || ''),
    parentCid: receipt.parentCid || null,
    raceGroupId: receipt.raceGroupId || null,
    repoName,
    worktreeName,
    repoRoot: formatRemoteSafePath(receipt.repoRoot, homeDir),
    worktreePath: formatRemoteSafePath(receipt.worktreePath, homeDir),
    isLinkedWorktree: Boolean(receipt.isLinkedWorktree),
    branch: String(receipt.branch || ''),
    detached: Boolean(receipt.detached),
    baseBranch: String(receipt.baseBranch || ''),
    headSha: String(receipt.headSha || ''),
    headShortSha: String(receipt.headShortSha || ''),
    ahead: Number(receipt.ahead || 0),
    behind: Number(receipt.behind || 0),
    dirtyCount: Number(receipt.dirtyCount || 0),
    dirtyFiles: (Array.isArray(receipt.dirtyFiles) ? receipt.dirtyFiles : []).slice(0, MAX_DIRTY_FILES).map(redactFileEntry),
    diffStat: {
      scope: String(receipt.diffStat?.scope || 'none'),
      ...numericFields(receipt.diffStat, [
        'filesChanged', 'added', 'deleted', 'committedFilesChanged', 'committedAdded', 'committedDeleted',
      ]),
      files: (Array.isArray(receipt.diffStat?.files) ? receipt.diffStat.files : []).slice(0, MAX_DIFF_FILES).map(redactFileEntry),
    },
    commands: (Array.isArray(receipt.commands) ? receipt.commands : []).slice(-MAX_RECEIPT_COMMANDS).map((c) => ({
      stepIndex: Number(c.stepIndex || 0), command: redactCommandText(c.command, 200),
      exitCode: c.exitCode === null || c.exitCode === undefined ? null : Number(c.exitCode),
      status: String(c.status || 'unknown'), isTestCommand: Boolean(c.isTestCommand),
      isObservationCommand: Boolean(c.isObservationCommand),
      scopedToWorktree: c.scopedToWorktree !== false,
      ...(c.maskedExitCode ? { maskedExitCode: true, maskedReason: String(c.maskedReason || '') } : {}),
      startedAt: Number(c.startedAt || 0), completedAt: Number(c.completedAt || 0),
      durationMs: c.durationMs === null || c.durationMs === undefined ? null : Number(c.durationMs),
    })),
    commandStats: {
      ...numericFields(receipt.commandStats, ['total', 'testRuns', 'passedTests', 'failedTests']),
      lastTestStepIndex: receipt.commandStats?.lastTestStepIndex ?? null,
      lastTestAt: receipt.commandStats?.lastTestAt ?? null,
      lastTestCommand: redactCommandText(receipt.commandStats?.lastTestCommand || '', 160),
      lastPassedTestStepIndex: receipt.commandStats?.lastPassedTestStepIndex ?? null,
      lastPassedTestAt: receipt.commandStats?.lastPassedTestAt ?? null,
      lastEditStepIndex: receipt.commandStats?.lastEditStepIndex ?? null,
      lastEditAt: receipt.commandStats?.lastEditAt ?? null,
      lastEditPath: isSensitiveRepoPath(receipt.commandStats?.lastEditPath || '')
        ? '[sensitive]'
        : sanitizeInline(receipt.commandStats?.lastEditPath || '', 180),
      probeRuns: Number(receipt.commandStats?.probeRuns || 0),
      passedProbeRuns: Number(receipt.commandStats?.passedProbeRuns || 0),
      lastObservationAt: receipt.commandStats?.lastObservationAt ?? null,
      lastObservationCommand: redactCommandText(receipt.commandStats?.lastObservationCommand || '', 160),
    },
    verificationState: String(receipt.verificationState || 'no_tests'),
    editedAfterLastTest: Boolean(receipt.editedAfterLastTest),
    verificationReasons: Array.isArray(receipt.verificationReasons) ? receipt.verificationReasons.map(String) : [],
    warnings: Array.isArray(receipt.warnings) ? receipt.warnings.map(String) : [],
    antiCheat: {
      available: Boolean(receipt.antiCheat?.available), passed: receipt.antiCheat?.passed !== false,
      ...numericFields(receipt.antiCheat, ['testFilesTouched', 'assertionsAdded', 'assertionsRemoved']),
      violations: redactAntiCheatItems(receipt.antiCheat?.violations, 'violation'),
      advisories: redactAntiCheatItems(receipt.antiCheat?.advisories, 'advisory'),
    },
    observation: receipt.observation
      ? {
          acceptanceConfigPresent: Boolean(receipt.observation.acceptanceConfigPresent),
          probeCount: Number(receipt.observation.probeCount || 0),
          probeRuns: Number(receipt.observation.probeRuns || 0),
          passedProbeRuns: Number(receipt.observation.passedProbeRuns || 0),
          lastObservationAt: receipt.observation.lastObservationAt ?? null,
          lastObservationCommand: redactCommandText(receipt.observation.lastObservationCommand || '', 160),
          freshArtifactsCount: Number(receipt.observation.freshArtifactsCount || 0),
          matchedArtifactsCount: Number(receipt.observation.matchedArtifactsCount || 0),
          deployedAt: receipt.observation.deployedAt ?? null,
          freshSinceDeploy:
            typeof receipt.observation.freshSinceDeploy === 'boolean'
              ? receipt.observation.freshSinceDeploy
              : null,
          staleAfterEdit: Boolean(receipt.observation.staleAfterEdit),
          status: String(receipt.observation.status || 'unobserved'),
        }
      : null,
    cost: {
      available: Boolean(receipt.cost?.available),
      self: numericFields(receipt.cost?.self, [
        'turns', 'calls', 'inputTokens', 'cacheReadTokens', 'outputTokens', 'totalTokens', 'sessionCacheRate',
      ]),
      withDescendants: numericFields(receipt.cost?.withDescendants, [
        'childCount', 'childCalls', 'childTotalTokens', 'combinedTotalTokens',
      ]),
    },
    executionModel: sanitizeInline(receipt.executionModel || '', 96),
    reviewVerdict: {
      status: String(receipt.reviewVerdict?.status || 'none'),
      reviewer: sanitizeInline(receipt.reviewVerdict?.reviewer || '', 64),
      kind: sanitizeInline(receipt.reviewVerdict?.kind || '', 32),
      auditedAt: receipt.reviewVerdict?.auditedAt ?? null,
      staleAfterEdit: Boolean(receipt.reviewVerdict?.staleAfterEdit),
      pendingProposal: receipt.reviewVerdict?.pendingProposal
        ? {
            kind: sanitizeInline(receipt.reviewVerdict.pendingProposal.kind || '', 32),
            reason: sanitizeInline(receipt.reviewVerdict.pendingProposal.reason || '', 160),
            ts: Number(receipt.reviewVerdict.pendingProposal.ts || 0),
          }
        : null,
      detail: sanitizeInline(receipt.reviewVerdict?.detail || '', 160),
      history: Array.isArray(receipt.reviewVerdict?.history)
        ? receipt.reviewVerdict.history.slice(-12).map((h) => ({
          kind: sanitizeInline(h?.kind || '', 32), reviewer: sanitizeInline(h?.reviewer || '', 64),
          ...(h?.workerName ? { workerName: sanitizeInline(h.workerName, 32) } : {}),
          ...(h?.verdict ? { verdict: sanitizeInline(h.verdict, 24) } : {}),
          ...(Number.isFinite(Number(h?.stepIndex)) ? { stepIndex: Number(h.stepIndex) } : {}),
          ts: h?.ts ?? null,
        }))
        : [],
    },
    compactionGen: Number(receipt.compactionGen || 0),
    landEligibility: {
      canLand: Boolean(receipt.landEligibility?.canLand),
      reasons: Array.isArray(receipt.landEligibility?.reasons) ? receipt.landEligibility.reasons.map(String) : [],
      recommendedMode: receipt.landEligibility?.recommendedMode === 'squash' ? 'squash' : 'merge',
      desktopOnly: true,
    },
    summary: receipt.summary ? { ...receipt.summary } : null,
    generatedAt: Number(receipt.generatedAt || 0),
  };
}

function fmtCompactTokens(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v));
}

export function formatReceiptMarkdown(receipt, { lang = 'en' } = {}) {
  if (!receipt || typeof receipt !== 'object') return '';
  const zh = /^zh/i.test(String(lang || ''));

  const vLabels = {
    passed: zh ? '✅ 已通过测试验证 (`passed`)' : '✅ Verified (`passed`)',
    failed: zh ? '❌ 最近测试失败 (`failed`)' : '❌ Tests Failed (`failed`)',
    unverified_after_edit: zh ? '⚠️ 改后未复测 (`unverified_after_edit`)' : '⚠️ Unverified After Edit (`unverified_after_edit`)',
    no_tests: zh ? '⚪ 未检测到有效测试运行 (`no_tests`)' : '⚪ No Verified Test Runs (`no_tests`)',
  };
  const vText = vLabels[receipt.verificationState] || vLabels.no_tests;

  const lines = [zh ? '## 交付回执 (Evidence Receipt)' : '## Evidence Receipt', ''];
  const branchLine = receipt.branch
    ? `\`${escapeMdCell(receipt.branch, 120)}\`${receipt.baseBranch ? ` → \`${escapeMdCell(receipt.baseBranch, 80)}\`` : ''}${
        receipt.headShortSha ? ` @ \`${receipt.headShortSha}\`` : ''
      }${receipt.ahead > 0 ? ` (+${receipt.ahead} commits)` : ''}`
    : zh ? '无绑定 Git 仓库' : 'No Git repository bound';

  lines.push(`- **${zh ? '验证状态' : 'Verification'}**: ${vText}`);
  lines.push(`- **${zh ? '分支与提交' : 'Branch / HEAD'}**: ${branchLine}`);
  if (receipt.diffStat && receipt.diffStat.scope !== 'none') {
    lines.push(
      `- **${zh ? '改动统计' : 'Diff Stat'}**: \`+${receipt.diffStat.added} / -${receipt.diffStat.deleted}\` (${receipt.diffStat.filesChanged} ${zh ? '个文件' : 'files'}${
        receipt.dirtyCount > 0 ? `, ${receipt.dirtyCount} ${zh ? '未提交' : 'dirty'}` : zh ? ', 工作区干净' : ', clean tree'
      })`
    );
  }

  const rv = receipt.reviewVerdict || {};
  const rvText =
    rv.status && rv.status !== 'none'
      ? `\`${rv.status}\`${rv.reviewer ? ` (${escapeMdCell(rv.reviewer, 64)})` : ''}${rv.staleAfterEdit ? (zh ? ' · 改后待复审' : ' · stale after edit') : ''}`
      : zh ? '未记录 (`none`)' : 'None (`none`)';
  lines.push(`- **${zh ? '审查印章' : 'Review Gate'}**: ${rvText} · **G${Number(receipt.compactionGen || 0)}**`);
  if (receipt.executionModel) {
    lines.push(`- **${zh ? '执行模型' : 'Execution Model'}**: \`${escapeMdCell(receipt.executionModel, 96)}\``);
  }
  if (receipt.antiCheat?.available) {
    const ac = receipt.antiCheat;
    const advisoryCount = Array.isArray(ac.advisories) ? ac.advisories.length : 0;
    const acText = ac.passed
      ? zh
        ? advisoryCount > 0 ? `✅ 通过 (${advisoryCount} 项提示)` : '✅ 通过'
        : advisoryCount > 0 ? `✅ Passed (${advisoryCount} advisory)` : '✅ Passed'
      : zh
        ? `❌ 发现 ${ac.violations?.length || 0} 项告警 (${ac.violations.map((v) => v.code).join(', ')})`
        : `❌ ${ac.violations?.length || 0} alert(s) (${ac.violations.map((v) => v.code).join(', ')})`;
    lines.push(`- **${zh ? '测试防作弊' : 'Test Anti-Cheat'}**: ${acText}`);
  }
  if (receipt.observation && typeof receipt.observation === 'object') {
    const obs = receipt.observation;
    const obsLabels = {
      fresh_observed: zh ? '✅ 已实测 (`fresh_observed`)' : '✅ Fresh Observed (`fresh_observed`)',
      artifact_only: zh ? '⚠️ 仅产物文件、无探针实跑 (`artifact_only`)' : '⚠️ Artifact Only — No Probe Run (`artifact_only`)',
      stale_pre_deploy: zh ? '⚠️ 部署前旧观测 (`stale_pre_deploy`)' : '⚠️ Stale Pre-Deploy (`stale_pre_deploy`)',
      stale_after_edit: zh ? '⚠️ 改后旧观测 (`stale_after_edit`)' : '⚠️ Stale After Edit (`stale_after_edit`)',
      unobserved: zh ? '⚪ 未观测 (`unobserved`)' : '⚪ Unobserved (`unobserved`)',
    };
    const obsBase = obsLabels[obs.status] || obsLabels.unobserved;
    const deployNote =
      obs.freshSinceDeploy === true
        ? zh ? ' · 部署后有效' : ' · fresh since deploy'
        : obs.freshSinceDeploy === false
          ? obs.lastObservationAt
            ? zh ? ' · 需部署后复测' : ' · stale before deploy'
            : zh ? ' · 待部署后实测' : ' · awaiting post-deploy observation'
          : '';
    lines.push(`- **${zh ? '实测观测' : 'Observation'}**: ${obsBase}${deployNote}`);
  }

  if (receipt.cost?.available) {
    const selfCost = receipt.cost.self || {};
    const descCost = receipt.cost.withDescendants || {};
    const childNote =
      descCost.childCount > 0 ? ` (+${descCost.childCount} sub: ${fmtCompactTokens(descCost.childTotalTokens)})` : '';
    lines.push(
      `- **${zh ? 'Token 开销' : 'Token Cost'}**: ${fmtCompactTokens(selfCost.totalTokens)} (in ${fmtCompactTokens(selfCost.inputTokens)} / cache ${fmtCompactTokens(selfCost.cacheReadTokens)} [${selfCost.sessionCacheRate || 0}%] / out ${fmtCompactTokens(selfCost.outputTokens)})${childNote}`
    );
  }
  if (receipt.cid) {
    lines.push(
      `- **${zh ? '会话 ID / 指纹' : 'Conversation / Fingerprint'}**: \`${escapeMdCell(receipt.cid, 64)}\` · \`${escapeMdCell(receipt.fingerprint || '', 24)}\``
    );
  }

  const cmds = Array.isArray(receipt.commands) ? receipt.commands : [];
  const testCmds = cmds.filter((c) => (c.isTestCommand || c.isObservationCommand) && c.scopedToWorktree !== false);
  const displayCmds = (testCmds.length > 0 ? testCmds : cmds).slice(-8);
  if (displayCmds.length > 0) {
    lines.push('', zh ? '### 实跑命令证据' : '### Executed Commands', '');
    lines.push(zh ? '| 状态 | 退出码 | 命令 |' : '| Status | Exit | Command |');
    lines.push('| --- | --- | --- |');
    for (const c of displayCmds) {
      const st = c.status === 'passed' ? 'PASS' : c.status === 'failed' ? 'FAIL' : c.status.toUpperCase();
      const rc = c.exitCode === null || c.exitCode === undefined ? '—' : String(c.exitCode);
      lines.push(`| ${st} | \`${rc}\` | \`${escapeMdCell(c.command, 140)}\` |`);
    }
  }

  const diffFiles = Array.isArray(receipt.diffStat?.files) ? receipt.diffStat.files : [];
  if (diffFiles.length > 0) {
    lines.push('', zh ? '### 变更文件摘要' : '### Changed Files', '');
    for (const f of diffFiles.slice(0, 12)) {
      lines.push(`- \`${escapeMdCell(f.path, 180)}\` (\`+${f.added} / -${f.deleted}\`)`);
    }
    if (receipt.diffStat.filesChanged > 12) {
      lines.push(`- ... (+${receipt.diffStat.filesChanged - 12} ${zh ? '个文件' : 'more files'})`);
    }
  }

  lines.push('');
  return `${lines.join('\n')}\n`;
}
