/**
 * AGY Studio Remote PWA — Workspace Shell DOM Builder & Project Filter Strip
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { btn, btnSm, clearNode, createSvgIcon, div, el, pill, setHidden, span } from './ui-helpers.mjs';
import { pinnedProjectsFirst } from './project-pins.mjs';

export function createWorkspaceShellDom({ rootEl, state, handlers = {} }) {
  clearNode(rootEl);

  const brandDot = span('rc-brand-dot');
  const wsPill = pill(null, null, 'rc-ws-pill');
  const topIconBtn = (cls, aria, title, onClick, ...kids) =>
    btn(cls, null, onClick, { ...(aria ? { 'aria-label': aria } : {}), ...(title ? { title } : {}) }, ...kids);
  const triggerRefreshSpin = async (btn) => {
    if (!btn || btn.getAttribute('aria-busy') === 'true') return;
    btn.setAttribute('aria-busy', 'true');
    btn.disabled = true;
    const svg = btn.querySelector?.('svg');
    const anim =
      typeof svg?.animate === 'function'
        ? svg.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], {
            duration: 680,
            iterations: Infinity,
          })
        : null;
    try {
      await Promise.all([
        Promise.resolve(handlers.onRefreshAll?.()),
        new Promise((r) => setTimeout(r, 680)),
      ]);
    } catch {
    } finally {
      try {
        anim?.cancel();
      } catch {}
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
    }
  };

  const mobileRefreshBtn = topIconBtn('rc-icon-btn rc-topbar-act-btn rc-mobile-only', '刷新', '刷新', () => triggerRefreshSpin(mobileRefreshBtn), createSvgIcon('refresh', { size: 17 }));
  const mobileMoreBtn = topIconBtn('rc-icon-btn rc-topbar-act-btn rc-mobile-only', '更多选项', '更多选项', (ev) => handlers.onToggleMoreMenu?.(ev), createSvgIcon('more', { size: 20 }));

  const moreMenu = el('div', { className: 'rc-more-menu rc-hidden', role: 'menu' });

  const initEngine = state.activeEngine === 'codex' ? 'codex' : 'agy';
  const initEngineLabel = initEngine === 'codex' ? 'Codex' : 'AGY';
  const initEngineTip = initEngine === 'codex' ? '当前 Codex，点击切换至 AGY Studio' : '当前 AGY，点击切换至 Codex';
  const engineBadge = el(
    'button',
    {
      type: 'button',
      className: 'rc-engine-badge is-switcher',
      'data-engine': initEngine,
      title: initEngineTip,
      'aria-label': initEngineTip,
      onClick: () => handlers.onToggleEngine?.(),
    },
    span('rc-engine-badge-dot'),
    span('rc-engine-badge-text', initEngineLabel),
    createSvgIcon('swap', { size: 11, className: 'rc-svg-icon rc-engine-badge-swap' })
  );
  const detailEngineBadge = el('span', { className: 'rc-engine-badge is-compact', 'data-engine': initEngine, text: initEngineLabel });
  for (const badge of [engineBadge, detailEngineBadge]) setHidden(badge, state.codex?.cdpAvailability !== 'ready');
  const brandTitle = span('rc-topbar-title', 'AGY Studio');
  const topbar = el(
    'header',
    { className: 'rc-topbar' },
    div('rc-topbar-left', brandDot, brandTitle, engineBadge, wsPill),
    div('rc-topbar-right', mobileRefreshBtn, mobileMoreBtn)
  );

  const noticeBar = div('rc-notice-bar rc-hidden');
  const studioStrip = div('rc-studio-strip rc-hidden');
  const projectsDrawer = div('rc-projects-drawer rc-hidden');

  const searchInput = el('input', {
    className: 'rc-search',
    type: 'search',
    placeholder: '搜索会话 / ID…',
    value: state.searchQuery,
    onInput: (ev) => handlers.onSearchInput?.(ev.target.value),
  });

  const newChatBtn = btnSm('is-primary rc-new-chat-btn', '+ 新会话', () => handlers.onOpenNewChat?.(), { title: '新建会话' });
  const searchRow = div('rc-search-row', searchInput, newChatBtn);
  const filterRow = div('rc-filter-row');
  const groupRow = div('rc-group-row');
  const projFilterRow = div('rc-proj-filter-row rc-hidden');
  const sidebarList = div('rc-scroll-list');
  const sidebarProjects = div('rc-sidebar-projects rc-hidden');
  sidebarProjects.addEventListener(
    'wheel',
    (ev) => {
      if (sidebarProjects.scrollWidth <= sidebarProjects.clientWidth) return;
      if (Math.abs(ev.deltaY) > Math.abs(ev.deltaX)) {
        sidebarProjects.scrollLeft += ev.deltaY;
        ev.preventDefault();
      }
    },
    { passive: false }
  );
  const sidebar = el(
    'aside',
    { className: 'rc-sidebar' },
    el('div', { className: 'rc-sidebar-head' }, searchRow, filterRow, groupRow, projFilterRow),
    sidebarList,
    sidebarProjects,
  );

  const detailTitle = el('h2', { className: 'rc-detail-title', text: '请选择一个会话' });
  const detailSub = div('rc-detail-sub', detailEngineBadge);
  const backBtn = topIconBtn('rc-icon-btn rc-back-btn rc-mobile-only', '返回会话列表', '返回会话列表', () => handlers.onBackToList?.(), createSvgIcon('back', { size: 19 }));
  const mobPill = (cls, ico, lbl, aria, title, fn) =>
    btn(`rc-mobile-pill-btn rc-mobile-only${cls ? ` ${cls}` : ''}`, null, fn, { 'aria-label': aria, title }, createSvgIcon(ico, { size: 14 }), span('', lbl));

  const detailHead = div(
    'rc-detail-head',
    backBtn,
    div('rc-detail-title-wrap', detailTitle, detailSub),
    div(
      'rc-detail-actions',
      mobPill('', 'doc', '资料', '查看文档、Git 变更与交付回执', '文档、Git 与回执', () => handlers.onOpenArtifacts?.()),
      topIconBtn('rc-icon-btn rc-detail-more-btn rc-detail-convo-act-btn', '会话操作', '会话操作（置顶、重命名、复制、归档）', (ev) => handlers.onOpenSelectedConvoActions?.(ev), createSvgIcon('more', { size: 20 }))
    )
  );

  const roleBanner = div('rc-readonly-banner');
  const roleBannerText = span('', '');
  const roleBannerPill = pill('OBSERVE', 'info');
  roleBanner.append(roleBannerText, roleBannerPill);

  const timeline = div('rc-timeline');
  const scrollFab = btn('rc-scroll-fab rc-hidden', null, () => { timeline.scrollTop = timeline.scrollHeight; setHidden(scrollFab, true); }, { 'aria-label': '回到底部', title: '回到底部' }, createSvgIcon('arrowDown', { size: 13 }));
  let scrollRafPending = false;
  const syncScrollFab = () => {
    scrollRafPending = false;
    setHidden(scrollFab, timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight <= 140);
  };
  timeline.addEventListener('scroll', () => { if (typeof requestAnimationFrame === 'function') { if (!scrollRafPending) { scrollRafPending = true; requestAnimationFrame(syncScrollFab); } } else syncScrollFab(); }, { passive: true });
  const timelineWrap = div('rc-timeline-wrap', timeline, scrollFab);

  const stepPlanBar = div('rc-step-plan-bar rc-hidden');
  const codexQueueBar = div('rc-codex-queue-host rc-hidden');
  const resumeBanner = div('rc-resume-card rc-hidden');
  const opusBanner = div('rc-opus-card rc-hidden');
  const actionBanner = el('div', { className: 'rc-action-banner rc-hidden', title: '点击关闭提示', onClick: () => handlers.onDismissActionBanner?.() });
  const turboWriteCheckbox = el('input', { id: 'rc-turbo-write-ack', type: 'checkbox', checked: state.turboWriteConfirmed, onChange: (ev) => handlers.onToggleTurboWrite?.(Boolean(ev.target.checked)) });
  const turboWriteText = span('', 'TURBO 模式：勾选允许本会话直接执行本机操作');
  const turboWriteLabel = el('label', { className: 'rc-turbo-inline rc-hidden', for: 'rc-turbo-write-ack' }, turboWriteCheckbox, turboWriteText);

  const draftInput = el('textarea', {
    className: 'rc-composer-input',
    rows: '1',
    placeholder: '输入指令…',
    value: state.draftText,
    onInput: (ev) => handlers.onDraftInput?.(ev.target.value, ev.target),
  });
  draftInput.addEventListener('keydown', (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      ev.preventDefault();
      handlers.onSendDraft?.();
    }
  });
  draftInput.addEventListener('compositionend', (ev) => {
    handlers.onDraftInput?.(ev.target.value, ev.target);
  });
  draftInput.addEventListener('blur', (ev) => {
    handlers.onDraftBlur?.(ev.target.value, ev.target);
  });
  draftInput.addEventListener('paste', (ev) => {
    const pastedText = ev.clipboardData?.getData?.('text/plain') || '';
    const items = ev.clipboardData?.items;
    const files = [];
    if (items && items.length) {
      for (const item of items) {
        if (item.kind === 'file') {
          const f = item.getAsFile?.();
          if (f) files.push(f);
        }
      }
    }
    if (files.length === 0 && !pastedText && ev.clipboardData?.files?.length) {
      for (const f of ev.clipboardData.files) if (f) files.push(f);
    }
    if (files.length > 0) {
      if (!pastedText) ev.preventDefault();
      handlers.onAttachImageFiles?.(files);
    }
  });

  const mkFileInput = (accept, extra) =>
    el('input', {
      type: 'file',
      accept,
      className: 'rc-hidden',
      ...extra,
      onChange: (ev) => {
        const files = ev.target?.files ? Array.from(ev.target.files) : [];
        if (files.length > 0) handlers.onAttachImageFiles?.(files);
        if (ev.target) ev.target.value = '';
      },
    });
  const mediaCameraInput = mkFileInput('image/*', { capture: 'environment' });
  const mediaImageInput = mkFileInput('image/png,image/jpeg,image/webp,image/gif', { multiple: 'true' });
  const mediaFileInput = mkFileInput('*/*', { multiple: 'true' });

  const sendBtn = btnSm('is-primary rc-send-btn', '发送', () => handlers.onSendDraft?.());
  const cancelBtn = btnSm('is-danger rc-cancel-btn', '停止', () => handlers.onCancelConvo?.());
  const composerRow = div('rc-composer-row', draftInput, sendBtn, cancelBtn);
  const slashBar = div('rc-slash-bar rc-hidden');
  const mediaStrip = div('rc-media-strip rc-hidden');
  const modelPopover = div('rc-model-popover rc-hidden');
  const contextPopover = div('rc-ctx-popover rc-hidden');
  const attachPopover = div('rc-attach-popover rc-hidden');
  const composerFooter = div('rc-composer-footer');

  const composerCard = div('rc-composer-card', modelPopover, contextPopover, attachPopover, mediaStrip, slashBar, turboWriteLabel, composerRow, composerFooter, mediaCameraInput, mediaImageInput, mediaFileInput);
  const bottomDock = el('footer', { className: 'rc-bottom-dock is-composer' }, div('rc-composer-shell', stepPlanBar, codexQueueBar, resumeBanner, opusBanner, actionBanner, composerCard));

  const detail = el('section', { className: 'rc-detail' }, detailHead, roleBanner, timelineWrap, bottomDock);
  const overviewPane = el('aside', { className: 'rc-overview' });

  const navChatsBtn = btn('rc-mobile-nav-btn', '会话', () => handlers.onSwitchMobileTab?.('chats'));
  const navApprovalsBadge = span('rc-nav-badge rc-hidden', '0');
  const navApprovalsBtn = btn('rc-mobile-nav-btn', null, () => handlers.onSwitchMobileTab?.('approvals'), null, span('', '收件箱'), navApprovalsBadge);
  const navOverviewBtn = btn('rc-mobile-nav-btn', '概览', () => handlers.onSwitchMobileTab?.('overview'));
  const mobileNav = el('nav', { className: 'rc-mobile-nav', 'aria-label': '移动端主导航' }, navChatsBtn, navApprovalsBtn, navOverviewBtn);

  const newChatModal = div('rc-new-chat-host rc-hidden');
  const convoActionModal = div('rc-modal-backdrop rc-convo-sheet-backdrop rc-hidden');
  const viewerDrawer = div('rc-viewer-host rc-hidden');
  const main = el('main', { className: 'rc-main' }, sidebar, detail, overviewPane);
  rootEl.append(topbar, moreMenu, noticeBar, studioStrip, projectsDrawer, main, mobileNav, newChatModal, convoActionModal, viewerDrawer);

  return {
    topbar,
    moreMenu,
    brandDot,
    brandTitle,
    engineBadge,
    detailEngineBadge,
    wsPill,
    noticeBar,
    studioStrip,
    projectsDrawer,
    roleBanner,
    roleBannerText,
    roleBannerPill,
    stepPlanBar,
    codexQueueBar,
    resumeBanner,
    opusBanner,
    actionBanner,
    composerCard,
    modelPopover,
    contextPopover,
    attachPopover,
    mediaStrip,
    mediaCameraInput,
    mediaImageInput,
    mediaFileInput,
    composerFooter,
    turboWriteLabel,
    turboWriteText,
    turboWriteCheckbox,
    composerRow,
    slashBar,
    draftInput,
    sendBtn,
    cancelBtn,
    searchInput,
    newChatBtn,
    newChatModal,
    convoActionModal,
    viewerDrawer,
    filterRow,
    groupRow,
    projFilterRow,
    sidebarList,
    sidebarProjects,
    detailTitle,
    detailSub,
    timeline,
    scrollFab,
    overviewPane,
    sidebar,
    mobileNav,
    navChatsBtn,
    navApprovalsBtn,
    navApprovalsBadge,
    navOverviewBtn,
  };
}

export function renderSidebarProjectsBar(refs, state, { onSelectProject } = {}) {
  if (!refs?.sidebarProjects) return;
  clearNode(refs.sidebarProjects);
  const projects = Array.isArray(state.studioOverview?.projects) ? state.studioOverview.projects : [];
  if (projects.length === 0) {
    refs.sidebarProjects.classList.add('rc-hidden');
    return;
  }
  refs.sidebarProjects.classList.remove('rc-hidden');
  refs.sidebarProjects.appendChild(
    el('button', {
      type: 'button',
      className: 'rc-chip',
      'aria-pressed': !state.selectedProjectId ? 'true' : 'false',
      text: '全部项目',
      onClick: () => onSelectProject?.(''),
    })
  );
  for (const proj of pinnedProjectsFirst(projects, state.pinnedProjectIds)) {
    const active = state.selectedProjectId === proj.id;
    refs.sidebarProjects.appendChild(
      el('button', {
        type: 'button',
        className: 'rc-chip',
        'aria-pressed': active ? 'true' : 'false',
        text: proj.name || 'Project',
        onClick: () => onSelectProject?.(active ? '' : proj.id),
      })
    );
  }
}
