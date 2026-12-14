/**
 * Minimal Single-Column Project Detail Renderer & On-Demand Files/Tasks Sheets (#ag-claude-projects-view).
 */
import { rpcReady } from '../../../../studio/core/ui-helpers.mjs';
import { hasWindow, isArray, isCallable, isNumeric, trimText } from '../../../../studio/core/env.mjs';
import { bindEvent, dropAttr, findAll, findOne, nearest, pageElement, readAttr, rectOf, stopEvent, writeAttr, actionButton, classDiv, classSpan, ATTR_AG_PD_PROJ_ID, ATTR_DRAG, ATTR_DRAGGING, ATTR_ORIG_TITLE, SEL_AG_PD_COMPOSER_INPUT, SEL_AUTOMATIONS_BUTTON, UI_AG_PD_COMPOSER_INPUT, UI_AG_PD_MEDIA_STRIP, UI_AG_PD_MENTION_PILLS, UI_AG_PD_MENTION_POPOVER, UI_AG_PD_MODEL_BTN, UI_AG_PM_FOOTER_ACTIONS, UI_AG_PM_ICON, UI_AG_PM_PRIMARY_BTN, UI_AG_PM_SECONDARY_BTN, UI_AG_PM_TITLE, UI_AG_PM_TITLE_WRAP } from '../../../../studio/core/dom.mjs';
import { ensureModalHost, modalCloseButton, bindModalClose } from './shared.mjs';
import { desktopRpc } from '../../../../studio/shared/rpc-client.mjs';
import { h, setChildren, renderIcon } from '../../core/dom-svg.mjs';

const ATTR_AG_PD_CHAT = 'data-ag-pd-chat';
const ATTR_CONFIRM = 'data-confirm';
const SEL_AG_PD_CHAT_RENAME_INPUT = '[data-ag-pd-chat-rename-input]';
const UI_AG_PM_DIALOG_AG_PM_SHEET_DIALOG = 'ag-pm-dialog ag-pm-sheet-dialog';
const UI_AG_PM_FOOTER_AG_PM_FOOTER_SPLIT = 'ag-pm-footer ag-pm-footer-split';


export function createProjectDetailView(projectCtx, deps = {}) {
  const {
    FEAT, L, rtState, later, pState, ICONS = {}, modelApi = {}, hasDroppedContextPayload, extractDroppedContextMentions,
    attachConversationDragTransfer, attachFileDragTransfer,
  } = projectCtx;
  const { SVG_CLAUDE_PROJECTS_ICON, SVG_PROJ_CHEVRON, SVG_PROJ_SEND_ARROW, SVG_PROJ_PLUS } = ICONS;
  const { buildReduxModelSelectorApi, discoverModelSelectorApi, formatProjectComposerModelParts } = modelApi;
  const {
    formatShortHomePath, formatProjectTimeAgo, closeProjectActionMenu, openProjectActionMenu, closeProjectsModal,
    pickAndAddFolderToProject, removeExtraFolderFromProject, pickAndAddFilesToProject, addDroppedFilesToProject,
    removeFileFromProject, getProjectMentionMap, closePdMentionMenu, renderPdMentionPopover, syncPdMentionPills,
    getProjectMediaList, extractComposerImageFiles, stagePdComposerImageFiles, syncPdMediaStrip, movePdMentionSelection,
    applyPdMentionSelection, appendDroppedMentionsToPdComposer, openUrlAtTextareaCaret, updatePdMentionMenuForInput,
    openProjectInstructionsModal, runProjectScheduledTask, deleteProjectScheduledTaskFromUi, openProjectScheduledModal,
    bindProjectWorkspaceEvents, buildTopbar, buildProjectHero, buildRecentsHeader, buildDetailChats, buildDetailFiles,
    buildDetailScheduled, buildFolderMenu, openRecentRowMenu, mutateRecentConversationAnnotation, findSidebarBindings,
    renderProjectsView, enterProjectWorkspace, startNewChatInProject, togglePdModelMenu, openConversationFromProject,
    showProjectsFloatingNotice, closeProjectsView,
  } = deps;

  let pdRenamingChatId = '';

  function openProjectFilesModal(project) {
    if (!project || !project.dirPath) return;
    closeProjectsModal();
    rtState.projectsModalState = { kind: 'files', project, dirPath: project.dirPath };
    renderProjectFilesModal();
  }

  function renderProjectFilesModal() {
    const st = rtState.projectsModalState;
    if (!st || st.kind !== 'files' || !st.project) return;
    const host = ensureModalHost(rtState, closeProjectsModal);
    const doc = host.ownerDocument || document;
    const project = st.project;
    const ctx = project.dirPath ? pState.projectsContextMap[project.dirPath] : null;
    const files = isArray(ctx?.files) ? ctx.files : [];

    setChildren(
      host,
      h(
        'div',
        { doc, className: UI_AG_PM_DIALOG_AG_PM_SHEET_DIALOG, role: 'dialog', 'aria-modal': 'true', 'aria-label': L('项目附件', 'Project files') },
        classDiv(h, 'ag-pm-hdr', doc,
          classDiv(h, UI_AG_PM_TITLE_WRAP, doc,
            classSpan(h, UI_AG_PM_ICON, doc, renderIcon(SVG_CLAUDE_PROJECTS_ICON, doc)),
            h('h2', { doc, className: UI_AG_PM_TITLE }, `${project.name} · ${L('附件', 'Files')}`)
          ),
          modalCloseButton(L, doc)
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
        classDiv(h, UI_AG_PM_FOOTER_AG_PM_FOOTER_SPLIT, doc,
          actionButton(h, { doc, className: UI_AG_PM_PRIMARY_BTN, 'data-ag-pd-add-files': 'true' }, L('添加文件', 'Add files')),
          classDiv(h, UI_AG_PM_FOOTER_ACTIONS, doc,
            actionButton(h, { doc, className: UI_AG_PM_SECONDARY_BTN, 'data-ag-pm-close': 'true' }, L('关闭', 'Close'))
          )
        )
      )
    );

    bindModalClose(host, closeProjectsModal);

    const addFilesBtn = findOne(host, '[data-ag-pd-add-files]');
    if (addFilesBtn) {
      bindEvent(addFilesBtn, 'click', (e) => { e.stopPropagation(); pickAndAddFilesToProject(project); });
    }

    const dropSec = findOne(host, '[data-ag-pd-ctx-drop]');
    if (dropSec) {
      bindEvent(dropSec, 'dragover', (e) => { e.preventDefault(); writeAttr(dropSec, ATTR_DRAG, 'true'); });
      bindEvent(dropSec, 'dragleave', () => dropAttr(dropSec, ATTR_DRAG));
      bindEvent(dropSec, 'drop', (e) => {
        e.preventDefault();
        dropAttr(dropSec, ATTR_DRAG);
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
          addDroppedFilesToProject(project, e.dataTransfer.files);
        }
      });
    }

    findAll(host, '[data-ag-pd-drag-file]').forEach((row) => {
      bindEvent(row, 'dragstart', (e) => {
        if (nearest(e.target, '[data-ag-pd-rm-file]')) { e.preventDefault(); return; }
        const abs = readAttr(row, 'data-ag-pd-drag-file');
        if (!abs) { e.preventDefault(); return; }
        attachFileDragTransfer(e.dataTransfer, abs);
      });
    });

    findAll(host, '[data-ag-pd-reveal-file]').forEach((b) => {
      bindEvent(b, 'click', () => {
        const p = readAttr(b, 'data-ag-pd-reveal-file');
        if (p && rpcReady()) {
          desktopRpc.host.file.reveal({ dirPath: project.dirPath, targetPath: p }, { timeoutMs: 5000 });
        }
      });
    });

    findAll(host, '[data-ag-pd-rm-file]').forEach((b) => {
      bindEvent(b, 'click', (e) => {
        e.stopPropagation();
        removeFileFromProject(project, readAttr(b, 'data-ag-pd-rm-file'));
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
    const host = ensureModalHost(rtState, closeProjectsModal);
    const doc = host.ownerDocument || document;
    const project = st.project;
    const ctx = project.dirPath ? pState.projectsContextMap[project.dirPath] : null;
    const scheduledTasks = isArray(ctx?.scheduledTasks) ? ctx.scheduledTasks : [];

    setChildren(
      host,
      h(
        'div',
        { doc, className: UI_AG_PM_DIALOG_AG_PM_SHEET_DIALOG, role: 'dialog', 'aria-modal': 'true', 'aria-label': L('项目定时任务', 'Project scheduled tasks') },
        classDiv(h, 'ag-pm-hdr', doc,
          classDiv(h, UI_AG_PM_TITLE_WRAP, doc,
            classSpan(h, UI_AG_PM_ICON, doc, renderIcon(SVG_CLAUDE_PROJECTS_ICON, doc)),
            h('h2', { doc, className: UI_AG_PM_TITLE }, `${project.name} · ${L('定时任务', 'Tasks')}`)
          ),
          modalCloseButton(L, doc)
        ),
        h(
          'p',
          { doc, className: 'ag-pm-desc' },
          L('为当前项目配置定期自动运行或一键触发的复用任务。', 'Configure recurring or one-click reusable tasks for this project.')
        ),
        h('div', { doc, className: 'ag-pm-sheet-body', 'data-ag-pd-sched-sec': 'true' }, buildDetailScheduled({ scheduledTasks })),
        classDiv(h, UI_AG_PM_FOOTER_AG_PM_FOOTER_SPLIT, doc,
          actionButton(h, { doc, className: UI_AG_PM_PRIMARY_BTN, 'data-ag-pd-add-sched': 'true' }, L('新建定时任务', 'New task')),
          classDiv(h, UI_AG_PM_FOOTER_ACTIONS, doc,
            actionButton(h, { doc, className: UI_AG_PM_SECONDARY_BTN, 'data-ag-pm-close': 'true' }, L('关闭', 'Close'))
          )
        )
      )
    );

    bindModalClose(host, closeProjectsModal);

    const addSchedBtn = findOne(host, '[data-ag-pd-add-sched]');
    if (addSchedBtn) {
      bindEvent(addSchedBtn, 'click', (e) => { e.stopPropagation(); openProjectScheduledModal(project, null); });
    }

    const schedById = new Map(scheduledTasks.map((t) => [t.id, t]));
    findAll(host, '[data-ag-pd-edit-sched]').forEach((b) => {
      bindEvent(b, 'click', () => {
        const task = schedById.get(readAttr(b, 'data-ag-pd-edit-sched'));
        if (task) openProjectScheduledModal(project, task);
      });
    });

    findAll(host, '[data-ag-pd-run-sched]').forEach((b) => {
      bindEvent(b, 'click', (e) => {
        e.stopPropagation();
        const task = schedById.get(readAttr(b, 'data-ag-pd-run-sched'));
        if (task) { closeProjectsModal(); runProjectScheduledTask(project, task); }
      });
    });

    findAll(host, '[data-ag-pd-del-sched]').forEach((b) => {
      bindEvent(b, 'click', async (e) => {
        e.stopPropagation();
        const task = schedById.get(readAttr(b, 'data-ag-pd-del-sched'));
        if (!task) return;
        if (readAttr(b, ATTR_CONFIRM) !== '1') {
          writeAttr(b, ATTR_CONFIRM, '1');
          b.textContent = task.externalSidecar ? L('确认删官方任务?', 'Delete native?') : L('确认?', 'Confirm?');
          b.style.width = 'auto';
          b.style.padding = '0 6px';
          b.style.fontSize = '11px';
          later(() => {
            if (b.isConnected && readAttr(b, ATTR_CONFIRM) === '1') {
              dropAttr(b, ATTR_CONFIRM);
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
          dropAttr(b, ATTR_CONFIRM);
          b.textContent = '×';
          b.style.width = '';
          b.style.padding = '';
          b.style.fontSize = '';
          showProjectsFloatingNotice(L('删除定时任务失败：', 'Failed to delete task: ') + String(res.error || 'unknown'));
        }
      });
    });

    const openAutoBtn = findOne(host, '[data-ag-pd-open-automations]');
    if (openAutoBtn) {
      bindEvent(openAutoBtn, 'click', () => {
        closeProjectsModal();
        closeProjectsView();
        const autoNav = pageElement(SEL_AUTOMATIONS_BUTTON);
        if (autoNav) autoNav.click();
      });
    }
  }

  function openWorkingGuidelines(project) {
    const settingsApi = hasWindow() ? window.__agyStudio?.settings : null;
    if (isCallable(settingsApi?.openDrawer)) {
      let opened = false;
      try { opened = settingsApi.openDrawer('working-guidelines', { repoRoot: project?.dirPath || '' }) !== false; } catch {}
      if (!opened) { try { settingsApi.openDrawer(); } catch {} }
      return;
    }
    if (project?.dirPath && isCallable(openProjectInstructionsModal)) { openProjectInstructionsModal(project); }
  }

  function renderProjectDetailView(el, project, allProjects = []) {
    const hasLocalDir = Boolean(project.dirPath);
    const ctx = hasLocalDir ? pState.projectsContextMap[project.dirPath] : null;
    const wsStatus = hasLocalDir ? pState.projectsWorkspaceStatusMap[project.dirPath] || null : null;
    const files = isArray(ctx?.files) ? ctx.files : [];
    const scheduledTasks = isArray(ctx?.scheduledTasks) ? ctx.scheduledTasks : [];
    const extraFolders = isArray(ctx?.extraFolders) ? ctx.extraFolders : [];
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
      project, chatQueryRaw, formatProjectTimeAgo, renamingChatId: pdRenamingChatId,
    });
    const folderMenuNode = buildFolderMenu({ allFolders, activeFolder });

    const prevFmSearch = findOne(el, '#ag-pd-fm-search-input');
    const hadFmFocus = prevFmSearch && document.activeElement === prevFmSearch;
    const fmSelStart = hadFmFocus ? prevFmSearch.selectionStart : null;

    const prevChatSearch = findOne(el, '#ag-pd-chat-search');
    const hadChatSearchFocus = prevChatSearch && document.activeElement === prevChatSearch;
    const chatSelStart = hadChatSearchFocus ? prevChatSearch.selectionStart : null;

    const prevComp = readAttr(el, ATTR_AG_PD_PROJ_ID) === project.id ? findOne(el, SEL_AG_PD_COMPOSER_INPUT) : null;
    const hadCompFocus = Boolean(prevComp && document.activeElement === prevComp);
    const compSelStart = hadCompFocus ? prevComp.selectionStart : null;
    const compSelEnd = hadCompFocus ? prevComp.selectionEnd : null;
    if (prevComp) {
      if (prevComp.value) pState.projectComposerDrafts.set(project.id, prevComp.value);
      else pState.projectComposerDrafts.delete(project.id);
    }
    const savedDraft = pState.projectComposerDrafts.get(project.id) || '';
    writeAttr(el, ATTR_AG_PD_PROJ_ID, project.id);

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
              h('div', { doc, id: UI_AG_PD_MEDIA_STRIP, className: UI_AG_PD_MEDIA_STRIP, style: { display: 'none' } }),
              h('div', { doc, id: UI_AG_PD_MENTION_PILLS, className: UI_AG_PD_MENTION_PILLS, style: { display: 'none' } }),
              h(
                'textarea',
                {
                  doc,
                  id: UI_AG_PD_COMPOSER_INPUT,
                  className: UI_AG_PD_COMPOSER_INPUT,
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
                  ? actionButton(h, { doc, className: 'ag-pd-composer-add', 'data-ag-pd-composer-add': 'true', title: L('添加参考文件到本项目', 'Add context files to project'), 'aria-label': L('添加参考文件', 'Add files') }, renderIcon(SVG_PROJ_PLUS, doc))
                  : h('span', { doc }),
                classDiv(h, 'ag-pd-composer-right', doc,
                  actionButton(h, { doc, id: UI_AG_PD_MODEL_BTN, className: UI_AG_PD_MODEL_BTN, 'data-ag-pd-model-trigger': 'true', 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
                    classSpan(h, 'ag-pd-model-name', doc, modelParts.name),
                    h('span', { doc, className: 'ag-pd-model-effort', ...(modelParts.effort ? {} : { style: { display: 'none' } }) }, modelParts.effort || ''),
                    classSpan(h, 'ag-pd-model-chev', doc, renderIcon(SVG_PROJ_CHEVRON, doc))
                  ),
                  actionButton(h, { doc, className: 'ag-pd-send-btn', 'data-ag-pd-send': 'true', 'aria-label': L('发送', 'Send'), disabled: true }, renderIcon(SVG_PROJ_SEND_ARROW, doc))
                )
              )
            ),
            hasLocalDir
              ? classDiv(h, 'ag-pd-folder-bar', doc,
                  h(
                    'button',
                    { doc, type: 'button', className: 'ag-pd-folder-trigger', 'data-ag-pd-folder-toggle': 'true', 'data-open': pState.projectFolderDropdownOpen ? 'true' : 'false', title: activeFolder.absPath },
                    classSpan(h, 'ag-pd-folder-strip-icon', doc, renderIcon(SVG_CLAUDE_PROJECTS_ICON, doc)),
                    classSpan(h, 'ag-pd-folder-strip-path', doc, folderTriggerLabel),
                    classSpan(h, 'ag-pd-folder-chevron', doc, renderIcon(SVG_PROJ_CHEVRON, doc))
                  )
                )
              : classDiv(h, 'ag-pd-folder-bar', doc,
                  classSpan(h, 'ag-pd-virtual-note', doc,
                    renderIcon(SVG_CLAUDE_PROJECTS_ICON, doc),
                    h('span', { doc }, project.isCliProject ? L('终端 CLI 会话分组（未绑定本地文件夹）', 'CLI session container (no local folder)') : L('未绑定本地文件夹', 'No local folder linked'))
                  )
                )
          ),
          hasLocalDir && folderMenuNode,
          h('div', { doc, id: UI_AG_PD_MENTION_POPOVER, className: UI_AG_PD_MENTION_POPOVER, role: 'listbox', 'data-open': 'false' })
        ),
        classDiv(h, 'ag-pd-recents', doc,
          buildRecentsHeader({ totalCount: project.chats.length, query: chatQueryRaw }),
          classDiv(h, 'ag-pd-chat-list', doc, chatsNodes)
        )
      )
    );

    const backBtn = findOne(el, '[data-ag-pd-back]');
    if (backBtn) {
      bindEvent(backBtn, 'click', (e) => {
        stopEvent(e);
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

    const openFilesBtn = findOne(el, '[data-ag-pd-open-files]');
    if (openFilesBtn) { bindEvent(openFilesBtn, 'click', (e) => { stopEvent(e); openProjectFilesModal(project); }); }

    const openTasksBtn = findOne(el, '[data-ag-pd-open-tasks]');
    if (openTasksBtn) { bindEvent(openTasksBtn, 'click', (e) => { stopEvent(e); openProjectTasksModal(project); }); }

    const openGuidelinesBtn = findOne(el, '[data-ag-pd-open-guidelines]');
    if (openGuidelinesBtn) {
      bindEvent(openGuidelinesBtn, 'click', (e) => { stopEvent(e); openWorkingGuidelines(project); });
    }

    const pdTitleRow = findOne(el, '.ag-pd-title-row');
    if (pdTitleRow && !project.isBuiltin) {
      bindEvent(pdTitleRow, 'contextmenu', (e) => {
        stopEvent(e);
        openProjectActionMenu(project, e.clientX, e.clientY);
      });
    }

    const pdMoreBtn = findOne(el, '[data-ag-pd-proj-menu]');
    if (pdMoreBtn && !project.isBuiltin) {
      bindEvent(pdMoreBtn, 'click', (e) => {
        stopEvent(e);
        const r = rectOf(pdMoreBtn);
        openProjectActionMenu(project, Math.max(8, Math.round(r.right - 216)), Math.round(r.bottom + 6), pdMoreBtn);
      });
    }

    const folderToggleBtn = findOne(el, '[data-ag-pd-folder-toggle]');
    if (folderToggleBtn) {
      bindEvent(folderToggleBtn, 'click', (e) => {
        e.stopPropagation();
        pState.projectFolderDropdownOpen = !pState.projectFolderDropdownOpen;
        if (!pState.projectFolderDropdownOpen) pState.projectFolderSearch = '';
        renderProjectsView();
      });
    }

    const fmSearchInput = findOne(el, '#ag-pd-fm-search-input');
    if (fmSearchInput) {
      if (hadFmFocus) {
        fmSearchInput.focus();
        if (isNumeric(fmSelStart)) { try { fmSearchInput.setSelectionRange(fmSelStart, fmSelStart); } catch {} }
      }
      bindEvent(fmSearchInput, 'input', () => {
        pState.projectFolderSearch = fmSearchInput.value || '';
        renderProjectsView();
      });
    }

    findAll(el, '[data-ag-pd-select-folder]').forEach((item) => {
      bindEvent(item, 'click', (e) => {
        if (nearest(e.target, 'button')) return;
        pState.projectSelectedFolderPath = readAttr(item, 'data-ag-pd-select-folder') || project.dirPath;
        pState.projectFolderDropdownOpen = false;
        pState.projectFolderSearch = '';
        renderProjectsView();
      });
    });

    findAll(el, '[data-ag-pd-add-folder]').forEach((b) => {
      bindEvent(b, 'click', (e) => { e.stopPropagation(); pickAndAddFolderToProject(project); });
    });

    findAll(el, '[data-ag-pd-rm-folder]').forEach((b) => {
      bindEvent(b, 'click', (e) => {
        e.stopPropagation();
        removeExtraFolderFromProject(project, readAttr(b, 'data-ag-pd-rm-folder'));
      });
    });

    const compAddBtn = findOne(el, '[data-ag-pd-composer-add]');
    if (compAddBtn) {
      bindEvent(compAddBtn, 'click', (e) => { e.stopPropagation(); pickAndAddFilesToProject(project); });
    }

    const compBox = findOne(el, '[data-ag-pd-composer-box]');
    const compInput = findOne(el, SEL_AG_PD_COMPOSER_INPUT);
    const sendBtn = findOne(el, '[data-ag-pd-send]');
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
        if (isNumeric(compSelStart) && isNumeric(compSelEnd)) {
          try { compInput.setSelectionRange(compSelStart, compSelEnd); } catch {}
        }
      }
      if (pState.pdMentionState.open && pState.pdMentionState.projectId === project.id) { renderPdMentionPopover(); }
      bindEvent(compInput, 'input', () => { syncSend(); updatePdMentionMenuForInput(project, compInput); });
      bindEvent(compInput, 'click', (e) => {
        if (e.metaKey || e.ctrlKey) { if (openUrlAtTextareaCaret(compInput)) { e.preventDefault(); return; } }
        updatePdMentionMenuForInput(project, compInput);
      });
      bindEvent(compInput, 'paste', (e) => {
        const imgs = extractComposerImageFiles(e.clipboardData);
        if (!imgs.length) return;
        stopEvent(e);
        stagePdComposerImageFiles(project, imgs, syncSend);
      });
      if (compBox) {
        bindEvent(compBox, 'dragover', (e) => {
          const dt = e.dataTransfer;
          if (
            dt && (Array.from(dt.types || []).includes('Files') || hasDroppedContextPayload(dt))
          ) {
            e.preventDefault();
            try { dt.dropEffect = 'copy'; } catch {}
            writeAttr(compBox, ATTR_DRAG, 'true');
          }
        });
        bindEvent(compBox, 'dragleave', (e) => {
          if (!compBox.contains(e.relatedTarget)) { dropAttr(compBox, ATTR_DRAG); }
        });
        bindEvent(compBox, 'drop', (e) => {
          dropAttr(compBox, ATTR_DRAG);
          const droppedMentions = extractDroppedContextMentions(e.dataTransfer);
          if (droppedMentions.length > 0) {
            stopEvent(e);
            appendDroppedMentionsToPdComposer(project, compInput, droppedMentions);
            return;
          }
          const imgs = extractComposerImageFiles(e.dataTransfer);
          if (!imgs.length) return;
          stopEvent(e);
          stagePdComposerImageFiles(project, imgs, syncSend);
        });
      }
      bindEvent(compInput, 'keydown', (e) => {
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
              stopEvent(e);
              applyPdMentionSelection(pState.pdMentionState.activeIndex);
              return;
            }
          }
          if (e.key === 'Escape') {
            stopEvent(e);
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
      bindEvent(sendBtn, 'click', dispatchPrompt);
      const pdModelBtn = findOne(el, '#ag-pd-model-btn');
      if (pdModelBtn) { bindEvent(pdModelBtn, 'click', (e) => { stopEvent(e); togglePdModelMenu(pdModelBtn); }); }
    }

    const commitPdChatRename = (input, commit) => {
      if (!input) return;
      const cid = readAttr(input, 'data-ag-pd-chat-rename-input') || pdRenamingChatId;
      const orig = readAttr(input, ATTR_ORIG_TITLE) || '';
      const nextVal = trimText(input.value);
      pdRenamingChatId = '';
      if (commit && cid && nextVal && nextVal !== orig && isCallable(mutateRecentConversationAnnotation)) {
        Promise.resolve(mutateRecentConversationAnnotation(cid, { title: nextVal }, findSidebarBindings?.())).finally(() => {
          if (!rtState.disposed && rtState.projectsViewOpen) renderProjectsView();
        });
      }
      renderProjectsView();
    };

    const renameInput = findOne(el, SEL_AG_PD_CHAT_RENAME_INPUT);
    if (renameInput) {
      let settled = false;
      renameInput.focus();
      try { renameInput.select(); } catch {}
      bindEvent(renameInput, 'click', (e) => e.stopPropagation());
      bindEvent(renameInput, 'keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          stopEvent(e);
          if (!settled) { settled = true; commitPdChatRename(renameInput, true); }
        } else if (e.key === 'Escape') {
          stopEvent(e);
          if (!settled) { settled = true; commitPdChatRename(renameInput, false); }
        }
      });
      bindEvent(renameInput, 'blur', () => { if (!settled) { settled = true; commitPdChatRename(renameInput, true); } });
    }

    findAll(el, '[data-ag-pd-chat-pin]').forEach((b) => {
      bindEvent(b, 'click', (e) => {
        stopEvent(e);
        const cid = readAttr(b, 'data-ag-pd-chat-pin') || '';
        const isPinned = readAttr(b, 'data-pinned') === 'true';
        if (!cid || !isCallable(mutateRecentConversationAnnotation)) return;
        Promise.resolve(mutateRecentConversationAnnotation(cid, { pinned: !isPinned }, findSidebarBindings?.())).finally(() => {
          if (!rtState.disposed && rtState.projectsViewOpen) renderProjectsView();
        });
      });
    });

    findAll(el, '[data-ag-pd-chat-rename]').forEach((b) => {
      bindEvent(b, 'click', (e) => {
        stopEvent(e);
        const cid = readAttr(b, 'data-ag-pd-chat-rename') || '';
        if (!cid) return;
        pdRenamingChatId = cid;
        renderProjectsView();
      });
    });

    findAll(el, '[data-ag-pd-chat-archive]').forEach((b) => {
      bindEvent(b, 'click', (e) => {
        stopEvent(e);
        const cid = readAttr(b, 'data-ag-pd-chat-archive') || '';
        if (!cid || !isCallable(mutateRecentConversationAnnotation)) return;
        Promise.resolve(mutateRecentConversationAnnotation(cid, { archived: true }, findSidebarBindings?.())).finally(() => {
          if (!rtState.disposed && rtState.projectsViewOpen) renderProjectsView();
        });
      });
    });

    let pdLastDragEndTs = 0;
    findAll(el, '[data-ag-pd-chat]').forEach((btn) => {
      bindEvent(btn, 'click', (e) => {
        if (nearest(e.target, '.ag-pd-chat-actions, [data-ag-pd-chat-rename-input]')) return;
        if (Date.now() - pdLastDragEndTs < 260) return;
        openConversationFromProject(readAttr(btn, ATTR_AG_PD_CHAT));
      });
      bindEvent(btn, 'contextmenu', (e) => {
        if (nearest(e.target, SEL_AG_PD_CHAT_RENAME_INPUT)) return;
        if (!isCallable(openRecentRowMenu)) return;
        const cid = readAttr(btn, ATTR_AG_PD_CHAT) || '';
        const title = readAttr(btn, 'data-ag-pd-chat-title') || '';
        if (!cid) return;
        stopEvent(e);
        openRecentRowMenu({ id: cid, title, projectId: project.id, project: project.name }, e.clientX, e.clientY, 'sbp');
      });
      bindEvent(btn, 'keydown', (e) => {
        if (e.target !== btn) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openConversationFromProject(readAttr(btn, ATTR_AG_PD_CHAT));
        }
      });
      bindEvent(btn, 'dragstart', (e) => {
        if (nearest(e.target, '[data-ag-pd-chat-rename-input], .ag-pd-chat-actions')) { e.preventDefault(); return; }
        const cid = readAttr(btn, ATTR_AG_PD_CHAT);
        const title = readAttr(btn, 'data-ag-pd-chat-title') || '';
        attachConversationDragTransfer(e.dataTransfer, cid, title);
        writeAttr(btn, ATTR_DRAGGING, 'true');
      });
      bindEvent(btn, 'dragend', () => { pdLastDragEndTs = Date.now(); dropAttr(btn, ATTR_DRAGGING); });
    });
  }

  return {
    renderProjectDetailView, renderProjectFilesModal, renderProjectTasksModal, dispose() { pdRenamingChatId = ''; },
  };
}
