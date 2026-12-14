/**
 * Pure-DOM Views for AGY Studio Settings -> Autonomy Profile, Review, Codex & Compaction Pages.
 */
import { resolveActiveWorkspacePath } from '../../core/env.mjs';
import { createAutonomyIconSvg } from '../../shared/autonomy-icons.mjs';
import { fragmentWithDoc, h } from '../../shared/dom-kit.mjs';
import {
  isSameRepoAllowlistPath,
  normalizeRepoAllowlistPath,
  resolveAutonomyProfileState,
} from '../../shared/prefs-schema.mjs';
import {
  percentOptions,
  pickReviewModel,
  renderActionBtn,
  renderCard,
  renderDescRow,
  renderDrillRow,
  renderRow,
  renderRowText,
  renderSectionL,
  renderSegBtn,
  renderSegGroup,
  renderSegRowL,
  renderStackRow,
  renderSwitchList,
  renderSwitchRow,
  renderTools,
  valueOptions,
} from './ui-primitives.mjs';

const MODE_OFF_SUGGEST = [['off', '关闭', 'Off'], ['semi', '提示', 'Suggest']];
const MODE_OFF_SUGGEST_AUTO = [...MODE_OFF_SUGGEST, ['auto', '自动', 'Automatic']];
const REVIEWER_OPTIONS = [['opus', 'Opus High'], ['codex', 'Codex'], ['split', '自动分配', 'Route automatically']];
const OPT_ZERO_OFF = ['0', '关闭', 'Off'];
const formatPct = (v) => `${v}%`;
const customPercentOptions = (vals, cur, prefix = []) => withCustomOption([...prefix, ...percentOptions(vals)], cur, formatPct);
const renderPluginActionsSection = (L, actions, doc) =>
  renderSectionL(L, '插件与手动操作', 'Plugin & actions', renderTools(actions.map(([action, zh, en]) => renderActionBtn(action, L(zh, en), '', {}, doc)), {}, doc), '', doc);

const formatModeLabel = (m, L) => (m === 'auto' ? L('自动', 'Automatic') : m === 'off' ? L('关闭', 'Off') : L('提示', 'Suggest'));
export const formatReviewerLabel = (m, L) => (m === 'codex' ? 'Codex' : m === 'split' ? L('自动分配', 'Route automatically') : 'Opus High');
export const formatReviewSummary = (p, L) => `${formatModeLabel(p.opusGateMode || 'semi', L)} · ${formatReviewerLabel(pickReviewModel(p), L)}`;

export function formatCompactionSummary(p, L) {
  const mode = p.autoCompactMode || 'semi';
  const modeLbl = formatModeLabel(mode, L);
  if (mode === 'off') return modeLbl;
  const tr = p.autoCompactTriggers || { longTimer: true, modelRequest: true, highWater: false };
  const conds = [];
  if (tr.longTimer !== false) conds.push(`≥${p.autoCompactThresholdPct ?? 50}% / ${Math.max(1, Math.round((p.autoCompactMinWaitSec ?? 300) / 60))}m`);
  if (tr.highWater === true) {
    const hwPct = Number(p.autoCompactHighWaterPct) || 0;
    const hwTok = Number(p.autoCompactHighWaterTokens) || 0;
    if (hwPct > 0) conds.push(`≥${hwPct}%`);
    if (hwTok > 0) conds.push(`${Math.round(hwTok / 1000)}k`);
    if (hwPct <= 0 && hwTok <= 0) conds.push(L('未设上限', 'No limit'));
  }
  if (!conds.length) {
    if (tr.modelRequest !== false) conds.push(L('模型请求', 'Agent'));
    if (p.autoCompactEosLeakGuard !== false) conds.push(L('异常回复', 'Malformed'));
  }
  return `${modeLbl} · ${conds.length ? conds.join(' · ') : L('无触发', 'No triggers')}`;
}

function withCustomOption(options, curVal, formatVal = (v) => v) {
  if (options.some((o) => o[0] === curVal)) return options;
  const lbl = formatVal(curVal);
  return [...options, [curVal, `自定义 (${lbl})`, `Custom (${lbl})`]];
}

const formatWaitSec = (v) => {
  const s = Number(v);
  return Number.isFinite(s) && s >= 60 && s % 60 === 0 ? `${s / 60}m` : `${v}s`;
};
const formatTokenCap = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 1000 ? `${Math.round(n / 1000)}k` : String(v);
};

export function renderAutonomyProfileSection(p, { state, L, doc } = {}) {
  const profileState = resolveAutonomyProfileState(p);
  const activeProfile = profileState.baseProfile;
  const isCustom = profileState.isCustom;
  const advOpen = state?.autonomyAdvancedOpen === true;
  const profiles = [
    ['solo', L('专注', 'Solo'), '', L('关闭审查，按需建议压缩', 'Review off, compaction suggestions')],
    ['guarded', L('护航', 'Guarded'), L('默认', 'Default'), L('审查与压缩均先提示', 'Review and compaction suggestions')],
    ['fleet', L('并行', 'Fleet'), '', L('提示审查，自动压缩', 'Review suggestions, automatic compaction')],
  ];
  const advSummary = `${L('审查', 'Review')}: ${formatModeLabel(p.opusGateMode || 'semi', L)} · ${L('压缩', 'Compaction')}: ${formatModeLabel(p.autoCompactMode || 'semi', L)}`;
  const subhead = (zh, en, top) =>
    h('div', { className: 'agy-ms-adv-subhdr', style: { padding: '8px 14px 4px', fontSize: '11px', fontWeight: '600', color: 'var(--ms-muted)', borderTop: top ? '1px solid var(--ms-border)' : null }, doc }, L(zh, en));

  const advBodyEl = advOpen
    ? h(
        'div',
        { className: 'agy-ms-adv-body', 'data-ms-adv-body': '1', doc },
        subhead('随预设联动', 'Controlled by preset', false),
        renderDrillRow('models-opus-gate', L('审查设置', 'Review settings'), L('审查模式、模型、触发条件与配额', 'Mode, reviewer, triggers & quotas'), formatReviewSummary(p, L), doc),
        renderDrillRow('stream-auto-compact', L('上下文压缩', 'Context compaction'), L('压缩模式、触发条件与上下文上限', 'Mode, triggers & context limits'), formatCompactionSummary(p, L), doc),
        renderSegRowL(L, 'fleetVerifyMode', '工作树检查与合并提醒', 'Worktree checks and merge reminders', '提示合并与冲突；自动额外检查未验证分支', 'Suggests merge/conflict cues; Automatic also checks unverified branches', MODE_OFF_SUGGEST_AUTO, p.fleetVerifyMode || 'semi', 'studio', false, doc),
        subhead('独立 Agent 偏好', 'Independent agent preferences', true),
        ...renderSwitchList(
          L,
          'studio',
          [
            ['fleetDelegationEnabled', '自动委派子任务', 'Automatic task delegation', '默认开启；关闭后停用并移除子任务插件', 'Enabled by default; disabling removes the delegation plugin', p.fleetDelegationEnabled !== false],
            ['resumeBannerEnabled', '中断任务恢复', 'Resume interrupted tasks', '对话意外中断时在底栏提示继续', 'Prompts in the dock to continue after unexpected stops', p.resumeBannerEnabled !== false],
          ],
          doc
        )
      )
    : null;

  const span = (c, ...ch) => h('span', !c ? { doc } : typeof c === 'string' ? { className: c, doc } : { ...c, doc }, ...ch);

  const profileCards = profiles.map(([id, name, tag, desc]) => {
    const active = activeProfile === id;
    return h(
      'button',
      {
        doc, type: 'button', className: `agy-ms-profile-card${active ? ' is-active' : ''}`, role: 'radio',
        'data-ms-profile': id, 'aria-checked': active ? 'true' : 'false', 'data-custom': active && isCustom ? '1' : '0',
      },
      span(
        'agy-ms-profile-top',
        span(
          'agy-ms-profile-name-wrap',
          span({ className: 'agy-ms-profile-ico', 'aria-hidden': 'true' }, createAutonomyIconSvg(id, { size: 13.5, className: 'agy-ms-profile-svg', doc })),
          span('agy-ms-profile-name', name)
        ),
        tag ? span('agy-ms-profile-tag', tag) : null
      ),
      span('agy-ms-profile-desc', desc)
    );
  });

  const customHdr = isCustom
    ? span(
        'agy-ms-prof-custom-wrap',
        span({ className: 'agy-ms-prof-custom-badge', 'data-ms-profile-custom': '1' }, L('已自定义', 'Custom')),
        h('button', { type: 'button', className: 'agy-ms-link-btn', 'data-ms-action': 'reset-autonomy-profile', doc }, L('还原预设', 'Reset'))
      )
    : null;

  return fragmentWithDoc(
    doc,
    h('div', { className: 'agy-ms-sec-hdr agy-ms-sec-hdr-row', doc }, span('', L('自治档位', 'Autonomy Profile')), customHdr),
    renderCard(
      [
        h('div', { className: 'agy-ms-profile-grid', role: 'radiogroup', 'aria-label': L('自治档位预设', 'Autonomy Profile Presets'), doc }, profileCards),
        h(
          'div', { className: 'agy-ms-adv-wrap', 'data-open': advOpen ? '1' : '0', doc },
          h(
            'button', { doc, type: 'button', className: 'agy-ms-adv-toggle', 'data-ms-action': 'toggle-autonomy-advanced', 'aria-expanded': advOpen ? 'true' : 'false' },
            span(
              'agy-ms-adv-left',
              span({ className: 'agy-ms-adv-chev', 'aria-hidden': 'true' }, advOpen ? '▾' : '▸'),
              span('agy-ms-adv-title', L('高级设置', 'Advanced settings')),
              isCustom ? span({ className: 'agy-ms-adv-dot', title: L('已修改预设默认值', 'Customized from preset') }) : null
            ),
            span('agy-ms-adv-sum', advSummary)
          ),
          advBodyEl
        ),
        renderRow(
          [
            renderRowText(
              L('∞ 持续任务契约', '∞ Continuous Mission'),
              activeProfile === 'solo'
                ? L('专注档位下已禁用点火；切换护航/并行档位后可在桌面点火', 'Switch to Guarded or Fleet profile to arm a mission on Desktop')
                : L('绑定验收命令与文件白名单，空闲对话也可在桌面配置并点火', 'Configure verify command & owned-file fence and arm on Desktop'),
              doc
            ),
            h(
              'button',
              {
                doc,
                type: 'button',
                className: 'agy-ms-btn',
                'data-ms-mission-open': '1',
                onClick: () => {
                  const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
                  win?.__agyMissionPopover?.open?.();
                },
              },
              L('配置 ∞ 任务', 'Configure ∞ Mission')
            ),
          ],
          '',
          { style: { borderTop: '1px solid var(--ms-border)' } },
          doc
        ),
      ],
      'agy-ms-profile-shell',
      doc
    )
  );
}

export function renderCodexStatusRow(state, L, doc) {
  const cs = state?.codexStatus || null;
  const loading = Boolean(state?.codexLoading);
  let badgeTone = 'muted';
  let badgeText = loading ? L('正在检查…', 'Checking…') : L('待检查', 'Not checked');
  let summaryLine = loading
    ? L('正在检查 Codex CLI 与配额…', 'Checking Codex CLI & quota…')
    : L('点击刷新查看 CLI 版本与过去 7 天统计', 'Refresh for CLI version & last 7 days stats');
  if (cs) {
    badgeTone = cs.codexAvailable ? (cs.isThirdPartyRelay ? 'warn' : 'ok') : 'err';
    const prov = cs.provider || cs.transport?.providerId || '';
    const modeLbl = cs.isThirdPartyRelay ? L('中转', 'Relay') : L('直连', 'Direct');
    badgeText = prov ? `${prov} · ${modeLbl}` : modeLbl;
    const cliPart = cs.codexAvailable ? (cs.codexVersion || 'Codex CLI') : L('未检测到 Codex CLI', 'Codex CLI unavailable');
    const oq = cs.officialQuota;
    const tel = cs.telemetry || {};
    if (oq?.available) {
      const pct = (b) => (b && Number.isFinite(b.remainingPct) ? `${Math.round(b.remainingPct)}%` : '—');
      const plan = oq.planType ? ` (${oq.planType})` : '';
      summaryLine = `${cliPart} · ${L(`官方${plan}：5h 剩 ${pct(oq.primary)} · 过去 7 天剩 ${pct(oq.secondary)}`, `Official${plan}: 5h ${pct(oq.primary)} · Last 7 days ${pct(oq.secondary)} left`)}`;
    } else {
      const runs7d = Number(tel.last7dRuns ?? tel.totalRuns ?? 0);
      const usd7d = Number(tel.last7dEstimatedUsd || 0).toFixed(2);
      summaryLine = `${cliPart} · ${L(`过去 7 天：${runs7d} 次 · ~$${usd7d}`, `Last 7 days: ${runs7d} runs · ~$${usd7d}`)}`;
    }
  }
  return renderRow(
    [
      renderRowText(L('Codex CLI 状态与配额', 'Codex CLI status & quota'), summaryLine, doc),
      h(
        'span', { className: 'agy-ms-remote-dev-actions', doc },
        h('span', { className: 'agy-ms-remote-pill', 'data-tone': badgeTone, doc }, h('span', { className: 'agy-ms-remote-dot', doc }), badgeText),
        h('button', { doc, type: 'button', className: 'agy-ms-btn', 'data-ms-codex-refresh': '1', disabled: loading }, loading ? L('正在检查', 'Checking') : L('刷新', 'Refresh'))
      ),
    ],
    '',
    { 'data-ms-codex-status': '1' },
    doc
  );
}

function resolveCodexFormState(state) {
  const cs = state?.codexStatus || null;
  const ch = cs?.channel || null;
  const form = state?.codexForm || null;
  return {
    authMode: form?.authMode || ch?.authMode || (cs?.isThirdPartyRelay ? 'api_key' : 'oauth'),
    model: form?.model || ch?.model || 'gpt-6.2-sol',
    reasoningEffort: form?.reasoningEffort || ch?.reasoningEffort || 'high',
    baseUrl: form?.baseUrl !== undefined ? form.baseUrl : (ch ? (ch.baseUrl || '') : (cs?.transport?.baseUrl || '')),
    apiKey: form?.apiKey !== undefined ? form.apiKey : '',
    providerId: form?.providerId || (ch?.providerId && ch.providerId !== 'openai' ? ch.providerId : ch?.savedRelayProviderId || 'custom_relay'),
    savedRelayBaseUrl: String(ch?.savedRelayBaseUrl || '').trim(),
    hasOauthCredential: Boolean(ch?.hasOauthCredential),
    hasApiKeyCredential: Boolean(ch?.hasApiKeyCredential),
  };
}

function renderCodexChannelConfigRows(state, L, doc) {
  const div = (c, ...ch) => h('div', typeof c === 'string' ? { className: c, doc } : { ...c, doc }, ...ch);
  const btn = (a, lbl, attrs = {}) => renderActionBtn(a, lbl, '', attrs, doc);
  const hintBar = (prefix, code, action, btnLbl) =>
    div('agy-ms-remote-tunnel-hint', h('span', { doc }, prefix, h('code', { doc }, code)), btn(action, btnLbl));
  const cfg = resolveCodexFormState(state);
  const msg = state?.codexConfigMsg || null;
  const msgText = typeof msg === 'string' ? msg : msg?.text || '';
  const msgEl = msgText
    ? div({ className: 'agy-ms-status-line', 'data-tone': (typeof msg === 'object' && msg?.tone) || 'muted', 'data-ms-codex-msg': '1' }, msgText)
    : null;

  const mkSegRow = (title, desc, attr, opts, cur, stack = false, rowAttrs = {}) =>
    renderRow(
      [renderRowText(title, desc, doc), renderSegGroup(title, opts.map(([v, lbl]) => renderSegBtn({ role: 'radio', [attr]: v }, lbl, cur === v, doc)), stack, 'radiogroup', doc)],
      stack ? 'is-stack' : '',
      rowAttrs,
      doc
    );
  const authModeRow = mkSegRow(
    L('登录方式', 'Sign-in method'),
    L('切换方式时，各自已保存的凭据独立保留', 'Switching preserves each saved credential separately'),
    'data-ms-codex-mode',
    [['oauth', L('官方 OAuth (Plus/Pro)', 'Official OAuth (Plus/Pro)')], ['api_key', L('API Key / 中转', 'API Key / Relay')]],
    cfg.authMode, true, { 'data-ms-codex-channel': '1' }
  );
  const modelRow = mkSegRow(L('默认模型', 'Default model'), '', 'data-ms-codex-model', [['gpt-6.2-sol', 'gpt-6.2-sol'], ['gpt-6.2-astra', 'gpt-6.2-astra']], cfg.model);
  const effortRow = mkSegRow(L('推理强度', 'Reasoning effort'), '', 'data-ms-codex-effort', [['low', 'Low'], ['medium', 'Med'], ['high', 'High'], ['xhigh', 'XHigh']], cfg.reasoningEffort);
  const saveBtn = btn('codex-save-config', L('保存配置', 'Save'), { disabled: Boolean(state?.codexConfigSaving) });
  const colStyle = { style: { display: 'flex', flexDirection: 'column', gap: '8px' } };
  const toolsPad = { style: { padding: '2px 0 0' } };

  let modeDetailRow;
  if (cfg.authMode === 'oauth') {
    const oauthReady = cfg.hasOauthCredential;
    const loginUrl = state?.codexLoginUrl && /^https:\/\//i.test(state.codexLoginUrl) ? state.codexLoginUrl : '';
    modeDetailRow = renderStackRow(
      L('官方 ChatGPT OAuth', 'Official ChatGPT OAuth'),
      L('使用 ChatGPT Plus / Pro 账号授权', 'Authorize with your ChatGPT Plus or Pro account'),
      div(
        colStyle,
        div({ className: 'agy-ms-status-line', 'data-tone': oauthReady ? 'ok' : 'muted', 'data-ms-codex-oauth-status': oauthReady ? 'ready' : 'pending' }, oauthReady ? L('登录状态：已就绪', 'Status: Ready') : L('登录状态：需点击登录', 'Status: Sign in required')),
        loginUrl ? hintBar([L('授权链接', 'URL'), ': '], loginUrl, 'codex-open-login-url', L('打开', 'Open')) : null,
        renderTools([btn('codex-oauth-login', L('官方 OAuth 登录', 'Sign in with OAuth'), { disabled: Boolean(state?.codexLoginBusy) }), saveBtn], toolsPad, doc),
        msgEl
      ),
      doc
    );
  } else {
    const apiKeyInput = h('input', {
      doc, type: 'password', className: 'agy-ms-input', 'data-ms-codex-input': 'apiKey', 'data-ms-sensitive': '1', autocomplete: 'off', spellcheck: 'false',
      placeholder: cfg.hasApiKeyCredential ? L('已保存密钥（留空保留现有密钥）', 'Key saved (leave blank to keep)') : L('输入 sk-... 密钥', 'Enter sk-... key'),
    });
    if (cfg.apiKey) apiKeyInput.value = cfg.apiKey;
    modeDetailRow = renderStackRow(
      L('API Key 与中转地址', 'API key & relay'),
      L('凭据保存在本机，不会随设置导出', 'Stored on this computer; excluded from exports'),
      div(
        colStyle,
        div('agy-ms-input-row', h('input', {
          doc, type: 'text', className: 'agy-ms-input', 'data-ms-codex-input': 'baseUrl', value: cfg.baseUrl, autocomplete: 'off', spellcheck: 'false',
          placeholder: L('留空走官方 API，或填中转地址 https://.../v1', 'Leave blank for official API, or enter https://.../v1'),
        })),
        !String(cfg.baseUrl || '').trim() && cfg.savedRelayBaseUrl
          ? hintBar(L('已存地址：', 'Saved URL: '), cfg.savedRelayBaseUrl, 'codex-fill-saved-relay', L('填入', 'Use'))
          : null,
        div('agy-ms-input-row', apiKeyInput),
        renderTools([saveBtn], toolsPad, doc),
        msgEl
      ),
      doc
    );
  }

  return [authModeRow, modelRow, effortRow, modeDetailRow];
}

export function renderL3Codex(p, { state, L, activeRepoPath, doc } = {}) {
  const relayRepos = Array.isArray(p?.codexRelayAllowedRepos) ? p.codexRelayAllowedRepos : [];
  const currentRepo = normalizeRepoAllowlistPath(typeof activeRepoPath === 'string' ? activeRepoPath : resolveActiveWorkspacePath());
  const isCurrentAllowed = Boolean(currentRepo && relayRepos.some((repo) => isSameRepoAllowlistPath(repo, currentRepo)));

  const relaySummary = relayRepos.length
    ? relayRepos.flatMap((repo, idx) => [
        idx > 0 ? ' · ' : null,
        h('code', { doc }, repo),
        ' ',
        h('button', { doc, type: 'button', className: 'agy-ms-link-btn', 'data-ms-codex-remove-repo': repo, 'aria-label': L(`移除 ${repo}`, `Remove ${repo}`) }, '×'),
      ])
    : L('未添加（官方接口无需配置）', 'None added (not needed for official API)');

  const relayControlEl = h(
    'div', { className: 'agy-ms-input-row', doc },
    currentRepo
      ? [
          renderActionBtn('codex-toggle-current-repo', isCurrentAllowed ? L('移除当前仓库', 'Remove current repo') : L('允许当前仓库', 'Allow current repo'), isCurrentAllowed ? 'is-danger' : '', { 'data-ms-repo': currentRepo }, doc),
          h('span', { className: 'agy-ms-row-desc', doc }, currentRepo),
        ]
      : [
          h('input', { doc, type: 'text', className: 'agy-ms-input', 'data-ms-codex-repo-input': '1', spellcheck: 'false', placeholder: L('输入仓库路径，如 ~/repo 或 C:\\repo', 'Repo path, e.g. ~/repo or C:\\repo') }),
          renderActionBtn('codex-add-repo', L('添加', 'Add'), '', {}, doc),
        ]
  );

  return fragmentWithDoc(
    doc,
    renderSectionL(L, '连接与登录', 'Connection & sign-in', [renderCodexStatusRow(state, L, doc), ...renderCodexChannelConfigRows(state, L, doc)], '', doc),
    renderSectionL(L, '中转仓库权限', 'Relay access', renderStackRow(L('允许使用中转服务的仓库', 'Repositories allowed to use the relay'), relaySummary, relayControlEl, doc), '', doc)
  );
}

export function renderL3OpusGate(p, { L, doc } = {}) {
  const section = (zh, en, ch) => renderSectionL(L, zh, en, ch, '', doc);
  const segRow = (k, zh, en, dz, de, opts, val, kind = 'studio-num', wrap = false) =>
    renderSegRowL(L, k, zh, en, dz, de, opts, val, kind, wrap, doc);
  const cp = p.opusGateCheckpoints || { plan: true, risk: true, debug: true, stop: true };
  const selectedModel = pickReviewModel(p);
  const q5h = String(p.opusGateMinQuota5hPct ?? 20);
  const qWeek = String(p.opusGateMinQuotaWeeklyPct ?? 15);
  const maxAuto = String(p.opusGateMaxAutoPerSession ?? 2);
  const pauseZh = '低于此值暂停自动审查，手动仍可用';

  return fragmentWithDoc(
    doc,
    section('审查设置', 'Review settings', [
      segRow('opusGateMode', '审查模式', 'Review mode', '关闭停用；提示在底栏建议；自动在配额充足时自动审查', 'Off disables; Suggest prompts in dock; Automatic runs when quota allows', MODE_OFF_SUGGEST_AUTO, p.opusGateMode || 'semi', 'studio'),
      segRow('opusGateModel', '审查模型', 'Reviewer', 'Opus 固定 High；Codex 本地只读；自动分配按方案与代码路由', 'Opus High; Codex local read-only; Route automatically splits plans & code', REVIEWER_OPTIONS, selectedModel, 'studio', true),
    ]),
    section(
      '审查触发条件', 'Review triggers',
      renderSwitchList(L, 'opus-cp', [
        ['plan', '方案', 'Plans', '较大改造前评审方案与边界', 'Review plan & scope before large edits', cp.plan !== false],
        ['risk', '风险改动', 'Risky changes', '修改核心、守护进程、构建或安全路径时触发', 'Trigger on core, daemon, build, or security edits', cp.risk !== false],
        ['debug', '连续报错', 'Repeated errors', '命令连续失败 2 次及以上时定位根因', 'Diagnose root cause after 2+ consecutive errors', cp.debug !== false],
        ['stop', '任务结束', 'Task completion', '较大改动收尾前做只读最终审查', 'Read-only final review on substantial diffs', cp.stop !== false],
      ], doc)
    ),
    section('配额与次数限制', 'Quota & session limits', [
      ...(selectedModel === 'codex'
        ? [renderDescRow(L('Codex 使用自身配额限制', 'Codex uses its own rate limits'), doc)]
        : [
            selectedModel === 'split'
              ? renderDescRow(L('自动分配：方案走 Opus High（受下方配额限制），风险改动与连续报错走 Codex。', 'Route automatically: plans use Opus High below; risky changes & errors use Codex.'), doc)
              : null,
            segRow('opusGateMinQuota5hPct', '最低剩余配额（5 小时）', 'Minimum remaining quota (5h)', pauseZh, 'Pauses auto reviews below this 5h %; manual stays open', customPercentOptions(['10', '20', '30', '40'], q5h), q5h),
            segRow('opusGateMinQuotaWeeklyPct', '最低剩余配额（每周）', 'Minimum remaining quota (weekly)', pauseZh, 'Pauses auto reviews below this weekly %; manual stays open', customPercentOptions(['10', '15', '25'], qWeek), qWeek),
          ]),
      segRow('opusGateMaxAutoPerSession', '每次会话最多自动审查', 'Automatic reviews per chat', '限制单对话内自动审查次数', 'Caps automatic reviews per chat', withCustomOption(valueOptions(['1', '2', '3']), maxAuto), maxAuto),
    ]),
    renderPluginActionsSection(L, [['sync-opus-plugin', '同步审查插件', 'Sync plugin'], ['trigger-opus-gate', '打开审查菜单', 'Open review menu']], doc)
  );
}

export function renderL3AutoCompact(p, { L, doc }) {
  const section = (zh, en, ch) => renderSectionL(L, zh, en, ch, '', doc);
  const segRow = (k, zh, en, dz, de, opts, val, kind = 'studio-num', wrap = false) =>
    renderSegRowL(L, k, zh, en, dz, de, opts, val, kind, wrap, doc);
  const switchRow = (k, kind, zh, en, dz, de, on) => renderSwitchRow(k, kind, L(zh, en), L(dz, de), on, doc);
  const tr = p.autoCompactTriggers || { longTimer: true, modelRequest: true, highWater: false };
  const longTimerOn = tr.longTimer !== false;
  const highWaterOn = tr.highWater === true;
  const threshPct = String(p.autoCompactThresholdPct ?? 50);
  const waitSec = String(p.autoCompactMinWaitSec ?? 300);
  const hwPctNum = Number(p.autoCompactHighWaterPct) || 0;
  const hwTokNum = Number(p.autoCompactHighWaterTokens) || 0;
  const hwPct = String(p.autoCompactHighWaterPct ?? 0);
  const hwTok = String(p.autoCompactHighWaterTokens ?? 0);
  const tokenCapOpts = ['200', '250', '300', '350', '400'].map((n) => [`${n}000`, `${n}k`]);

  return fragmentWithDoc(
    doc,
    section('上下文压缩', 'Context compaction', segRow('autoCompactMode', '压缩模式', 'Compaction mode', '关闭停用；提示在底栏建议；自动在空闲无草稿时执行 /compact', 'Off disables; Suggest prompts in dock; Automatic runs /compact when idle', MODE_OFF_SUGGEST_AUTO, p.autoCompactMode || 'semi', 'studio')),
    section('触发条件', 'Triggers', [
      switchRow('longTimer', 'ac-trigger', '长时间等待前压缩', 'Compact before long waits', '长等待前趁缓存有效执行 /compact', 'Compacts before long waits while prompt cache is warm', longTimerOn),
      ...(longTimerOn
        ? [
            segRow('autoCompactThresholdPct', '等待前占比阈值', 'Context threshold', '长等待且上下文达此比例时触发', 'Triggers before a long wait at this %', customPercentOptions(['40', '50', '60', '70'], threshPct), threshPct),
            segRow('autoCompactMinWaitSec', '最短等待时长', 'Minimum wait', '定时等待不少于此时长才触发', 'Minimum wait duration before triggering', withCustomOption([['180', '3m'], ['300', '5m'], ['600', '10m'], ['900', '15m']], waitSec, formatWaitSec), waitSec),
          ]
        : []),
      switchRow('modelRequest', 'ac-trigger', '允许模型请求压缩', 'Allow agent-requested compaction', '允许模型在阶段收尾时排队压缩', 'Lets the agent queue end-of-turn compaction', tr.modelRequest !== false),
      switchRow('highWater', 'ac-trigger', '上下文用量达到上限时压缩', 'Compact at a context limit', '达到下方占比或 Token 上限任一条件时触发', 'Triggers when either percentage or token limit is reached', highWaterOn),
      ...(highWaterOn
        ? [
            hwPctNum <= 0 && hwTokNum <= 0
              ? renderRow(h('div', { className: 'agy-ms-status-line', 'data-tone': 'err', 'data-ms-ac-hw-warn': '1', doc }, L('请至少设置一项上限才会触发', 'Set at least one limit to activate')), '', {}, doc)
              : null,
            segRow('autoCompactHighWaterPct', '上下文占比上限', 'Percentage limit', '', '', customPercentOptions(['65', '70', '75', '80', '85'], hwPct, [OPT_ZERO_OFF]), hwPct, 'studio-num', true),
            segRow('autoCompactHighWaterTokens', 'Token 数量上限', 'Token limit', '', '', withCustomOption([OPT_ZERO_OFF, ...tokenCapOpts], hwTok, formatTokenCap), hwTok, 'studio-num', true),
          ]
        : []),
      switchRow('autoCompactEosLeakGuard', 'studio', '异常回复后压缩', 'Compact after malformed replies', '检测到回复末尾异常系统消息时自动或提示 /compact', 'Triggers or suggests /compact after malformed trailing system messages', p.autoCompactEosLeakGuard !== false),
    ]),
    renderPluginActionsSection(L, [['sync-auto-compact-plugin', '同步压缩插件', 'Sync plugin'], ['trigger-compact-now', '立即压缩会话', 'Compact now']], doc)
  );
}
