import fs from 'node:fs';
import path from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../shared/fs-paths.mjs';
import {
  findCreatedCodexProject, isBlockedSystemDir, isPathInsideDir, isUncOrDevicePath, normalizeProject,
  toCount, validateCreateProjectInput,
} from './codex-normalizer.mjs';

export function createCodexProjects({
  cdpClient, diskFallback, projectsById, capabilities, localProjectsFile, requestProjectList, syncProjectIndex,
  ensureOnline, requireDesktop, emitDelta, isMethodMissing, fail, makeId, now,
}) {
  let projectsFetchPromise = null;
  const desktopSidebarProjectsById = new Map(), desktopSidebarProjectsByLabel = new Map();
  // Desktop IDs can be legacy IDs. Compare desktop snapshots to each other.
  let sidebarMembership = null, sidebarRevision = 0;
  const membershipOf = (rows) => JSON.stringify(rows.map(p => JSON.stringify([p?.id, p?.label])).sort());
  function updateDesktopSidebarProjects(sidebarProjects) {
    if (!Array.isArray(sidebarProjects)) return false;
    sidebarMembership ??= membershipOf(sidebarProjects);
    const gs = diskFallback.readGlobalState(projectsById);
    const legacyToApp = gs.legacyToApp instanceof Map ? gs.legacyToApp : new Map();
    desktopSidebarProjectsById.clear();
    desktopSidebarProjectsByLabel.clear();
    sidebarProjects.forEach((entry, idx) => {
      if (!entry || typeof entry !== 'object') return;
      const rawId = String(entry.id || '').trim(), label = String(entry.label || '').trim();
      const item = {
        id: rawId, appId: rawId ? (legacyToApp.get(rawId) || rawId) : '', label, collapsed: Boolean(entry.collapsed),
        visibleCount: toCount(entry.visibleCount), firstThreadId: String(entry.firstThreadId || ''),
        hasShowMore: Boolean(entry.hasShowMore), hasShowLess: Boolean(entry.hasShowLess),
        showMoreLabel: String(entry.showMoreLabel || '').trim(),
        order: Number.isFinite(Number(entry.order)) ? Math.floor(Number(entry.order)) : idx,
      };
      if (item.appId) desktopSidebarProjectsById.set(item.appId, item);
      if (rawId && rawId !== item.appId) desktopSidebarProjectsById.set(rawId, item);
      if (label) {
        if (!desktopSidebarProjectsByLabel.has(label)) desktopSidebarProjectsByLabel.set(label, item);
        const lower = label.toLowerCase();
        if (!desktopSidebarProjectsByLabel.has(lower)) desktopSidebarProjectsByLabel.set(lower, item);
      }
    });
    return true;
  }
  function sidebarEntry(id, legacy, label) {
    return (id && desktopSidebarProjectsById.get(id)) || (legacy && desktopSidebarProjectsById.get(legacy))
      || (label && (desktopSidebarProjectsByLabel.get(label) || desktopSidebarProjectsByLabel.get(label.toLowerCase()))) || null;
  }
  function enrichProjectSidebarState(proj, gs = diskFallback.readGlobalState(projectsById)) {
    if (!proj || typeof proj !== 'object') return proj;
    const { collapsed: _c, firstThreadId: _first, visibleLimit: _vl, expandedMore: _em, showMoreLabel: _sm, sidebarOrder: _so, hasShowMore: _hm, hasShowLess: _hl, ...base } = proj;
    const pid = String(base.id || '').trim(), pname = String(base.name || '').trim();
    const metaLegacy = String(base.metadata?.legacyProjectId || base.metadata?.legacyId || '').trim();
    const live = sidebarEntry(pid, metaLegacy, pname);
    const expanded = gs?.expandedByProjectId instanceof Map ? gs.expandedByProjectId : null;
    const gsKey = [pid, metaLegacy, pname].find((k) => k && expanded?.has(k)), out = { ...base };
    if (live) {
      out.collapsed = Boolean(live.collapsed);
      out.sidebarOrder = live.order;
      out.hasShowMore = !out.collapsed && Boolean(live.hasShowMore);
      out.hasShowLess = !out.collapsed && Boolean(live.hasShowLess);
      if (!out.collapsed) {
        if (live.firstThreadId) out.firstThreadId = live.firstThreadId;
        if (live.hasShowMore) {
          out.expandedMore = false;
          if (live.visibleCount > 0) out.visibleLimit = live.visibleCount;
          if (live.showMoreLabel) out.showMoreLabel = live.showMoreLabel;
        } else if (live.visibleCount > 0 || live.hasShowLess) {
          out.expandedMore = true;
        }
      }
    } else if (gsKey) {
      out.collapsed = !expanded.get(gsKey);
    } else if (typeof proj.collapsed === 'boolean') {
      out.collapsed = proj.collapsed;
    }
    return out;
  }
  function enrichProjects(list) {
    const gs = diskFallback.readGlobalState(projectsById);
    return (Array.isArray(list) ? list : []).map((p) => enrichProjectSidebarState(p, gs));
  }
  function publishSidebarProjects(sidebarProjects) {
    if (Array.isArray(sidebarProjects)) updateDesktopSidebarProjects(sidebarProjects);
    const baseList = projectsById.size > 0 ? Array.from(projectsById.values()) : (diskFallback.listProjects().projects || []);
    const projects = enrichProjects(baseList);
    if (projects.length > 0) syncProjectIndex(projects);
    emitDelta('codex_projects', { projects });
    return projects;
  }
  async function handleSidebarChange(rows) {
    const membership = membershipOf(rows);
    if (membership === sidebarMembership) {
      publishSidebarProjects(rows);
      return;
    }
    sidebarMembership = membership;
    const revision = ++sidebarRevision;
    updateDesktopSidebarProjects(rows);
    // An in-flight request may predate the mutation. Only the latest change needs a follow-up.
    if (projectsFetchPromise) await projectsFetchPromise.catch(() => {});
    if (revision !== sidebarRevision) return;
    try {
      const { projects } = await listProjects();
      if (revision === sidebarRevision) emitDelta('codex_projects', { projects });
    } catch {
      if (revision === sidebarRevision) {
        sidebarMembership = null;
        publishSidebarProjects();
      }
    }
  }
  async function desktopProjects() {
    const [projects, ui] = await Promise.allSettled([
      capabilities.projectsApi ? requestProjectList(100) : null, cdpClient.inspectDesktopUi(),
    ]);
    updateDesktopSidebarProjects(ui.value?.sidebarProjects);
    if (projects.status === 'fulfilled' && Array.isArray(projects.value?.data))
      return projects.value.data.map(normalizeProject).sort((a, b) => a.position - b.position);
    if (projects.status === 'rejected') throw projects.reason;
    return capabilities.projectsApi ? [] : null;
  }
  async function listProjects() {
    if (!(await ensureOnline())) {
      const diskRes = diskFallback.listProjects(), list = enrichProjects(diskRes.projects || []);
      syncProjectIndex(list);
      return { ...diskRes, projects: list, source: 'disk', hostAttached: false };
    }
    if (projectsFetchPromise) return projectsFetchPromise;
    projectsFetchPromise = (async () => {
      try {
        const raw = await desktopProjects();
        if (raw) {
          const list = enrichProjects(raw);
          syncProjectIndex(list);
          return { ok: true, source: 'cdp', hostAttached: true, projects: list, projectsApi: true };
        }
      } catch (err) {
        if (!isMethodMissing(err)) throw err;
        capabilities.projectsApi = false;
      }
      const saved = readJsonSafe(localProjectsFile, { projects: [] });
      const rawList = [...(diskFallback.listProjects().projects || []), ...(Array.isArray(saved?.projects) ? saved.projects : []).map((p, i) => normalizeProject(p, i))];
      const list = enrichProjects(rawList);
      syncProjectIndex(list);
      return { ok: true, source: 'cdp', hostAttached: true, projects: list, projectsApi: false };
    })().finally(() => { projectsFetchPromise = null; });
    return projectsFetchPromise;
  }
  async function createProject(args = {}) {
    await requireDesktop();
    const v = validateCreateProjectInput(args);
    if (!v.ok) throw fail(v.error);
    if (isUncOrDevicePath(v.rawFolder)) throw fail('folder_path_forbidden');
    const baseAbs = path.resolve(v.rawFolder);
    if (isBlockedSystemDir(baseAbs)) throw fail('folder_path_forbidden');
    const resolveAncestorReal = (absPath) => {
      const suffix = [];
      let cur = path.resolve(absPath);
      while (cur && cur !== path.dirname(cur)) {
        try {
          const st = fs.lstatSync(cur);
          if (st.isSymbolicLink()) return null;
          const realCur = fs.realpathSync(cur);
          return suffix.length ? path.join(realCur, ...suffix.reverse()) : realCur;
        } catch (err) {
          if (err?.code !== 'ENOENT') return null;
          suffix.push(path.basename(cur));
          cur = path.dirname(cur);
        }
      }
      return path.resolve(absPath);
    };
    const baseReal = resolveAncestorReal(baseAbs);
    if (!baseReal || isBlockedSystemDir(baseReal)) throw fail('folder_path_forbidden');
    const targetPath = v.rawSub ? path.join(baseReal, v.rawSub) : baseReal;
    if (v.rawSub && !isPathInsideDir(baseReal, targetPath)) throw fail('folder_path_forbidden');
    const targetResolved = resolveAncestorReal(targetPath);
    if (!targetResolved || isBlockedSystemDir(targetResolved)) throw fail('folder_path_forbidden');
    fs.mkdirSync(targetPath, { recursive: true });
    const realTarget = fs.realpathSync(targetPath);
    if (isBlockedSystemDir(realTarget)) throw fail('folder_path_forbidden');
    let project = null;
    if (typeof cdpClient.createLocalProject === 'function') {
      const localRes = await cdpClient.createLocalProject({ name: v.cleanName, sources: [realTarget], timeoutMs: 60_000 });
      if (localRes?.canceled) throw fail('project_creation_canceled');
      if (localRes?.timeout) throw fail('project_consent_timeout');
      if (localRes?.ok) {
        const legacyId = String(localRes.legacyProjectId || '').trim();
        let projects = [];
        for (let i = 0; i < 6; i += 1) {
          if (i > 0) await new Promise((r) => setTimeout(r, 180));
          diskFallback.invalidateGlobalStateCache?.();
          const rawList = await desktopProjects().catch(() => null) || [...projectsById.values()];
          const gs = diskFallback.readGlobalState(projectsById);
          const appId = legacyId ? (gs.legacyToApp.get(legacyId) || '') : '';
          projects = enrichProjects(rawList);
          project = findCreatedCodexProject(projects, { legacyProjectId: legacyId, appProjectId: appId, rootPath: realTarget, name: v.cleanName });
          if (project && Number.isFinite(Number(project.sidebarOrder))) break;
        }
        if (!project) {
          const fallbackRaw = normalizeProject({ id: legacyId || makeId('proj'), name: v.cleanName, roots: [{ path: realTarget }], metadata: legacyId ? { legacyProjectId: legacyId } : {}, createdAt: now(), updatedAt: now() });
          project = enrichProjectSidebarState(fallbackRaw);
          projects = [project, ...projects.filter((p) => p?.id !== project.id)];
        }
        syncProjectIndex(projects);
        emitDelta('codex_projects', { projects });
        return { ok: true, project, projects, via: 'desktop' };
      }
      if (localRes && !localRes.unsupported) throw fail(localRes.error || 'create_local_project_failed');
    }
    const key = args.idempotencyKey || makeId('proj');
    try {
      const res = await cdpClient.rpc('project/create', { idempotencyKey: key, name: v.cleanName, roots: [{ path: realTarget }] }, { timeoutMs: 8000 });
      project = normalizeProject(res?.project || { id: key, name: v.cleanName, roots: [{ path: realTarget }] });
    } catch (err) {
      if (!isMethodMissing(err)) throw err;
      capabilities.projectsApi = false;
      const saved = readJsonSafe(localProjectsFile, { projects: [] });
      const list = Array.isArray(saved?.projects) ? saved.projects : [];
      project = normalizeProject({ id: makeId('proj'), name: v.cleanName, roots: [{ path: realTarget }], createdAt: now(), updatedAt: now() });
      list.push(project);
      writeJsonAtomic(localProjectsFile, { projects: list }, { mode: 0o600, dirMode: 0o700 });
    }
    projectsById.set(project.id, project);
    const projects = publishSidebarProjects();
    return { ok: true, project, projects, via: 'rpc' };
  }
  let sidebarStateChain = Promise.resolve();
  async function setProjectSidebarState({ projectId = '', projectLabel = '', collapsed, expandedMore } = {}) {
    const pid = typeof projectId === 'string' ? projectId.trim() : '', reqLabel = typeof projectLabel === 'string' ? projectLabel.trim() : '';
    const hasCollapsed = typeof collapsed === 'boolean', hasExpandedMore = typeof expandedMore === 'boolean';
    if ((!pid && !reqLabel) || (!hasCollapsed && !hasExpandedMore)) throw fail('invalid_project_state_params');
    const run = async () => {
      await requireDesktop();
      if ((pid && !projectsById.has(pid)) || projectsById.size === 0) await listProjects().catch(() => {});
      const gs = diskFallback.readGlobalState(projectsById);
      let legacyProjectId = '';
      if (pid) {
        const l2a = gs?.legacyToApp instanceof Map ? gs.legacyToApp : null;
        if (l2a) {
          for (const [lid, aid] of l2a.entries()) { if (aid === pid) { legacyProjectId = lid; break; } }
          if (!legacyProjectId && l2a.has(pid)) legacyProjectId = pid;
        }
        if (!legacyProjectId) {
          const meta = projectsById.get(pid)?.metadata;
          legacyProjectId = String(meta?.legacyProjectId || meta?.legacyId || '').trim() || pid;
        }
      }
      const label = String(reqLabel || (pid ? projectsById.get(pid)?.name : '') || '').trim();
      const prevSnap = sidebarEntry(pid, legacyProjectId, label);
      const res = await cdpClient.setSidebarProjectState({ projectId: pid, legacyProjectId, label, ...(hasCollapsed ? { collapsed } : {}), ...(hasExpandedMore ? { expandedMore } : {}) });
      if (!res || res.ok === false) throw fail(res?.error || 'set_sidebar_project_state_failed');
      const matchEntry = (e) => {
        if (!e || typeof e !== 'object') return false;
        const eid = String(e.id || '').trim(), elbl = String(e.label || '').trim();
        return (eid && (eid === pid || eid === legacyProjectId)) || (elbl && label && elbl.toLowerCase() === label.toLowerCase());
      };
      const isDomChanged = (e) => Boolean(e && prevSnap && (
        Boolean(e.collapsed) !== prevSnap.collapsed || toCount(e.visibleCount) !== prevSnap.visibleCount || Boolean(e.hasShowMore) !== prevSnap.hasShowMore
      ));
      let ui = null;
      const maxPolls = res.matched === false || (res.clickedCollapse === false && res.clickedMore === false) ? 1 : 4;
      for (let i = 0; i < maxPolls; i += 1) {
        await new Promise((r) => setTimeout(r, 80));
        const nextUi = await cdpClient.inspectDesktopUi().catch(() => null);
        if (nextUi) ui = nextUi;
        if (!prevSnap || isDomChanged((Array.isArray(ui?.sidebarProjects) ? ui.sidebarProjects : []).find(matchEntry))) break;
      }
      const projects = publishSidebarProjects(Array.isArray(ui?.sidebarProjects) ? ui.sidebarProjects : res?.sidebarProjects);
      return { ok: true, matched: Boolean(res?.matched), collapsed, expandedMore, projects };
    };
    const p = sidebarStateChain.then(run, run);
    sidebarStateChain = p.catch(() => {});
    return p;
  }
  function resetSidebar() {
    desktopSidebarProjectsById.clear();
    desktopSidebarProjectsByLabel.clear();
    sidebarMembership = null;
    sidebarRevision++;
    projectsFetchPromise = null;
  }
  return { listProjects, createProject, setProjectSidebarState, handleSidebarChange,
    updateDesktopSidebarProjects, enrichProjects, resetSidebar };
}
