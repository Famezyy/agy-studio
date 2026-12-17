/**
 * Claude-Style Customizations Page Polish (category tabs, framed cards, + Add Skill importer).
 */
import { isArray } from '../core/env.mjs';
import { rpcReady } from '../core/ui-helpers.mjs';
import {
  appendNode, bindEvent, dropAttr, elementById, findAll, findOne, nearest, newElement, pageElement, pageElements,
  readAttr, unbindEvent, writeAttr, actionButton, classDiv, classSpan, ATTR_AG_I18N_IGNORE, ATTR_ARIA_CURRENT,
  ATTR_TESTID, SEL_CUSTOMIZATIONS_SEARCH, UI_AG_PM_DIALOG_AG_PM_SCHED_DIALOG, UI_AG_PM_ERROR,
  UI_AG_PM_FOOTER_AG_SCHED_FOOTER, UI_AG_PM_HDR_AG_SCHED_HDR, UI_AG_PM_PRIMARY_BTN, UI_AG_PM_SECONDARY_BTN,
  UI_AG_PM_TEXTAREA, UI_AG_PM_TITLE, UI_AG_SCHED_FIELD, UI_AG_SCHED_FOOTER_RIGHT, UI_AG_SCHED_INPUT, UI_AG_SCHED_LABEL,
  UI_AG_SCHED_REQ, h, setChildren, iconFolder16, iconPlus16,
} from '../core/dom.mjs';
import { ensureModalHost, modalCloseButton, bindModalClose } from './projects/shared.mjs';
import { desktopRpc } from '../../studio/shared/rpc-client.mjs';

const ATTR_AG_CUST_HIDDEN = 'data-ag-cust-hidden', ATTR_AG_CUST_SEARCHING = 'data-ag-cust-searching';
const KEY_MANAGE_TASK = 'manage_task', KEY_SEARCH_WEB = 'search_web', KEY_WRITE_FILE = 'write_file';
const SEL_SKILLS_RULES_FILTER = '[data-testid="skills-rules-filter"]';
const UI_AG_AGENT_PRESET_BTN = 'ag-agent-preset-btn', UI_AG_CUST_AGENT_ACTIONS = 'ag-cust-agent-actions';
const UI_AG_CUST_CAT_BAR = 'ag-cust-cat-bar', UI_AG_CUST_MTAB = 'ag-cust-mtab';
const UI_AG_CUST_SKILL_ACTIONS = 'ag-cust-skill-actions';

export function createCustomizationsModule(rt) {
  const { FEAT, L, FILE_MANAGER_ZH, FILE_MANAGER_EN, state: rtState } = rt;
  const ensureSharedModalEscBound = (...args) => rt.projects?.ensureSharedModalEscBound?.(...args);
  const closeProjectsModal = (...args) => rt.projects?.closeProjectsModal?.(...args);
  const invalidateOverviewSnapshotCache = (...args) => rt.overviewPanel?.invalidateOverviewSnapshotCache?.(...args);

  /* ==========================================================================
   * 10. Claude-Style Customizations Enhancement (`claudeUxCustomizations`)
   *     - Non-destructively adds category tabs (Skills / Plugins / MCP / Agents / All)
   *       on `/customizations/installed`, crisp sticky header border (no clipped cards),
   *       framed Claude card rows for Skills & Rules, and local `+ Add skill` + Open Folder.
   * ========================================================================== */
  let custActiveCat = 'all', custUserPickedCat = false, custSearchInputRef = null;
  let pendingRequestedCat = '';
  let custEnhancementActive = false;
  let openCatRaf = 0, openCatTimer = 0;

  function clearOpenCatTimers() {
    if (openCatRaf) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(openCatRaf);
      openCatRaf = 0;
    }
    if (openCatTimer) {
      clearTimeout(openCatTimer);
      openCatTimer = 0;
    }
  }

  function onCustSearchInput() { syncCustomizationsEnhancement(); }

  function teardownCustomizationsEnhancement(force = false) {
    if (force) {
      clearOpenCatTimers();
      custActiveCat = 'all';
      custUserPickedCat = false;
      pendingRequestedCat = '';
    }
    if (!force && !custEnhancementActive && !custSearchInputRef) return;
    custEnhancementActive = false;
    if (custSearchInputRef) { unbindEvent(custSearchInputRef, 'input', onCustSearchInput); custSearchInputRef = null; }
    const bar = elementById(UI_AG_CUST_CAT_BAR);
    if (bar) bar.remove();
    const skillActions = elementById(UI_AG_CUST_SKILL_ACTIONS);
    if (skillActions) skillActions.remove();
    const agentActions = elementById(UI_AG_CUST_AGENT_ACTIONS);
    if (agentActions) agentActions.remove();
    pageElements('[data-ag-cust-page]').forEach((el) => {
      dropAttr(el, 'data-ag-cust-page');
      dropAttr(el, 'data-ag-cust-tab');
      dropAttr(el, ATTR_AG_CUST_SEARCHING);
    });
    pageElements('[data-ag-cust-sticky]').forEach((el) => dropAttr(el, 'data-ag-cust-sticky'));
    pageElements('[data-ag-cust-sec]').forEach((el) => { dropAttr(el, 'data-ag-cust-sec'); dropAttr(el, ATTR_AG_CUST_HIDDEN); });
  }

  function classifyCustomizationsSection(sec) {
    if (!sec) return '';
    if (readAttr(sec, ATTR_TESTID) === 'customizations-installed-plugins') return 'plugins';
    if (findOne(sec, SEL_SKILLS_RULES_FILTER)) return 'skills';
    if (findOne(sec, '[data-testid="add-mcp-button"]')) return 'mcp';
    const h3 = findOne(sec, 'h3'), txt = h3 ? (h3.textContent || '').trim() : '';
    if (/Skills\s*&\s*Rules|技能与规则/i.test(txt)) return 'skills';
    if (/Custom Agents|自定义.*Agent|自定义智能体|自定义代理/i.test(txt)) return 'agents';
    if (/MCP/i.test(txt)) return 'mcp';
    if (/Installed Plugins|Plugins|已安装插件|插件/i.test(txt)) return 'plugins';
    return '';
  }

  function openAddSkillModal() {
    ensureSharedModalEscBound();
    closeProjectsModal();
    rtState.projectsModalState = {
      kind: 'addSkill', mode: 'create', name: '', description: '', instructions: '', saving: false, error: '',
      successMsg: '', createdDir: '',
    };
    renderAddSkillModal();
  }

  function renderAddSkillModal() {
    if (!rtState.projectsModalState || rtState.projectsModalState.kind !== 'addSkill') return;
    const modalHost = ensureModalHost(rtState, closeProjectsModal);
    const st = rtState.projectsModalState, isCreate = st.mode === 'create';
    const canSave = canCreate(st, 'instructions');
    const errNode = st.error ? classDiv(h, UI_AG_PM_ERROR, null, st.error) : null;
    const okNode = st.successMsg
      ? classDiv(h, 'ag-cust-ok-banner', null, h('span', null, st.successMsg),
          st.createdDir &&
            actionButton(h, { className: 'ag-cust-ok-open', 'data-ag-skill-reveal': st.createdDir }, L('打开目录', 'Open folder') )
        )
      : null;
    const bodyNodes = isCreate
      ? [
          classDiv(h, UI_AG_SCHED_FIELD, null,
            h(
              'label', { className: UI_AG_SCHED_LABEL, for: 'ag-skill-name' }, `${L('技能名称', 'Skill name')} `,
              classSpan(h, UI_AG_SCHED_REQ, null, '*')
            ),
            h('input', {
              id: 'ag-skill-name', className: UI_AG_SCHED_INPUT, type: 'text', value: st.name,
              placeholder: 'contract-audit',
            })
          ),
          classDiv(h, UI_AG_SCHED_FIELD, null,
            h(
              'label', { className: UI_AG_SCHED_LABEL, for: 'ag-skill-desc' }, `${L('触发描述', 'Description')} `,
              classSpan(h, UI_AG_SCHED_REQ, null, '*')
            ),
            h('input', {
              id: 'ag-skill-desc', className: UI_AG_SCHED_INPUT, type: 'text', value: st.description,
              placeholder: L('说明何时自动激活该技能（例如：审查商事合同条款并标出风险点）', 'Describe when the agent should activate this skill'),
            })
          ),
          classDiv(h, UI_AG_SCHED_FIELD, null,
            h(
              'label', { className: UI_AG_SCHED_LABEL, for: 'ag-skill-body' },
              `${L('技能正文（SKILL.md）', 'Instructions (SKILL.md)')} `, classSpan(h, UI_AG_SCHED_REQ, null, '*')
            ),
            h(
              'textarea',
              {
                id: 'ag-skill-body', className: UI_AG_PM_TEXTAREA, rows: '6', value: st.instructions,
                placeholder: L('# 执行步骤\n1. 先通读用户提供的材料……', '# Workflow\n1. Read the user material carefully...'),
              },
              st.instructions
            )
          ),
          classDiv(h, 'ag-sched-hint', null,
            L(
              '保存到 ~/.gemini/config/skills/<技能名称>/SKILL.md，Antigravity 会自动扫描识别。',
              'Saved to ~/.gemini/config/skills/<name>/SKILL.md and auto-discovered by Antigravity.'
            )
          ),
        ]
      : [
          classDiv(h, 'ag-cust-import-box', null,
            classDiv(h, 'ag-cust-import-title', null, L('从本机文件夹导入技能', 'Import a local skill folder')),
            h(
              'p', { className: 'ag-cust-import-desc' },
              L(
                '选择一个包含 SKILL.md 的本地技能文件夹，系统将自动完整复制到 ~/.gemini/config/skills/ 目录中。',
                'Pick a local folder containing SKILL.md. It will be copied into ~/.gemini/config/skills/ automatically.'
              )
            ),
            classDiv(h, 'ag-cust-import-btns', null,
              actionButton(h, { className: UI_AG_PM_PRIMARY_BTN, 'data-ag-skill-import': 'true', disabled: Boolean(st.saving) },
                st.saving ? L('导入中…', 'Importing…') : L('选择技能文件夹导入…', 'Choose skill folder…')
              ),
              actionButton(h, { className: UI_AG_PM_SECONDARY_BTN, 'data-ag-skill-open-dir': 'true' },
                L('打开技能目录', 'Open skills folder')
              )
            )
          ),
        ];

    setChildren(
      modalHost,
      h(
        'div',
        { className: UI_AG_PM_DIALOG_AG_PM_SCHED_DIALOG, role: 'dialog', 'aria-modal': 'true', 'aria-label': L('添加技能', 'Add skill') },
        classDiv(h, UI_AG_PM_HDR_AG_SCHED_HDR, null,
          h('h2', { className: UI_AG_PM_TITLE }, L('添加技能', 'Add skill')), modalCloseButton(L)
        ),
        classDiv(h, 'ag-cust-modal-tabs', null,
          actionButton(h, { className: UI_AG_CUST_MTAB, 'data-ag-skill-mode': 'create', 'data-active': isCreate ? 'true' : 'false' },
            L('新建技能', 'Create skill')
          ),
          actionButton(h, { className: UI_AG_CUST_MTAB, 'data-ag-skill-mode': 'import', 'data-active': !isCreate ? 'true' : 'false' },
            L('导入本地目录', 'Import folder')
          )
        ),
        bodyNodes, okNode, errNode,
        classDiv(h, UI_AG_PM_FOOTER_AG_SCHED_FOOTER, null,
          actionButton(h, { className: UI_AG_PM_SECONDARY_BTN, 'data-ag-skill-open-dir': 'true' },
            L('打开 ~/.gemini/config/skills', 'Open skills folder')
          ),
          classDiv(h, UI_AG_SCHED_FOOTER_RIGHT, null,
            actionButton(h, { className: UI_AG_PM_SECONDARY_BTN, 'data-ag-pm-close': 'true' }, L('关闭', 'Close')),
            isCreate &&
              actionButton(h, { className: UI_AG_PM_PRIMARY_BTN, 'data-ag-skill-save': 'true', disabled: !canSave },
                st.saving ? L('创建中…', 'Creating…') : L('创建技能', 'Create skill')
              )
          )
        )
      )
    );
    bindEditor(modalHost, 'skill', 'instructions', 'body', renderAddSkillModal, createSkillResult, importSkillResult);
  }

  function openAddAgentModal() {
    ensureSharedModalEscBound();
    closeProjectsModal();
    rtState.projectsModalState = {
      kind: 'addAgent', mode: 'create', name: '', description: '', roleMode: 'subagent',
      tools: ['read_file', KEY_SEARCH_WEB], systemPrompt: '', saving: false, error: '', successMsg: '', createdPath: '',
    };
    renderAddAgentModal();
  }

  function renderAddAgentModal() {
    if (!rtState.projectsModalState || rtState.projectsModalState.kind !== 'addAgent') return;
    const modalHost = ensureModalHost(rtState, closeProjectsModal);
    const st = rtState.projectsModalState, isCreate = st.mode === 'create';
    const canSave = canCreate(st, 'systemPrompt');
    const errNode = st.error ? classDiv(h, UI_AG_PM_ERROR, null, st.error) : null;
    const okNode = st.successMsg
      ? classDiv(h, 'ag-cust-ok-banner', null, h('span', null, st.successMsg),
          st.createdPath &&
            actionButton(h, { className: 'ag-cust-ok-open', 'data-ag-agent-reveal': st.createdPath },
              L(`在 ${FILE_MANAGER_ZH} 查看`, `Reveal in ${FILE_MANAGER_EN}`)
            )
        )
      : null;

    const toolDefs = [
      ['read_file', L('读取文件', 'Read files'), 'read_file'],
      [KEY_SEARCH_WEB, L('联网检索', 'Web search'), KEY_SEARCH_WEB],
      ['edit_file', L('编辑文件', 'Edit files'), 'edit_file'],
      [KEY_WRITE_FILE, L('创建/写入文件', 'Write files'), KEY_WRITE_FILE],
      ['run_command', L('运行命令', 'Run shell'), 'run_command'],
      [KEY_MANAGE_TASK, L('管理后台任务', 'Manage tasks'), KEY_MANAGE_TASK],
    ];
    const selectedSet = new Set(isArray(st.tools) ? st.tools : ['read_file']);
    const hasPreset = (arr) => arr.length === selectedSet.size && arr.every((t) => selectedSet.has(t));
    const toolsLbl = h('label', { className: UI_AG_SCHED_LABEL }, L('工具权限（tools）', 'Tool permissions'));
    toolsLbl.style?.setProperty?.('margin-bottom', '0');
    const bodyNodes = isCreate
      ? [
          classDiv(h, 'ag-agent-grid-2', null,
            classDiv(h, UI_AG_SCHED_FIELD, null,
              h(
                'label', { className: UI_AG_SCHED_LABEL, for: 'ag-agent-name' },
                `${L('子 Agent 名称', 'Agent name')} `, classSpan(h, UI_AG_SCHED_REQ, null, '*')
              ),
              h('input', {
                id: 'ag-agent-name', className: UI_AG_SCHED_INPUT, type: 'text', value: st.name,
                placeholder: 'contract-reviewer',
              })
            ),
            classDiv(h, UI_AG_SCHED_FIELD, null,
              h('label', { className: UI_AG_SCHED_LABEL, for: 'ag-agent-role' }, L('角色模式', 'Role mode')),
              h(
                'select',
                { id: 'ag-agent-role', className: 'ag-sched-select ag-agent-full-select', value: st.roleMode },
                h('option', { value: 'subagent', selected: st.roleMode === 'subagent' }, L('仅子 Agent（推荐，后台委派）', 'Subagent only (Recommended)')),
                h('option', { value: 'both', selected: st.roleMode === 'both' }, L('子 Agent + 主 Agent', 'Both subagent & main agent')),
                h('option', { value: 'main_only', selected: st.roleMode === 'main_only' }, L('仅主 Agent', 'Main agent only'))
              )
            )
          ),
          classDiv(h, UI_AG_SCHED_FIELD, null,
            h(
              'label', { className: UI_AG_SCHED_LABEL, for: 'ag-agent-desc' },
              `${L('职责描述（主 AI 据此判断何时委派）', 'Description (when to delegate)')} `,
              classSpan(h, UI_AG_SCHED_REQ, null, '*')
            ),
            h('input', {
              id: 'ag-agent-desc', className: UI_AG_SCHED_INPUT, type: 'text', value: st.description,
              placeholder: L( '例如：专注核对合同与证据原件的只读审计专员，输出逐条出处与风险点', 'Specialized reviewer for contracts and evidence citations' ),
            })
          ),
          h(
            'div', { className: UI_AG_SCHED_FIELD },
            classDiv(h, 'ag-agent-tools-hdr', null, toolsLbl,
              classDiv(h, 'ag-agent-presets', null,
                actionButton(h, { className: UI_AG_AGENT_PRESET_BTN, 'data-ag-agent-preset': 'readonly', 'data-active': hasPreset(['read_file', KEY_SEARCH_WEB]) ? 'true' : 'false' },
                  L('只读研究', 'Read-only')
                ),
                actionButton(h, { className: UI_AG_AGENT_PRESET_BTN, 'data-ag-agent-preset': 'editor', 'data-active': hasPreset(['read_file', 'edit_file', KEY_WRITE_FILE, KEY_SEARCH_WEB]) ? 'true' : 'false' },
                  L('文档编辑', 'Editor')
                ),
                h(
                  'button',
                  {
                    type: 'button', className: UI_AG_AGENT_PRESET_BTN, 'data-ag-agent-preset': 'full',
                    'data-active': hasPreset(['read_file', 'edit_file', KEY_WRITE_FILE, 'run_command', KEY_MANAGE_TASK, KEY_SEARCH_WEB])
                      ? 'true'
                      : 'false',
                  },
                  L('完整执行', 'Full tools')
                )
              )
            ),
            classDiv(h, 'ag-agent-tools-grid', null,
              toolDefs.map(([key, label, code]) =>
                h(
                  'label', { className: 'ag-agent-tool-chk' },
                  h('input', { type: 'checkbox', 'data-ag-agent-tool': key, checked: selectedSet.has(key) }),
                  h('span', null, label), h('code', null, code)
                )
              )
            )
          ),
          classDiv(h, UI_AG_SCHED_FIELD, null,
            h(
              'label', { className: UI_AG_SCHED_LABEL, for: 'ag-agent-prompt' },
              `${L('系统提示词（角色设定、工作流程与输出要求）', 'System prompt')} `, classSpan(h, UI_AG_SCHED_REQ, null, '*')
            ),
            h(
              'textarea',
              {
                id: 'ag-agent-prompt', className: UI_AG_PM_TEXTAREA, rows: '5', value: st.systemPrompt,
                placeholder: L(
                  '你是一名严谨的专职审查员。收到任务后：\n1. 逐句核对原始文件；\n2. 仅输出有明确出处的结论……',
                  'You are a focused specialist subagent. When invoked:\n1. Verify every claim against source files...'
                ),
              },
              st.systemPrompt
            )
          ),
          classDiv(h, 'ag-sched-hint', null,
            L(
              '自动生成官方格式 ~/.gemini/config/agents/<名称>.md（避免与 self / browser / research 等内置名重名）；模型由主 AI 委派时动态指定（官方 agents/*.md 不设固定 model 字段）。',
              'Saves to ~/.gemini/config/agents/<name>.md using native frontmatter (model is chosen dynamically at invoke time; official agents/*.md does not take a fixed model field).'
            )
          ),
        ]
      : [
          classDiv(h, 'ag-cust-import-box', null,
            classDiv(h, 'ag-cust-import-title', null, L('导入已有子 Agent 定义文件（.md）', 'Import existing agent Markdown (.md)')),
            h(
              'p', { className: 'ag-cust-import-desc' },
              L(
                '选择一个或多个 .md 文件（例如从 Claude Code ~/.claude/agents/ 导出的子 Agent），自动复制到 ~/.gemini/config/agents/。',
                'Pick one or more .md agent files to copy directly into ~/.gemini/config/agents/.'
              )
            ),
            classDiv(h, 'ag-cust-import-btns', null,
              actionButton(h, { className: UI_AG_PM_PRIMARY_BTN, 'data-ag-agent-import': 'true', disabled: Boolean(st.saving) },
                st.saving ? L('导入中…', 'Importing…') : L('选择 .md 文件导入…', 'Choose .md file(s)…')
              ),
              actionButton(h, { className: UI_AG_PM_SECONDARY_BTN, 'data-ag-agent-open-dir': 'true' },
                L('打开目录', 'Open agents folder')
              )
            )
          ),
        ];

    setChildren(
      modalHost,
      h(
        'div',
        { className: UI_AG_PM_DIALOG_AG_PM_SCHED_DIALOG, role: 'dialog', 'aria-modal': 'true', 'aria-label': L('新建子 Agent', 'New subagent') },
        classDiv(h, UI_AG_PM_HDR_AG_SCHED_HDR, null,
          h('h2', { className: UI_AG_PM_TITLE }, L('新建子 Agent', 'New subagent')), modalCloseButton(L)
        ),
        classDiv(h, 'ag-cust-modal-tabs', null,
          actionButton(h, { className: UI_AG_CUST_MTAB, 'data-ag-agent-mode': 'create', 'data-active': isCreate ? 'true' : 'false' },
            L('新建配置', 'Create')
          ),
          actionButton(h, { className: UI_AG_CUST_MTAB, 'data-ag-agent-mode': 'import', 'data-active': !isCreate ? 'true' : 'false' },
            L('导入 .md 文件', 'Import .md')
          )
        ),
        bodyNodes, okNode, errNode,
        classDiv(h, UI_AG_PM_FOOTER_AG_SCHED_FOOTER, null,
          actionButton(h, { className: UI_AG_PM_SECONDARY_BTN, 'data-ag-agent-open-dir': 'true' },
            L('打开 ~/.gemini/config/agents', 'Open agents folder')
          ),
          classDiv(h, UI_AG_SCHED_FOOTER_RIGHT, null,
            actionButton(h, { className: UI_AG_PM_SECONDARY_BTN, 'data-ag-pm-close': 'true' }, L('关闭', 'Close')),
            isCreate &&
              actionButton(h, { className: UI_AG_PM_PRIMARY_BTN, 'data-ag-agent-save': 'true', disabled: !canSave },
                st.saving ? L('创建中…', 'Creating…') : L('创建子 Agent', 'Create subagent')
              )
          )
        )
      )
    );
    bindEditor(modalHost, 'agent', 'systemPrompt', 'prompt', renderAddAgentModal, createAgentResult, importAgentResult);
    const role = findOne(modalHost, '#ag-agent-role');
    if (role) bindEvent(role, 'change', () => {
      if (rtState.projectsModalState) rtState.projectsModalState.roleMode = role.value || 'subagent';
    });
    findAll(modalHost, '[data-ag-agent-preset]').forEach((b) => {
      bindEvent(b, 'click', () => {
        if (!rtState.projectsModalState) return;
        const p = readAttr(b, 'data-ag-agent-preset');
        if (p === 'readonly') rtState.projectsModalState.tools = ['read_file', KEY_SEARCH_WEB];
        else if (p === 'editor') rtState.projectsModalState.tools = ['read_file', 'edit_file', KEY_WRITE_FILE, KEY_SEARCH_WEB];
        else rtState.projectsModalState.tools = ['read_file', 'edit_file', KEY_WRITE_FILE, 'run_command', KEY_MANAGE_TASK, KEY_SEARCH_WEB];
        renderAddAgentModal();
      });
    });

    findAll(modalHost, '[data-ag-agent-tool]').forEach((chk) => {
      bindEvent(chk, 'change', () => {
        if (!rtState.projectsModalState) return;
        const set = new Set(rtState.projectsModalState.tools || []), key = readAttr(chk, 'data-ag-agent-tool');
        if (chk.checked) set.add(key); else set.delete(key);
        rtState.projectsModalState.tools = Array.from(set);
      });
    });

  }

  function createSkillResult(form, res) {
    if (res && res.ok) {
      form.name = '';
      form.description = '';
      form.instructions = '';
      form.createdDir = res.dirPath || '';
      form.successMsg = L(`已创建技能「${res.folderName}」，重新进入页面或稍候即可在列表中看到。`, `Skill "${res.folderName}" created successfully.`);
      invalidateOverviewSnapshotCache();
    } else {
      const code = res?.error || 'unknown';
      form.error =
        code === 'skill_already_exists'
          ? L('同名技能目录已存在，请换一个名称。', 'A skill with this folder name already exists.')
          : L('创建失败：', 'Create failed: ') + String(code);
    }
  }

  function importSkillResult(form, res) {
    if (res && res.ok) {
      form.createdDir = res.dirPath || '';
      form.successMsg = res.alreadyInstalled
        ? L(`「${res.folderName}」已在全局技能目录中。`, `"${res.folderName}" is already in the skills folder.`)
        : L(`已成功导入技能「${res.folderName}」。`, `Imported skill "${res.folderName}" successfully.`);
      invalidateOverviewSnapshotCache();
    } else {
      const code = res?.error || 'unknown';
      form.error =
        code === 'missing_skill_md'
          ? L('所选文件夹根目录未找到 SKILL.md，请选择包含 SKILL.md 的技能目录。', 'No SKILL.md found in the selected folder.')
          : L('导入失败：', 'Import failed: ') + String(code);
    }
  }

  function createAgentResult(form, res) {
    if (res && res.ok) {
      form.name = '';
      form.description = '';
      form.systemPrompt = '';
      form.createdPath = res.filePath || res.dirPath || '';
      form.successMsg = L(
        `已创建子 Agent「${res.name}」（~/.gemini/config/agents/${res.name}.md），稍候或重进页面即可看到。`,
        `Subagent "${res.name}" created in ~/.gemini/config/agents/${res.name}.md.`
      );
      invalidateOverviewSnapshotCache();
    } else {
      const code = res?.error || 'unknown';
      form.error =
        code === 'reserved_agent_name'
          ? L('该名称与系统内置 Agent（self / browser / research 等）冲突，请换一个名称。', 'Name conflicts with a built-in agent (self, browser, research, etc.).')
          : code === 'agent_already_exists'
            ? L('同名子 Agent 文件已存在，请换一个名称。', 'An agent with this name already exists.')
            : L('创建失败：', 'Create failed: ') + String(code);
    }
  }

  function importAgentResult(form, res) {
    if (res && res.ok) {
      const names = (res.imported || []).map((x) => x.name).join('、');
      form.createdPath = (res.imported && res.imported[0] && res.imported[0].filePath) || res.dirPath || '';
      form.successMsg = L(`已成功导入子 Agent：${names}`, `Imported subagent(s): ${names}`);
      invalidateOverviewSnapshotCache();
    } else {
      const code = res?.error || 'unknown';
      form.error =
        code === 'missing_md_file'
          ? L('请选择 .md 格式的子 Agent 定义文件。', 'Please select .md agent definition file(s).')
          : L('导入失败：', 'Import failed: ') + String(code);
    }
  }

  function canCreate(form, body) {
    return Boolean(form.name.trim() && form.description.trim() && form[body].trim() && !form.saving);
  }

  function bindEditor(host, type, body, bodyId, render, onCreate, onImport) {
    bindModalClose(host, closeProjectsModal);
    const key = suffix => 'data-ag-' + type + '-' + suffix;
    const selector = suffix => '[' + key(suffix) + ']';
    const field = id => findOne(host, '#ag-' + type + '-' + id);
    const save = findOne(host, selector('save'));
    for (const button of findAll(host, selector('mode'))) {
      bindEvent(button, 'click', () => {
        const form = rtState.projectsModalState;
        if (!form) return;
        form.mode = readAttr(button, key('mode')) || 'create';
        form.error = '';
        render();
      });
    }
    for (const button of findAll(host, selector('open-dir'))) {
      bindEvent(button, 'click', () => { if (rpcReady()) desktopRpc.host[type + 's'].open(); });
    }
    const reveal = findOne(host, selector('reveal'));
    if (reveal) bindEvent(reveal, 'click', () => {
      const targetPath = readAttr(reveal, key('reveal'));
      if (targetPath && rpcReady()) desktopRpc.host.file.reveal({ targetPath }, { timeoutMs: 5000 });
    });
    for (const [id, property] of [['name', 'name'], ['desc', 'description'], [bodyId, body]]) {
      const input = field(id);
      if (!input) continue;
      if (id === 'name' && !rtState.projectsModalState.name) input.focus();
      bindEvent(input, 'input', () => {
        const form = rtState.projectsModalState;
        if (!form) return;
        form[property] = input.value;
        if (save) save.disabled = !canCreate(form, body);
      });
    }

    async function submit(create) {
      const form = rtState.projectsModalState;
      if (!form || form.saving) return;
      if (!rpcReady()) {
        form.error = L(create ? '本地写入桥接不可用，请重启 Anti-Claude 守护进程' : '本地写入桥接不可用', 'Local write bridge unavailable');
        render();
        return;
      }
      form.saving = true;
      form.error = form.successMsg = '';
      render();
      const { name, description, roleMode, tools } = form;
      const api = desktopRpc.host[type];
      const res = create
        ? await api.create({ name, description, ...(type === 'agent' ? { roleMode, tools } : {}), [body]: form[body] }, { timeoutMs: 15000 })
        : await api.import();
      if (rtState.disposed || rtState.projectsModalState !== form) return;
      form.saving = false;
      if (create) onCreate(form, res);
      else if (!res?.ok || !res.canceled) onImport(form, res);
      render();
    }
    if (save) bindEvent(save, 'click', () => submit(true));
    const importBtn = findOne(host, selector('import'));
    if (importBtn) bindEvent(importBtn, 'click', () => submit(false));
  }

  function syncCustomizationsEnhancement() {
    if (rtState.disposed || !FEAT.customizations) { teardownCustomizationsEnhancement(); return; }
    const searchInput = pageElement(SEL_CUSTOMIZATIONS_SEARCH);
    if (!searchInput) { teardownCustomizationsEnhancement(); return; }
    const stickyHdr = nearest(searchInput, '.sticky'), scrollRoot = stickyHdr && stickyHdr.parentElement;
    const bodyWrap = stickyHdr && stickyHdr.nextElementSibling;
    if (!stickyHdr || !scrollRoot || !bodyWrap) return;
    if (custSearchInputRef !== searchInput) {
      if (custSearchInputRef) unbindEvent(custSearchInputRef, 'input', onCustSearchInput);
      custSearchInputRef = searchInput;
      bindEvent(searchInput, 'input', onCustSearchInput);
    }
    const instTab = pageElement('[data-testid="plugins-tab-installed"]');
    const browseTab = pageElement('[data-testid="plugins-tab-browse"]');
    const isBrowse = Boolean(browseTab && readAttr(browseTab, ATTR_ARIA_CURRENT) === 'page');
    const isInstalled = !isBrowse && (Boolean(instTab && readAttr(instTab, ATTR_ARIA_CURRENT) === 'page') || !browseTab);
    custEnhancementActive = true;
    writeAttr(scrollRoot, 'data-ag-cust-page', '1');
    writeAttr(scrollRoot, 'data-ag-cust-tab', isInstalled ? 'installed' : 'browse');
    writeAttr(stickyHdr, 'data-ag-cust-sticky', '1');
    const searching = Boolean((searchInput.value || '').trim());
    if (searching) writeAttr(scrollRoot, ATTR_AG_CUST_SEARCHING, '1');
    else dropAttr(scrollRoot, ATTR_AG_CUST_SEARCHING);
    if (!isInstalled) {
      const oldBar = elementById(UI_AG_CUST_CAT_BAR);
      if (oldBar) oldBar.remove();
      const oldAct = elementById(UI_AG_CUST_SKILL_ACTIONS);
      if (oldAct) oldAct.remove();
      const oldAgentAct = elementById(UI_AG_CUST_AGENT_ACTIONS);
      if (oldAgentAct) oldAgentAct.remove();
      return;
    }
    const sections = Array.from(findAll(bodyWrap, 'section')), foundByCat = new Map();
    for (const sec of sections) {
      const cat = classifyCustomizationsSection(sec);
      if (!cat) continue;
      writeAttr(sec, 'data-ag-cust-sec', cat);
      const cntEl = findOne(sec, '[data-testid="customization-section-count"]');
      const countTxt = cntEl ? (cntEl.textContent || '').trim() : '';
      foundByCat.set(cat, { sec, countTxt });
    }
    const orderedCats = ['skills', 'plugins', 'mcp', 'agents'].filter((c) => foundByCat.has(c));
    if (orderedCats.length === 0) return;
    if (pendingRequestedCat && foundByCat.has(pendingRequestedCat)) {
      custActiveCat = pendingRequestedCat;
      custUserPickedCat = true;
      pendingRequestedCat = '';
    } else if (pendingRequestedCat) {
      custActiveCat = pendingRequestedCat;
      custUserPickedCat = true;
    } else if (!custUserPickedCat) {
      custActiveCat = 'all';
    } else if (custActiveCat !== 'all' && !foundByCat.has(custActiveCat)) {
      custActiveCat = orderedCats[0] || 'all';
    }
    const catLabels = {
      all: L('全部', 'All'), skills: L('技能与规则', 'Skills & Rules'), plugins: L('已安装插件', 'Plugins'),
      mcp: L('MCP 服务器', 'MCP Servers'), agents: L('自定义 Agent', 'Agents'),
    };
    const hdrInner = stickyHdr.firstElementChild || stickyHdr;
    let catBar = elementById(UI_AG_CUST_CAT_BAR);
    if (!catBar || !hdrInner.contains(catBar)) {
      if (catBar) catBar.remove();
      catBar = newElement('div', { id: UI_AG_CUST_CAT_BAR, [ATTR_AG_I18N_IGNORE]: '1', 'role': 'tablist' });
      appendNode(hdrInner, catBar);
    }
    const tabsSpec = ['all', ...orderedCats];
    const sig = tabsSpec.map((k) => `${k}:${k === custActiveCat ? 1 : 0}:${foundByCat.get(k)?.countTxt || ''}:${FEAT.i18n ? 1 : 0}`).join('|');
    if (catBar.dataset.agSig !== sig) {
      catBar.dataset.agSig = sig;
      setChildren(
        catBar,
        tabsSpec.map((k) => {
          const active = k === custActiveCat;
          const cnt = k !== 'all' ? foundByCat.get(k)?.countTxt || '' : '';
          return actionButton(h, { role: 'tab', className: 'ag-cust-cat-tab', 'data-ag-cust-cat': k, 'data-active': active ? 'true' : 'false', 'aria-selected': active ? 'true' : 'false' },
            h('span', null, catLabels[k] || k), cnt && classSpan(h, 'ag-cust-cat-cnt', null, cnt)
          );
        })
      );
      findAll(catBar, '[data-ag-cust-cat]').forEach((b) => {
        bindEvent(b, 'click', () => {
          pendingRequestedCat = '';
          custUserPickedCat = true;
          custActiveCat = readAttr(b, 'data-ag-cust-cat') || 'all';
          syncCustomizationsEnhancement();
          try { scrollRoot.scrollTop = 0; } catch {}
        });
      });
    }
    for (const [cat, { sec }] of foundByCat.entries()) {
      const shouldHide = !searching && custActiveCat !== 'all' && cat !== custActiveCat;
      if (shouldHide) writeAttr(sec, ATTR_AG_CUST_HIDDEN, '1'); else dropAttr(sec, ATTR_AG_CUST_HIDDEN);
    }

    /* Inject native-missing "+ Add skill" & "Open skills folder" buttons into Skills & Rules header */
    const skillsEntry = foundByCat.get('skills');
    if (skillsEntry && skillsEntry.sec) {
      const skillsSec = skillsEntry.sec;
      const filterBtn = findOne(skillsSec, SEL_SKILLS_RULES_FILTER);
      const hdrRow = (filterBtn && filterBtn.parentElement) || (skillsSec.firstElementChild && skillsSec.firstElementChild);
      if (hdrRow) {
        let actWrap = elementById(UI_AG_CUST_SKILL_ACTIONS);
        if (!actWrap || !hdrRow.contains(actWrap)) {
          if (actWrap) actWrap.remove();
          actWrap = newElement('div', { id: UI_AG_CUST_SKILL_ACTIONS, [ATTR_AG_I18N_IGNORE]: '1' });
          setChildren(
            actWrap,
            h(
              'button',
              {
                type: 'button', id: 'ag-cust-open-skills-dir-btn', className: 'ag-cust-act-icon',
                title: L('打开技能目录 (~/.gemini/config/skills)', 'Open skills folder'),
                'aria-label': L('打开技能目录', 'Open skills folder'),
              },
              iconFolder16(14, '1.4')
            ),
            actionButton(h, { id: 'ag-cust-add-skill-btn', className: 'ag-cust-act-btn' }, iconPlus16(14, '1.6'),
              h('span', null, L('添加技能', 'Add skill'))
            )
          );
          if (filterBtn && filterBtn.parentElement === hdrRow) { filterBtn.insertAdjacentElement('beforebegin', actWrap); } else { appendNode(hdrRow, actWrap); }
          bindEvent(findOne(actWrap, '#ag-cust-open-skills-dir-btn'), 'click', (e) => {
            e.stopPropagation();
            if (rpcReady()) { desktopRpc.host.skills.open(); }
          });
          bindEvent(findOne(actWrap, '#ag-cust-add-skill-btn'), 'click', (e) => { e.stopPropagation(); openAddSkillModal(); });
        } else {
          const addLbl = findOne(actWrap, '#ag-cust-add-skill-btn span');
          if (addLbl) addLbl.textContent = L('添加技能', 'Add skill');
        }
      }
    }

    /* Inject native-missing "+ New subagent" & "Open agents folder" buttons into Custom Agents header */
    const agentsEntry = foundByCat.get('agents');
    if (agentsEntry && agentsEntry.sec) {
      const agentsSec = agentsEntry.sec, hdrRow = agentsSec.firstElementChild;
      if (hdrRow) {
        let actWrap = elementById(UI_AG_CUST_AGENT_ACTIONS);
        if (!actWrap || !hdrRow.contains(actWrap)) {
          if (actWrap) actWrap.remove();
          actWrap = newElement('div', { id: UI_AG_CUST_AGENT_ACTIONS, className: 'ag-cust-hdr-actions', [ATTR_AG_I18N_IGNORE]: '1' });
          setChildren(
            actWrap,
            h(
              'button',
              {
                type: 'button', id: 'ag-cust-open-agents-dir-btn', className: 'ag-cust-act-icon',
                title: L('打开子 Agent 目录 (~/.gemini/config/agents)', 'Open agents folder'),
                'aria-label': L('打开子 Agent 目录', 'Open agents folder'),
              },
              iconFolder16(14, '1.4')
            ),
            actionButton(h, { id: 'ag-cust-add-agent-btn', className: 'ag-cust-act-btn' }, iconPlus16(14, '1.6'),
              h('span', null, L('新建子 Agent', 'New subagent'))
            )
          );
          appendNode(hdrRow, actWrap);
          bindEvent(findOne(actWrap, '#ag-cust-open-agents-dir-btn'), 'click', (e) => {
            e.stopPropagation();
            if (rpcReady()) { desktopRpc.host.agents.open(); }
          });
          bindEvent(findOne(actWrap, '#ag-cust-add-agent-btn'), 'click', (e) => { e.stopPropagation(); openAddAgentModal(); });
        } else {
          const addLbl = findOne(actWrap, '#ag-cust-add-agent-btn span');
          if (addLbl) addLbl.textContent = L('新建子 Agent', 'New subagent');
        }
      }
    }
  }

  function syncAndScrollCategory(targetCat) {
    if (rtState.disposed) return false;
    syncCustomizationsEnhancement();
    const searchInput = pageElement(SEL_CUSTOMIZATIONS_SEARCH);
    const stickyHdr = searchInput && nearest(searchInput, '.sticky');
    const scrollRoot = stickyHdr && stickyHdr.parentElement;
    if (!scrollRoot) return false;
    const targetSec = targetCat !== 'all'
      ? Array.from(findAll(scrollRoot, 'section[data-ag-cust-sec]') || [])
        .find((sec) => readAttr(sec, 'data-ag-cust-sec') === targetCat)
      : null;
    if (targetCat !== 'all' && !targetSec) return false;
    try {
      const searching = Boolean((searchInput.value || '').trim());
      if (searching && targetSec && typeof targetSec.scrollIntoView === 'function') {
        targetSec.scrollIntoView({ block: 'start' });
      } else {
        scrollRoot.scrollTop = 0;
      }
    } catch {}
    return true;
  }

  function scheduleOpenCategorySync(targetCat) {
    clearOpenCatTimers();
    const runAttempt = (attempt) => {
      if (rtState.disposed) { clearOpenCatTimers(); return; }
      if (syncAndScrollCategory(targetCat) || attempt >= 2) {
        clearOpenCatTimers();
        return;
      }
      openCatTimer = setTimeout(() => {
        openCatTimer = 0;
        runAttempt(attempt + 1);
      }, attempt === 0 ? 60 : 140);
    };
    if (typeof requestAnimationFrame === 'function') {
      openCatRaf = requestAnimationFrame(() => {
        openCatRaf = 0;
        runAttempt(0);
      });
    } else {
      openCatTimer = setTimeout(() => {
        openCatTimer = 0;
        runAttempt(0);
      }, 0);
    }
  }

  function openCustomizationsCategory(cat = 'mcp') {
    if (rtState.disposed) return;
    clearOpenCatTimers();
    const targetCat = String(cat || '').trim() || 'all';
    custUserPickedCat = true;
    custActiveCat = targetCat;
    pendingRequestedCat = targetCat !== 'all' ? targetCat : '';

    const pathname = typeof window !== 'undefined' && window.location ? String(window.location.pathname || '') : '';
    const searchEl = pageElement(SEL_CUSTOMIZATIONS_SEARCH);
    const instTab = pageElement('[data-testid="plugins-tab-installed"]');
    const browseTab = pageElement('[data-testid="plugins-tab-browse"]');
    const isBrowse = Boolean(browseTab && readAttr(browseTab, ATTR_ARIA_CURRENT) === 'page');
    const isInstalledPath = /^\/customizations\/installed\/?$/.test(pathname);
    const hasInstalledRoot = Boolean(searchEl) && !isBrowse;

    if (hasInstalledRoot || (!isBrowse && isInstalledPath)) {
      if (!syncAndScrollCategory(targetCat)) scheduleOpenCategorySync(targetCat);
      return;
    }

    if (isBrowse && instTab && typeof instTab.click === 'function') {
      instTab.click();
    } else {
      const navTrigger = typeof document !== 'undefined'
        ? (findOne(document, '[data-testid="plugins-button"]')
          || findOne(document, 'a[href="/customizations"]')
          || findOne(document, 'a[href="/customizations/installed"]')
          || findOne(document, 'a[href^="/customizations"]:not([data-testid="plugins-tab-browse"])'))
        : null;
      if (navTrigger && typeof navTrigger.click === 'function') {
        navTrigger.click();
      } else if (typeof window !== 'undefined' && window.history && typeof window.history.pushState === 'function') {
        window.history.pushState(null, '', '/customizations/installed');
        if (typeof PopStateEvent === 'function') window.dispatchEvent(new PopStateEvent('popstate'));
        else if (typeof Event === 'function') window.dispatchEvent(new Event('popstate'));
      }
    }
    scheduleOpenCategorySync(targetCat);
  }

  return {
    syncCustomizationsEnhancement, teardownCustomizationsEnhancement, openCustomizationsCategory,
    dispose: () => teardownCustomizationsEnhancement(true),
  };
}
