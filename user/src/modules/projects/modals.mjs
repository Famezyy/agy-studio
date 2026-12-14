/**
 * Project Context/Instructions Modal & Scheduled Task Editor Modal.
 */
import { asList, asText, isArray, isFiniteNumber, readText, trimText } from '../../../../studio/core/env.mjs';
import { bindEvent, findOne, actionButton, classDiv, classSpan, UI_AG_PM_DIALOG_AG_PM_SCHED_DIALOG, UI_AG_PM_ERROR, UI_AG_PM_FOOTER_ACTIONS, UI_AG_PM_FOOTER_AG_SCHED_FOOTER, UI_AG_PM_HDR_AG_SCHED_HDR, UI_AG_PM_ICON, UI_AG_PM_PRIMARY_BTN, UI_AG_PM_SECONDARY_BTN, UI_AG_PM_TEXTAREA, UI_AG_PM_TITLE, UI_AG_PM_TITLE_WRAP, UI_AG_SCHED_FIELD, UI_AG_SCHED_FOOTER_RIGHT, UI_AG_SCHED_INPUT, UI_AG_SCHED_LABEL, UI_AG_SCHED_REQ } from '../../../../studio/core/dom.mjs';
import { rpcReady } from '../../../../studio/core/ui-helpers.mjs';
import { ensureModalHost, modalCloseButton, bindModalClose } from './shared.mjs';
import { desktopRpc } from '../../../../studio/shared/rpc-client.mjs';
import { h, setChildren, renderIcon } from '../../core/dom-svg.mjs';

const UI_AG_SCHED_SELECT = 'ag-sched-select';


export function createProjectModals(ctx) {
  const { FEAT, L, FILE_MANAGER_ZH, FILE_MANAGER_EN, rtState, later, invalidateOverviewSnapshotCache, pState, ICONS, pHooks, modelApi } = ctx;
  const { SVG_CLAUDE_PROJECTS_ICON } = ICONS;
  const {
    displayEffortLabel, isOrchestratorModelOpt, parseModelLabelEffort, modelCoreRank, sortFamilyVariants,
    buildReduxModelSelectorApi, discoverModelSelectorApi, applyModelSelectionOption,
  } = modelApi;
  const closeProjectsModal = (...args) => pHooks.closeProjectsModal?.(...args);
  const renderProjectsView = (...args) => pHooks.renderProjectsView?.(...args);
  const startNewChatInProject = (...args) => pHooks.startNewChatInProject?.(...args);
  const saveProjectContextDelta = (...args) => pHooks.saveProjectContextDelta?.(...args);

  async function openProjectInstructionsModal(project) {
    if (!project || !project.dirPath) return;
    closeProjectsModal();
    const cached = pState.projectsContextMap[project.dirPath] || null;
    const modalRef = {
      kind: 'instructions',
      project,
      dirPath: project.dirPath,
      instructions: cached ? cached.instructions || '' : '',
      hasAgentsMd: Boolean(cached && (cached.hasAgentsMd || (cached.instructions && cached.instructions.trim()))),
      userEdited: false,
      saving: false,
      error: ''
    };
    rtState.projectsModalState = modalRef;
    renderProjectContextModal();

    if (rpcReady()) {
      const fresh = await desktopRpc.project.context.read({ dirPath: project.dirPath });
      if (rtState.disposed || rtState.projectsModalState !== modalRef) return;
      if (fresh && fresh.ok) {
        pState.projectsContextMap[project.dirPath] = fresh;
        const nextHasAgents = Boolean(fresh.hasAgentsMd || (fresh.instructions && fresh.instructions.trim()));
        const needRender = !modalRef.userEdited || modalRef.hasAgentsMd !== nextHasAgents;
        if (!modalRef.userEdited) { modalRef.instructions = fresh.instructions || ''; }
        modalRef.hasAgentsMd = nextHasAgents;
        if (needRender && !modalRef.userEdited) { renderProjectContextModal(); }
      }
    }
  }

  function renderProjectContextModal() {
    if (!rtState.projectsModalState) return;
    const modalHost = ensureModalHost(rtState, closeProjectsModal);

    const st = rtState.projectsModalState;
    const doc = modalHost.ownerDocument || document;
    setChildren(
      modalHost,
      h(
        'div',
        { doc, className: 'ag-pm-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': L('编辑项目 AGENTS.md', 'Edit project AGENTS.md') },
        classDiv(h, 'ag-pm-hdr', doc,
          classDiv(h, UI_AG_PM_TITLE_WRAP, doc,
            classSpan(h, UI_AG_PM_ICON, doc, renderIcon(SVG_CLAUDE_PROJECTS_ICON, doc)),
            h('h2', { doc, className: UI_AG_PM_TITLE }, `${st.project.name} · AGENTS.md`)
          ),
          modalCloseButton(L, doc)
        ),
        h(
          'p',
          { doc, className: 'ag-pm-desc' },
          L(
            '直接读写项目根目录下的 AGENTS.md 正文（右侧添加的「参考文件」与「关联文件夹」会自动维护在文件末尾，互不覆盖）。',
            'Directly reads and writes root AGENTS.md for this project (attached context files and linked folders are maintained automatically at the end of the file).'
          )
        ),
        classDiv(h, 'ag-pm-field', doc,
          h(
            'textarea',
            {
              doc,
              id: 'ag-pm-instructions',
              className: UI_AG_PM_TEXTAREA,
              rows: '12',
              value: st.instructions,
              placeholder: L('例如：填写本项目的架构约定、目录结构、测试命令或回复风格约束……', 'Write project rules, architecture notes, or constraints for AGENTS.md…'),
            },
            st.instructions
          )
        ),
        st.error && classDiv(h, UI_AG_PM_ERROR, doc, st.error),
        classDiv(h, `ag-pm-footer${st.hasAgentsMd ? ' ag-pm-footer-split' : ''}`, doc,
          st.hasAgentsMd &&
            actionButton(h, { doc, className: 'ag-pm-reveal-link', 'data-ag-pm-reveal-agents': 'true' },
              L(`在 ${FILE_MANAGER_ZH} 中定位 AGENTS.md`, `Reveal AGENTS.md in ${FILE_MANAGER_EN}`)
            ),
          classDiv(h, UI_AG_PM_FOOTER_ACTIONS, doc,
            actionButton(h, { doc, className: UI_AG_PM_SECONDARY_BTN, 'data-ag-pm-close': 'true' }, L('取消', 'Cancel')),
            actionButton(h, { doc, className: UI_AG_PM_PRIMARY_BTN, 'data-ag-pm-save': 'true', disabled: Boolean(st.saving) },
              st.saving ? L('保存中…', 'Saving…') : L('保存 AGENTS.md', 'Save AGENTS.md')
            )
          )
        )
      )
    );

    const textarea = findOne(modalHost, '#ag-pm-instructions');
    if (textarea) {
      textarea.focus();
      bindEvent(textarea, 'input', () => {
        if (rtState.projectsModalState) {
          rtState.projectsModalState.instructions = textarea.value;
          rtState.projectsModalState.userEdited = true;
        }
      });
    }

    const revealBtn = findOne(modalHost, '[data-ag-pm-reveal-agents]');
    if (revealBtn) {
      bindEvent(revealBtn, 'click', () => {
        if (st.dirPath && rpcReady()) {
          const targetPath = `${String(st.dirPath).replace(/[\\/]+$/, '')}/AGENTS.md`;
          desktopRpc.host.file.reveal({ dirPath: st.dirPath, targetPath }, { timeoutMs: 5000 });
        }
      });
    }

    bindModalClose(modalHost, closeProjectsModal);

    const saveBtn = findOne(modalHost, '[data-ag-pm-save]');
    if (saveBtn) {
      bindEvent(saveBtn, 'click', async () => {
        const modalRef = rtState.projectsModalState;
        if (!modalRef || modalRef.saving) return;
        if (!rpcReady()) {
          modalRef.error = L('本地写入桥接不可用，请重启 Anti-Claude 守护进程', 'Local write bridge unavailable');
          renderProjectContextModal();
          return;
        }
        modalRef.saving = true;
        modalRef.error = '';
        renderProjectContextModal();
        /* Submit only `instructions` so in-flight context loads can never overwrite existing attachments or folders */
        const res = await desktopRpc.project.context.save(
          { dirPath: modalRef.dirPath, instructions: modalRef.instructions },
          { timeoutMs: 20000 }
        );
        if (rtState.disposed || rtState.projectsModalState !== modalRef) return;
        if (res && res.ok) {
          pState.projectsContextMap[modalRef.dirPath] = res;
          closeProjectsModal();
          if (rtState.projectsViewOpen) renderProjectsView();
          invalidateOverviewSnapshotCache();
        } else {
          modalRef.saving = false;
          modalRef.error = L('保存失败：', 'Save failed: ') + String((res && res.error) || 'unknown');
          renderProjectContextModal();
        }
      });
    }
  }

  function runProjectScheduledTask(project, task) {
    if (!project || !task) return;
    const raw = trimText(task.instructions);
    if (!raw) return;
    const taskModelId = trimText(task.model);
    if (taskModelId) {
      const api = discoverModelSelectorApi() || buildReduxModelSelectorApi();
      if (api) {
        const allOpts = [] .concat(asList(api.modelOptions)) .concat(asList(api.customModels));
        const matched = allOpts.find((o) => o && !o.disabled && o.modelId === taskModelId);
        if (matched) applyModelSelectionOption(api, matched);
      }
    }
    const normProj = asText(project.dirPath).replace(/[\\/]+$/, '');
    const normTaskDir = asText(task.folderPath).replace(/[\\/]+$/, '');
    const finalPrompt =
      normTaskDir && normTaskDir !== normProj
        ? `[${L('关联文件夹', 'Linked folder')}: ${normTaskDir}]\n${raw}`
        : raw;
    startNewChatInProject(project, finalPrompt);
  }

  async function deleteProjectScheduledTaskFromUi(project, task) {
    if (!project || !project.dirPath || !task || !rpcReady()) { return { ok: false, error: 'unavailable' }; }
    const res = await desktopRpc.project.task.delete(
      { dirPath: project.dirPath, taskId: task.id, sidecarId: task.sidecarId || '' },
      { timeoutMs: 10000 }
    );
    if (!rtState.disposed && res && res.ok) {
      pState.projectsContextMap[project.dirPath] = res;
      if (rtState.projectsViewOpen) renderProjectsView();
    }
    return res || { ok: false, error: 'delete_failed' };
  }

  function openProjectScheduledModal(project, existingTask = null) {
    if (!project || !project.dirPath) return;
    closeProjectsModal();
    const tz = (() => {
      try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'; } catch { return 'Asia/Shanghai'; }
    })();
    rtState.projectsModalState = {
      kind: 'scheduled',
      project,
      dirPath: project.dirPath,
      editingId: existingTask ? existingTask.id : '',
      sidecarId: existingTask ? existingTask.sidecarId || '' : '',
      name: existingTask ? existingTask.name || '' : '',
      description: existingTask ? existingTask.description || '' : '',
      instructions: existingTask ? existingTask.instructions || '' : '',
      folderPath: (existingTask && existingTask.folderPath) || pState.projectSelectedFolderPath || project.dirPath,
      model: existingTask ? existingTask.model || '' : '',
      frequency: existingTask ? existingTask.frequency || 'manual' : 'manual',
      time: existingTask ? existingTask.time || '09:00' : '09:00',
      dayOfWeek: existingTask && isFiniteNumber(Number(existingTask.dayOfWeek)) ? Number(existingTask.dayOfWeek) : 1,
      minute: existingTask && isFiniteNumber(Number(existingTask.minute)) ? Number(existingTask.minute) : 0,
      customCron: existingTask ? existingTask.customCron || '0 9 * * *' : '0 9 * * *',
      timezone: (existingTask && existingTask.timezone) || tz,
      saving: false,
      error: ''
    };
    renderProjectScheduledModal();
  }

  function buildScheduledTaskModelGroups(currentModelId) {
    const api = discoverModelSelectorApi() || buildReduxModelSelectorApi();
    const rawOpts = isArray(api?.modelOptions) ? api.modelOptions : [];
    const customOpts = isArray(api?.customModels) ? api.customModels : [];
    const seenIds = new Set();
    const dynamicOpts = [];
    for (const o of rawOpts.concat(customOpts)) {
      if (!o || o.disabled || !o.label) continue;
      const id = readText(o.modelId);
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      dynamicOpts.push(o);
    }

    if (!dynamicOpts.length) {
      const flatOptions = [
        { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon High' },
        { value: 'gemini-4-argon-high', label: 'Gemini 4 Argon High' },
        { value: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen Low' }
      ];
      if (currentModelId && !flatOptions.some((m) => m.value === currentModelId)) {
        flatOptions.push({ value: currentModelId, label: currentModelId });
      }
      return { groups: [], flatOptions, extraOptions: [] };
    }

    const buckets = { primary: new Map(), orch: new Map(), other: new Map() };
    for (const o of dynamicOpts) {
      const parsed = parseModelLabelEffort(o.label);
      const isOrch = isOrchestratorModelOpt(o);
      const famMap = buckets[isOrch ? 'orch' : /^gemini\b/i.test(parsed.baseName) ? 'primary' : 'other'];
      let fam = famMap.get(parsed.baseName);
      if (!fam) { fam = { baseName: parsed.baseName, variants: [] }; famMap.set(parsed.baseName, fam); }
      fam.variants.push({
        effort: parsed.effort,
        opt: o,
        label: parsed.effort ? `${parsed.baseName} · ${displayEffortLabel(parsed.effort)}` : parsed.baseName
      });
    }

    const toOptions = (famList) => {
      const out = [];
      for (const fam of famList) {
        sortFamilyVariants(fam.variants);
        for (const v of fam.variants) out.push({ value: v.opt.modelId, label: v.label });
      }
      return out;
    };

    const primaryFams = Array.from(buckets.primary.values()).sort(
      (a, b) => modelCoreRank(a.baseName) - modelCoreRank(b.baseName)
    );
    const groups = [
      { label: L('主力模型', 'Primary models'), options: toOptions(primaryFams) },
      { label: L('多智能体编排', 'Orchestrators'), options: toOptions(Array.from(buckets.orch.values())) },
      { label: L('其他模型', 'Other models'), options: toOptions(Array.from(buckets.other.values())) }
    ].filter((g) => g.options.length > 0);

    const extraOptions =
      currentModelId && !groups.some((g) => g.options.some((o) => o.value === currentModelId))
        ? [{ value: currentModelId, label: currentModelId }]
        : [];
    return { groups, flatOptions: [], extraOptions };
  }

  function renderProjectScheduledModal() {
    if (!rtState.projectsModalState || rtState.projectsModalState.kind !== 'scheduled') return;
    const modalHost = ensureModalHost(rtState, closeProjectsModal);

    const st = rtState.projectsModalState;
    const isEdit = Boolean(st.editingId);
    const ctx = pState.projectsContextMap[st.dirPath] || null;
    const extraFolders = isArray(ctx?.extraFolders) ? ctx.extraFolders : [];
    const folderOptions = [
      { absPath: st.dirPath, label: `${st.project.name} (${L('主目录', 'Primary')})` },
      ...extraFolders.map((f) => ({ absPath: f.absPath, label: f.name || f.absPath }))
    ];
    if (st.folderPath && !folderOptions.some((o) => o.absPath === st.folderPath)) {
      const segs = st.folderPath.split(/[\\/]+/).filter(Boolean);
      folderOptions.push({ absPath: st.folderPath, label: segs[segs.length - 1] || st.folderPath });
    }

    const doc = modalHost.ownerDocument || document;
    const modelData = buildScheduledTaskModelGroups(st.model);
    const mkModelOpt = (m) => h('option', { doc, value: m.value, selected: m.value === st.model }, m.label);
    const modelOptNodes = [
      mkModelOpt({ value: '', label: L('默认模型', 'Default model') }),
      ...modelData.flatOptions.map(mkModelOpt),
      ...modelData.groups.map((grp) => h('optgroup', { doc, label: grp.label }, grp.options.map(mkModelOpt))),
      ...modelData.extraOptions.map(mkModelOpt),
    ];

    const freqOptions = [
      { value: 'manual', label: L('手动', 'Manual') },
      { value: 'hourly', label: L('每小时', 'Hourly') },
      { value: 'daily', label: L('每天', 'Daily') },
      { value: 'weekdays', label: L('工作日（周一至周五）', 'Weekdays (Mon–Fri)') },
      { value: 'weekly', label: L('每周', 'Weekly') },
      { value: 'custom', label: L('自定义 Cron', 'Custom cron') },
    ];

    const freqExtraNodes = [];
    if (st.frequency === 'hourly') {
      freqExtraNodes.push(
        h(
          'select',
          { doc, id: 'ag-sched-minute', className: UI_AG_SCHED_SELECT, 'aria-label': L('分钟', 'Minute'), value: String(Number(st.minute) || 0) },
          [0, 15, 30, 45].map((m) => h('option', { doc, value: String(m), selected: Number(st.minute) === m }, `:${String(m).padStart(2, '0')}`))
        )
      );
    } else if (st.frequency === 'daily' || st.frequency === 'weekdays') {
      freqExtraNodes.push(h('input', { doc, id: 'ag-sched-time', className: 'ag-sched-time-input', type: 'time', value: st.time || '09:00' }));
    } else if (st.frequency === 'weekly') {
      const days = [
        { v: 1, l: L('周一', 'Monday') }, { v: 2, l: L('周二', 'Tuesday') }, { v: 3, l: L('周三', 'Wednesday') },
        { v: 4, l: L('周四', 'Thursday') }, { v: 5, l: L('周五', 'Friday') }, { v: 6, l: L('周六', 'Saturday') },
        { v: 0, l: L('周日', 'Sunday') },
      ];
      freqExtraNodes.push(
        h(
          'select',
          { doc, id: 'ag-sched-dow', className: UI_AG_SCHED_SELECT, 'aria-label': L('星期', 'Day of week'), value: String(Number(st.dayOfWeek)) },
          days.map((d) => h('option', { doc, value: String(d.v), selected: Number(st.dayOfWeek) === d.v }, d.l))
        ),
        h('input', { doc, id: 'ag-sched-time', className: 'ag-sched-time-input', type: 'time', value: st.time || '09:00' })
      );
    } else if (st.frequency === 'custom') {
      freqExtraNodes.push(
        h('input', { doc, id: 'ag-sched-cron', className: 'ag-sched-cron-input', type: 'text', value: st.customCron || '0 9 * * *', placeholder: '0 9 * * *' })
      );
    }

    const canSave = Boolean(st.name.trim() && st.description.trim() && st.instructions.trim() && !st.saving);
    const titleStr = isEdit ? L('编辑定时任务', 'Edit scheduled task') : L('创建定时任务', 'Create scheduled task');
    setChildren(
      modalHost,
      h(
        'div',
        { doc, className: UI_AG_PM_DIALOG_AG_PM_SCHED_DIALOG, role: 'dialog', 'aria-modal': 'true', 'aria-label': titleStr },
        classDiv(h, UI_AG_PM_HDR_AG_SCHED_HDR, doc,
          h('h2', { doc, className: UI_AG_PM_TITLE }, titleStr),
          modalCloseButton(L, doc)
        ),
        classDiv(h, UI_AG_SCHED_FIELD, doc,
          h('label', { doc, className: UI_AG_SCHED_LABEL, for: 'ag-sched-name' }, `${L('名称', 'Name')} `, classSpan(h, UI_AG_SCHED_REQ, doc, '*')),
          h('input', { doc, id: 'ag-sched-name', className: UI_AG_SCHED_INPUT, type: 'text', value: st.name, placeholder: 'daily-briefing' })
        ),
        classDiv(h, UI_AG_SCHED_FIELD, doc,
          h('label', { doc, className: UI_AG_SCHED_LABEL, for: 'ag-sched-desc' }, `${L('描述', 'Description')} `, classSpan(h, UI_AG_SCHED_REQ, doc, '*')),
          h('input', {
            doc,
            id: 'ag-sched-desc',
            className: UI_AG_SCHED_INPUT,
            type: 'text',
            value: st.description,
            placeholder: L('汇总今日日程与待办事项', 'Summarize my calendar and inbox for the day'),
          })
        ),
        h(
          'div',
          { doc, className: UI_AG_SCHED_FIELD },
          h('label', { doc, className: UI_AG_SCHED_LABEL, for: 'ag-sched-instructions' }, `${L('执行指令', 'Instructions')} `, classSpan(h, UI_AG_SCHED_REQ, doc, '*')),
          classDiv(h, 'ag-sched-inst-box', doc,
            h(
              'textarea',
              {
                doc,
                id: 'ag-sched-instructions',
                className: 'ag-sched-textarea',
                rows: '5',
                value: st.instructions,
                placeholder: L('汇总今日日程与未读邮件，标出需要优先处理的紧急事项。', 'Summarize my calendar and unread emails. Flag anything urgent.'),
              },
              st.instructions
            ),
            classDiv(h, 'ag-sched-inst-bar', doc,
              h(
                'label',
                { doc, className: 'ag-sched-picker-wrap' },
                classSpan(h, 'ag-sched-picker-icon', doc, renderIcon(SVG_CLAUDE_PROJECTS_ICON, doc)),
                h(
                  'select',
                  { doc, id: 'ag-sched-folder', className: 'ag-sched-inline-select', 'aria-label': L('工作文件夹', 'Work in a folder'), value: st.folderPath },
                  folderOptions.map((o) => h('option', { doc, value: o.absPath, selected: o.absPath === st.folderPath }, o.label)),
                  h('option', { doc, value: '__add_folder__' }, L('+ 添加文件夹…', '+ Add folder…'))
                )
              ),
              h(
                'label',
                { doc, className: 'ag-sched-picker-wrap ag-sched-picker-model' },
                h('select', { doc, id: 'ag-sched-model', className: 'ag-sched-inline-select', 'aria-label': L('模型', 'Model'), value: st.model }, modelOptNodes)
              )
            )
          )
        ),
        classDiv(h, 'ag-sched-freq-row', doc,
          h('label', { doc, className: 'ag-sched-label ag-sched-freq-lbl', for: 'ag-sched-freq' }, L('执行频率', 'Frequency')),
          classDiv(h, 'ag-sched-freq-controls', doc,
            h(
              'select',
              { doc, id: 'ag-sched-freq', className: UI_AG_SCHED_SELECT, value: st.frequency },
              freqOptions.map((o) => h('option', { doc, value: o.value, selected: o.value === st.frequency }, o.label))
            ),
            freqExtraNodes
          )
        ),
        st.frequency !== 'manual' &&
          classDiv(h, 'ag-sched-hint', doc,
            L(
              `保存后同步写入 Antigravity 原生「自动化任务」（时区 ${st.timezone}），可在左侧「自动化任务」中启用调度，或直接点 ▶ 立即试跑。`,
              `Syncs to Antigravity Automations (${st.timezone}). Enable it in the Automations dashboard or click ▶ to run now.`
            )
          ),
        st.error && classDiv(h, UI_AG_PM_ERROR, doc, st.error),
        classDiv(h, UI_AG_PM_FOOTER_AG_SCHED_FOOTER, doc,
          isEdit
            ? actionButton(h, { doc, className: 'ag-sched-del-btn', 'data-ag-sched-del': 'true', disabled: Boolean(st.saving) }, L('删除任务', 'Delete'))
            : h('span', { doc }),
          classDiv(h, UI_AG_SCHED_FOOTER_RIGHT, doc,
            actionButton(h, { doc, className: UI_AG_PM_SECONDARY_BTN, 'data-ag-pm-close': 'true' }, L('取消', 'Cancel')),
            actionButton(h, { doc, className: UI_AG_PM_PRIMARY_BTN, 'data-ag-sched-save': 'true', disabled: !canSave },
              st.saving ? L('保存中…', 'Saving…') : L('保存', 'Save')
            )
          )
        )
      )
    );

    const nameEl = findOne(modalHost, '#ag-sched-name');
    const descEl = findOne(modalHost, '#ag-sched-desc');
    const instEl = findOne(modalHost, '#ag-sched-instructions');
    const saveBtn = findOne(modalHost, '[data-ag-sched-save]');
    const syncSaveDisabled = () => {
      if (!saveBtn || !rtState.projectsModalState) return;
      saveBtn.disabled = !(
        rtState.projectsModalState.name.trim() && rtState.projectsModalState.description.trim() &&
        rtState.projectsModalState.instructions.trim() &&
        !rtState.projectsModalState.saving
      );
    };
    if (nameEl) {
      if (!isEdit && !st.name) nameEl.focus();
      bindEvent(nameEl, 'input', () => {
        if (!rtState.projectsModalState) return;
        rtState.projectsModalState.name = nameEl.value;
        syncSaveDisabled();
      });
    }
    if (descEl) {
      bindEvent(descEl, 'input', () => {
        if (!rtState.projectsModalState) return;
        rtState.projectsModalState.description = descEl.value;
        syncSaveDisabled();
      });
    }
    if (instEl) {
      bindEvent(instEl, 'input', () => {
        if (!rtState.projectsModalState) return;
        rtState.projectsModalState.instructions = instEl.value;
        syncSaveDisabled();
      });
    }

    const folderSel = findOne(modalHost, '#ag-sched-folder');
    if (folderSel) {
      bindEvent(folderSel, 'change', async () => {
        const modalRef = rtState.projectsModalState;
        if (!modalRef) return;
        if (folderSel.value === '__add_folder__') {
          if (rpcReady()) {
            try {
              const picked = await desktopRpc.host.folder.pick();
              if (rtState.disposed || rtState.projectsModalState !== modalRef) return;
              if (picked && picked.ok && !picked.canceled && picked.folderPath) {
                const nextPath = picked.folderPath;
                if (nextPath !== modalRef.dirPath) {
                  const saveRes = await saveProjectContextDelta(modalRef.project, (draft) => {
                    const nextExtra = draft.extraFolders.slice();
                    if (!nextExtra.some((f) => f.absPath === nextPath)) {
                      nextExtra.push({
                        name: picked.name || nextPath.split(/[\\/]/).pop() || nextPath,
                        absPath: nextPath
                      });
                    }
                    return Object.assign({}, draft, { extraFolders: nextExtra });
                  });
                  if (rtState.disposed || rtState.projectsModalState !== modalRef) return;
                  if (saveRes && saveRes.ok === false) {
                    modalRef.error = L('关联文件夹保存失败：', 'Failed to link folder: ') + String(saveRes.error || 'unknown');
                  } else {
                    modalRef.folderPath = nextPath;
                    modalRef.error = '';
                  }
                } else {
                  modalRef.folderPath = nextPath;
                  modalRef.error = '';
                }
              }
            } catch (err) {
              if (!rtState.disposed && rtState.projectsModalState === modalRef) {
                modalRef.error = L('关联文件夹保存失败：', 'Failed to link folder: ') + String((err && err.message) || err);
              }
            }
          }
          if (!rtState.disposed && rtState.projectsModalState === modalRef) renderProjectScheduledModal();
          return;
        }
        modalRef.folderPath = folderSel.value || modalRef.dirPath;
      });
    }

    const modelSel = findOne(modalHost, '#ag-sched-model');
    if (modelSel) {
      bindEvent(modelSel, 'change', () => {
        if (rtState.projectsModalState) rtState.projectsModalState.model = modelSel.value || '';
      });
    }

    const freqSel = findOne(modalHost, '#ag-sched-freq');
    if (freqSel) {
      bindEvent(freqSel, 'change', () => {
        if (!rtState.projectsModalState) return;
        rtState.projectsModalState.frequency = freqSel.value || 'manual';
        renderProjectScheduledModal();
      });
    }

    const minSel = findOne(modalHost, '#ag-sched-minute');
    if (minSel) {
      bindEvent(minSel, 'change', () => {
        if (rtState.projectsModalState) rtState.projectsModalState.minute = Number(minSel.value) || 0;
      });
    }
    const timeEl = findOne(modalHost, '#ag-sched-time');
    if (timeEl) {
      bindEvent(timeEl, 'input', () => {
        if (rtState.projectsModalState) rtState.projectsModalState.time = timeEl.value || '09:00';
      });
    }
    const dowSel = findOne(modalHost, '#ag-sched-dow');
    if (dowSel) {
      bindEvent(dowSel, 'change', () => {
        if (rtState.projectsModalState) rtState.projectsModalState.dayOfWeek = Number(dowSel.value);
      });
    }
    const cronEl = findOne(modalHost, '#ag-sched-cron');
    if (cronEl) {
      bindEvent(cronEl, 'input', () => {
        if (rtState.projectsModalState) rtState.projectsModalState.customCron = cronEl.value;
      });
    }

    bindModalClose(modalHost, closeProjectsModal);

    const delBtn = findOne(modalHost, '[data-ag-sched-del]');
    if (delBtn) {
      bindEvent(delBtn, 'click', async () => {
        const modalRef = rtState.projectsModalState;
        if (!modalRef || modalRef.saving) return;
        if (!modalRef.confirmDelete) {
          modalRef.confirmDelete = true;
          delBtn.textContent = L('再次点击确认删除', 'Click again to confirm');
          return;
        }
        modalRef.saving = true;
        modalRef.error = '';
        renderProjectScheduledModal();
        const res = await deleteProjectScheduledTaskFromUi(modalRef.project, {
          id: modalRef.editingId,
          sidecarId: modalRef.sidecarId
        });
        if (rtState.disposed || rtState.projectsModalState !== modalRef) return;
        if (res && res.ok) { closeProjectsModal(); } else {
          modalRef.saving = false;
          modalRef.confirmDelete = false;
          modalRef.error = L('删除失败：', 'Delete failed: ') + String((res && res.error) || 'unknown');
          renderProjectScheduledModal();
        }
      });
    }

    if (saveBtn) {
      bindEvent(saveBtn, 'click', async () => {
        const modalRef = rtState.projectsModalState;
        if (!modalRef || modalRef.saving) return;
        if (!rpcReady()) {
          modalRef.error = L('本地写入桥接不可用，请重启 Anti-Claude 守护进程', 'Local write bridge unavailable');
          renderProjectScheduledModal();
          return;
        }
        modalRef.saving = true;
        modalRef.error = '';
        renderProjectScheduledModal();
        const res = await desktopRpc.project.task.save(
          {
            dirPath: modalRef.dirPath,
            task: {
              id: modalRef.editingId || undefined, sidecarId: modalRef.sidecarId || undefined, name: modalRef.name,
              description: modalRef.description, instructions: modalRef.instructions, folderPath: modalRef.folderPath,
              model: modalRef.model, frequency: modalRef.frequency, time: modalRef.time, dayOfWeek: modalRef.dayOfWeek,
              minute: modalRef.minute, customCron: modalRef.customCron, timezone: modalRef.timezone,
            }
          },
          { timeoutMs: 20000 }
        );
        if (rtState.disposed || rtState.projectsModalState !== modalRef) return;
        if (res && res.ok) {
          pState.projectsContextMap[modalRef.dirPath] = res;
          closeProjectsModal();
          if (rtState.projectsViewOpen) renderProjectsView();
          invalidateOverviewSnapshotCache();
        } else {
          modalRef.saving = false;
          modalRef.error = L('保存失败：', 'Save failed: ') + String((res && res.error) || 'unknown');
          renderProjectScheduledModal();
        }
      });
    }
  }


  return {
    openProjectInstructionsModal, renderProjectContextModal, runProjectScheduledTask, deleteProjectScheduledTaskFromUi,
    openProjectScheduledModal, buildScheduledTaskModelGroups, renderProjectScheduledModal,
  };
}
