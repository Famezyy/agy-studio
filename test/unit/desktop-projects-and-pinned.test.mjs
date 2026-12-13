/**
 * Pure JSDOM unit tests for Desktop Projects workspace, @ mentions, pinned chats, and drag-and-drop.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { waitFor } from '../helpers/wait.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function readDesktopCssSources() {
  const studioStylesDir = path.join(REPO, 'studio', 'styles');
  const styleFiles = fs.readdirSync(studioStylesDir)
    .filter((name) => name.endsWith('.css'))
    .sort()
    .map((name) => path.join(studioStylesDir, name));
  return [path.join(REPO, 'user', 'custom.css'), ...styleFiles]
    .map((p) => fs.readFileSync(p, 'utf8'))
    .join('\n');
}

let JSDOM = null;
try {
  JSDOM = createRequire(process.env.JSDOM_FROM || import.meta.url)('jsdom').JSDOM;
} catch {}
const skipDom = JSDOM ? false : 'jsdom not installed';

test('[Audit #1, #12 & #13 UI] Projects workspace preserves compose draft on folder menu open, saves instructions safely while loading, and links new folder in Scheduled modal', { skip: skipDom }, async () => {
  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const dom = new JSDOM(
    `<!doctype html><body>
      <aside class="bg-sidebar">
        <div data-testid="project-header"></div>
        <button data-testid="automations-button">Automations</button>
      </aside>
      <main><div id="antigravity.agentSidePanelInputBox"></div></main>
    </body>`,
    { runScripts: 'outside-only', url: 'http://127.0.0.1/', pretendToBeVisual: true }
  );
  const { window } = dom;
  const doc = window.document;

  /* Mock Redux store on project-header fiber */
  const fakeStore = {
    getState: () => ({
      sidebarProjects: {
        projects: [{ id: 'proj-1', name: 'Alpha Case', folderUris: ['file:///tmp/alpha-case'] }]
      },
      trajectorySummaries: { summaries: {}, indexes: { byProject: {} } }
    }),
    subscribe: () => () => {},
    dispatch: () => {}
  };
  const headerEl = doc.querySelector('[data-testid="project-header"]');
  headerEl.__reactFiber$test = {
    dependencies: { firstContext: { memoizedValue: { store: fakeStore }, next: null } },
    return: null
  };

  const rpcCalls = [];
  let resolveSlowRead = null;
  window.__agProjectCall = (action, payload) => {
    rpcCalls.push({ action, payload: JSON.parse(JSON.stringify(payload || {})) });
    if (action === 'project.context.list' || action === 'listContexts') {
      /* Delay initial listContexts so cache is NOT populated yet when user edits instructions */
      return new Promise((r) => {
        resolveSlowRead = () =>
          r({
            ok: true,
            contexts: {
              '/tmp/alpha-case': {
                ok: true,
                dirPath: '/tmp/alpha-case',
                instructions: 'Old',
                files: [{ name: 'contract.pdf', relPath: '.anti-claude/files/contract.pdf', managedCopy: true }],
                extraFolders: [{ name: 'shared', absPath: '/tmp/shared' }],
                scheduledTasks: []
              }
            }
          });
      });
    }
    if (action === 'project.context.read' || action === 'readContext') {
      return new Promise((r) => setTimeout(() => r({
        ok: true,
        dirPath: '/tmp/alpha-case',
        instructions: 'Old',
        files: [{ name: 'contract.pdf', relPath: '.anti-claude/files/contract.pdf', managedCopy: true }],
        extraFolders: [{ name: 'shared', absPath: '/tmp/shared' }],
        scheduledTasks: []
      }), 80));
    }
    if (action === 'host.folder.pick' || action === 'pickFolder') {
      return Promise.resolve({ ok: true, canceled: false, folderPath: '/tmp/newly-linked', name: 'newly-linked' });
    }
    if (action === 'project.context.save' || action === 'saveContext') {
      return Promise.resolve({
        ok: true,
        dirPath: payload.dirPath,
        instructions: payload.instructions ?? 'Old',
        files: [{ name: 'contract.pdf', relPath: '.anti-claude/files/contract.pdf', managedCopy: true }],
        extraFolders: payload.extraFolders || [{ name: 'shared', absPath: '/tmp/shared' }],
        scheduledTasks: []
      });
    }
    return Promise.resolve({ ok: true });
  };

  window.ctx = { modules: { i18n: false }, onCleanup: () => {} };
  window.eval(customJsSrc);

  try {
    /* Open Projects -> click Alpha Case card */
    doc.getElementById('ag-claude-projects-nav-btn').click();
    doc.querySelector('.ag-proj-card').click();

    /* #1 UI: Immediately open Working guidelines (falls back to Instructions modal when Studio Settings absent) BEFORE context cache resolves, edit, and click Save */
    doc.querySelector('[data-ag-pd-open-guidelines]').click();
    const instBox = doc.getElementById('ag-pm-instructions');
    instBox.value = 'New instructions while loading';
    instBox.dispatchEvent(new window.Event('input', { bubbles: true }));
    doc.querySelector('[data-ag-pm-save]').click();
    await new Promise((r) => setTimeout(r, 20));

    const instSaveCall = rpcCalls.find((c) => c.action === 'project.context.save' || c.action === 'saveContext');
    assert.ok(instSaveCall, 'saveContext called');
    assert.equal(instSaveCall.payload.instructions, 'New instructions while loading');
    assert.equal(instSaveCall.payload.files, undefined, 'instructions modal never submits empty files: []');
    assert.equal(instSaveCall.payload.extraFolders, undefined, 'instructions modal never submits empty extraFolders: []');

    if (resolveSlowRead) resolveSlowRead();
    await new Promise((r) => setTimeout(r, 20));

    /* Working guidelines header button delegates to Studio Settings Working guidelines drawer when present */
    const openedGuidelines = [];
    window.__agyStudioSettings = { openDrawer: (tab) => { openedGuidelines.push(tab); return true; } };
    doc.querySelector('[data-ag-pd-open-guidelines]').click();
    assert.deepEqual(openedGuidelines, ['working-guidelines'], 'Working guidelines trigger opens Studio Settings drawer');
    delete window.__agyStudioSettings;

    /* #12: Type unsent chat draft -> click folder dropdown -> draft & Send button stay intact */
    const comp = doc.getElementById('ag-pd-composer-input');
    comp.value = 'Draft message that must not disappear';
    comp.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.equal(doc.querySelector('[data-ag-pd-send]').disabled, false);

    doc.querySelector('[data-ag-pd-folder-toggle]').click();
    const compAfterMenu = doc.getElementById('ag-pd-composer-input');
    assert.equal(compAfterMenu.value, 'Draft message that must not disappear', 'unsent compose draft preserved when opening folder menu');
    assert.equal(doc.querySelector('[data-ag-pd-send]').disabled, false);

    /* #13: Open Tasks modal -> Scheduled Task modal -> select `+ Add folder…` -> links new folder without TypeError */
    doc.querySelector('[data-ag-pd-open-tasks]').click();
    doc.querySelector('[data-ag-pd-add-sched]').click();
    const folderSel = doc.getElementById('ag-sched-folder');
    folderSel.value = '__add_folder__';
    folderSel.dispatchEvent(new window.Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 120));

    const updatedFolderSel = doc.getElementById('ag-sched-folder');
    assert.equal(updatedFolderSel.value, '/tmp/newly-linked', 'newly picked folder added and selected in scheduled modal');
    assert.equal(doc.querySelector('.ag-pm-error'), null, 'no mutator error displayed');
  } finally {
    window.close();
  }
});

test('[v2.33 New Project] clicking New project bypasses sidebar multi-item popover, keeps Projects view open on Escape, enters created project, and falls back to Redux when sidebar button is virtualized out', { skip: skipDom }, async () => {
  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const dom = new JSDOM(
    `<!doctype html><body>
      <aside class="bg-sidebar">
        <div data-testid="project-header"></div>
        <button data-testid="automations-button">Automations</button>
        <button data-testid="sidebar-add-project-button" data-base-ui-click-trigger="" aria-haspopup="dialog"></button>
      </aside>
      <main><div id="antigravity.agentSidePanelInputBox"></div></main>
    </body>`,
    { runScripts: 'outside-only', url: 'http://127.0.0.1/', pretendToBeVisual: true }
  );
  const { window } = dom;
  const doc = window.document;

  const listeners = new Set();
  const dispatched = [];
  const state = {
    newProject: { currentStep: 'folderSelection', selectedFolders: [], isOpen: false },
    sidebarProjects: {
      projects: [{ id: 'proj-existing', name: 'Existing Project', folderUris: ['file:///tmp/existing'] }]
    },
    trajectorySummaries: { summaries: {}, indexes: { byProject: {} } }
  };
  const notify = () => {
    for (const fn of [...listeners]) fn();
  };
  const fakeStore = {
    getState: () => state,
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dispatch: (act) => {
      dispatched.push(act);
      if (act?.type === 'newProject/setIsOpen') {
        state.newProject.isOpen = Boolean(act.payload);
        notify();
      }
    }
  };

  const headerEl = doc.querySelector('[data-testid="project-header"]');
  headerEl.__reactFiber$test = {
    dependencies: { firstContext: { memoizedValue: { store: fakeStore }, next: null } },
    return: null
  };

  let sidebarPopoverClicked = 0;
  let newProjEntryCalled = 0;
  let sshEntryCalled = 0;
  const addBtn = doc.querySelector('[data-testid="sidebar-add-project-button"]');
  addBtn.addEventListener('click', () => {
    sidebarPopoverClicked += 1;
  });
  addBtn.__reactFiber$test = {
    memoizedState: null,
    return: {
      memoizedState: {
        memoizedState: [
          [
            {
              type: 'NEW_PROJECT',
              label: 'New Project',
              disabled: false,
              onClick: () => {
                newProjEntryCalled += 1;
                state.newProject.isOpen = true;
                const dlg = doc.createElement('div');
                dlg.className = 'agy-dialog';
                dlg.setAttribute('role', 'dialog');
                doc.body.appendChild(dlg);
                notify();
              }
            },
            {
              type: 'SSH_HOST',
              label: 'SSH Host…',
              disabled: false,
              onClick: () => {
                sshEntryCalled += 1;
              }
            }
          ]
        ],
        next: null
      },
      return: null
    }
  };

  window.__agProjectCall = async () => ({
    ok: true,
    contexts: {},
    instructions: '',
    files: [],
    extraFolders: [],
    scheduledTasks: []
  });
  window.ctx = { modules: { i18n: false }, onCleanup: () => {} };
  window.eval(customJsSrc);

  try {
    doc.getElementById('ag-claude-projects-nav-btn').click();
    const view = doc.getElementById('ag-claude-projects-view');
    assert.equal(view.getAttribute('data-open'), 'true');

    /* 1. Clicking New project invokes NEW_PROJECT entry directly without clicking the sidebar popover trigger or closing Projects view */
    view.querySelector('[data-ag-proj-new]').click();
    assert.equal(newProjEntryCalled, 1, 'invoked NEW_PROJECT entry handler directly');
    assert.equal(sshEntryCalled, 0, 'did not invoke SSH_HOST');
    assert.equal(sidebarPopoverClicked, 0, 'did not trigger sidebar Base UI dropdown menu');
    assert.equal(view.getAttribute('data-open'), 'true', 'Projects view remains open behind the native modal');

    /* 2. Pressing Escape while native .agy-dialog is open does NOT close Projects view */
    const escWhileModal = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    doc.dispatchEvent(escWhileModal);
    assert.equal(view.getAttribute('data-open'), 'true', 'Escape does not dismiss Projects view while native dialog is open');

    /* 3. Completing project creation automatically enters the newly created project detail view */
    doc.querySelector('.agy-dialog').remove();
    state.newProject.isOpen = false;
    state.sidebarProjects.projects.push({
      id: 'proj-brand-new',
      name: 'Brand New Case',
      folderUris: ['file:///tmp/brand-new-case']
    });
    notify();

    assert.equal(view.getAttribute('data-open'), 'true');
    assert.equal(
      view.querySelector('.ag-pd-crumb-cur')?.textContent?.trim(),
      'Brand New Case',
      'automatically navigated into the newly created project detail workspace'
    );

    /* 4. Return to Projects grid, remove sidebar-add-project-button (virtual scroll unmounted), and verify Redux fallback */
    view.querySelector('[data-ag-pd-back]').click();
    addBtn.remove();
    dispatched.length = 0;
    view.querySelector('[data-ag-proj-new]').click();
    assert.deepEqual(
      dispatched.map((a) => a.type),
      ['newProject/reset', 'newProject/setStep', 'newProject/setIsOpen'],
      'dispatches native newProject Redux actions when sidebar button is virtualized out of DOM'
    );
    assert.equal(state.newProject.isOpen, true);
  } finally {
    window.close();
  }
});

test('[Projects Context Menu & Topbar] right-click / more menu renames & deletes projects (including folderless Skip projects), and collapsed sidebar applies safe topbar inset', { skip: skipDom }, async () => {
  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const dom = new JSDOM(
    `<!doctype html><body>
      <div id="root">
        <div class="app-shell">
          <aside class="bg-sidebar">
            <div data-testid="project-header"></div>
            <button data-testid="automations-button">Automations</button>
          </aside>
          <main><div id="antigravity.agentSidePanelInputBox"></div></main>
        </div>
      </div>
    </body>`,
    { runScripts: 'outside-only', url: 'http://127.0.0.1/?project=proj-folderless', pretendToBeVisual: true }
  );
  const { window } = dom;
  const doc = window.document;

  const state = {
    sidebarProjects: {
      projects: [
        { id: 'proj-uikit', name: '前端组件库', folderUris: ['file:///tmp/ui-kit'] },
        { id: 'proj-folderless', name: '1', folderUris: [] },
        { id: 'default-cli-project', name: 'CLI Project', folderUris: [] }
      ]
    },
    trajectorySummaries: { summaries: {}, indexes: { byProject: {} } }
  };

  const deletedIds = [];
  const updatedProjects = [];
  const rawRecords = new Map([
    ['proj-uikit', { $typeName: 'exa.project_pb.Project', id: 'proj-uikit', name: '前端组件库' }],
    ['proj-folderless', { $typeName: 'exa.project_pb.Project', id: 'proj-folderless', name: '1' }]
  ]);
  const mockPmSvc = {
    getProjectStateProvider: (id) => ({
      getState: () => ({ project: rawRecords.get(id) || null })
    }),
    updateProject: async (proj) => {
      updatedProjects.push(proj);
      rawRecords.set(proj.id, proj);
      const hit = state.sidebarProjects.projects.find((p) => p.id === proj.id);
      if (hit) Object.assign(hit, { name: proj.name, archived: Boolean(proj.archived) });
    },
    deleteProject: async (id) => {
      deletedIds.push(id);
      rawRecords.delete(id);
      state.sidebarProjects.projects = state.sidebarProjects.projects.filter((p) => p.id !== id);
    }
  };

  const navigated = [];
  const mockRouter = {
    state: { location: { pathname: '/', search: { project: 'proj-folderless' } } },
    navigate: (opts) => {
      navigated.push(opts);
      if (opts && typeof opts.search === 'function') {
        mockRouter.state.location.search = opts.search(mockRouter.state.location.search);
      }
    }
  };
  const fakeStore = {
    getState: () => state,
    subscribe: () => () => {},
    dispatch: () => {}
  };

  const sidebarEl = doc.querySelector('.bg-sidebar');
  sidebarEl.__reactFiber$test = {
    memoizedProps: { sidebarStore: fakeStore, sidebarRouter: mockRouter },
    dependencies: {
      firstContext: {
        memoizedValue: { store: fakeStore },
        next: {
          memoizedValue: { core: { projectManagementService: mockPmSvc } },
          next: null
        }
      }
    },
    return: null
  };
  doc.querySelector('[data-testid="project-header"]').__reactFiber$test = sidebarEl.__reactFiber$test;

  window.__agProjectCall = async () => ({
    ok: true,
    contexts: {},
    instructions: '',
    files: [],
    extraFolders: [],
    scheduledTasks: []
  });
  window.ctx = { modules: { i18n: true }, onCleanup: () => {} };
  window.eval(customJsSrc);

  try {
    doc.getElementById('ag-claude-projects-nav-btn').click();
    const view = doc.getElementById('ag-claude-projects-view');
    /* JSDOM sidebar has 0x0 rect -> simulates collapsed sidebar (leftPx = 0) */
    assert.equal(view.getAttribute('data-sidebar-collapsed'), 'true');
    assert.equal(view.style.getPropertyValue('--ag-proj-topbar-pl'), '224px');

    /* Folderless user project "1" is shown alongside folder project & CLI Project, while CLI Project has no destructive menu */
    const cards = [...view.querySelectorAll('.ag-proj-card')];
    assert.equal(cards.length, 3);
    const cliCard = cards.find((c) => c.getAttribute('data-ag-proj-id') === 'default-cli-project');
    assert.equal(cliCard.querySelector('[data-ag-proj-menu]'), null, 'builtin CLI Project hides destructive menu');

    /* Right-click on "前端组件库" card opens #ag-project-action-menu -> Rename updates title immediately */
    const uikitCard = cards.find((c) => c.getAttribute('data-ag-proj-id') === 'proj-uikit');
    uikitCard.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 320, clientY: 220 }));
    const menu = doc.getElementById('ag-project-action-menu');
    assert.ok(menu, 'right-click opened #ag-project-action-menu');
    menu.querySelector('[data-ag-pm-act="rename"]').click();
    assert.equal(doc.getElementById('ag-project-action-menu'), null, 'context menu closed on rename');

    const renameInput = doc.getElementById('ag-pm-rename-input');
    assert.ok(renameInput, 'rename modal opened');
    renameInput.value = '前端组件库（v2）';
    renameInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    doc.querySelector('[data-ag-pm-rename-save]').click();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(updatedProjects.length, 1);
    assert.equal(updatedProjects[0].name, '前端组件库（v2）');
    assert.match(view.querySelector('[data-ag-proj-id="proj-uikit"]').textContent, /前端组件库（v2）/);

    /* Enter folderless project "1" -> verify breadcrumb back works -> re-enter and delete via Detail ⋯ menu (2-step confirm) */
    view.querySelector('[data-ag-proj-id="proj-folderless"]').click();
    assert.equal(view.querySelector('.ag-pd-crumb-cur')?.textContent?.trim(), '1');
    view.querySelector('[data-ag-pd-back]').click();
    assert.ok(view.querySelector('.ag-proj-grid'), 'clicking breadcrumb root returns to Projects grid');

    view.querySelector('[data-ag-proj-id="proj-folderless"]').click();
    view.querySelector('[data-ag-pd-proj-menu]').click();
    const detailMenu = doc.getElementById('ag-project-action-menu');
    assert.ok(detailMenu, 'detail header ⋯ button opened #ag-project-action-menu');
    detailMenu.querySelector('[data-ag-pm-act="delete"]').click();
    assert.equal(
      detailMenu.querySelector('[data-ag-pm-act="delete"]').getAttribute('data-confirm'),
      '1',
      'first click arms confirmation'
    );
    assert.equal(deletedIds.length, 0, 'does not delete on first click');

    detailMenu.querySelector('[data-ag-pm-act="delete"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(deletedIds, ['proj-folderless'], 'second click invokes projectManagementService.deleteProject');
    assert.ok(view.querySelector('.ag-proj-grid'), 'deleting active project returns cleanly to Projects grid');
    assert.equal(view.querySelector('[data-ag-proj-id="proj-folderless"]'), null, 'deleted project card removed immediately');
    assert.equal(mockRouter.state.location.search.project, undefined, 'active URL search.project cleared when deleted');
  } finally {
    window.close();
  }
});

test('[Project @ Mentions] typing @ in Project Detail opens Browse & Plugins menu, drills into Conversations/Files, renders removable pills, and submits structured TextOrScopeItem chunks', { skip: skipDom }, async () => {
  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const dom = new JSDOM(
    `<!doctype html><body>
      <div id="root">
        <div class="app-shell">
          <aside class="bg-sidebar">
            <div data-testid="project-header"></div>
            <button data-testid="automations-button">Automations</button>
          </aside>
          <main><div id="antigravity.agentSidePanelInputBox"></div></main>
        </div>
      </div>
    </body>`,
    { runScripts: 'outside-only', url: 'http://127.0.0.1/', pretendToBeVisual: true }
  );
  const { window } = dom;
  const doc = window.document;

  const state = {
    sidebarProjects: {
      projects: [{ id: 'proj-agy', name: '技术（Antigravity）', folderUris: ['file:///tmp/agy-tech'] }]
    },
    trajectorySummaries: {
      summaries: {
        'conv-outside-1': {
          projectId: 'outside-of-project',
          summary: '讨论反重力 UI 改造方案',
          lastModifiedTime: { seconds: 1795152000 },
          annotations: { title: '反重力界面改造' }
        }
      },
      indexes: { byProject: {} }
    }
  };

  const mockRpcSvc = {
    getAllPlugins: async () => ({
      plugins: [
        {
          name: 'gdocs-plugin',
          displayName: 'Google Docs（协作版）',
          description: '云端文档同步插件',
          path: 'file:///Users/demo/.gemini/config/plugins/gdocs-plugin',
          logo: '',
          skills: ['doc-sync']
        }
      ]
    }),
    getAllRules: async () => [
      {
        memoryId: 'user_global',
        memory: { case: 'textMemory', value: { content: 'Always sync progress.' } }
      }
    ],
    searchFiles: async ({ query, workspaceUri }) => ({
      results: [
        {
          $typeName: 'exa.codeium_common_pb.PathScopeItem',
          absoluteUri: `${workspaceUri}/notes.md`,
          workspaceUrisToRelativePaths: { [workspaceUri]: 'notes.md' },
          numFiles: 0
        }
      ].filter((r) => !query || r.absoluteUri.includes(query))
    })
  };

  const mockRouter = {
    state: { location: { pathname: '/', search: { project: 'proj-agy' } } },
    navigate: (opts) => {
      if (opts && opts.to) {
        mockRouter.state.location = { pathname: opts.to, search: opts.search || {} };
      }
    }
  };
  const fakeStore = { getState: () => state, subscribe: () => () => {}, dispatch: () => {} };

  const sidebarEl = doc.querySelector('.bg-sidebar');
  sidebarEl.__reactFiber$test = {
    memoizedProps: { sidebarStore: fakeStore, sidebarRouter: mockRouter },
    dependencies: {
      firstContext: {
        memoizedValue: { store: fakeStore },
        next: { memoizedValue: mockRpcSvc, next: null }
      }
    },
    return: null
  };
  doc.querySelector('[data-testid="project-header"]').__reactFiber$test = sidebarEl.__reactFiber$test;

  const submittedCalls = [];
  const inputBoxEl = doc.getElementById('antigravity.agentSidePanelInputBox');
  inputBoxEl.__reactFiber$test = {
    memoizedProps: {
      handleSubmit: (chunks, media, flag) => {
        submittedCalls.push({ chunks, media, flag });
      }
    },
    return: null
  };

  window.__agProjectCall = async () => ({
    ok: true,
    contexts: {},
    instructions: '',
    files: [],
    extraFolders: [],
    scheduledTasks: []
  });
  window.ctx = { modules: { i18n: true }, onCleanup: () => {} };
  window.eval(customJsSrc);

  try {
    doc.getElementById('ag-claude-projects-nav-btn').click();
    const view = doc.getElementById('ag-claude-projects-view');
    view.querySelector('[data-ag-proj-id="proj-agy"]').click();
    await new Promise((r) => setTimeout(r, 10));

    const comp = doc.getElementById('ag-pd-composer-input');
    const pop = doc.getElementById('ag-pd-mention-popover');

    /* 1. Typing `@` opens root menu with Browse categories + Plugins */
    comp.value = '@';
    comp.setSelectionRange(1, 1);
    comp.dispatchEvent(new window.Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(pop.getAttribute('data-open'), 'true', 'typing @ opens mention popover');
    assert.match(pop.textContent, /项目文件/, 'shows Project files browse category');
    assert.match(pop.textContent, /项目规则/, 'shows Rules browse category');
    assert.match(pop.textContent, /历史对话/, 'shows Conversations browse category');
    assert.match(pop.textContent, /Google Docs（协作版）/, 'shows installed plugins inline');

    /* 2. Select Conversations category -> drills into @conversation: -> pick Outside of Project chat "反重力界面改造" */
    const convCatIdx = [...pop.querySelectorAll('.ag-pd-mention-row')].findIndex((r) => /历史对话/.test(r.textContent));
    assert.ok(convCatIdx >= 0);
    pop.querySelector(`[data-ag-pd-m-idx="${convCatIdx}"]`).dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
    assert.equal(comp.value, '@conversation:', 'selecting category inserts @conversation: prefix');
    assert.match(pop.textContent, /反重力界面改造/, 'lists Outside of Project conversation');

    /* Press Enter to select highlighted conversation */
    comp.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    assert.equal(comp.value, '@[反重力界面改造] ', 'inserts bracketed mention token');
    assert.equal(pop.getAttribute('data-open'), 'false', 'popover closes after leaf selection');
    assert.equal(doc.querySelectorAll('.ag-pd-mention-pill').length, 1, 'renders removable mention pill above input');

    /* 3. Add text + a project file mention `@files:notes` */
    comp.value = '结合 @[反重力界面改造] 更新 @files:notes';
    comp.setSelectionRange(comp.value.length, comp.value.length);
    comp.dispatchEvent(new window.Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(pop.getAttribute('data-open'), 'true');
    assert.match(pop.textContent, /notes\.md/, 'searches project files via searchFiles');
    comp.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));

    assert.equal(comp.value, '结合 @[反重力界面改造] 更新 @[notes.md] ');
    assert.equal(doc.querySelectorAll('.ag-pd-mention-pill').length, 2, 'renders 2 mention pills');

    /* 4. Submit -> verifies structured TextOrScopeItem[] chunks passed to native handleSubmit */
    doc.querySelector('[data-ag-pd-send]').click();
    await waitFor(() => submittedCalls.length >= 1, { label: 'Project @ mentions handleSubmit' });

    assert.equal(submittedCalls.length, 1, 'native handleSubmit invoked');
    const chunks = submittedCalls[0].chunks;
    assert.deepEqual(
      Array.from(chunks, (c) => c.chunk.case),
      ['text', 'item', 'text', 'item'],
      'interleaves text chunks and ContextScopeItem chunks accurately'
    );
    assert.equal(chunks[1].chunk.value.scopeItem.case, 'conversation');
    assert.equal(chunks[1].chunk.value.scopeItem.value.id, 'conv-outside-1');
    assert.equal(chunks[3].chunk.value.scopeItem.case, 'file');
    assert.equal(chunks[3].chunk.value.scopeItem.value.absoluteUri, 'file:///tmp/agy-tech/notes.md');
  } finally {
    window.close();
  }
});

test('[Pinned History & Image Paste] Pinned conversations (excluded from indexes.sidebar) appear in @ Conversations & Project chats, and Project composer supports pasting images', { skip: skipDom }, async () => {
  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="root">
        <div class="bg-sidebar">
          <button data-testid="automations-button">Automations</button>
          <div data-sidebar-section-drop-id="proj-agy">
            <button data-testid="project-header" data-project-label="技术（Antigravity）">技术（Antigravity）</button>
          </div>
        </div>
        <div id="antigravity.agentSidePanelInputBox"></div>
      </div>
    </body></html>`,
    { url: 'http://localhost:3310/', pretendToBeVisual: true, runScripts: 'outside-only' }
  );
  const { window } = dom;
  const doc = window.document;

  /* Mirror real Antigravity Redux: `indexes.sidebar` ONLY contains unpinned conversations,
   * while pinned conversations live in `indexes.pinned` (`inSidebarIdx === false`). */
  const state = {
    sidebarProjects: {
      projects: [
        {
          id: 'proj-agy',
          name: '技术（Antigravity）',
          folderUris: ['file:///tmp/agy-tech']
        },
        {
          id: 'proj-empty',
          name: '移动端网关',
          folderUris: ['file:///Users/demo/Desktop/移动端网关']
        },
        {
          id: 'default-cli-project',
          name: 'CLI Project',
          folderUris: []
        }
      ]
    },
    trajectorySummaries: {
      summaries: {
        'conv-unpinned-outside': {
          projectId: 'outside-of-project',
          summary: '普通未置顶会话',
          lastModifiedTime: { seconds: 1795152000 },
          annotations: { title: '反重力界面改造' }
        },
        'conv-pinned-outside': {
          projectId: 'outside-of-project',
          summary: 'LLM 读书笔记',
          lastModifiedTime: { seconds: 1790000000 },
          annotations: { title: '大模型学习', pinned: true }
        },
        'conv-pinned-proj': {
          projectId: 'proj-agy',
          summary: '项目内置顶记录',
          lastModifiedTime: { seconds: 1791000000 },
          annotations: { title: '置顶架构纪要' }
        }
      },
      indexes: {
        byProject: { 'proj-agy': ['conv-pinned-proj'] },
        sidebar: { 'conv-unpinned-outside': true },
        pinned: { 'conv-pinned-outside': true, 'conv-pinned-proj': true }
      }
    }
  };

  const mockRouter = {
    state: { location: { pathname: '/', search: { project: 'proj-agy' } } },
    navigate: (opts) => {
      if (opts && opts.to) {
        mockRouter.state.location = { pathname: opts.to, search: opts.search || {} };
      }
    }
  };
  const fakeStore = { getState: () => state, subscribe: () => () => {}, dispatch: () => {} };

  const sidebarEl = doc.querySelector('.bg-sidebar');
  sidebarEl.__reactFiber$test = {
    memoizedProps: { sidebarStore: fakeStore, sidebarRouter: mockRouter },
    dependencies: { firstContext: { memoizedValue: { store: fakeStore }, next: null } },
    return: null
  };
  doc.querySelector('[data-testid="project-header"]').__reactFiber$test = sidebarEl.__reactFiber$test;

  let currentAttachments = [];
  const attachedFileCalls = [];
  const submittedCalls = [];
  const mockInputBoxRef = {
    current: {
      attachFiles: async (files) => {
        attachedFileCalls.push(files);
        currentAttachments = Array.from(files).map((f, idx) => ({
          $typeName: 'exa.codeium_common_pb.Media',
          mimeType: f.type || 'image/png',
          description: f.name || `img-${idx}.png`,
          uri: `file:///tmp/tempmediaStorage/pasted_${idx}.png`
        }));
      },
      getMediaAttachments: () => currentAttachments,
      setMediaAttachments: (next) => {
        currentAttachments = typeof next === 'function' ? next(currentAttachments) : next;
      },
      forgetTrackedUploads: () => {}
    }
  };

  /* Mirror real Antigravity fiber hierarchy: handleSubmit on inner fiber, inputBoxRef higher up */
  const inputBoxEl = doc.getElementById('antigravity.agentSidePanelInputBox');
  inputBoxEl.__reactFiber$test = {
    memoizedProps: {
      handleSubmit: async (chunks, media, clearEditor) => {
        submittedCalls.push({ chunks, media });
        if (typeof clearEditor === 'function') clearEditor();
      }
    },
    return: {
      memoizedProps: { inputBoxRef: mockInputBoxRef },
      return: null
    }
  };

  window.__agProjectCall = async (action) => ({
    ok: true,
    contexts: {},
    projectMtimes:
      action === 'project.context.list' || action === 'listContexts'
        ? {
            'proj-empty': Date.now() - 2 * 3600 * 1000,
            'default-cli-project': Date.now() - 5 * 86400 * 1000
          }
        : {},
    instructions: '',
    files: [],
    extraFolders: [],
    scheduledTasks: []
  });
  window.ctx = { modules: { i18n: true }, onCleanup: () => {} };
  window.eval(customJsSrc);

  try {
    doc.getElementById('ag-claude-projects-nav-btn').click();
    await new Promise((r) => setTimeout(r, 20));
    const view = doc.getElementById('ag-claude-projects-view');

    /* Verify ALL project cards uniformly show `<时间> · <N 个对话>` (even 0-chat local & CLI projects, never raw folder path) */
    const emptyCardMeta = view.querySelector('[data-ag-proj-id="proj-empty"] .ag-proj-card-meta').textContent.trim();
    const cliCardMeta = view.querySelector('[data-ag-proj-id="default-cli-project"] .ag-proj-card-meta').textContent.trim();
    assert.equal(emptyCardMeta, '2 小时前 · 0 个对话', '0-chat folder project shows unified time + 0 chats instead of path');
    assert.equal(cliCardMeta, '5 天前 · 0 个对话', 'CLI project shows unified time + 0 chats instead of blank');

    view.querySelector('[data-ag-proj-id="proj-agy"]').click();
    await new Promise((r) => setTimeout(r, 15));

    /* 1. Project Detail conversation list includes pinned project conversation despite not being in indexes.sidebar */
    const projChatListText = view.querySelector('.ag-pd-chat-list').textContent;
    assert.match(projChatListText, /置顶架构纪要/, 'pinned project conversation appears in project chat list');

    /* 2. `@conversation:` includes pinned outside-of-project conversation "大模型学习" AND pinned project chat */
    const comp = doc.getElementById('ag-pd-composer-input');
    const pop = doc.getElementById('ag-pd-mention-popover');
    const sendBtn = doc.querySelector('[data-ag-pd-send]');
    comp.value = '@conversation:';
    comp.setSelectionRange(comp.value.length, comp.value.length);
    comp.dispatchEvent(new window.Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(pop.getAttribute('data-open'), 'true');
    assert.match(pop.textContent, /大模型学习/, 'pinned outside-of-project chat is listed in Conversations');
    assert.match(pop.textContent, /置顶/, 'pinned conversation displays Pinned badge in subtitle');

    /* Clear input so text is empty -> verify image-only paste enables Send and renders thumbnail */
    comp.value = '';
    comp.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.equal(sendBtn.disabled, true, 'send disabled when both text and media are empty');

    const pngBytes = Uint8Array.from(
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64'
      )
    );
    const imgFile = new window.File([pngBytes], 'image.png', { type: 'image/png' });
    const pasteEv = new window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEv, 'clipboardData', {
      value: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => imgFile }],
        files: [imgFile]
      }
    });
    comp.dispatchEvent(pasteEv);
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(pasteEv.defaultPrevented, true, 'paste event default prevented for image');
    const strip = doc.getElementById('ag-pd-media-strip');
    assert.equal(strip.querySelectorAll('.ag-pd-media-card').length, 1, 'renders pasted image thumbnail card');
    assert.equal(sendBtn.disabled, false, 'pasting image enables send button even with empty text');

    /* Test removing image via × button disables send again, then paste + text and submit */
    strip.querySelector('[data-ag-pd-media-rm]').click();
    assert.equal(strip.querySelectorAll('.ag-pd-media-card').length, 0, 'clicking remove deletes thumbnail');
    assert.equal(sendBtn.disabled, true, 'removing last image with empty text disables send button');

    const pasteEv2 = new window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEv2, 'clipboardData', {
      value: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => imgFile }],
        files: [imgFile]
      }
    });
    comp.dispatchEvent(pasteEv2);
    await new Promise((r) => setTimeout(r, 30));
    comp.value = '看看这张报错截图';
    comp.dispatchEvent(new window.Event('input', { bubbles: true }));

    sendBtn.click();
    await waitFor(() => submittedCalls.length >= 1, { label: 'image paste handleSubmit' });

    assert.equal(attachedFileCalls.length, 1, 'delegates pasted File to native inputBoxRef.attachFiles');
    assert.equal(submittedCalls.length, 1, 'invokes native handleSubmit');
    assert.equal(submittedCalls[0].chunks[0].chunk.value, '看看这张报错截图');
    assert.equal(submittedCalls[0].media.length, 1, 'passes resolved Media attachment to handleSubmit');
    assert.equal(submittedCalls[0].media[0].uri, 'file:///tmp/tempmediaStorage/pasted_0.png');
    assert.equal(currentAttachments.length, 0, 'cleans up composer media state after submit');
  } finally {
    window.close();
  }
});

test('[Pinned Sidebar Single-Line] hides redundant project folder subtitle line in Pinned Conversations, exposes project on hover tooltip, and compacts --ag-sb-pinned-height on virtual translateY reflow', { skip: skipDom }, async () => {
  const customCssSrc = readDesktopCssSources();
  assert.match(
    customCssSrc,
    /\[data-testid="conversation-row-sidebar"\]\[data-pinned="true"\]\s+span\[data-maga-pin-glyph="1"\][\s\S]*?display:\s*none\s*!important/,
    'custom.css hides redundant project folder subtitle line inside Pinned Conversations via O(1) marker'
  );

  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div class="bg-sidebar">
        <div data-testid="conversation-list-sidebar">
          <div class="w-full relative" style="height: 220px;">
            <div data-index="0" style="position: sticky; top: 0px;"><div data-testid="section-header">置顶对话</div></div>
            <div data-index="1" style="position: absolute; transform: translateY(24px);">
              <div data-testid="conversation-row-sidebar" data-pinned="true" data-subtext="技术（Antigravity）">
                <a href="/c/c-pin-1" aria-label="Fix Bugs in Chat History"></a>
                <div class="flex-col">
                  <span>Fix Bugs in Chat History</span>
                  <span><svg data-project-glyph="folder"></svg>技术（Antigravity）</span>
                </div>
              </div>
            </div>
            <div data-index="2" style="position: absolute; transform: translateY(159px);">
              <div data-testid="section-header"><span>项目</span><button data-testid="sidebar-add-project-button"></button></div>
            </div>
          </div>
        </div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1/', pretendToBeVisual: true, runScripts: 'outside-only' }
  );
  const { window } = dom;
  const doc = window.document;
  window.ctx = { modules: { i18n: true, claudeUxHideSidebarProjects: true }, onCleanup: () => {} };
  window.eval(customJsSrc);

  try {
    const sb = doc.querySelector('[data-testid="conversation-list-sidebar"]');
    const pinGlyphSpan = doc.querySelector('[data-testid="conversation-row-sidebar"][data-pinned="true"] .flex-col > span:nth-child(2)');
    assert.equal(pinGlyphSpan.getAttribute('data-maga-pin-glyph'), '1', 'marks pinned folder glyph wrapper with O(1) data attribute');
    const link = doc.querySelector('[data-testid="conversation-row-sidebar"] a[href]');
    assert.equal(
      link.getAttribute('title'),
      'Fix Bugs in Chat History\n所属项目：技术（Antigravity）',
      'preserves owning project name in hover tooltip'
    );
    assert.equal(sb.style.getPropertyValue('--ag-sb-pinned-height'), '159px');

    /* Simulate TanStack Virtual ResizeObserver compacting translateY from 159px -> 139px after 2nd line hides */
    doc.querySelector('[data-index="2"]').setAttribute('style', 'position: absolute; transform: translateY(139px);');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      sb.style.getPropertyValue('--ag-sb-pinned-height'),
      '139px',
      'automatically shrinks --ag-sb-pinned-height when virtualizer compacts pinned row height'
    );
  } finally {
    window.close();
  }
});

test('[v2.34 Conversation Drag, URL Auto-Link & Skill Pill] supports dragging Unified Recents & Project chats as context-scope-item-cider mentions, styles Lexical/bubble URL links, and preserves clickable skill-scope-item-pill', { skip: skipDom }, async () => {
  const customCssSrc = readDesktopCssSources();
  assert.match(
    customCssSrc,
    /\[data-lexical-editor="true"\]\s*:is\(a\.text-link,\s*a\[href\]\)[\s\S]*?text-decoration-line:\s*underline\s*!important/,
    'custom.css keeps Lexical AutoLink URLs visually underlined & clickable'
  );
  assert.match(
    customCssSrc,
    /\[data-testid="skill-scope-item-pill"\][\s\S]*?pointer-events:\s*auto\s*!important/,
    'custom.css keeps skill-scope-item-pill clickable'
  );

  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="root">
        <div style="display:flex">
          <div class="bg-sidebar">
            <div class="flex flex-col gap-1.5">
              <a data-testid="new-conversation-button" href="/">New chat</a>
              <button data-testid="automations-button" class="agy-button">Automations</button>
              <a href="/customizations" class="agy-button">Skills &amp; Customizations</a>
            </div>
            <div class="sb-grand flex-1 min-h-0 overflow-y-auto flex flex-col">
              <div class="sb-parent w-full relative flex-1">
                <div data-testid="conversation-list-sidebar">
                  <div class="w-full relative" style="height: 200px;">
                    <div data-index="0" style="position: absolute; transform: translateY(0px);"><div data-testid="section-header"><span>Projects</span><button data-testid="sidebar-add-project-button"></button></div></div>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <main style="flex:1;position:relative">
            <div data-testid="conversation-view" data-cascade-id="c-active">
              <div data-testid="user-input-step">
                <div class="agy-user-bubble">
                  <div data-testid="user-message-content">
                    <bdi class="context-scope-mention" data-quotable-inline="true">
                      <span data-testid="skill-scope-item-pill" role="button" data-uri="file:///Users/dev/.gemini/config/skills/browse/SKILL.md">Browse</span>
                    </bdi>
                  </div>
                </div>
              </div>
              <div id="antigravity.agentSidePanelInputBox"><div data-lexical-editor="true"></div></div>
            </div>
          </main>
        </div>
      </div>
    </body></html>`,
    { url: 'https://127.0.0.1:62683/c/c-active', pretendToBeVisual: true, runScripts: 'outside-only' }
  );

  const { window } = dom;
  const doc = window.document;
  const openedUrls = [];
  window.open = (u) => {
    openedUrls.push(u);
    return null;
  };
  let skillPillClicks = 0;
  doc.querySelector('[data-testid="skill-scope-item-pill"]').addEventListener('click', () => {
    skillPillClicks += 1;
  });

  const storeState = {
    sidebarProjects: {
      projects: [{ id: 'proj-1', name: '技术（Antigravity）', folderUris: ['file:///Users/dev/agy'] }]
    },
    projects: {
      projects: {
        'proj-1': { id: 'proj-1', name: '技术（Antigravity）', workspaceUris: ['file:///Users/dev/agy'] }
      },
      order: ['proj-1'],
      archivedOrder: []
    },
    trajectorySummaries: {
      summaries: {
        'c-rec-1': {
          annotations: { title: '反重力界面改造记录' },
          summary: '反重力界面改造记录',
          trajectoryMetadata: { projectId: 'proj-1' },
          lastModifiedTime: { seconds: Math.floor(Date.now() / 1000) - 90 },
          status: 1
        }
      },
      externalSummaries: {},
      indexes: { sidebar: ['c-rec-1'], pinned: [] }
    }
  };
  let navigatedCid = null;
  const mockStore = { getState: () => storeState, subscribe: () => () => {}, dispatch: () => {} };
  const mockRouter = { state: { location: { pathname: '/c/c-active' } }, navigate: ({ to }) => (navigatedCid = to) };
  doc.querySelector('[data-testid="conversation-list-sidebar"]').firstElementChild.__reactFiber$v234 = {
    memoizedProps: { sidebarStore: mockStore, sidebarRouter: mockRouter },
    return: null
  };
  window.__agProjectCall = async (action) => {
    if (action === 'project.context.list' || action === 'listContexts') return { ok: true, contexts: {}, projectMtimes: {} };
    if (action === 'project.context.read' || action === 'readContext') return { ok: true, instructions: '', files: [], scheduledTasks: [] };
    if (action === 'studio.uiPrefs.save' || action === 'saveUiPrefs') return { ok: true };
    return { ok: false };
  };
  window.ctx = {
    modules: { i18n: true, claudeUxProjects: true, claudeUxHideSidebarProjects: true },
    dict: { Browse: '分类浏览', Skills: '技能' },
    onCleanup: () => {}
  };
  window.eval(customJsSrc);

  try {
    await new Promise((r) => setTimeout(r, 40));

    /* 1. Skill pill text is NOT mangled by i18n ("Browse" stays "Browse", not "分类浏览") and click fires cleanly */
    const skillPill = doc.querySelector('[data-testid="skill-scope-item-pill"]');
    assert.equal(skillPill.textContent, 'Browse', 'preserves exact skill name inside skill-scope-item-pill');
    skillPill.click();
    assert.equal(skillPillClicks, 1, 'skill pill click propagates cleanly to native side-pane opener');

    /* 2. Unified Recents row sets application/context-scope-item-cider on dragstart and suppresses accidental click navigation */
    const recRow = doc.querySelector('.ag-recent-row[data-ag-recent-id="c-rec-1"]');
    assert.ok(recRow, 'renders Unified Recents row');
    assert.equal(recRow.getAttribute('draggable'), 'true');
    const dragBag = new Map();
    const dragStartEv = new window.Event('dragstart', { bubbles: true, cancelable: true });
    Object.defineProperty(dragStartEv, 'dataTransfer', {
      value: {
        effectAllowed: 'none',
        setData: (k, v) => dragBag.set(k, v),
        getData: (k) => dragBag.get(k) || '',
        types: ['application/context-scope-item-cider']
      }
    });
    recRow.dispatchEvent(dragStartEv);
    assert.equal(
      dragBag.get('application/context-scope-item-cider'),
      JSON.stringify({ conversation: { id: 'c-rec-1', title: '反重力界面改造记录' } }),
      'emits v2.34 ContextScopeItemSchema JSON payload on dragstart'
    );
    recRow.dispatchEvent(new window.Event('dragend', { bubbles: true }));
    recRow.click();
    assert.equal(navigatedCid, null, 'suppresses post-drag accidental click navigation');

    /* 3. Drop conversation onto Project Detail composer -> inserts @[反重力界面改造记录] pill, and Cmd+Click opens URL */
    doc.getElementById('ag-claude-projects-nav-btn').click();
    await new Promise((r) => setTimeout(r, 20));
    doc.querySelector('[data-ag-proj-id="proj-1"]').click();
    await new Promise((r) => setTimeout(r, 20));

    const compBox = doc.querySelector('[data-ag-pd-composer-box]');
    const compInput = doc.getElementById('ag-pd-composer-input');
    const dropEv = new window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(dropEv, 'dataTransfer', {
      value: {
        types: ['application/context-scope-item-cider'],
        getData: (k) => dragBag.get(k) || '',
        files: [],
        items: []
      }
    });
    compBox.dispatchEvent(dropEv);
    assert.match(compInput.value, /@\[反重力界面改造记录\]/, 'inserts dragged conversation mention into Project composer');
    assert.ok(doc.querySelector('#ag-pd-mention-pills .ag-pd-mention-pill'), 'renders conversation mention pill above composer');

    compInput.value += '请参考 https://antigravity.google/docs 文档';
    const urlPos = compInput.value.indexOf('antigravity.google');
    compInput.setSelectionRange(urlPos, urlPos);
    compInput.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    assert.deepEqual(openedUrls, ['https://antigravity.google/docs'], 'Cmd+Click on URL inside Project composer opens link');
  } finally {
    window.close();
  }
});

test('[Pinned Drag Drop Animation] dispatches layout/setDragOverChatCascadeId across conversation-view and suppresses competing split preview when dragging a Pinned row', { skip: skipDom }, async () => {
  const customCssSrc = readDesktopCssSources();
  assert.match(
    customCssSrc,
    /html\[data-ag-pinned-chat-drop="true"\]\s+body\s*>\s*div\.fixed\.pointer-events-none\.bg-primary\.opacity-15:not\(\[data-testid\]\)\s*\{\s*display:\s*none\s*!important;/,
    'custom.css suppresses competing split-pane preview portal during pinned drag-to-cite'
  );

  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="root">
        <div class="bg-sidebar">
          <div data-testid="conversation-list-sidebar">
            <div class="w-full relative">
              <div data-testid="conversation-row-sidebar" data-pinned="true" data-cascade-id="c-pin-other">
                <a href="/c/c-pin-other" aria-label="Pinned Source Chat"></a>
                <div class="flex-col"><span>Pinned Source Chat</span></div>
              </div>
            </div>
          </div>
        </div>
        <main>
          <div data-testid="conversation-view" data-cascade-id="c-active">
            <div id="antigravity.agentSidePanelInputBox"></div>
          </div>
        </main>
      </div>
    </body></html>`,
    { url: 'https://127.0.0.1:62683/c/c-active', pretendToBeVisual: true, runScripts: 'outside-only' }
  );

  const { window } = dom;
  const doc = window.document;
  const dispatches = [];
  const storeState = {
    layout: { dragOverChatCascadeId: null, pendingChatDrop: null, pendingSplitDrop: { paneId: 'p1', direction: 'right' } },
    sidebarProjects: { projects: [] },
    trajectorySummaries: { summaries: {}, indexes: { sidebar: [], pinned: ['c-pin-other'] } }
  };
  const mockStore = {
    getState: () => storeState,
    subscribe: () => () => {},
    dispatch: (action) => dispatches.push(action)
  };
  doc.querySelector('[data-testid="conversation-list-sidebar"]').firstElementChild.__reactFiber$pin = {
    memoizedProps: { sidebarStore: mockStore },
    return: null
  };
  const sbEl = doc.querySelector('.bg-sidebar');
  sbEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 256, bottom: 900, width: 256, height: 900 });
  const pinnedRowEl = doc.querySelector('[data-testid="conversation-row-sidebar"][data-cascade-id="c-pin-other"]');
  pinnedRowEl.getBoundingClientRect = () => ({ left: 8, top: 84, right: 244, bottom: 117, width: 236, height: 33 });
  const viewEl = doc.querySelector('[data-testid="conversation-view"]');
  viewEl.getBoundingClientRect = () => ({ left: 260, top: 40, right: 1200, bottom: 900, width: 940, height: 860 });

  window.ctx = { modules: { i18n: false, claudeUxHideSidebarProjects: false }, onCleanup: () => {} };
  window.eval(customJsSrc);

  try {
    const pinnedRow = doc.querySelector('[data-testid="conversation-row-sidebar"][data-cascade-id="c-pin-other"]');
    pinnedRow.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 80, clientY: 100 }));
    window.dispatchEvent(new window.MouseEvent('pointermove', { bubbles: true, clientX: 500, clientY: 300 }));
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(doc.documentElement.getAttribute('data-ag-pinned-chat-drop'), 'true');
    assert.equal(doc.documentElement.getAttribute('data-ag-pinned-ghost-active'), 'true');
    const ghostEl = doc.getElementById('ag-pinned-drag-ghost');
    assert.ok(ghostEl, 'mounts floating cursor-following ghost card when pinned row exits sidebar');
    assert.match(ghostEl.textContent, /Pinned Source Chat/, 'ghost card displays pinned conversation title');
    assert.match(ghostEl.style.transform, /^translate3d\(/, 'positions ghost card via translate3d');
    assert.ok(
      dispatches.some((a) => a.type === 'layout/setDragOverChatCascadeId' && a.payload === 'c-active'),
      'triggers native Hgb+Igb drop highlight animation via setDragOverChatCascadeId'
    );
    assert.ok(
      dispatches.some((a) => a.type === 'layout/setPendingSplitDrop' && a.payload === null),
      'clears competing pendingSplitDrop highlight'
    );

    window.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 500, clientY: 300 }));
    assert.equal(doc.documentElement.getAttribute('data-ag-pinned-chat-drop'), null);
    assert.equal(doc.documentElement.getAttribute('data-ag-pinned-ghost-active'), null);
    assert.equal(doc.getElementById('ag-pinned-drag-ghost'), null, 'removes ghost card on drop');
    assert.ok(
      dispatches.some((a) => a.type === 'layout/setDragOverChatCascadeId' && a.payload === null),
      'clears setDragOverChatCascadeId on drop'
    );
    assert.ok(
      dispatches.some(
        (a) =>
          a.type === 'layout/setPendingChatDrop' &&
          a.payload &&
          a.payload.cascadeId === 'c-active' &&
          a.payload.payload.conversationId === 'c-pin-other'
      ),
      'dispatches pendingChatDrop to cite pinned conversation'
    );
  } finally {
    window.close();
  }
});

test('[Audit-2026-11-21 · Projects UI] aborts save when readContext fails, renders Sunday correctly, escapes search XSS, requires confirm on task delete, disambiguates same-name @ mentions, keeps skill modal alive when Projects off', { skip: skipDom }, async () => {
  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="root">
        <div class="bg-sidebar">
          <button data-testid="automations-button">Automations</button>
          <div data-testid="conversation-list-sidebar"><div class="w-full relative"></div></div>
        </div>
        <main>
          <div data-testid="customizations-page">
            <div class="sticky top-0"><div><input data-testid="customizations-search" type="search" /></div></div>
            <div>
              <section><div><h3>Skills &amp; Rules</h3><button data-testid="skills-rules-filter">All</button></div></section>
            </div>
          </div>
        </main>
      </div>
    </body></html>`,
    { url: 'https://127.0.0.1:62683/customizations/installed', pretendToBeVisual: true, runScripts: 'outside-only' }
  );
  const { window } = dom;
  const doc = window.document;
  const toBrowserPath = (p) => {
    let pathname = decodeURIComponent(new URL(pathToFileURL(p).href).pathname);
    if (/^\/[A-Za-z]:/.test(pathname)) pathname = pathname.slice(1);
    return pathname;
  };
  const projDir = toBrowserPath('/tmp/proj-audit-ui');
  const timeoutProjDir = toBrowserPath('/tmp/proj-timeout-case');
  const otherFolder = toBrowserPath('/tmp/other-folder');
  const state = {
    sidebarProjects: {
      projects: [{ id: 'p-1', name: 'Alpha Case', folderUris: [pathToFileURL(projDir).href], archived: false }]
    },
    trajectorySummaries: { summaries: {}, indexes: { byProject: {} } }
  };
  const mockStore = { getState: () => state, subscribe: () => () => {}, dispatch: () => {} };
  const mockRpcSvc = {
    findFiles: async () => ({
      uris: [
        {
          absoluteUri: pathToFileURL(path.join(projDir, 'src/a/index.ts')).href,
          workspaceUrisToRelativePaths: { [pathToFileURL(projDir).href]: 'src/a/index.ts' },
          numFiles: 1
        },
        {
          absoluteUri: pathToFileURL(path.join(projDir, 'src/b/index.ts')).href,
          workspaceUrisToRelativePaths: { [pathToFileURL(projDir).href]: 'src/b/index.ts' },
          numFiles: 1
        }
      ]
    })
  };
  doc.querySelector('.bg-sidebar').__reactFiber$u = {
    memoizedProps: { sidebarStore: mockStore },
    dependencies: {
      firstContext: { memoizedValue: { store: mockStore }, next: { memoizedValue: mockRpcSvc, next: null } }
    },
    return: null
  };

  const mockCtxFiles = [
    { name: 'index.ts', relPath: 'src/a/index.ts', absPath: path.join(projDir, 'src/a/index.ts'), size: 120 },
    { name: 'index.ts', relPath: 'src/b/index.ts', absPath: path.join(projDir, 'src/b/index.ts'), size: 140 }
  ];
  const mockSchedTasks = [
    {
      id: 't-sun',
      name: 'Sunday Digest',
      description: 'Weekly review',
      instructions: 'Summarize week',
      frequency: 'weekly',
      dayOfWeek: 0,
      time: '10:00',
      externalSidecar: true
    }
  ];
  let saveContextCalls = 0;
  let deleteTaskCalls = 0;
  let readShouldFail = false;
  window.__agProjectCall = async (action, payload) => {
    if (action === 'project.context.list' || action === 'listContexts') {
      return {
        ok: true,
        contexts: {
          [projDir]: {
            ok: true,
            dirPath: projDir,
            instructions: 'Keep me',
            files: mockCtxFiles,
            extraFolders: [],
            scheduledTasks: mockSchedTasks
          }
        }
      };
    }
    if (action === 'project.context.read' || action === 'readContext') {
      if (readShouldFail || payload?.dirPath === timeoutProjDir) return { ok: false, error: 'timeout' };
      return {
        ok: true,
        dirPath: projDir,
        instructions: 'Keep me',
        files: mockCtxFiles,
        extraFolders: [],
        scheduledTasks: mockSchedTasks
      };
    }
    if (action === 'project.context.save' || action === 'saveContext') {
      saveContextCalls += 1;
      return { ok: true, dirPath: projDir, instructions: '', files: [], extraFolders: [], scheduledTasks: [] };
    }
    if (action === 'project.task.delete' || action === 'deleteScheduledTask') {
      deleteTaskCalls += 1;
      return { ok: true, dirPath: projDir, instructions: 'Keep me', files: [], extraFolders: [], scheduledTasks: [] };
    }
    if (action === 'host.folder.pick' || action === 'pickFolder') {
      return { ok: true, folderPath: otherFolder, name: 'other-folder' };
    }
    return { ok: true };
  };

  window.ctx = {
    modules: { i18n: false, claudeUxProjects: true, claudeUxCustomizations: true, claudeUxHideSidebarProjects: false },
    onCleanup: () => {}
  };
  window.eval(customJsSrc);

  try {
    /* Open Projects -> verify XSS search escaping (Bug #39) */
    doc.getElementById('ag-claude-projects-nav-btn').click();
    await new Promise((r) => setTimeout(r, 30));
    const searchInput = doc.getElementById('ag-proj-search-input');
    searchInput.value = '<img id="xss-probe" src=x>';
    searchInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.equal(doc.getElementById('xss-probe'), null, 'search empty state escapes HTML markup');
    searchInput.value = '';
    searchInput.dispatchEvent(new window.Event('input', { bubbles: true }));

    /* Enter project -> open header Files/Tasks modals -> verify Sunday display (Bug #40) & 2-step delete confirm (Bug #2) */
    doc.querySelector('.ag-proj-card').click();
    await new Promise((r) => setTimeout(r, 40));
    doc.querySelector('[data-ag-pd-open-files]').click();
    assert.match(doc.getElementById('ag-claude-project-modal')?.textContent || '', /index\.ts/, 'Files modal lists project files');
    doc.querySelector('[data-ag-pm-close]').click();

    doc.querySelector('[data-ag-pd-open-tasks]').click();
    const schedHtml = doc.querySelector('.ag-pd-sched-list')?.textContent || '';
    assert.match(schedHtml, /Weekly Sun/, 'dayOfWeek=0 renders as Sunday, not Monday');

    const delBtn = doc.querySelector('[data-ag-pd-del-sched="t-sun"]');
    delBtn.click();
    assert.equal(deleteTaskCalls, 0, 'first click on task delete arms confirmation without deleting immediately');
    assert.equal(delBtn.getAttribute('data-confirm'), '1');
    doc.querySelector('[data-ag-pm-close]').click();

    /* Bug #8: Same-name files src/a/index.ts and src/b/index.ts get distinct mention tokens */
    const comp = doc.getElementById('ag-pd-composer-input');
    comp.value = '@files:index';
    comp.selectionStart = comp.value.length;
    comp.dispatchEvent(new window.Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    const rows1 = doc.querySelectorAll('#ag-pd-mention-popover .ag-pd-mention-row');
    assert.equal(rows1.length, 2);
    rows1[0].dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));

    comp.value += '@files:index';
    comp.selectionStart = comp.value.length;
    comp.dispatchEvent(new window.Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    const rows2 = doc.querySelectorAll('#ag-pd-mention-popover .ag-pd-mention-row');
    rows2[1].dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    const pills = doc.querySelectorAll('#ag-pd-mention-pills .ag-pd-mention-pill');
    assert.equal(pills.length, 2, 'two same-named files produce two distinct mention pills without overwriting');
    const pillTokens = Array.from(pills).map((el) => el.getAttribute('data-ag-pd-pill-tok'));
    assert.notEqual(pillTokens[0], pillTokens[1], 'same-name files receive distinct disambiguated tokens');

    /* Bug #1: readContext timeout on uncached project aborts saveContext instead of wiping attachments */
    state.sidebarProjects.projects.push({
      id: 'p-timeout',
      name: 'Timeout Case',
      folderUris: [pathToFileURL(timeoutProjDir).href],
      archived: false
    });
    doc.querySelector('[data-ag-pd-back]').click();
    await new Promise((r) => setTimeout(r, 20));
    doc.querySelector('.ag-proj-card[data-ag-proj-id="p-timeout"]').click();
    await new Promise((r) => setTimeout(r, 30));
    doc.querySelector('[data-ag-pd-folder-toggle]').click();
    doc.querySelector('[data-ag-pd-add-folder]').click();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(saveContextCalls, 0, 'saveContext is never called when readContext fails/times out');

    /* Bug #23: Even when Projects feature is disabled, Add Skill modal survives sync cycles and closes on Escape */
    doc.getElementById('ag-claude-projects-nav-btn').click(); // back to grid
    doc.getElementById('ag-claude-projects-nav-btn').click(); // close projects view
    doc.getElementById('ag-cust-add-skill-btn').click();
    assert.ok(doc.getElementById('ag-claude-project-modal'), 'Add skill modal opened');
    const escEv = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    doc.dispatchEvent(escEv);
    assert.equal(doc.getElementById('ag-claude-project-modal'), null, 'Escape closes Add Skill modal');
  } finally {
    window.close();
  }

  /* Bug #23 dedicated test: claudeUxProjects: false must NOT destroy Add Skill modal across sync ticks and Escape works */
  const domOff = new JSDOM(
    `<!doctype html><html><body>
      <div id="root">
        <div class="sticky top-0"><div><input data-testid="customizations-search" type="search" /></div></div>
        <div><section><div><h3>Skills &amp; Rules</h3><button data-testid="skills-rules-filter">All</button></div></section></div>
      </div>
    </body></html>`,
    { url: 'https://127.0.0.1:62683/customizations/installed', pretendToBeVisual: true, runScripts: 'outside-only' }
  );
  domOff.window.ctx = { modules: { i18n: false, claudeUxProjects: false, claudeUxCustomizations: true }, onCleanup: () => {} };
  domOff.window.eval(customJsSrc);
  try {
    const docOff = domOff.window.document;
    docOff.getElementById('ag-cust-add-skill-btn').click();
    assert.ok(docOff.getElementById('ag-claude-project-modal'), 'Add skill modal opens with Projects off');
    /* Trigger a DOM mutation to invoke syncStepStream -> syncProjectsWorkspace */
    const ping = docOff.createElement('span');
    docOff.body.appendChild(ping);
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(docOff.getElementById('ag-claude-project-modal'), 'Add skill modal survives sync ticks with Projects disabled');
    docOff.dispatchEvent(new domOff.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(docOff.getElementById('ag-claude-project-modal'), null, 'Escape closes Add skill modal even when Projects is disabled');
  } finally {
    domOff.window.close();
  }
});
