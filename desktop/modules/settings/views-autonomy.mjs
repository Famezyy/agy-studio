/**
 * Pure-DOM Views for AGY Studio Settings -> Workflow & Automation (L2).
 */
import { actionButton, UI_AGY_MS_INPUT, UI_AGY_MS_INPUT_ROW, UI_AGY_MS_STATUS_LINE } from '../../core/dom.mjs';
import { isString } from '../../core/env.mjs';
import { fragmentWithDoc, h } from '../../../studio/shared/dom-kit.mjs';
import { DEFAULT_GLM_BASE_URL, DEFAULT_GLM_MODEL } from './form-state.mjs';
import {
  settingsElement, percentOptions, pickReviewModel, renderActionBtn, renderSectionL, renderSegRowL,
  renderStackRow, renderSwitchList, renderSwitchRow, renderTools, valueOptions,
} from './ui-primitives.mjs';

const MODE_OFF_SUGGEST_AUTO = [['off', '关闭', 'Off'], ['semi', '提示', 'Suggest'], ['auto', '自动', 'Automatic']];
const REVIEWER_OPTIONS = [['opus', 'Opus High'], ['codex', 'Codex'], ['glm', 'OpenAI 类模型', 'OpenAI-compatible'], ['split', '自动分配', 'Route automatically']];
const SPLIT_CODE_REVIEWER_OPTIONS = [['codex', 'Codex'], ['glm', 'OpenAI 类模型', 'OpenAI-compatible']];
const formatPct = (v) => `${v}%`;

function withCustomOption(options, curVal, formatVal = (v) => v) {
  if (options.some((opt) => opt[0] === curVal)) return options;
  const lbl = formatVal(curVal);
  return [...options, [curVal, `自定义 (${lbl})`, `Custom (${lbl})`]];
}

const customPercentOptions = (vals, cur, prefix = []) => withCustomOption([...prefix, ...percentOptions(vals)], cur, formatPct);

const formatModeLabel = (mode, L) => (mode === 'auto' ? L('自动', 'Automatic') : mode === 'off' ? L('关闭', 'Off') : L('提示', 'Suggest'));
export const formatReviewerLabel = (model, L) => (
  model === 'codex' ? 'Codex'
  : model === 'glm' ? L('OpenAI 类模型', 'OpenAI-compatible')
  : model === 'split' ? L('自动分配', 'Route automatically')
  : 'Opus High'
);

function renderGlmConfigRow(state, L, doc) {
  const div = settingsElement(doc, 'div');
  const cfg = state?.glmConfig || null;
  const form = state?.glmForm || null;
  const baseUrl = form?.baseUrl !== undefined ? form.baseUrl : (cfg?.baseUrl || DEFAULT_GLM_BASE_URL);
  const model = form?.model !== undefined ? form.model : (cfg?.model || DEFAULT_GLM_MODEL);
  const apiKey = form?.apiKey !== undefined ? form.apiKey : '';
  const hasKey = Boolean(cfg?.hasApiKey);
  const masked = isString(cfg?.apiKeyMasked) && cfg.apiKeyMasked ? ` (${cfg.apiKeyMasked})` : '';
  const msg = state?.glmConfigMsg || null;
  const msgText = isString(msg) ? msg : msg?.text || '';
  const msgEl = msgText
    ? div({ className: UI_AGY_MS_STATUS_LINE, 'data-tone': (typeof msg === 'object' && msg?.tone) || 'muted', 'data-ms-glm-msg': '1' }, msgText)
    : null;
  const apiKeyInput = h('input', {
    doc, type: 'password', className: UI_AGY_MS_INPUT, 'data-ms-glm-input': 'apiKey', 'data-ms-sensitive': '1',
    autocomplete: 'off', spellcheck: 'false',
    placeholder: hasKey ? L('已保存密钥（留空保留现有密钥）', 'Key saved (leave blank to keep)') : L('输入 API Key', 'Enter API key'),
  });
  if (apiKey) apiKeyInput.value = apiKey;
  return renderStackRow(
    L('OpenAI 类模型 API 配置', 'OpenAI-compatible API configuration'),
    L('兼容 OpenAI Chat Completions 接口；密钥仅保存在本机，不会随设置导出', 'OpenAI-compatible Chat Completions API; key is stored locally and excluded from exports'),
    div(
      { style: { display: 'flex', flexDirection: 'column', gap: '8px' }, 'data-ms-glm-config': '1' },
      div(
        { className: UI_AGY_MS_STATUS_LINE, 'data-tone': hasKey ? 'ok' : 'muted', 'data-ms-glm-key-status': hasKey ? 'ready' : 'missing' },
        hasKey ? L(`密钥状态：已配置${masked}`, `API key: Configured${masked}`) : L('密钥状态：未配置 API Key', 'API key: Not configured')
      ),
      div(
        UI_AGY_MS_INPUT_ROW,
        h('input', {
          doc, type: 'text', className: UI_AGY_MS_INPUT, 'data-ms-glm-input': 'baseUrl', value: baseUrl,
          autocomplete: 'off', spellcheck: 'false', placeholder: DEFAULT_GLM_BASE_URL,
        })
      ),
      div(
        UI_AGY_MS_INPUT_ROW,
        h('input', {
          doc, type: 'text', className: UI_AGY_MS_INPUT, 'data-ms-glm-input': 'model', value: model,
          autocomplete: 'off', spellcheck: 'false', placeholder: DEFAULT_GLM_MODEL,
        })
      ),
      div(UI_AGY_MS_INPUT_ROW, apiKeyInput),
      renderTools([
        renderActionBtn('glm-save-config', L('保存配置', 'Save'), '', { disabled: Boolean(state?.glmConfigSaving) }, doc),
        renderActionBtn('glm-test-config', L('测试连接', 'Test connection'), '', { disabled: Boolean(state?.glmConfigTesting) }, doc),
      ], { style: { padding: '2px 0 0' } }, doc),
      msgEl
    ),
    doc
  );
}
export const formatReviewSummary = (p, L) => `${formatModeLabel(p?.opusGateMode || 'semi', L)} · ${formatReviewerLabel(pickReviewModel(p), L)}`;

export function formatCompactionSummary(p, L) {
  const mode = p?.autoCompactMode || 'semi';
  const modeLbl = formatModeLabel(mode, L);
  if (mode === 'off') return modeLbl;
  const tr = p?.autoCompactTriggers || { longTimer: true, highWater: true };
  const pct = Number(p?.autoCompactHighWaterPct) || 80;
  const active = [];
  if (tr.longTimer !== false) active.push(L('长等待', 'Long wait'));
  if (tr.highWater === true) active.push(L('汇报后', 'After reply'));
  return `${modeLbl} · ≥${pct}%${active.length ? ` · ${active.join(' / ')}` : ''}`;
}

export function formatAutomationSummary(p, L) {
  return `${L('审查', 'Review')} ${formatModeLabel(p?.opusGateMode || 'semi', L)} · ${L('压缩', 'Compact')} ${formatModeLabel(p?.autoCompactMode || 'semi', L)}`;
}

export function renderL2Automation(p = {}, { state = {}, L, doc } = {}) {
  const span = settingsElement(doc, 'span', true);
  const segRow = (key, zh, en, dz, de, opts, val, kind = 'studio-num', wrap = false) =>
    renderSegRowL(L, key, zh, en, dz, de, opts, val, kind, wrap, doc);

  const cp = p?.opusGateCheckpoints || { plan: true, risk: true, stop: true };
  const cpCount = ['plan', 'risk', 'stop'].filter((k) => cp[k] !== false).length;
  const selectedModel = pickReviewModel(p);
  const maxAuto = String(p?.opusGateMaxAutoPerSession ?? 2);
  const guardrailsOpen = state?.reviewGuardrailsOpen === true;

  const guardrailsSummary = `${L(`${cpCount}/3 触发`, `${cpCount}/3 triggers`)} · ${L(`${maxAuto}次/对话`, `${maxAuto}/chat`)}`;

  const guardrailsBody = guardrailsOpen
    ? h(
        'div',
        { className: 'agy-ms-adv-body', 'data-ms-guardrails-body': '1', doc },
        ...renderSwitchList(
          L,
          'opus-cp',
          [
            ['plan', '方案', 'Plans', '较大改造前评审方案与边界', 'Review plan & scope before large edits', cp.plan !== false],
            ['risk', '风险改动', 'Risky changes', '修改核心、守护进程、构建或安全路径时触发', 'Trigger on core, daemon, build, or security edits', cp.risk !== false],
            ['stop', '任务结束', 'Task completion', '较大改动收尾前做只读最终审查', 'Read-only final review on substantial diffs', cp.stop !== false],
          ],
          doc
        ),
        segRow('opusGateMaxAutoPerSession', '每次会话最多自动审查', 'Automatic reviews per chat', '限制单对话内自动审查次数', 'Caps automatic reviews per chat', withCustomOption(valueOptions(['1', '2', '3']), maxAuto), maxAuto)
      )
    : null;

  const acMode = p?.autoCompactMode || 'semi';
  const acTriggers = p?.autoCompactTriggers || { longTimer: true, highWater: true };
  const hwPct = String(p?.autoCompactHighWaterPct ?? 80);

  return fragmentWithDoc(
    doc,
    renderSectionL(
      L,
      '任务与子代理',
      'Tasks & subagents',
      [
        ...renderSwitchList(
          L,
          'studio',
          [
            ['fleetDelegationEnabled', '自动委派子任务', 'Automatic task delegation', '默认开启；关闭后停用并移除子任务插件', 'Enabled by default; disabling removes the delegation plugin', p?.fleetDelegationEnabled !== false],
            ['resumeBannerEnabled', '中断任务恢复', 'Resume interrupted tasks', '对话意外中断时在底栏提示继续', 'Prompts in the dock to continue after unexpected stops', p?.resumeBannerEnabled !== false],
          ],
          doc
        ),
        segRow('fleetVerifyMode', '工作树检查与合并提醒', 'Worktree checks and merge reminders', '提示合并与冲突；自动额外检查未验证分支', 'Suggests merge/conflict cues; Automatic also checks unverified branches', MODE_OFF_SUGGEST_AUTO, p?.fleetVerifyMode || 'semi', 'studio'),
      ],
      '',
      doc
    ),
    renderSectionL(
      L,
      '交叉审查',
      'Cross-review',
      [
        segRow('opusGateMode', '审查模式', 'Review mode', '关闭停用；提示在底栏建议；自动在触发条件满足时自动审查', 'Off disables; Suggest prompts in dock; Automatic runs when triggers match', MODE_OFF_SUGGEST_AUTO, p?.opusGateMode || 'semi', 'studio'),
        segRow('opusGateModel', '审查模型', 'Reviewer', 'Opus 固定 High；Codex 本地只读；OpenAI 类模型需配置 API Key；自动分配按方案与代码路由', 'Opus High; Codex local read-only; OpenAI-compatible via API key; Route automatically splits plans & code', REVIEWER_OPTIONS, selectedModel, 'studio', true),
        ...(selectedModel === 'split'
          ? [segRow('opusGateSplitCodeReviewer', '自动分配代码审查者', 'Split code reviewer', '非 UI 代码、排障与发布审计所派发的只读审查者', 'Read-only reviewer dispatched for non-UI code, debug & release audits', SPLIT_CODE_REVIEWER_OPTIONS, p?.opusGateSplitCodeReviewer === 'glm' ? 'glm' : 'codex', 'studio')]
          : []),
        ...(selectedModel === 'glm' || (selectedModel === 'split' && p?.opusGateSplitCodeReviewer === 'glm')
          ? [renderGlmConfigRow(state, L, doc)]
          : []),
        h(
          'div',
          { className: 'agy-ms-adv-wrap', 'data-open': guardrailsOpen ? '1' : '0', doc },
          actionButton(
            h,
            { doc, className: 'agy-ms-adv-toggle', 'data-ms-action': 'toggle-review-guardrails', 'aria-expanded': guardrailsOpen ? 'true' : 'false' },
            span(
              'agy-ms-adv-left',
              span({ className: 'agy-ms-adv-chev', 'aria-hidden': 'true' }, guardrailsOpen ? '▾' : '▸'),
              span('agy-ms-adv-title', L('触发条件与次数限制', 'Triggers & session cap'))
            ),
            span('agy-ms-adv-sum', guardrailsSummary)
          ),
          guardrailsBody
        ),
      ],
      '',
      doc
    ),
    renderSectionL(
      L,
      '上下文压缩',
      'Context compaction',
      [
        segRow('autoCompactMode', '压缩模式', 'Compaction mode', '关闭停用；提示在底栏建议；自动在空闲无草稿时执行 /compact', 'Off disables; Suggest prompts in dock; Automatic runs /compact when idle', MODE_OFF_SUGGEST_AUTO, acMode, 'studio'),
        ...(acMode !== 'off'
          ? [
              segRow(
                'autoCompactHighWaterPct',
                '触发阈值',
                'Context threshold',
                '长等待与汇报后压缩共用同一阈值（默认 80%）',
                'Shared context threshold for both triggers (80% default)',
                customPercentOptions(['65', '70', '75', '80', '85'], hwPct),
                hwPct,
                'studio-num',
                true
              ),
              renderSwitchRow(
                'longTimer',
                'ac-trigger',
                L('长等待前压缩', 'Compact before long waits'),
                L('定时等待剩余 ≥ 6 分钟且达到上方阈值时，趁缓存有效提前压缩', 'Compacts before waits of ≥ 6 min at the threshold while cache is warm'),
                acTriggers.longTimer !== false,
                doc
              ),
              renderSwitchRow(
                'highWater',
                'ac-trigger',
                L('向用户汇报后压缩', 'Compact after replying'),
                L('仅在回答完毕、无进行中定时器或任务且达到上方阈值时压缩，绝不打断执行过程', 'Compacts only after a clean reply with no active timer or task; never interrupts mid-task'),
                acTriggers.highWater === true,
                doc
              ),
            ]
          : []),
      ],
      '',
      doc
    )
  );
}
