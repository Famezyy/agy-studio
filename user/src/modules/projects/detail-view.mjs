/**
 * Minimal Single-Column Project Detail Renderer & On-Demand Files/Tasks Sheets (#ag-claude-projects-view).
 */
import { desktopRpc } from '../../../../studio/shared/rpc-client.mjs';
import { h, setChildren, renderIcon } from '../../core/dom-svg.mjs';

export function createProjectDetailView(projectCtx, deps = {}) {
  const {
    FEAT,
    L,
    rtState,
    later,
    pState,
    ICONS = {},
    modelApi = {},
    hasDroppedContextPayload,
    extractDroppedContextMentions,
    attachConversationDragTransfer,
    attachFileDragTransfer,
  } = projectCtx;
  const {
    SVG_CLAUDE_PROJECTS_ICON,
    SVG_PROJ_CHEVRON,
    SVG_PROJ_SEND_ARROW,
    SVG_PROJ_PLUS,
  } = ICONS;
  const {
    buildReduxModelSelectorApi,
    discoverModelSelectorApi,
    formatProjectComposerModelParts,
  } = modelApi;
  const {
    formatShortHomePath,
    formatProjectTimeAgo,
    closeProjectActionMenu,
    openProjectActionMenu,
    closeProjectsModal,
    pickAndAddFolderToProject,
    removeExtraFolderFromProject,
    pickAndAddFilesToProject,
    addDroppedFilesToProject,
    removeFileFromProject,
    getProjectMentionMap,
    closePdMentionMenu,
    renderPdMentionPopover,
    syncPdMentionPills,
    getProjectMediaList,
    extractComposerImageFiles,
    stagePdComposerImageFiles,
    syncPdMediaStrip,
    movePdMentionSelection,
    applyPdMentionSelection,
    appendDroppedMentionsToPdComposer,
    openUrlAtTextareaCaret,
    updatePdMentionMenuForInput,
    openProjectInstructionsModal,
    runProjectScheduledTask,
    deleteProjectScheduledTaskFromUi,
    openProjectScheduledModal,
    bindProjectWorkspaceEvents,
    buildTopbar,
    buildProjectHero,
    buildRecentsHeader,
    buildDetailChats,
    buildDetailFiles,
    buildDetailScheduled,
    buildFolderMenu,
    openRecentRowMenu,
    mutateRecentConversationAnnotation,
    findSidebarBindings,
    renderProjectsView,
    enterProjectWorkspace,
    startNewChatInProject,
    togglePdModelMenu,
    openConversationFromProject,
    showProjectsFloatingNotice,
    closeProjectsView,
  } = deps;

  let pdRenamingChatId = '';

  function ensureModalHost() {
    if (!rtState.projectsModalEl || !rtState.projectsModalEl.isConnected) {
      rtState.projectsModalEl = document.createElement('div');
      rtState.projectsModalEl.id = 'ag-claude-project-modal';
      rtState.projectsModalEl.setAttribute('data-ag-i18n-ignore', '1');
      rtState.projectsModalEl.addEventListener('click', (e) => {
        if (e.target === rtState.projectsModalEl) closeProjectsModal();
      });
      document.body.appendChild(rtState.projectsModalEl);
    }
    return rtState.projectsModalEl;
  }

  function openProjectFilesModal(project) {
    if (!project || !project.dirPath) return;
    closeProjectsModal();
    rtState.projectsModalState = { kind: 'files', project, dirPath: project.dirPath };
    renderProjectFilesModal();
  }

  function renderProjectFilesModal() {
    const st = rtState.projectsModalState;
    if (!st || st.kind !== 'files' || !st.project) return;
    const host = ensureModalHost();
    const doc = host.ownerDocument || document;
    const project = st.project;
    const ctx = project.dirPath ? pState.projectsContextMap[project.dirPath] : null;
    const files = ctx && Array.isArray(ctx.files) ? ctx.files : [];

    setChildren(
      host,
      h(
        'div',
        { doc, className: 'ag-pm-dialog ag-pm-sheet-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': L('项目附件', 'Project files') },
        h(
          'div',
          { doc, className: 'ag-pm-hdr' },
          h(
            'div',
            { doc, className: 'ag-pm-title-wrap' },
            h('span', { doc, className: 'ag-pm-icon' }, renderIcon(SVG_CLAUDE_PROJECTS_ICON, doc)),
            h('h2', { doc, className: 'ag-pm-title' }, `${project.name} · ${L('附件', 'Files')}`)
          ),
          h('button', { doc, type: 'button', className: 'ag-pm-close', 'data-ag-pm-close': 'true', 'aria-label': L('关闭', 'Close') }, '×')
        ),
        h(
          'p',
          { doc, className: 'ag-pm-desc' },
          L('添加的参考文件会在发起对话时按需注入上下文，也可以直接把本地文件拖到下方区域。', 'Attached context files are referenced in project chats. Drop local files below or browse to add.')
        ),
        h(
          'div',
          { doc, className: 'ag-pm-sheet-body ag-pm-drop-zone', 'data-ag-pd-ctx-drop': 'true' },
          buildDetailFiles({ files })
        ),
        h(
          'div',
          { doc, className: 'ag-pm-footer ag-pm-footer-split' },
          h('button', { doc, type: 'button', className: 'ag-pm-primary-btn', 'data-ag-pd-add-files': 'true' }, L('添加文件', 'Add files')),
          h(
            'div',
            { doc, className: 'ag-pm-footer-actions' },
            h('button', { doc, type: 'button', className: 'ag-pm-secondary-btn', 'data-ag-pm-close': 'true' }, L('关闭', 'Close'))
          )
        )
      )
    );

    host.querySelectorAll('[data-ag-pm-close]').forEach((b) => {
      b.addEventListener('click', () => closeProjectsModal());
    });

    const addFilesBtn = host.querySelector('[data-ag-pd-add-files]');
    if (addFilesBtn) {
      addFilesBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        pickAndAddFilesToProject(project);
      });
    }

    const dropSec = host.querySelector('[data-ag-pd-ctx-drop]');
    if (dropSec) {
      dropSec.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropSec.setAttribute('data-drag', 'true');
      });
      dropSec.addEventListener('dragleave', () => dropSec.removeAttribute('data-drag'));
      dropSec.addEventListener('drop', (e) => {
        e.preventDefault();
        dropSec.removeAttribute('data-drag');
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
          addDroppedFilesToProject(project, e.dataTransfer.files);
        }
      });
    }

    host.querySelectorAll('[data-ag-pd-drag-file]').forEach((row) => {
      row.addEventListener('dragstart', (e) => {
        if (e.target && e.target.closest && e.target.closest('[data-ag-pd-rm-file]')) {
          e.preventDefault();
          return;
        }
        const abs = row.getAttribute('data-ag-pd-drag-file');
        if (!abs) {
          e.preventDefault();
          return;
        }
        attachFileDragTransfer(e.dataTransfer, abs);
      });
    });

    host.querySelectorAll('[data-ag-pd-reveal-file]').forEach((b) => {
      b.addEventListener('click', () => {
        const p = b.getAttribute('data-ag-pd-reveal-file');
        if (p && desktopRpc.isAvailable()) {
          desktopRpc.host.file.reveal({ dirPath: project.dirPath, targetPath: p }, { timeoutMs: 5000 });
        }
      });
    });

    host.querySelectorAll('[data-ag-pd-rm-file]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        removeFileFromProject(project, b.getAttribute('data-ag-pd-rm-file'));
      });
    });
  }

  function openProjectTasksModal(project) {
    if (!project || !project.dirPath) return;
    closeProjectsModal();
    rtState.projectsModalState = { kind: 'tasks', project, dirPath: project.dirPath };
    renderProjectTasksModal();
  }

  function renderProjectTasksModal() {
    const st = rtState.projectsModalState;
    if (!st || st.kind !== 'tasks' || !st.project) return;
    const host = ensureModalHost();
    const doc = host.ownerDocument || document;
    const project = st.project;
    const ctx = project.dirPath ? pState.projectsContextMap[project.dirPath] : null;
    const scheduledTasks = ctx && Array.isArray(ctx.scheduledTasks) ? ctx.scheduledTasks : [];

    setChildren(
      host,
      h(
        'div',
        { doc, className: 'ag-pm-dialog ag-pm-sheet-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': L('项目定时任务', 'Project scheduled tasks') },
        h(
          'div',
          { doc, className: 'ag-pm-hdr' },
          h(
            'div',
            { doc, className: 'ag-pm-title-wrap' },
            h('span', { doc, className: 'ag-pm-icon' }, renderIcon(SVG_CLAUDE_PROJECTS_ICON, doc)),
            h('h2', { doc, className: 'ag-pm-title' }, `${project.name} · ${L('定时任务', 'Tasks')}`)
          ),
          h('button', { doc, type: 'button', className: 'ag-pm-close', 'data-ag-pm-close': 'true', 'aria-label': L('关闭', 'Close') }, '×')
        ),
        h(
          'p',
          { doc, className: 'ag-pm-desc' },
          L('为当前项目配置定期自动运行或一键触发的复用任务。', 'Configure recurring or one-click reusable tasks for this project.')
        ),
        h('div', { doc, className: 'ag-pm-sheet-body', 'data-ag-pd-sched-sec': 'true' }, buildDetailScheduled({ scheduledTasks })),
        h(
          'div',
          { doc, className: 'ag-pm-footer ag-pm-footer-split' },
          h('button', { doc, type: 'button', className: 'ag-pm-primary-btn', 'data-ag-pd-add-sched': 'true' }, L('新建定时任务', 'New task')),
          h(
            'div',
            { doc, className: 'ag-pm-footer-actions' },
            h('button', { doc, type: 'button', className: 'ag-pm-secondary-btn', 'data-ag-pm-close': 'true' }, L('关闭', 'Close'))
          )
        )
      )
    );

    host.querySelectorAll('[data-ag-pm-close]').forEach((b) => {
      b.addEventListener('click', () => closeProjectsModal());
    });

    const addSchedBtn = host.querySelector('[data-ag-pd-add-sched]');
    if (addSchedBtn) {
      addSchedBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openProjectScheduledModal(project, null);
      });
    }

    const schedById = new Map(scheduledTasks.map((t) => [t.id, t]));
    host.querySelectorAll('[data-ag-pd-edit-sched]').forEach((b) => {
      b.addEventListener('click', () => {
        const task = schedById.get(b.getAttribute('data-ag-pd-edit-sched'));
        if (task) openProjectScheduledModal(project, task);
      });
    });

    host.querySelectorAll('[data-ag-pd-run-sched]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        const task = schedById.get(b.getAttribute('data-ag-pd-run-sched'));
        if (task) {
          closeProjectsModal();
          runProjectScheduledTask(project, task);
        }
      });
    });

    host.querySelectorAll('[data-ag-pd-del-sched]').forEach((b) => {
      b.addEventListener('click', async (e) => {
        e.stopPropagation();
        const task = schedById.get(b.getAttribute('data-ag-pd-del-sched'));
        if (!task) return;
        if (b.getAttribute('data-confirm') !== '1') {
          b.setAttribute('data-confirm', '1');
          b.textContent = task.externalSidecar ? L('确认删官方任务?', 'Delete native?') : L('确认?', 'Confirm?');
          b.style.width = 'auto';
          b.style.padding = '0 6px';
          b.style.fontSize = '11px';
          later(() => {
            if (b.isConnected && b.getAttribute('data-confirm') === '1') {
              b.removeAttribute('data-confirm');
              b.textContent = '×';
              b.style.width = '';
              b.style.padding = '';
              b.style.fontSize = '';
            }
          }, 3500);
          return;
        }
        b.disabled = true;
        const res = await deleteProjectScheduledTaskFromUi(project, task);
        if (res && !res.ok && b.isConnected) {
          b.disabled = false;
          b.removeAttribute('data-confirm');
          b.textContent = '×';
          b.style.width = '';
          b.style.padding = '';
          b.style.fontSize = '';
          showProjectsFloatingNotice(
            L('删除定时任务失败：', 'Failed to delete task: ') + String(res.error || 'unknown')
          );
        }
      });
    });

    const openAutoBtn = host.querySelector('[data-ag-pd-open-automations]');
    if (openAutoBtn) {
      openAutoBtn.addEventListener('click', () => {
        closeProjectsModal();
        closeProjectsView();
        const autoNav = document.querySelector('[data-testid="automations-button"]');
        if (autoNav) autoNav.click();
      });
    }
  }

  function openWorkingGuidelines(project) {
    const settingsApi = typeof window !== 'undefined' ? window.__agyStudio?.settings : null;
    if (typeof settingsApi?.openDrawer === 'function') {
      let opened = false;
      try {
        opened = settingsApi.openDrawer('working-guidelines', { repoRoot: project?.dirPath || '' }) !== false;
      } catch {}
      if (!opened) {
        try {
          settingsApi.openDrawer();
        } catch {}
      }
      return;
    }
    if (project?.dirPath && typeof openProjectInstructionsModal === 'function') {
      openProjectInstructionsModal(project);
    }
  }

  function renderProjectDetailView(el, project, allProjects = []) {
    const hasLocalDir = Boolean(project.dirPath);
    const ctx = hasLocalDir ? pState.projectsContextMap[project.dirPath] : null;
    const wsStatus = hasLocalDir ? pState.projectsWorkspaceStatusMap[project.dirPath] || null : null;
    const files = ctx && Array.isArray(ctx.files) ? ctx.files : [];
    const scheduledTasks = ctx && Array.isArray(ctx.scheduledTasks) ? ctx.scheduledTasks : [];
    const extraFolders = ctx && Array.isArray(ctx.extraFolders) ? ctx.extraFolders : [];
    const allFolders = hasLocalDir
      ? [
          { name: project.name, absPath: project.dirPath, primary: true },
          ...extraFolders.map((f) => ({ name: f.name || f.absPath.split(/[\\/]/).pop(), absPath: f.absPath, primary: false })),
        ]
      : [];
    const activeFolder = allFolders.length
      ? allFolders.find((f) => f.absPath === pState.projectSelectedFolderPath) || allFolders[0]
      : { name: project.name, absPath: '', primary: true };
    const folderTriggerLabel =
      extraFolders.length > 0 && activeFolder.primary
        ? FEAT.i18n
          ? `${activeFolder.name}（+${extraFolders.length} 个文件夹）`
          : `${activeFolder.name} (+${extraFolders.length})`
        : activeFolder.name;

    const modelParts = formatProjectComposerModelParts(buildReduxModelSelectorApi() || discoverModelSelectorApi());

    const doc = el.ownerDocument || document;
    const chatQueryRaw = pState.projectChatSearchQuery || '';
    const chatsNodes = buildDetailChats({
      project,
      chatQueryRaw,
      formatProjectTimeAgo,
      renamingChatId: pdRenamingChatId,
    });
    const folderMenuNode = buildFolderMenu({ allFolders, activeFolder });

    const prevFmSearch = el.querySelector('#ag-pd-fm-search-input');
    const hadFmFocus = prevFmSearch && document.activeElement === prevFmSearch;
    const fmSelStart = hadFmFocus ? prevFmSearch.selectionStart : null;

    const prevChatSearch = el.querySelector('#ag-pd-chat-search');
    const hadChatSearchFocus = prevChatSearch && document.activeElement === prevChatSearch;
    const chatSelStart = hadChatSearchFocus ? prevChatSearch.selectionStart : null;

    const prevComp = el.getAttribute('data-ag-pd-proj-id') === project.id ? el.querySelector('#ag-pd-composer-input') : null;
    const hadCompFocus = Boolean(prevComp && document.activeElement === prevComp);
    const compSelStart = hadCompFocus ? prevComp.selectionStart : null;
    const compSelEnd = hadCompFocus ? prevComp.selectionEnd : null;
    if (prevComp) {
      if (prevComp.value) pState.projectComposerDrafts.set(project.id, prevComp.value);
      else pState.projectComposerDrafts.delete(project.id);
    }
    const savedDraft = pState.projectComposerDrafts.get(project.id) || '';
    el.setAttribute('data-ag-pd-proj-id', project.id);

    const topbarNode = buildTopbar({ project, allProjects });
    const heroNode = buildProjectHero({
      project,
      wsStatus,
      hasLocalDir,
      shortPath: hasLocalDir ? formatShortHomePath(project.dirPath) : '',
      filesCount: files.length,
      scheduledCount: scheduledTasks.length,
    });

    setChildren(
      el,
      topbarNode,
      h(
        'div',
        { doc, className: 'ag-pd-shell ag-pd-single' },
        heroNode,
        h(
          'div',
          { doc, className: 'ag-pd-composer-anchor' },
          h(
            'div',
            { doc, className: 'ag-pd-composer-wrap' },
            h(
              'div',
              { doc, className: 'ag-pd-composer-box', 'data-ag-pd-composer-box': 'true' },
              h('div', { doc, id: 'ag-pd-media-strip', className: 'ag-pd-media-strip', style: { display: 'none' } }),
              h('div', { doc, id: 'ag-pd-mention-pills', className: 'ag-pd-mention-pills', style: { display: 'none' } }),
              h(
                'textarea',
                {
                  doc,
                  id: 'ag-pd-composer-input',
                  className: 'ag-pd-composer-input',
                  rows: '2',
                  value: savedDraft,
                  placeholder: L('想在这个项目里处理什么？（输入 @ 引用，支持直接粘贴图片）', 'What would you like to work on? (Type @ to mention, paste images directly)'),
                },
                savedDraft
              ),
              h(
                'div',
                { doc, className: 'ag-pd-composer-foot' },
                hasLocalDir
                  ? h('button', { doc, type: 'button', className: 'ag-pd-composer-add', 'data-ag-pd-composer-add': 'true', title: L('添加参考文件到本项目', 'Add context files to project'), 'aria-label': L('添加参考文件', 'Add files') }, renderIcon(SVG_PROJ_PLUS, doc))
                  : h('span', { doc }),
                h(
                  'div',
                  { doc, className: 'ag-pd-composer-right' },
                  h(
                    'button',
                    { doc, type: 'button', id: 'ag-pd-model-btn', className: 'ag-pd-model-btn', 'data-ag-pd-model-trigger': 'true', 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
                    h('span', { doc, className: 'ag-pd-model-name' }, modelParts.name),
                    h('span', { doc, className: 'ag-pd-model-effort', ...(modelParts.effort ? {} : { style: { display: 'none' } }) }, modelParts.effort || ''),
                    h('span', { doc, className: 'ag-pd-model-chev' }, renderIcon(SVG_PROJ_CHEVRON, doc))
                  ),
                  h('button', { doc, type: 'button', className: 'ag-pd-send-btn', 'data-ag-pd-send': 'true', 'aria-label': L('发送', 'Send'), disabled: true }, renderIcon(SVG_PROJ_SEND_ARROW, doc))
                )
              )
            ),
            hasLocalDir
              ? h(
                  'div',
                  { doc, className: 'ag-pd-folder-bar' },
                  h(
                    'button',
                    { doc, type: 'button', className: 'ag-pd-folder-trigger', 'data-ag-pd-folder-toggle': 'true', 'data-open': pState.projectFolderDropdownOpen ? 'true' : 'false', title: activeFolder.absPath },
                    h('span', { doc, className: 'ag-pd-folder-strip-icon' }, renderIcon(SVG_CLAUDE_PROJECTS_ICON, doc)),
                    h('span', { doc, className: 'ag-pd-folder-strip-path' }, folderTriggerLabel),
                    h('span', { doc, className: 'ag-pd-folder-chevron' }, renderIcon(SVG_PROJ_CHEVRON, doc))
                  )
                )
              : h(
                  'div',
                  { doc, className: 'ag-pd-folder-bar' },
                  h(
                    'span',
                    { doc, className: 'ag-pd-virtual-note' },
                    renderIcon(SVG_CLAUDE_PROJECTS_ICON, doc),
                    h('span', { doc }, project.isCliProject ? L('终端 CLI 会话分组（未绑定本地文件夹）', 'CLI session container (no local folder)') : L('未绑定本地文件夹', 'No local folder linked'))
                  )
                )
          ),
          hasLocalDir && folderMenuNode,
          h('div', { doc, id: 'ag-pd-mention-popover', className: 'ag-pd-mention-popover', role: 'listbox', 'data-open': 'false' })
        ),
        h(
          'div',
          { doc, className: 'ag-pd-recents' },
          buildRecentsHeader({ totalCount: project.chats.length, query: chatQueryRaw }),
          h('div', { doc, className: 'ag-pd-chat-list' }, chatsNodes)
        )
      )
    );

    const backBtn = el.querySelector('[data-ag-pd-back]');
    if (backBtn) {
      backBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        closeProjectActionMenu();
        closePdMentionMenu();
        pdRenamingChatId = '';
        pState.activeProjectId = null;
        pState.projectChatSearchQuery = '';
        pState.projectFolderDropdownOpen = false;
        pState.projectFolderSearch = '';
        pState.projectSelectedFolderPath = '';
        pState.pdBreadcrumbMenuOpen = false;
        renderProjectsView();
      });
    }

    bindProjectWorkspaceEvents({
      el,
      project,
      hadChatSearchFocus,
      chatSelStart,
      onSwitchProject: (nextId) => {
        pdRenamingChatId = '';
        const nextProj = (allProjects || []).find((p) => p.id === nextId);
        if (nextProj) enterProjectWorkspace(nextProj);
      },
    });

    const openFilesBtn = el.querySelector('[data-ag-pd-open-files]');
    if (openFilesBtn) {
      openFilesBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openProjectFilesModal(project);
      });
    }

    const openTasksBtn = el.querySelector('[data-ag-pd-open-tasks]');
    if (openTasksBtn) {
      openTasksBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openProjectTasksModal(project);
      });
    }

    const openGuidelinesBtn = el.querySelector('[data-ag-pd-open-guidelines]');
    if (openGuidelinesBtn) {
      openGuidelinesBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openWorkingGuidelines(project);
      });
    }

    const pdTitleRow = el.querySelector('.ag-pd-title-row');
    if (pdTitleRow && !project.isBuiltin) {
      pdTitleRow.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openProjectActionMenu(project, e.clientX, e.clientY);
      });
    }

    const pdMoreBtn = el.querySelector('[data-ag-pd-proj-menu]');
    if (pdMoreBtn && !project.isBuiltin) {
      pdMoreBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const r = pdMoreBtn.getBoundingClientRect();
        openProjectActionMenu(project, Math.max(8, Math.round(r.right - 216)), Math.round(r.bottom + 6), pdMoreBtn);
      });
    }

    const folderToggleBtn = el.querySelector('[data-ag-pd-folder-toggle]');
    if (folderToggleBtn) {
      folderToggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        pState.projectFolderDropdownOpen = !pState.projectFolderDropdownOpen;
        if (!pState.projectFolderDropdownOpen) pState.projectFolderSearch = '';
        renderProjectsView();
      });
    }

    const fmSearchInput = el.querySelector('#ag-pd-fm-search-input');
    if (fmSearchInput) {
      if (hadFmFocus) {
        fmSearchInput.focus();
        if (typeof fmSelStart === 'number') {
          try {
            fmSearchInput.setSelectionRange(fmSelStart, fmSelStart);
          } catch {}
        }
      }
      fmSearchInput.addEventListener('input', () => {
        pState.projectFolderSearch = fmSearchInput.value || '';
        renderProjectsView();
      });
    }

    el.querySelectorAll('[data-ag-pd-select-folder]').forEach((item) => {
      item.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        pState.projectSelectedFolderPath = item.getAttribute('data-ag-pd-select-folder') || project.dirPath;
        pState.projectFolderDropdownOpen = false;
        pState.projectFolderSearch = '';
        renderProjectsView();
      });
    });

    el.querySelectorAll('[data-ag-pd-add-folder]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        pickAndAddFolderToProject(project);
      });
    });

    el.querySelectorAll('[data-ag-pd-rm-folder]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        removeExtraFolderFromProject(project, b.getAttribute('data-ag-pd-rm-folder'));
      });
    });

    const compAddBtn = el.querySelector('[data-ag-pd-composer-add]');
    if (compAddBtn) {
      compAddBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        pickAndAddFilesToProject(project);
      });
    }

    const compBox = el.querySelector('[data-ag-pd-composer-box]');
    const compInput = el.querySelector('#ag-pd-composer-input');
    const sendBtn = el.querySelector('[data-ag-pd-send]');
    const dispatchPrompt = () => {
      const raw = ((compInput && compInput.value) || '').trim();
      const mediaArr = (getProjectMediaList(project.id, false) || []).slice();
      if (!raw && !mediaArr.length) return;
      const mMap = getProjectMentionMap(project.id, false);
      const mentionEntries = mMap ? [...mMap.values()] : [];
      const rollbackDraft = { raw, mentionEntries: mentionEntries.slice(), mediaArr: mediaArr.slice() };
      if (compInput) compInput.value = '';
      pState.projectComposerDrafts.delete(project.id);
      pState.projectComposerMedia.delete(project.id);
      if (mMap) mMap.clear();
      closePdMentionMenu();
      const finalPrompt =
        activeFolder && !activeFolder.primary && activeFolder.absPath
          ? raw
            ? `[${L('关联文件夹', 'Linked folder')}: ${activeFolder.absPath}]\n${raw}`
            : `[${L('关联文件夹', 'Linked folder')}: ${activeFolder.absPath}]`
          : raw;
      startNewChatInProject(project, finalPrompt, mentionEntries, mediaArr, rollbackDraft);
    };
    if (compInput && sendBtn) {
      if (compInput.value !== savedDraft) compInput.value = savedDraft;
      const syncSend = () => {
        if (compInput.value) pState.projectComposerDrafts.set(project.id, compInput.value);
        else pState.projectComposerDrafts.delete(project.id);
        const hasMedia = Boolean((getProjectMediaList(project.id, false) || []).length);
        sendBtn.disabled = !compInput.value.trim() && !hasMedia;
        syncPdMediaStrip(project, () => {
          const stillHasMedia = Boolean((getProjectMediaList(project.id, false) || []).length);
          sendBtn.disabled = !compInput.value.trim() && !stillHasMedia;
        });
        syncPdMentionPills(project, compInput);
        compInput.style.height = 'auto';
        compInput.style.height = `${Math.min(180, Math.max(48, compInput.scrollHeight))}px`;
      };
      syncSend();
      if (hadCompFocus && !hadFmFocus && !hadChatSearchFocus && !pdRenamingChatId) {
        compInput.focus();
        if (typeof compSelStart === 'number' && typeof compSelEnd === 'number') {
          try {
            compInput.setSelectionRange(compSelStart, compSelEnd);
          } catch {}
        }
      }
      if (pState.pdMentionState.open && pState.pdMentionState.projectId === project.id) {
        renderPdMentionPopover();
      }
      compInput.addEventListener('input', () => {
        syncSend();
        updatePdMentionMenuForInput(project, compInput);
      });
      compInput.addEventListener('click', (e) => {
        if (e.metaKey || e.ctrlKey) {
          if (openUrlAtTextareaCaret(compInput)) {
            e.preventDefault();
            return;
          }
        }
        updatePdMentionMenuForInput(project, compInput);
      });
      compInput.addEventListener('paste', (e) => {
        const imgs = extractComposerImageFiles(e.clipboardData);
        if (!imgs.length) return;
        e.preventDefault();
        e.stopPropagation();
        stagePdComposerImageFiles(project, imgs, syncSend);
      });
      if (compBox) {
        compBox.addEventListener('dragover', (e) => {
          const dt = e.dataTransfer;
          if (
            dt &&
            (Array.from(dt.types || []).includes('Files') || hasDroppedContextPayload(dt))
          ) {
            e.preventDefault();
            try {
              dt.dropEffect = 'copy';
            } catch {}
            compBox.setAttribute('data-drag', 'true');
          }
        });
        compBox.addEventListener('dragleave', (e) => {
          if (!compBox.contains(e.relatedTarget)) {
            compBox.removeAttribute('data-drag');
          }
        });
        compBox.addEventListener('drop', (e) => {
          compBox.removeAttribute('data-drag');
          const droppedMentions = extractDroppedContextMentions(e.dataTransfer);
          if (droppedMentions.length > 0) {
            e.preventDefault();
            e.stopPropagation();
            appendDroppedMentionsToPdComposer(project, compInput, droppedMentions);
            return;
          }
          const imgs = extractComposerImageFiles(e.dataTransfer);
          if (!imgs.length) return;
          e.preventDefault();
          e.stopPropagation();
          stagePdComposerImageFiles(project, imgs, syncSend);
        });
      }
      compInput.addEventListener('keydown', (e) => {
        if (pState.pdMentionState.open && !e.isComposing) {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            movePdMentionSelection(1);
            return;
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            movePdMentionSelection(-1);
            return;
          }
          if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
            if (pState.pdMentionState.items.length > 0) {
              e.preventDefault();
              e.stopPropagation();
              applyPdMentionSelection(pState.pdMentionState.activeIndex);
              return;
            }
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            closePdMentionMenu();
            return;
          }
        }
        const hasMedia = Boolean((getProjectMediaList(project.id, false) || []).length);
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && (compInput.value.trim() || hasMedia)) {
          e.preventDefault();
          dispatchPrompt();
        }
      });
      sendBtn.addEventListener('click', dispatchPrompt);
      const pdModelBtn = el.querySelector('#ag-pd-model-btn');
      if (pdModelBtn) {
        pdModelBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          togglePdModelMenu(pdModelBtn);
        });
      }
    }

    const commitPdChatRename = (input, commit) => {
      if (!input) return;
      const cid = input.getAttribute('data-ag-pd-chat-rename-input') || pdRenamingChatId;
      const orig = input.getAttribute('data-orig-title') || '';
      const nextVal = String(input.value || '').trim();
      pdRenamingChatId = '';
      if (commit && cid && nextVal && nextVal !== orig && typeof mutateRecentConversationAnnotation === 'function') {
        Promise.resolve(mutateRecentConversationAnnotation(cid, { title: nextVal }, findSidebarBindings?.())).finally(() => {
          if (!rtState.disposed && rtState.projectsViewOpen) renderProjectsView();
        });
      }
      renderProjectsView();
    };

    const renameInput = el.querySelector('[data-ag-pd-chat-rename-input]');
    if (renameInput) {
      let settled = false;
      renameInput.focus();
      try {
        renameInput.select();
      } catch {}
      renameInput.addEventListener('click', (e) => e.stopPropagation());
      renameInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          e.stopPropagation();
          if (!settled) {
            settled = true;
            commitPdChatRename(renameInput, true);
          }
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          if (!settled) {
            settled = true;
            commitPdChatRename(renameInput, false);
          }
        }
      });
      renameInput.addEventListener('blur', () => {
        if (!settled) {
          settled = true;
          commitPdChatRename(renameInput, true);
        }
      });
    }

    el.querySelectorAll('[data-ag-pd-chat-pin]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const cid = b.getAttribute('data-ag-pd-chat-pin') || '';
        const isPinned = b.getAttribute('data-pinned') === 'true';
        if (!cid || typeof mutateRecentConversationAnnotation !== 'function') return;
        Promise.resolve(mutateRecentConversationAnnotation(cid, { pinned: !isPinned }, findSidebarBindings?.())).finally(() => {
          if (!rtState.disposed && rtState.projectsViewOpen) renderProjectsView();
        });
      });
    });

    el.querySelectorAll('[data-ag-pd-chat-rename]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const cid = b.getAttribute('data-ag-pd-chat-rename') || '';
        if (!cid) return;
        pdRenamingChatId = cid;
        renderProjectsView();
      });
    });

    el.querySelectorAll('[data-ag-pd-chat-archive]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const cid = b.getAttribute('data-ag-pd-chat-archive') || '';
        if (!cid || typeof mutateRecentConversationAnnotation !== 'function') return;
        Promise.resolve(mutateRecentConversationAnnotation(cid, { archived: true }, findSidebarBindings?.())).finally(() => {
          if (!rtState.disposed && rtState.projectsViewOpen) renderProjectsView();
        });
      });
    });

    let pdLastDragEndTs = 0;
    el.querySelectorAll('[data-ag-pd-chat]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        if (e.target && e.target.closest && e.target.closest('.ag-pd-chat-actions, [data-ag-pd-chat-rename-input]')) return;
        if (Date.now() - pdLastDragEndTs < 260) return;
        openConversationFromProject(btn.getAttribute('data-ag-pd-chat'));
      });
      btn.addEventListener('contextmenu', (e) => {
        if (e.target && e.target.closest && e.target.closest('[data-ag-pd-chat-rename-input]')) return;
        if (typeof openRecentRowMenu !== 'function') return;
        const cid = btn.getAttribute('data-ag-pd-chat') || '';
        const title = btn.getAttribute('data-ag-pd-chat-title') || '';
        if (!cid) return;
        e.preventDefault();
        e.stopPropagation();
        openRecentRowMenu({ id: cid, title, projectId: project.id, project: project.name }, e.clientX, e.clientY, 'sbp');
      });
      btn.addEventListener('keydown', (e) => {
        if (e.target !== btn) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openConversationFromProject(btn.getAttribute('data-ag-pd-chat'));
        }
      });
      btn.addEventListener('dragstart', (e) => {
        if (e.target && e.target.closest && e.target.closest('[data-ag-pd-chat-rename-input], .ag-pd-chat-actions')) {
          e.preventDefault();
          return;
        }
        const cid = btn.getAttribute('data-ag-pd-chat');
        const title = btn.getAttribute('data-ag-pd-chat-title') || '';
        attachConversationDragTransfer(e.dataTransfer, cid, title);
        btn.setAttribute('data-dragging', 'true');
      });
      btn.addEventListener('dragend', () => {
        pdLastDragEndTs = Date.now();
        btn.removeAttribute('data-dragging');
      });
    });
  }

  return {
    renderProjectDetailView,
    renderProjectFilesModal,
    renderProjectTasksModal,
    dispose() {
      pdRenamingChatId = '';
    },
  };
}
