import { UI_AGY_MS_ROW_DESC, UI_AGY_MS_ROW_TEXT, UI_AGY_MS_ROW_TITLE } from '../../core/dom.mjs';
/**
 * Pure-DOM Views for AGY Studio Settings -> Version & Self-Update Card (L1).
 */
import { asText, isArray } from '../../core/env.mjs';
import { settingsElement } from './ui-primitives.mjs';
import { h } from '../../shared/dom-kit.mjs';
import { renderActionBtn, renderSection } from './ui-primitives.mjs';

const BLOCK_REASON_TEXT = {
  dirty_worktree: ['存在未提交改动，已禁用自动更新，请手动更新。', 'Uncommitted changes detected. Update manually.'],
  linked_worktree: ['当前运行在独立工作树中，请从主目录手动更新。', 'Running in a separate worktree. Update from the main checkout.'],
  non_release_branch: ['当前处于自定义分支，请手动更新。', 'On a custom branch. Update manually.'],
  local_ahead_commits: ['本地分支含未推送提交，已禁用自动更新。', 'Local branch has unpushed commits. Update manually.'],
  deploy_mismatch: ['安装位置不一致，请手动更新。', 'Installation paths differ. Update manually.'],
  parent_dir_not_writable: ['安装目录不可写，无法原地更新，请手动更新。', 'Install directory is not writable. Update manually.'],
  missing_release_asset: ['当前平台安装包或校验文件未就绪，请稍后再试或前往发布页。', 'Package or checksum for this platform is not ready yet.'],
  unsupported_install_mode: ['当前安装方式不支持应用内更新，请使用下方更新命令。', 'In-app update is unavailable for this install. Use the command below.'],
};

const WORKER_ERR_TEXT = {
  rate_limited: ['GitHub 请求达到上限，请稍后再试或手动更新。', 'GitHub rate limit reached. Try again later or update manually.'],
  network_timeout: ['连接 GitHub 超时，请检查网络或代理设置。', 'Timed out reaching GitHub. Check network or proxy settings.'],
  network_error: ['无法连接 GitHub，请检查网络或代理设置。', 'Unable to reach GitHub. Check network or proxy settings.'],
  worker_exited_unexpectedly: ['更新进程意外退出，请使用下方命令手动更新。', 'Updater stopped unexpectedly. Use the manual command below.'],
  update_timed_out: ['更新等待超时，请重试或手动检查。', 'Update timed out. Try again or use the manual command.'],
  reconnect_timeout: ['守护进程重启耗时较长，暂未恢复连接，请稍后刷新状态。', 'Daemon reconnect timed out after restart. Refresh status shortly.'],
  invalid_sha256_manifest: ['发布页校验文件无效，已中止更新。', 'Release checksum file is invalid. Update aborted.'],
  update_start_failed: ['无法启动更新，请重试或手动更新。', 'Could not start update. Try again or update manually.'],
  update_already_running: ['已有更新正在进行中。', 'An update is already in progress.'],
};

const CHANNELS = {
  prebuilt: ['预编译包', 'Prebuilt'], stable: ['稳定版', 'Stable'], edge: ['开发版 (main)', 'Edge (main)'],
  custom: ['自定义分支', 'Custom branch'],
};

const PHASES = {
  downloading: [22, '1/4 正在下载更新…', '1/4 Downloading update…'],
  verifying: [42, '2/4 正在校验完整性…', '2/4 Verifying checksum…'],
  applying: [60, '2/4 正在应用更新文件…', '2/4 Applying update files…'],
  installing: [78, '3/4 正在同步依赖与插件…', '3/4 Installing and syncing plugins…'],
  restarting: [92, '4/4 正在重启守护进程（不会关闭 Antigravity）', '4/4 Restarting daemon (Antigravity stays open)'],
};

function mapPhaseView(job, disconnectCount, L) {
  const phase = job?.phase || 'downloading';
  const key = phase === 'staging' ? 'applying' : phase;
  const [pct, zh, en] = PHASES[key] || [50, '正在更新…', 'Updating…'];
  const note = key === 'restarting' && disconnectCount > 0 ? L(' · 等待重连…', ' · waiting to reconnect…') : '';
  return { pct, label: L(zh, en) + note };
}

function safeHttpsReleaseUrl(rawUrl) {
  try {
    const u = new URL(asText(rawUrl));
    if (u.protocol === 'https:' && u.hostname === 'github.com') return u.toString();
  } catch {}
  return 'https://github.com/LiWithDream/agy-studio/releases/latest';
}

function formatErrorText(code, rawMessage, L) {
  const hit = code && WORKER_ERR_TEXT[code];
  if (hit) return L(hit[0], hit[1]);
  if (asText(rawMessage || code).startsWith('sha256_mismatch')) {
    return L('下载包校验不匹配，已阻止安装。', 'Package checksum mismatch. Installation blocked.');
  }
  return L('更新未能完成，请重试或使用下方手动更新命令。', 'Update could not be completed. Try again or use the command below.');
}

export function renderUpdateCard(state, L, doc) {
  const div = settingsElement(doc, 'div');
  const span = settingsElement(doc, 'span', true);
  const panel = (tone, ...ch) => div(tone ? `agy-ms-upd-panel ${tone}` : 'agy-ms-upd-panel', ...ch);
  const statusTitle = (txt) => div('agy-ms-upd-status-title', txt);
  const desc = (txt) => div(UI_AGY_MS_ROW_DESC, txt);
  const btn = (a, lbl, cls = '', attrs = {}) => renderActionBtn(a, lbl, cls, attrs, doc);

  const info = state?.updateVersionInfo || null;
  const local = state?.updateCheck?.local || info?.local || null;
  const checkRes = state?.updateCheck || null;
  const check = checkRes?.ok ? checkRes.check : null;
  const job = state?.updateJob !== undefined ? state.updateJob : info?.status || null;
  const inProgress = Boolean(job?.inProgress);
  const starting = Boolean(state?.updateStarting);
  const checking = Boolean(state?.updateChecking);

  const verStr = local?.version && local.version !== '0.0.0' ? `v${local.version}` : '—';
  const channel = local?.channel || 'unknown';
  const chPair = CHANNELS[channel];
  const channelLabel = chPair ? L(chPair[0], chPair[1]) : L('本地安装', 'Local');
  const subMeta =
    channel === 'edge' && local?.shortSha
      ? `${L('提交', 'Commit')} ${local.shortSha}`
      : local?.releaseTag
        ? `${L('标签', 'Tag')} ${local.releaseTag}`
        : L('点击检查更新时才查询新版本', 'Checks for new versions on request.');

  const releaseUrl = safeHttpsReleaseUrl(check?.releasePageUrl || checkRes?.releasePageUrl || info?.releasePageUrl);
  const releaseLink = (lbl) => h('a', { doc, className: 'agy-ms-btn agy-ms-upd-link', href: releaseUrl, target: '_blank', rel: 'noopener noreferrer' }, lbl);
  const manualActions = () => div('agy-ms-upd-actions', btn('update-copy-cmd', L('复制更新命令', 'Copy command')), releaseLink(L('查看发布页', 'View release')));
  let detailEl = null;

  if (inProgress) {
    const pv = mapPhaseView(job, Number(state?.updateDisconnectCount || 0), L);
    detailEl = panel(
      '',
      div('agy-ms-upd-phase-row', span('', pv.label), span('agy-ms-upd-pct', `${pv.pct}%`)),
      div({ className: 'agy-ms-upd-bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pv.pct) }, div({ className: 'agy-ms-upd-bar-fill', style: { width: `${pv.pct}%` } }))
    );
  } else if (job?.phase === 'succeeded') {
    const targetText = job.installMode === 'git-edge' && job.targetSha ? `main (${job.targetSha.slice(0, 7)})` : `v${job.toVersion || local?.version || ''}`;
    detailEl = panel(
      'is-ok',
      statusTitle(L(`✓ 已更新至 ${targetText}`, `✓ Updated to ${targetText}`)),
      desc(L('界面与守护进程已同步，无需重启 Antigravity。', 'UI and daemon synced; no Antigravity restart needed.'))
    );
  } else if (job?.phase === 'failed') {
    detailEl = panel(
      'is-err',
      statusTitle(formatErrorText(job.error, job.error, L)),
      job.rolledBack ? div('agy-ms-upd-rollback', L('✓ 已自动回滚至更新前版本', '✓ Rolled back to previous version')) : null,
      manualActions()
    );
  } else if (checkRes && !checkRes.ok) {
    detailEl = panel('is-warn', statusTitle(formatErrorText(checkRes.error, checkRes.message, L)), manualActions());
  } else if (check && !check.updateAvailable) {
    const hint = check.channel === 'edge' && check.latestTag
      ? L(`主分支已是最新 · 最近正式版 ${check.latestTag}`, `main is up to date · Latest release ${check.latestTag}`)
      : L('当前已是最新版本。', 'You are on the latest version.');
    detailEl = panel('is-ok', statusTitle(L(`✓ 已是最新版本 (${verStr})`, `✓ Up to date (${verStr})`)), desc(hint));
  } else if (check && check.updateAvailable) {
    const elig = checkRes?.eligibility || info?.eligibility || { canSelfUpdate: false, blockReason: 'unsupported_install_mode' };
    const headline =
      check.channel === 'edge'
        ? L(`发现新提交：${local?.shortSha || 'HEAD'} → ${check.targetShortSha || 'origin/main'}${check.behindCount ? `（落后 ${check.behindCount}）` : ''}`, `New commits on main: ${local?.shortSha || 'HEAD'} → ${check.targetShortSha || 'origin/main'}${check.behindCount ? ` (${check.behindCount} behind)` : ''}`)
        : L(`发现新版本：${verStr} → v${check.latestVersion}`, `Update available: ${verStr} → v${check.latestVersion}`);
    const reasonPair = !elig.canSelfUpdate ? BLOCK_REASON_TEXT[elig.blockReason] || BLOCK_REASON_TEXT.unsupported_install_mode : null;
    const primaryLbl = check.channel === 'edge' ? L('立即更新', 'Update Now') : L(`更新到 v${check.latestVersion}`, `Update to v${check.latestVersion}`);

    detailEl = panel(
      '',
      statusTitle(headline),
      check.channel === 'edge' && check.latestTag ? desc(L(`最近正式版：${check.latestTag}`, `Latest release: ${check.latestTag}`)) : null,
      isArray(check.notes) && check.notes.length ? h('ul', { className: 'agy-ms-upd-notes', doc }, check.notes.map((line) => h('li', { doc }, line))) : null,
      reasonPair ? div('agy-ms-upd-reason', L(reasonPair[0], reasonPair[1])) : null,
      elig.canSelfUpdate
        ? [
            div('agy-ms-upd-actions', btn('update-arm', primaryLbl, 'is-primary', { disabled: starting }), btn('update-copy-cmd', L('复制命令', 'Copy command')), releaseLink(L('更新说明', 'Release notes'))),
            state?.updateArmed
              ? div(
                  'agy-ms-upd-confirm',
                  span('', L('将更新 AGY Studio 并短暂重启守护进程（不会关闭 Antigravity），确认继续？', 'Update AGY Studio and briefly restart its daemon (Antigravity stays open)?')),
                  span({ style: { display: 'inline-flex', gap: '6px', flexShrink: '0' } }, btn('update-cancel', L('取消', 'Cancel'), '', { disabled: starting }), btn('update-confirm', starting ? L('启动中…', 'Starting…') : L('确认更新', 'Confirm Update'), 'is-primary', { disabled: starting }))
                )
              : null,
          ]
        : manualActions()
    );
  }

  const hdrEl = div(
    'agy-ms-upd-hdr',
    div(
      UI_AGY_MS_ROW_TEXT,
      div('agy-ms-upd-title-line', span(UI_AGY_MS_ROW_TITLE, `AGY Studio ${verStr}`), span({ className: 'agy-ms-upd-badge', 'data-channel': channel }, channelLabel)),
      desc(subMeta)
    ),
    btn('update-check', checking ? L('检查中…', 'Checking…') : L('检查更新', 'Check for updates'), '', { disabled: checking || inProgress || starting })
  );

  return renderSection(L('版本与更新', 'Version & Updates'), [hdrEl, detailEl], '', doc);
}
