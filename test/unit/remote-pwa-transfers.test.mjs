import test from 'node:test';
import assert, { equal, deepEqual, match, ok as check } from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createViewerController, createInitialViewerState, renderViewerDrawer, resolveGitScopeFromState } from '../../remote/pwa/src/viewer-drawer.mjs';
import { makeHarness } from '../helpers/codex-pwa-fixtures.mjs';
import { downloadRemoteFile, MAX_NON_IMAGE_UPLOAD_BYTES, composeTextWithUploadedFiles, formatAttachmentSize, isInlineImageFile, uploadNonImageAttachment } from '../../remote/pwa/src/file-transfer.mjs';
import crypto from 'node:crypto';
import { createAuthManager } from '../../remote/gateway/auth.mjs';
import { writePairing } from '../../remote/gateway/config.mjs';
import { mountPwa, query, queryAll, withDomGlobals } from '../helpers/dom.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';
import { attachDraftFiles } from '../../remote/pwa/src/session-engine.mjs';
import { setTimeout as delay } from 'node:timers/promises';

function browser(t) {
  return mountPwa(
    t, undefined, { url: 'https://agy.example.test/' },
    { navigator: { userAgent: 'Mozilla/5.0 (iPhone)', clipboard: { writeText: async () => {} } }, fetch: globalThis.fetch, crypto: globalThis.crypto, indexedDB: globalThis.indexedDB }
  ).window.document;
}

async function flushMicrotasks(ticks = 6) { for (let i = 0; i < ticks; i += 1) { await Promise.resolve(); } await delay(0); }

test('Gateway watcher.bind & watcher-only ECDSA P-256 hello handshake', async () => {
  const crypto = await import('node:crypto'); const { createAuthManager } = await import('../../remote/gateway/auth.mjs');
  const { writeDevices } = await import('../../remote/gateway/config.mjs'); const tmpDir = makeTempDir('agy-watcher-auth-');
  try {
    const primary = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }); const watcher = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const primaryPub = primary.publicKey.export({ format: 'jwk' }); const watcherPub = watcher.publicKey.export({ format: 'jwk' }); const deviceId = 'dev-watcher-test-1';
    writeDevices([{ deviceId, deviceName: 'Test Android', role: 'steer', publicKeyJwk: { kty: primaryPub.kty, crv: primaryPub.crv, x: primaryPub.x, y: primaryPub.y }, pairedAt: Date.now() }], { remoteDir: tmpDir });
    const auth = createAuthManager({ remoteDir: tmpDir }); const c1 = auth.issueChallenge('k1');
    const sig1 = crypto.sign('sha256', Buffer.from(`maga-remote/1:hello:${c1.nonce}:${deviceId}:0:`, 'utf8'), { key: watcher.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    const r1 = auth.verifyHello({ type: 'hello', protocol: 'maga-remote/1', deviceId, nonce: c1.nonce, signature: sig1, lastSeq: 0, lastEpoch: '', watcher: true }, { clientKey: 'k1' });
    equal(r1.ok, false); equal(r1.error, 'watcher_not_bound'); const badBind = await auth.bindWatcherKey(deviceId, watcher.privateKey.export({ format: 'jwk' }));
    equal(badBind.ok, false); const okBind = await auth.bindWatcherKey(deviceId, { kty: watcherPub.kty, crv: watcherPub.crv, x: watcherPub.x, y: watcherPub.y }); equal(okBind.ok, true);
    const c2 = auth.issueChallenge('k2');
    const sig2 = crypto.sign('sha256', Buffer.from(`maga-remote/1:hello:${c2.nonce}:${deviceId}:0:`, 'utf8'), { key: watcher.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    const r2 = auth.verifyHello({ type: 'hello', protocol: 'maga-remote/1', deviceId, nonce: c2.nonce, signature: sig2, lastSeq: 0, lastEpoch: '', watcher: true }, { clientKey: 'k2' });
    equal(r2.ok, true); equal(r2.watcherOnly, true); equal(r2.device.deviceId, deviceId);
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('files-bridge: host dir browsing, native project creation, sandboxed download & upload target prep', async () => {
  const filesBridge = await import('../../core/daemon/remote/files-bridge.mjs'); const tmpRoot = makeTempDir('agy-files-bridge-');
  const projectsDir = path.join(tmpRoot, 'native-projects'); const brainDir = path.join(tmpRoot, 'brain'); const workDir = path.join(tmpRoot, 'workspace');
  const gitRepoDir = path.join(workDir, 'alpha-repo'); const cid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'; const convoBrainDir = path.join(brainDir, cid);
  fs.mkdirSync(projectsDir, { recursive: true }); fs.mkdirSync(path.join(gitRepoDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(gitRepoDir, '.git', 'HEAD'), 'ref: refs/heads/develop\n', 'utf8'); fs.mkdirSync(convoBrainDir, { recursive: true });
  fs.writeFileSync(path.join(gitRepoDir, 'report.pdf'), Buffer.from('%PDF-1.4 demo')); fs.writeFileSync(path.join(gitRepoDir, '.env'), 'SECRET=123\n', 'utf8');
  fs.writeFileSync(path.join(convoBrainDir, 'chart.png'), Buffer.from([137, 80, 78, 71])); const outsideFile = path.join(tmpRoot, 'outside.txt');
  fs.writeFileSync(outsideFile, 'nope', 'utf8');
  try {
    const listed = filesBridge.listHostDirectories({ dirPath: workDir }, { homeDir: tmpRoot, nativeProjectsDir: projectsDir, authorizedDirs: [gitRepoDir] }); equal(listed.ok, true);
    equal(listed.entries.length, 1); equal(listed.entries[0].name, 'alpha-repo'); equal(listed.entries[0].isGitRepo, true);
    const created = filesBridge.createHostProject({ name: 'My New App', folderPath: workDir, createSubdir: 'my-new-app' }, { homeDir: tmpRoot, nativeProjectsDir: projectsDir });
    equal(created.ok, true); equal(created.project.name, 'My New App'); equal(fs.existsSync(path.join(workDir, 'my-new-app')), true);
    const jsonPath = path.join(projectsDir, `${created.project.id}.json`); equal(fs.existsSync(jsonPath), true); const saved = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    equal(saved.id, created.project.id); equal(saved.name, 'My New App'); match(saved.projectResources.resources[0].gitFolder.folderUri, /^file:\/\//i);
    const dlBrain = filesBridge.resolveDownloadableFile({ cascadeId: cid, filePath: path.join(convoBrainDir, 'chart.png') }, { homeDir: tmpRoot, brainDir, nativeProjectsDir: projectsDir, authorizedDirs: [gitRepoDir] });
    equal(dlBrain.ok, true); equal(dlBrain.scope, 'brain'); equal(dlBrain.fileName, 'chart.png');
    equal(dlBrain.mimeType, 'image/png');
    const dlProj = filesBridge.resolveDownloadableFile({ cascadeId: cid, filePath: `file:///${gitRepoDir.replace(/\\/g, '/')}/report.pdf` }, { homeDir: tmpRoot, brainDir, nativeProjectsDir: projectsDir, authorizedDirs: [gitRepoDir] });
    equal(dlProj.ok, true); equal(dlProj.scope, 'project'); equal(dlProj.mimeType, 'application/pdf');
    const dlHost = filesBridge.resolveDownloadableFile({ cascadeId: cid, filePath: outsideFile }, { homeDir: tmpRoot, brainDir, nativeProjectsDir: projectsDir, authorizedDirs: [gitRepoDir] });
    equal(dlHost.ok, true); equal(dlHost.scope, 'host'); equal(dlHost.fileName, 'outside.txt');
    const apk = path.join(gitRepoDir, 'release.apk'); fs.writeFileSync(apk, '');
    const resolveApk = () => filesBridge.resolveDownloadableFile({ filePath: apk }, { homeDir: tmpRoot, authorizedDirs: [gitRepoDir] }); fs.truncateSync(apk, 500 * 1024 * 1024);
    equal(resolveApk().bytes, 500 * 1024 * 1024); fs.truncateSync(apk, 500 * 1024 * 1024 + 1); assert.throws(resolveApk, /file_too_large/);
    assert.throws(() => filesBridge.resolveDownloadableFile({ cascadeId: cid, filePath: path.join(gitRepoDir, '.env') }, { homeDir: tmpRoot, brainDir, nativeProjectsDir: projectsDir, authorizedDirs: [gitRepoDir] }), /file_path_forbidden/);
    const sysSample = process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/hosts';
    if (fs.existsSync(sysSample)) {
      assert.throws(() => filesBridge.resolveDownloadableFile({ cascadeId: cid, filePath: sysSample }, { homeDir: tmpRoot, brainDir, nativeProjectsDir: projectsDir, authorizedDirs: [gitRepoDir] }), /file_path_forbidden/);
    }
    const up1 = filesBridge.prepareUploadTarget({ cascadeId: cid, fileName: '../../evil:name?.pdf', mimeType: 'application/pdf', sizeBytes: 1024 }, { brainDir }); equal(up1.ok, true);
    equal(up1.fileName, 'evil_name_.pdf'); check(up1.destPath.includes(path.join(cid, 'uploads'))); fs.writeFileSync(up1.destPath, 'occupied');
    const up2 = filesBridge.prepareUploadTarget({ cascadeId: cid, fileName: 'evil_name_.pdf', mimeType: 'application/pdf', sizeBytes: 1024 }, { brainDir });
    assert.notEqual(up2.destPath, up1.destPath);
    assert.throws(() => filesBridge.prepareUploadTarget({ cascadeId: cid, fileName: 'huge.zip', sizeBytes: 40 * 1024 * 1024 }, { brainDir }), /invalid_upload_size/);
    const fakeHome = path.join(tmpRoot, 'fake-home'); fs.mkdirSync(path.join(fakeHome, '.gemini'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.config', 'gh'), { recursive: true }); fs.mkdirSync(path.join(fakeHome, 'Library', 'Keychains'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, 'AppData', 'Roaming'), { recursive: true }); fs.mkdirSync(path.join(fakeHome, 'Workspace'), { recursive: true });
    const homeList = filesBridge.listHostDirectories({ dirPath: fakeHome }, { homeDir: fakeHome, nativeProjectsDir: projectsDir }); equal(homeList.canCreateHere, false);
    deepEqual(homeList.entries.map((e) => e.name), ['Workspace']);
    for (const badDir of [path.join(fakeHome, '.gemini'), path.join(fakeHome, '.config'), path.join(fakeHome, '.config', 'gh'), path.join(fakeHome, 'Library'), path.join(fakeHome, 'AppData')]) {
      assert.throws(() => filesBridge.listHostDirectories({ dirPath: badDir }, { homeDir: fakeHome }), /dir_path_forbidden/);
      assert.throws(() => filesBridge.createHostProject({ name: 'Evil', folderPath: badDir }, { homeDir: fakeHome, nativeProjectsDir: projectsDir }), /folder_path_forbidden/);
    }
    assert.throws(() => filesBridge.createHostProject({ name: 'EvilRoot', folderPath: fakeHome }, { homeDir: fakeHome, nativeProjectsDir: projectsDir }), /folder_path_forbidden/);
    const homeParent = path.dirname(fakeHome); const parentList = filesBridge.listHostDirectories({ dirPath: homeParent }, { homeDir: fakeHome, nativeProjectsDir: projectsDir });
    equal(parentList.canCreateHere, false);
    assert.throws(() => filesBridge.createHostProject({ name: 'EvilAncestor', folderPath: homeParent }, { homeDir: fakeHome, nativeProjectsDir: projectsDir }), /folder_path_forbidden/);
    const dotSecretFile = path.join(fakeHome, '.config', 'gh', 'hosts.yml'); fs.writeFileSync(dotSecretFile, 'token: test\n', 'utf8');
    assert.throws(() => filesBridge.resolveDownloadableFile({ filePath: dotSecretFile }, { homeDir: fakeHome, brainDir, nativeProjectsDir: projectsDir, authorizedDirs: [homeParent] }), /file_path_forbidden/);
    assert.throws(() => filesBridge.createHostProject({ name: 'EvilDot', folderPath: fakeHome, createSubdir: '.hidden' }, { homeDir: fakeHome, nativeProjectsDir: projectsDir }), /invalid_subdir_name/);
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});

test('Markdown carousel & inline images render real <img> in Artifacts/FilePreview with retry, zoom preview, and back-to-doc return', async t => {
  const { renderSafeMarkdown } = await import('../../remote/pwa/src/timeline-markdown.mjs');
  const { createInitialViewerState, createViewerController } = await import('../../remote/pwa/src/viewer-drawer.mjs');
  const { clearInlineImageCache } = await import('../../remote/pwa/src/file-transfer.mjs'); clearInlineImageCache(); mountPwa(t, '<div id="root"></div><div id="viewer"></div>');
  try {
    const resolvedPaths = []; const previewCalls = []; let failOnce = true;
    const sampleDataImg = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const md = [
      '````carousel', '![#9 强化装备页面美化（Q-545FE2573B）](C:/Users/demo/.gemini/antigravity/brain/77441326/equip.jpg)', '<!-- slide -->',
      '![#6 寻宝三按钮等大对齐](C:/Users/demo/.gemini/antigravity/brain/77441326/hunt.jpg)', '<!-- slide -->', '![相对路径图](./sub/pic.webp)', '````', '', '![内联图](' + sampleDataImg + ')',
      '![外链图](https://example.com/pic.png)', '![矢量图](C:/Users/demo/icon.svg)'
    ].join('\n');
    const root = renderSafeMarkdown(md, {
      baseDir: 'C:\\repo\\docs', eagerImages: true,
      resolveImageUrl: async (fp) => { resolvedPaths.push(fp); if (fp.endsWith('hunt.jpg') && failOnce) { failOnce = false; throw new Error('ticket_expired'); } return sampleDataImg; },
      onPreviewFile: (fp, label) => previewCalls.push({ fp, label }), onDownloadFile: () => {}
    });
    document.getElementById('root').appendChild(root); await delay(25); const carousel = query(root, '.rc-md-carousel');
    check(carousel); equal(queryAll(carousel, '.rc-md-carousel-slide').length, 3); equal(query(carousel, '.rc-md-carousel-count')?.textContent, '1 / 3');
    const navBtns = queryAll(carousel, '.rc-md-carousel-nav'); equal(navBtns[0].disabled, true); equal(navBtns[1].disabled, false);
    navBtns[1].click(); equal(query(carousel, '.rc-md-carousel-count')?.textContent, '2 / 3'); equal(navBtns[0].disabled, false);
    const slide1Fig = queryAll(carousel, '.rc-md-carousel-slide')[0].querySelector('.rc-md-img-figure'); equal(slide1Fig?.getAttribute('data-state'), 'loaded');
    equal(slide1Fig?.querySelector('img.rc-md-img')?.getAttribute('src'), sampleDataImg); equal(slide1Fig?.querySelector('.rc-md-img-cap-text')?.textContent, '#9 强化装备页面美化（Q-545FE2573B）');
    const slide2Fig = queryAll(carousel, '.rc-md-carousel-slide')[1].querySelector('.rc-md-img-figure'); equal(slide2Fig?.getAttribute('data-state'), 'error');
    query(slide2Fig, '[data-act="retry"]').click(); await delay(20); equal(slide2Fig?.getAttribute('data-state'), 'loaded');
    check(resolvedPaths.includes('C:\\repo\\docs\\sub\\pic.webp')); query(slide1Fig, '.rc-md-img-stage').click(); equal(previewCalls.length, 1);
    equal(previewCalls[0].fp, 'C:/Users/demo/.gemini/antigravity/brain/77441326/equip.jpg'); const pills = Array.from(queryAll(root, '.rc-md-img-pill')); equal(pills.length, 1);
    equal(queryAll(root, 'img.rc-md-img').length, 4); const host = document.getElementById('viewer');
    const state = { selectedId: '77441326-0fde-4a23-a9ce-53577acbbcff', hostAttached: true, wsStatus: 'connected', viewer: createInitialViewerState(), studioOverview: { projects: [] } };
    const ticketReqs = [];
    const wsMock = {
      async fetchArtifacts() { return { ok: true, artifacts: [{ name: 'ui_redesign.md', kind: 'doc', sizeBytes: 120 }] }; },
      async readArtifact() {
        return {
          ok: true, name: 'ui_redesign.md', kind: 'doc', sizeBytes: 120,
          content: '````carousel\n![设计图1](C:/Users/demo/.gemini/antigravity/brain/77441326/a.jpg)\n<!-- slide -->\n![设计图2](C:/Users/demo/.gemini/antigravity/brain/77441326/b.jpg)\n````'
        };
      },
      async requestDownloadTicket(opts) { ticketReqs.push(opts); return { ok: true, url: sampleDataImg }; }
    };
    const ctrl = createViewerController({ state, getHostEl: () => host, getWsClient: () => wsMock, canSteer: () => true, onEnterModal: () => {}, onLeaveModal: () => {}, onInsertQuickReply: () => {} });
    await ctrl.openArtifacts(state.selectedId, 'ui_redesign.md'); await delay(30); check(query(host, '.rc-viewer-md .rc-md-carousel'));
    check(query(host, '.rc-viewer-md img.rc-md-img')); check(ticketReqs.some((r) => r.inline === true && r.filePath.endsWith('a.jpg')));
    query(host, '.rc-viewer-md .rc-md-img-stage').click(); await delay(30); equal(state.viewer.tab, 'file');
    equal(state.viewer.filePreview?.kind, 'image'); const backBtn = query(host, '.rc-vf-back'); check(backBtn);
    backBtn.click(); equal(state.viewer.tab, 'artifacts'); check(query(host, '.rc-viewer-md .rc-md-carousel'));
  } finally { clearInlineImageCache(); }
});

test('PWA file-transfer helpers & timeline file:/// download buttons', async t => {
  const ft = await import('../../remote/pwa/src/file-transfer.mjs'); const tl = await import('../../remote/pwa/src/timeline-view.mjs');
  equal(ft.isInlineImageFile({ name: 'a.png', type: 'image/png' }), true); equal(ft.isInlineImageFile({ name: 'doc.pdf', type: 'application/pdf' }), false);
  equal(ft.formatAttachmentSize(1536), '2 KB');
  const composed = ft.composeTextWithUploadedFiles('请帮我分析这份报表', [{ name: 'sales.xlsx', sizeBytes: 204800, hostPath: 'C:\\brain\\cid\\uploads\\sales.xlsx' }]);
  match(composed, /请帮我分析这份报表/); match(composed, /\[已上传附件\]/); match(composed, /sales\.xlsx/);
  mountPwa(t, '<div id="md"></div>'); let openedArt = null; let downloadedHref = null;
  const node = tl.renderSafeMarkdown(
    '查看 [plan.md](file:///C:/Users/u/.gemini/antigravity/brain/11111111-1111-4111-8111-111111111111/plan.md) 和 [report.pdf](file:///C:/work/report.pdf)',
    { onOpenArtifact: (cid, name) => { openedArt = `${cid}:${name}`; }, onDownloadFile: (href) => { downloadedHref = href; } }
  );
  const artBtn = query(node, '.rc-md-artifact-link'); const dlBtn = query(node, '.rc-md-file-dl'); check(artBtn);
  check(dlBtn); artBtn.click(); dlBtn.click();
  equal(openedArt, '11111111-1111-4111-8111-111111111111:plan.md'); equal(downloadedHref, 'file:///C:/work/report.pdf');
  const projModal = await import('../../remote/pwa/src/project-modal.mjs'); const createdCalls = [];
  const handle = projModal.openNewProjectModal({
    canWrite: true,
    wsClient: {
      listHostDirs: async () => ({
        ok: true, currentPath: 'C:\\work', parentPath: 'C:\\', canCreateHere: true, roots: [{ label: 'work', path: 'C:\\work' }],
        entries: [{ name: 'demo', path: 'C:\\work\\demo', isGitRepo: true }]
      }),
      createProject: async (p) => { createdCalls.push(p); return { ok: true, project: { id: 'p-1', name: p.name } }; }
    },
    onCreated: () => {}
  });
  check(handle); await delay(15); const backdrop = query(document, '.rc-modal-backdrop.rc-project-modal-overlay');
  check(backdrop); check(query(backdrop, '.rc-modal-card.rc-project-modal')); equal(queryAll(backdrop, '.rc-proj-dir-item').length, 1);
  query(backdrop, '.rc-btn.is-primary').click(); await delay(15); equal(createdCalls.length, 1);
  equal(createdCalls[0].name, 'work'); equal(createdCalls[0].folderPath, 'C:\\work');
});

test('AGY disk-fallback decodes user media & timeline renders compact click-to-preview image chips without auto-preview', async t => {
  const { readConversationSnapshotFromDisk } = await import('../../core/daemon/remote/disk-fallback.mjs');
  const { renderDetailTimeline } = await import('../../remote/pwa/src/timeline-view.mjs'); const tmpDir = makeTempDir('agy-media-'); const cid = '22222222-2222-4222-8222-222222222222';
  const logsDir = path.join(tmpDir, 'brain', cid, '.system_generated', 'logs'); fs.mkdirSync(logsDir, { recursive: true });
  const imgUri1 = `C:/Users/demo/.gemini/antigravity/brain/${cid}/.user_uploaded/uploaded_media_1.webp`;
  const imgUri2 = `C:/Users/demo/.gemini/antigravity/brain/${cid}/.user_uploaded/uploaded_media_2.png`;
  fs.writeFileSync(
    path.join(logsDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-08T01:00:00Z', content: '<USER_REQUEST>\n看下这张图\n</USER_REQUEST>',
        media: [{ mime_type: 'image/webp', uri: imgUri1 }]
      }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-08T01:00:05Z', content: '这是结果图：![效果图](C:\\work\\out.png) 以及 [原图](file:///C:/work/raw.webp)' }),
      JSON.stringify({
        step_index: 2, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-08T01:01:00Z', content: '<USER_REQUEST>\n对比两张图\n</USER_REQUEST>',
        media: [{ mime_type: 'image/webp', uri: imgUri1 }, { mime_type: 'image/png', uri: imgUri2 }]
      })
    ].join('\n') + '\n',
    'utf8'
  );
  mountPwa(t, '<h2 id="t"></h2><div id="s"></div><div id="tl"></div>');
  try {
    const snap = readConversationSnapshotFromDisk(cid, { antigravityDir: tmpDir }); equal(snap.steps.length, 3); equal(snap.steps[0].mediaCount, 1);
    equal(snap.steps[0].images?.[0]?.path, imgUri1); equal(snap.steps[2].mediaCount, 2); equal(snap.steps[2].images?.length, 2);
    const previews = []; const tl = document.getElementById('tl');
    renderDetailTimeline({
      state: { selectedId: cid, conversations: [{ id: cid, title: '图片测试', status: 'IDLE' }], snapshots: new Map([[cid, snap]]), streams: new Map(), hideThinkingProse: true, verboseSteps: false },
      refs: { detailTitle: document.getElementById('t'), detailSub: document.getElementById('s'), timeline: tl }, onSelectConversation: () => {},
      onPreviewFile: (fp, lbl) => previews.push({ fp, lbl })
    });
    equal(queryAll(tl, 'img').length, 0); const badges = queryAll(tl, '.rc-step-media-badge'); equal(badges.length, 2);
    check(badges[0].textContent.includes('附带 1 张图片')); equal(badges[0].classList.contains('is-clickable'), true); badges[0].click();
    equal(previews.at(-1)?.fp, imgUri1); const assistantImgBtns = queryAll(tl, '.rc-step[data-role="assistant"] .rc-img-icon-btn'); equal(assistantImgBtns.length, 2);
    assistantImgBtns[0].click(); equal(previews.at(-1)?.fp, 'C:\\work\\out.png'); assistantImgBtns[1].click();
    equal(previews.at(-1)?.fp, 'file:///C:/work/raw.webp'); check(badges[1].textContent.includes('附带 2 张图片')); const multiChips = queryAll(tl, '.rc-step-img-chips .rc-img-icon-btn');
    equal(multiChips.length, 2); multiChips[1].click(); equal(previews.at(-1)?.fp, imgUri2);
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('Mobile handoff behind a trusted proxy requires a fresh challenge on the new network', async () => {
  const tmpDir = makeTempDir('agy-auth-dual-ip-');
  try {
    const auth = createAuthManager({ remoteDir: tmpDir });
    writePairing({ code: 'DUALIP01', expiresAt: Date.now() + 60_000, role: 'steer', gatewayFingerprint: '' }, { remoteDir: tmpDir });
    const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const pair = await auth.completePairing({ code: 'DUALIP01', deviceName: 'Phone', turboAcknowledged: true, publicKeyJwk: await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey) }, { clientKey: 'trusted-proxy:192.0.2.1' });
    equal(pair.ok, true);
    const signHello = async (nonce) => {
      const payload = `maga-remote/1:hello:${nonce}:${pair.deviceId}:0:`;
      const sig = await crypto.webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, new TextEncoder().encode(payload));
      return { type: 'hello', protocol: 'maga-remote/1', deviceId: pair.deviceId, nonce, signature: Buffer.from(sig).toString('base64url'), lastSeq: 0, lastEpoch: '' };
    };
    const chProxy = auth.issueChallenge('trusted-proxy:192.0.2.1'); const okDual = auth.verifyHello(await signHello(chProxy.nonce), { clientKey: 'trusted-proxy:198.51.100.2' });
    equal(okDual.ok, false); equal(okDual.error, 'invalid_or_expired_nonce'); const retryKey = 'trusted-proxy:198.51.100.2';
    const retry = auth.issueChallenge(retryKey); equal(auth.verifyHello(await signHello(retry.nonce), { clientKey: retryKey }).ok, true);
    const chDirect = auth.issueChallenge('direct:127.0.0.1'); const badDirect = auth.verifyHello(await signHello(chDirect.nonce), { clientKey: 'direct:203.0.113.2' });
    equal(badDirect.ok, false); equal(badDirect.error, 'invalid_or_expired_nonce');
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('file-transfer: helpers, upload validation, auth redirects, abort signal & download flows', async t => {
  equal(isInlineImageFile(null), false); equal(isInlineImageFile({ type: 'IMAGE/JPEG', name: 'x.bin' }), true); equal(isInlineImageFile({ type: 'image/webp', name: 'a' }), true);
  equal(isInlineImageFile({ type: 'image/gif', name: 'a' }), true); equal(isInlineImageFile({ type: '', name: 'photo.JPEG' }), true);
  equal(isInlineImageFile({ type: '', name: 'vector.svg' }), false); equal(isInlineImageFile({ type: 'application/pdf', name: 'tricky.png' }), false);
  equal(formatAttachmentSize(0), '0 B'); equal(formatAttachmentSize(512), '512 B'); equal(formatAttachmentSize(1536), '2 KB');
  equal(formatAttachmentSize(2 * 1024 * 1024), '2.0 MB'); equal(composeTextWithUploadedFiles('hello', []), 'hello');
  equal(composeTextWithUploadedFiles('hello', [{ name: 'no-path' }]), 'hello'); const autoPrompt = composeTextWithUploadedFiles('   ', [{ sizeBytes: 4096, hostPath: '/tmp/a.csv' }]);
  match(autoPrompt, /请查看并处理以下上传的文件/); match(autoPrompt, /- file \(4 KB\): \/tmp\/a\.csv/);
  await assert.rejects(() => uploadNonImageAttachment({ wsClient: null, cascadeId: 'c1', file: { size: 10 } }), /upload_unavailable/);
  const stubWs = { requestUploadTicket: async () => ({ url: '/api/files/upload?t=1' }) };
  await assert.rejects(() => uploadNonImageAttachment({ wsClient: stubWs, cascadeId: '', file: { size: 10 } }), /select_conversation_first/);
  await assert.rejects(() => uploadNonImageAttachment({ wsClient: stubWs, cascadeId: 'c1', file: null }), /invalid_upload_file/);
  await assert.rejects(() => uploadNonImageAttachment({ wsClient: stubWs, cascadeId: 'c1', file: { size: 0 } }), /empty_upload/);
  await assert.rejects(() => uploadNonImageAttachment({ wsClient: stubWs, cascadeId: 'c1', file: { size: MAX_NON_IMAGE_UPLOAD_BYTES + 1 } }), /file_too_large_25mb/);
  await assert.rejects(() => uploadNonImageAttachment({ wsClient: { requestUploadTicket: async () => ({ error: 'quota_hit' }) }, cascadeId: 'c1', file: { size: 10 } }), /quota_hit/);
  await assert.rejects(() => uploadNonImageAttachment({ wsClient: { requestUploadTicket: async () => ({}) }, cascadeId: 'c1', file: { size: 10 } }), /upload_ticket_failed/);
  const doc = browser(t);
  for (const badResp of [
    { type: 'opaqueredirect', status: 0, headers: new Map() }, { status: 302, headers: new Map() },
    { status: 200, ok: true, headers: new Map([['content-type', 'text/html; charset=utf-8']]) }, { status: 403, ok: false, headers: new Map([['content-type', 'text/html']]) }
  ]) {
    globalThis.fetch = async () => badResp;
    await assert.rejects(() => uploadNonImageAttachment({ wsClient: stubWs, cascadeId: 'c1', file: { name: 'a.txt', size: 10, type: 'text/plain' } }), (err) => err.code === 'auth_expired');
  }
  globalThis.fetch = async () => ({ ok: false, status: 413, headers: new Map([['content-type', 'application/json']]), json: async () => ({ ok: false, error: 'file_too_large' }) });
  await assert.rejects(() => uploadNonImageAttachment({ wsClient: stubWs, cascadeId: 'c1', file: { name: 'a.bin', size: 10 } }), (err) => err.code === 'file_too_large');
  globalThis.fetch = async () => ({ ok: false, status: 500, headers: new Map(), json: async () => { throw new Error('bad json'); } });
  await assert.rejects(() => uploadNonImageAttachment({ wsClient: stubWs, cascadeId: 'c1', file: { name: 'a.bin', size: 10 } }), /upload_http_500/); const ac = new AbortController();
  let seenInit = null;
  globalThis.fetch = async (_url, init) => {
    seenInit = init; if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    return { ok: true, status: 200, headers: new Map([['content-type', 'application/json']]), json: async () => ({ ok: true, hostPath: '/brain/c1/uploads/notes.txt', bytes: 0 }) };
  };
  const uploaded = await uploadNonImageAttachment({ wsClient: stubWs, cascadeId: 'c1', file: { name: 'notes.txt', size: 128, type: 'text/plain\r\nX-Inject: evil' }, signal: ac.signal });
  equal(seenInit.headers['Content-Type'], 'text/plainX-Inject: evil'); equal(seenInit.signal, ac.signal); equal(uploaded.kind, 'file');
  equal(uploaded.sizeBytes, 128); equal(uploaded.hostPath, '/brain/c1/uploads/notes.txt'); ac.abort();
  await assert.rejects(() => uploadNonImageAttachment({ wsClient: stubWs, cascadeId: 'c1', file: { name: 'notes.txt', size: 128 }, signal: ac.signal }), /Aborted/); const notices = [];
  const errors = []; const setActionNotice = (m) => notices.push(m); const setActionError = (m) => errors.push(m);
  equal(await downloadRemoteFile({ wsClient: null, filePath: '/a', setActionError }), false); match(errors.at(-1), /当前离线/);
  equal(await downloadRemoteFile({ wsClient: { requestDownloadTicket: async () => ({}) }, filePath: '   ' }), false);
  for (const [code, rx] of [['file_not_found', /找不到该文件/], ['file_path_forbidden', /安全限制/], ['file_too_large', /500 MB/], ['invalid_file_path', /无效的文件路径/], ['mystery_err', /下载失败 \(mystery_err\)/]]) {
    const ok = await downloadRemoteFile({ wsClient: { requestDownloadTicket: async () => { const e = new Error(code); e.code = code; throw e; } }, filePath: '/work/f.txt', setActionNotice, setActionError });
    equal(ok, false); match(errors.at(-1), rx);
  }
  for (const evilUrl of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>']) {
    const ok = await downloadRemoteFile({ wsClient: { requestDownloadTicket: async () => ({ url: evilUrl, fileName: 'x.html' }) }, filePath: '/work/x.html', setActionNotice, setActionError });
    equal(ok, false); equal(errors.at(-1), '无效的下载地址');
  }
  const nativeCalls = []; globalThis.window.__agyNative = { isNative: () => true, downloadFile: (url, name, mime) => { nativeCalls.push({ url, name, mime }); return true; } };
  const nativeOk = await downloadRemoteFile({
    wsClient: { requestDownloadTicket: async () => ({ url: '/api/files/dl?t=abc', fileName: 'report.pdf', mimeType: 'application/pdf' }) }, cascadeId: 'c1', filePath: '/work/report.pdf',
    setActionNotice, setActionError
  });
  equal(nativeOk, true); deepEqual(nativeCalls, [{ url: 'https://agy.example.test/api/files/dl?t=abc', name: 'report.pdf', mime: 'application/pdf' }]);
  match(notices.at(-1), /正在下载 report\.pdf/); globalThis.window.__agyNative.downloadFile = () => false; let clickedAnchor = null;
  const origCreate = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const el = origCreate(tag);
    if (tag === 'a') { el.click = () => { clickedAnchor = { href: el.getAttribute('href'), download: el.download, rel: el.rel, connected: el.isConnected }; }; }
    return el;
  };
  const rejected = await downloadRemoteFile({ wsClient: { requestDownloadTicket: async () => ({ url: '/api/files/dl?t=denied' }) }, filePath: '/work/data.json', setActionError });
  equal(rejected, false); equal(clickedAnchor, null); delete globalThis.window.__agyNative;
  const webOk = await downloadRemoteFile({
    wsClient: { requestDownloadTicket: async () => ({ url: '/api/files/dl?t=xyz', fileName: 'data.json', mimeType: 'application/json' }) }, filePath: '/work/data.json', setActionNotice,
    setActionError
  });
  equal(webOk, true); equal(clickedAnchor.href, '/api/files/dl?t=xyz'); equal(clickedAnchor.download, 'data.json');
  equal(clickedAnchor.rel, 'noopener noreferrer'); equal(clickedAnchor.connected, true); equal(queryAll(doc.body, 'a').length, 0);
  match(notices.at(-1), /已开始下载 data\.json/); delete globalThis.window.__agyNative; const prevDoc = globalThis.document;
  globalThis.document = undefined;
  const noDocOk = await downloadRemoteFile({ wsClient: { requestDownloadTicket: async () => ({ url: '/api/files/dl?t=1', fileName: 'x.txt' }) }, filePath: '/work/x.txt', setActionNotice, setActionError });
  globalThis.document = prevDoc; equal(noDocOk, false); equal(errors.at(-1), '当前环境不支持文件下载');
});

test('viewer-drawer: createViewerController full Artifacts, Git, Receipt flows & stale-state race hardening', async t => {
  const doc = browser(t); const hostEl = doc.createElement('div'); doc.body.appendChild(hostEl);
  const copiedTexts = []; globalThis.navigator.clipboard.writeText = async (t) => { copiedTexts.push(t); };
  const state = {
    selectedId: 'cid-1', selectedProjectId: '', hostAttached: true, wsStatus: 'connected', viewer: createInitialViewerState(),
    studioOverview: {
      projects: [{ id: 'proj-1', name: 'Alpha', shortPath: '~/Alpha' }, { id: 'proj-2', name: 'Beta', shortPath: '~/Beta' }],
      worktreeByCid: { 'cid-1': { branch: 'feat/a', repoName: 'Alpha', projectId: 'proj-1' }, 'cid-2': { branch: 'feat/b', repoName: 'Beta', projectId: '' } }
    }
  };
  const uniqueScope = resolveGitScopeFromState(state, { cascadeId: 'cid-2' }); equal(uniqueScope.projectId, 'proj-2'); equal(uniqueScope.cascadeId, 'cid-2');
  let wsClient = null; let modalEnters = 0; let modalLeaves = 0;
  const quickReplies = []; const downloaded = [];
  const ctrl = createViewerController({
    state, getHostEl: () => hostEl, getWsClient: () => wsClient, canSteer: () => true, onEnterModal: () => { modalEnters += 1; }, onLeaveModal: () => { modalLeaves += 1; },
    onInsertQuickReply: (t) => quickReplies.push(t), onDownloadFile: (cid, name) => downloaded.push({ cid, name })
  });
  ctrl.openArtifacts('cid-1'); await flushMicrotasks(); equal(modalEnters, 1);
  equal(hostEl.classList.contains('rc-hidden'), false); match(query(hostEl, '.rc-error-banner').textContent, /网关未连接/); const readCalls = [];
  wsClient = {
    fetchArtifacts: async (cid) => {
      if (cid === 'cid-empty') return { artifacts: [] };
      return { artifacts: [{ name: 'implementation_plan.md', kind: 'plan' }, { name: 'walkthrough.md', kind: 'walkthrough' }, { name: 'task.md', kind: 'task' }, { name: 'notes.md', kind: 'other' }] };
    },
    readArtifact: async (cid, fileName) => {
      readCalls.push(`${cid}:${fileName}`); if (fileName === 'task.md') throw Object.assign(new Error('artifact_not_found'), { code: 'artifact_not_found' });
      return {
        name: fileName, kind: fileName === 'implementation_plan.md' ? 'plan' : 'walkthrough', content: `# Doc ${fileName}\nHello **world**`, sizeBytes: 2048,
        updatedAt: Date.now() - 120_000, truncated: fileName === 'implementation_plan.md'
      };
    },
    fetchProjectGitStatus: async ({ projectId }) => ({
      projectId: projectId || 'proj-1', repoName: projectId === 'proj-2' ? 'Beta' : 'Alpha', shortPath: projectId === 'proj-2' ? '~/Beta' : '~/Alpha', branch: 'feat/a', dirtyCount: 2,
      added: 12, deleted: 3, ahead: 2, behind: 1,
      dirtyFiles: [{ path: 'src/app.mjs', status: 'M', added: 10, deleted: 2, sensitive: false }, { path: '.env', status: 'A', added: 2, deleted: 0, sensitive: true }],
      commits: [{ hash: '1234567890abcdef', shortHash: '1234567', subject: 'feat: initial', author: 'Dev', date: Date.now() - 30_000 }]
    }),
    fetchProjectGitDiff: async ({ commitHash, filePath }) => {
      if (commitHash && !filePath) { return { files: [{ path: 'README.md', status: 'R', added: 5, deleted: 1, sensitive: false }, { path: 'old.js', status: 'D', added: 0, deleted: 8, sensitive: false }] }; }
      return { truncated: true, diff: '@@ -1,1 +1,2 @@\n line1\n+line2' };
    },
    fetchReceipt: async (cid, opts) => ({
      repoName: `Repo-${cid}-${opts.projectId}`, worktreePath: '~/wt/demo', branch: 'feat/a', baseBranch: 'main', headShortSha: 'abc1234', verificationState: 'unverified_after_edit',
      compactionGen: 2, dirtyCount: 1, ahead: 3, behind: 0, warnings: ['改后尚未重新运行测试'], reviewVerdict: { status: 'approved' },
      cost: { available: true, self: { totalTokens: 1_250_000, sessionCacheRate: 88 } },
      commandStats: { testRuns: 2, total: 3, lastEditPath: 'remote/pwa/src/viewer-drawer.mjs', lastTestCommand: 'npm test' },
      commands: [
        { command: 'npm test', exitCode: 0, status: 'passed', isTestCommand: true }, { command: 'npm run lint', exitCode: 1, status: 'failed', isTestCommand: false },
        { command: 'node check.mjs', exitCode: null, status: 'unverified', isTestCommand: false }
      ],
      diffStat: { added: 20, deleted: 4, filesChanged: 1, files: [{ path: 'a.mjs', added: 20, deleted: 4 }] }, markdown: ''
    })
  };
  ctrl.openArtifacts('cid-1', 'implementation_plan.md'); await flushMicrotasks(10); equal(state.viewer.activeArtifactName, 'implementation_plan.md');
  check(query(hostEl, '.rc-viewer-warn')); equal(queryAll(hostEl, '.rc-viewer-chips .rc-chip').length, 4);
  const copyDocBtn = [...queryAll(hostEl, 'button')].find((b) => b.textContent === '复制全文'); copyDocBtn.click(); await flushMicrotasks();
  match(copiedTexts.at(-1), /# Doc implementation_plan\.md/); const dlDocBtn = [...queryAll(hostEl, 'button')].find((b) => b.textContent.includes('下载')); dlDocBtn.click();
  deepEqual(downloaded.at(-1), { cid: 'cid-1', name: 'implementation_plan.md' });
  const taskChip = [...queryAll(hostEl, '.rc-viewer-chips .rc-chip')].find((b) => b.textContent.includes('task.md')); taskChip.click(); await flushMicrotasks(8);
  match(query(hostEl, '.rc-error-banner').textContent, /未找到对应的文档 Artifact/);
  const planChip = [...queryAll(hostEl, '.rc-viewer-chips .rc-chip')].find((b) => b.textContent.includes('implementation_plan.md')); planChip.click(); await flushMicrotasks(8);
  const approveBtn = [...queryAll(hostEl, 'button')].find((b) => b.textContent.includes('批准按计划执行')); check(approveBtn); approveBtn.click();
  equal(state.viewer.open, false); equal(modalLeaves, 1); equal(quickReplies.length, 1);
  ctrl.openArtifacts('cid-empty'); await flushMicrotasks(10); equal(state.viewer.activeArtifactName, '');
  equal(state.viewer.activeArtifactDoc, null); equal(state.viewer.artifactReadError, ''); match(hostEl.textContent, /当前会话暂无 Markdown 文档/);
  const gitTabBtn = [...queryAll(hostEl, '.rc-viewer-tabs .rc-chip')].find((b) => b.textContent.includes('Git')); gitTabBtn.click(); await flushMicrotasks(10);
  match(hostEl.textContent, /可直接选择下方项目查看变更/); query(hostEl, '.rc-viewer-file-row').click(); await flushMicrotasks(10);
  equal(state.viewer.projectId, 'proj-1'); match(hostEl.textContent, /⎇ feat\/a/); match(hostEl.textContent, /↑2/);
  match(hostEl.textContent, /↓1/); const repoSelect = query(hostEl, 'select.rc-viewer-proj-select'); check(repoSelect);
  repoSelect.value = 'proj-2'; repoSelect.dispatchEvent(new window.Event('change')); await flushMicrotasks(10);
  equal(state.viewer.projectId, 'proj-2'); const fileRows = [...queryAll(hostEl, '.rc-viewer-file-row')]; const envRow = fileRows.find((r) => r.textContent.includes('.env'));
  equal(envRow.disabled, true); match(envRow.textContent, /敏感已隐藏/); const appRow = fileRows.find((r) => r.textContent.includes('src/app.mjs'));
  appRow.click(); await flushMicrotasks(10); check(query(hostEl, '.rc-viewer-warn'));
  equal(query(hostEl, '.rc-diff-code').getAttribute('data-wrap'), 'false'); query(hostEl, '.rc-diff-wrap-btn').click(); equal(state.viewer.diffWrap, true);
  equal(query(hostEl, '.rc-diff-code').getAttribute('data-wrap'), 'true'); const backBtn = [...queryAll(hostEl, 'button')].find((b) => b.textContent.includes('返回列表')); backBtn.click();
  equal(state.viewer.diffTarget, null); query(hostEl, '.rc-viewer-commit-row').click(); await flushMicrotasks(10);
  equal(state.viewer.commitFiles.length, 2); query(hostEl, '.rc-viewer-file-row').click(); await flushMicrotasks(10);
  match(query(hostEl, '.rc-viewer-filepath').textContent, /1234567 · README\.md/); [...queryAll(hostEl, 'button')].find((b) => b.textContent.includes('返回列表')).click();
  equal(state.viewer.diffTarget, null); check(state.viewer.selectedCommit); [...queryAll(hostEl, 'button')].find((b) => b.textContent.includes('返回仓库')).click();
  equal(state.viewer.selectedCommit, null); ctrl.openReceipt('cid-1'); await flushMicrotasks(10);
  equal(state.viewer.tab, 'receipt'); match(hostEl.textContent, /1\.25M \(88% cache\)/); match(hostEl.textContent, /改后未复测/);
  match(hostEl.textContent, /审查通过/); match(hostEl.textContent, /TEST/); query(hostEl, '[data-rc-receipt-copy="1"]').click();
  await flushMicrotasks(); match(copiedTexts.at(-1), /## Evidence Receipt/); match(copiedTexts.at(-1), /unverified_after_edit/);
  const slowArt = Promise.withResolvers(); wsClient.fetchArtifacts = () => slowArt.promise; ctrl.openArtifacts('cid-race');
  equal(state.viewer.artifactsLoading, true); equal(state.viewer.projectId, ''); ctrl.close();
  equal(state.viewer.open, false); equal(state.viewer.artifactsLoading, false); slowArt.resolve({ artifacts: [{ name: 'late.md', kind: 'plan' }] });
  await flushMicrotasks(8); deepEqual(state.viewer.artifacts, []); const slowDiff = Promise.withResolvers();
  wsClient.fetchProjectGitDiff = () => slowDiff.promise; ctrl.openGit({ projectId: 'proj-1' }); await flushMicrotasks(10);
  query(hostEl, '.rc-viewer-file-row').click(); equal(state.viewer.diffLoading, true); [...queryAll(hostEl, 'button')].find((b) => b.textContent.includes('返回列表')).click();
  equal(state.viewer.diffLoading, false); equal(state.viewer.diffTarget, null); slowDiff.resolve({ diff: '+stale_late_diff' });
  await flushMicrotasks(8); equal(state.viewer.diffResult, null); let directClosed = 0;
  let refreshHits = 0; renderViewerDrawer(hostEl, { viewer: { ...createInitialViewerState(), open: true, tab: 'receipt', receiptLoading: true } });
  match(hostEl.textContent, /正在采集确定性交付回执/);
  renderViewerDrawer(hostEl, { viewer: { ...createInitialViewerState(), open: true, tab: 'receipt', receipt: null }, onRefreshReceipt: () => { refreshHits += 1; } });
  match(hostEl.textContent, /请先选择一个会话以查看交付回执/); [...queryAll(hostEl, 'button')].find((b) => b.textContent === '刷新回执').click(); equal(refreshHits, 1);
  renderViewerDrawer(hostEl, { viewer: { ...createInitialViewerState(), open: true, tab: 'receipt', receiptError: 'boom' }, onClose: () => { directClosed += 1; }, onRefreshReceipt: () => { refreshHits += 1; } });
  [...queryAll(hostEl, 'button')].find((b) => b.textContent === '重试读取').click(); equal(refreshHits, 2); query(hostEl, '.rc-viewer-sheet').click();
  equal(directClosed, 0); query(hostEl, '.rc-viewer-backdrop').click(); equal(directClosed, 1);
  for (const [tokens, expectedTok, vState, rStatus] of [[12_340, '12.3k', 'passed', 'audited'], [420, '420', 'failed', 'hold'], [0, '0', 'unknown_state', 'revised'], [null, '—', 'passed', 'pending']]) {
    renderViewerDrawer(hostEl, { viewer: {
      ...createInitialViewerState(), open: true, tab: 'receipt',
      receipt: {
        verificationState: vState, reviewVerdict: { status: rStatus }, dirtyCount: 0, ahead: 0, behind: 0,
        cost: tokens === null ? { available: false } : { available: true, self: { totalTokens: tokens, sessionCacheRate: 50 } }, commandStats: { testRuns: 0, total: 0 }, commands: [],
        diffStat: { added: 0, deleted: 0, filesChanged: 0, files: [] }, markdown: '## Custom MD'
      }
    } });
    check(hostEl.textContent.includes(expectedTok), `expected token display ${expectedTok}`);
  }
  renderViewerDrawer(hostEl, { viewer: { ...createInitialViewerState(), open: true, tab: 'git', gitLoading: true } }); match(hostEl.textContent, /正在读取仓库 Git 状态/);
  renderViewerDrawer(hostEl, { viewer: { ...createInitialViewerState(), open: true, tab: 'git', gitStatus: null }, projects: [], onRefreshGit: () => { refreshHits += 1; } });
  [...queryAll(hostEl, 'button')].find((b) => b.textContent === '重试读取').click(); equal(refreshHits, 3);
  renderViewerDrawer(hostEl, { viewer: {
    ...createInitialViewerState(), open: true, tab: 'git', gitStatus: { branch: 'main', dirtyCount: 0, dirtyFiles: [], commits: [] },
    selectedCommit: { hash: 'aaa', shortHash: 'aaa', subject: 'init' }, commitFilesLoading: true
  } });
  match(hostEl.textContent, /正在加载提交文件列表/);
  renderViewerDrawer(hostEl, { viewer: {
    ...createInitialViewerState(), open: true, tab: 'git', gitStatus: { branch: 'main', dirtyCount: 0, dirtyFiles: [], commits: [] },
    selectedCommit: { hash: 'aaa', shortHash: 'aaa', subject: 'init' }, commitFilesError: 'commit_err'
  } });
  match(query(hostEl, '.rc-error-banner').textContent, /commit_err/);
  renderViewerDrawer(hostEl, { viewer: {
    ...createInitialViewerState(), open: true, tab: 'git', gitStatus: { branch: 'main', dirtyCount: 0, dirtyFiles: [], commits: [] }, diffTarget: { filePath: 'a.js', commitHash: '' },
    diffError: 'diff_err'
  } });
  match(query(hostEl, '.rc-error-banner').textContent, /diff_err/);
  renderViewerDrawer(hostEl, { viewer: { ...createInitialViewerState(), open: true, tab: 'artifacts', artifacts: [{ name: 'plan.md', kind: 'plan' }], artifactReadLoading: true } });
  match(hostEl.textContent, /正在读取文档内容/);
  renderViewerDrawer(hostEl, { viewer: { ...createInitialViewerState(), open: true, tab: 'artifacts', artifacts: [{ name: 'plan.md', kind: 'plan' }], activeArtifactDoc: null } });
  match(hostEl.textContent, /请选择上方文档查看内容/);
});

function draft(t, maxAttachments = 6) {
  const readers = [], mediaMap = new Map(), errors = [], notices = []; let active = 'A', media = [];
  class Reader { readAsDataURL() { readers.push(() => { this.result = 'data:image/png;base64,YQ=='; this.onload(); }); } }
  withDomGlobals(t, { FileReader: Reader });
  const attach = (...files) => attachDraftFiles({
    files, cascadeId: 'A', canWrite: true, isTargetActive: () => active === 'A', mediaMap, maxAttachments, getText: () => '', getMedia: () => media, setMedia: value => { media = value; },
    wsClient: { requestUploadTicket: async ({ cascadeId, fileName }) => ({ url: '/' + cascadeId + '/' + fileName }) }, formatError: String, setActionError: msg => errors.push(msg),
    setActionNotice: msg => notices.push(msg), syncComposer() {}
  });
  return { attach, readers, mediaMap, errors, notices, get media() { return media; }, switchChat() { mediaMap.set(active, media); active = 'B'; media = [{ id: 'B-only' }]; errors.length = 0; } };
}

const paste = name => ({ name, type: 'image/png', size: 1 });

test('attachDraftFiles drops late image compression and the remainder of a batch after A → B', async t => {
  const d = draft(t); const pending = d.attach(paste('one'), paste('two')); d.switchChat();
  d.readers.shift()(); await pending; deepEqual(d.media, [{ id: 'B-only' }]);
  deepEqual(d.mediaMap.get('A'), []); deepEqual(d.readers, []); deepEqual(d.errors, []);
});

test('concurrent pastes append to the latest draft and recheck capacity on completion', async t => {
  const d = draft(t, 2); const pending = ['one', 'two', 'three'].map(name => d.attach(paste(name))); for (const complete of d.readers.reverse()) complete();
  await Promise.all(pending); deepEqual(d.media.map(m => m.name), ['three', 'two']); match(d.errors.at(-1), /最多附带 2/);
});

test('stashed non-image uploads patch only their own placeholders on success and failure', async t => {
  const d = draft(t); const responses = [Promise.withResolvers(), Promise.withResolvers()]; const urls = [];
  t.mock.method(globalThis, 'fetch', url => responses[urls.push(url) - 1].promise); const uploads = ['ok', 'bad'].map(name => d.attach({ name, size: 4, type: 'text/plain' }));
  deepEqual(d.media.map(m => m.uploading), [true, true]); d.switchChat(); await Promise.resolve();
  deepEqual(urls, ['/A/ok', '/A/bad']); responses[1].reject(new Error('offline')); await uploads[1];
  deepEqual(d.mediaMap.get('A').map(m => m.name), ['ok']); responses[0].resolve(Response.json({ ok: true, hostPath: '/stored/ok' })); await uploads[0];
  deepEqual(d.mediaMap.get('A').map(m => m.hostPath), ['/stored/ok']); deepEqual(d.media, [{ id: 'B-only' }]); deepEqual([...d.errors, ...d.notices], []);
});

test('Android settings expose the built-in download manager and both engines download through it', async t => {
  const h = makeHarness(mountPwa(t), { layoutMode: 'mobile' }); const root = h.refs.moreMenu;
  const manage = () => Array.from(queryAll(root, '.rc-more-row')).find((row) => row.textContent.includes('下载管理')); h.state.moreMenuOpen = true; h.moreCtrl.render();
  equal(manage(), undefined); const calls = [];
  window.__agyNative = { isNative: () => true, getAppVersion: () => '1.8.21', downloadFile: (...args) => { calls.push(args); return true; } };
  h.moreCtrl.render(); equal(manage(), undefined); let opened = 0;
  window.__agyNative.openDownloads = () => { opened++; }; window.__agyNative.getAppVersion = () => '1.8.22';
  h.moreCtrl.render(); check(manage()?.querySelector('svg')); manage().click();
  equal(opened, 1); equal(h.state.moreMenuOpen, false);
  const wsClient = { requestDownloadTicket: async () => ({ url: '/api/files/download?ticket=one-time', fileName: 'report.zip', mimeType: 'application/zip' }) }; let browserDownloads = 0;
  window.HTMLAnchorElement.prototype.click = () => { browserDownloads++; };
  for (const provider of ['agy', 'codex']) {
    let notice = ''; equal(await downloadRemoteFile({ wsClient, provider, filePath: 'report.zip', setActionNotice: (text) => { notice = text; } }), true);
    match(notice, /设置 → 下载管理/); deepEqual(calls.at(-1), ['http://localhost/api/files/download?ticket=one-time', 'report.zip', 'application/zip']);
  }
  equal(calls.length, 2); window.__agyNative.downloadFile = () => false; equal(await downloadRemoteFile({ wsClient, filePath: 'report.zip' }), false);
  equal(browserDownloads, 0); delete window.__agyNative; equal(await downloadRemoteFile({ wsClient, filePath: 'report.zip' }), true);
  equal(browserDownloads, 1);
});

test('remote downloads show the correct size limit for AGY and Codex', async () => {
  const wsClient = { requestDownloadTicket: async () => { throw Object.assign(new Error('file_too_large'), { code: 'file_too_large' }); } };
  for (const [provider, limit] of [['', 500], ['agy', 500], ['codex', 30]]) {
    let message; const ok = await downloadRemoteFile({ wsClient, provider, filePath: 'release.apk', setActionError: (msg) => { message = msg; } });
    equal(ok, false); equal(message, `文件超过 ${limit} MB 远程下载上限`);
  }
});

test('Gallery image preview supports pinch-to-zoom, focal double-tap, zoomed pan with bounds, wheel zoom, toolbar steps & swipe-close isolation', async t => {
  const h = makeHarness(mountPwa(t), { layoutMode: 'mobile' }); const { state } = h; state.viewer = createInitialViewerState();
  const realViewerCtrl = createViewerController({ state, getHostEl: () => h.refs.viewerDrawer, getWsClient: () => null, canSteer: () => true, getActiveEngine: () => 'codex' });
  await realViewerCtrl.openFilePreview({ cascadeId: 'thr-1', provider: 'codex', filePath: 'data:image/png;base64,AAAA', url: 'data:image/png;base64,AAAA', title: 'gallery.png', bytes: 64_000 });
  const drawer = h.refs.viewerDrawer; const sheet = query(drawer, '.rc-viewer-sheet.is-file-preview.is-image-preview'); const box = query(drawer, '.rc-viewer-preview-box.is-gallery');
  const stage = query(drawer, '.rc-viewer-preview-stage'); const img = query(drawer, '.rc-viewer-preview-img'); const zoomOutBtn = query(drawer, 'button[aria-label="缩小图片"]');
  const zoomLabelBtn = query(drawer, '.rc-vf-z'); const zoomInBtn = query(drawer, 'button[aria-label="放大图片"]');
  check(sheet && box && stage && img && zoomOutBtn && zoomLabelBtn && zoomInBtn);
  stage.getBoundingClientRect = () => ({ left: 0, top: 100, width: 300, height: 400, right: 300, bottom: 500 });
  Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 300 }); Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 400 });
  Object.defineProperty(img, 'offsetWidth', { configurable: true, value: 300 }); Object.defineProperty(img, 'offsetHeight', { configurable: true, value: 300 });
  const mkTouch = (type, pts, changed = pts) => Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), { touches: pts.map(([x, y]) => ({ clientX: x, clientY: y })), changedTouches: changed.map(([x, y]) => ({ clientX: x, clientY: y })) });
  const parseTransform = () => {
    const m = /translate3d\(([-\d.]+)px,\s*([-\d.]+)px,\s*0(?:px)?\)\s*scale\(([-\d.]+)\)/.exec(img.style.transform || '');
    return m ? { tx: Number(m[1]), ty: Number(m[2]), scale: Number(m[3]) } : { tx: 0, ty: 0, scale: 1 };
  };
  equal(zoomLabelBtn.textContent, '100%'); equal(zoomOutBtn.disabled, true); equal(zoomInBtn.disabled, false);
  stage.dispatchEvent(mkTouch('touchstart', [[100, 300], [200, 300]])); equal(box.classList.contains('is-pinching'), true);
  stage.dispatchEvent(mkTouch('touchmove', [[25, 300], [275, 300]])); equal(box.classList.contains('is-zoomed'), true); check(Math.abs(parseTransform().scale - 2.5) < 0.05);
  equal(zoomLabelBtn.textContent, '250% · 还原'); equal(zoomOutBtn.disabled, false); stage.dispatchEvent(mkTouch('touchend', [], [[25, 300], [275, 300]]));
  equal(box.classList.contains('is-pinching'), false); equal(box.classList.contains('is-zoomed'), true); check(Math.abs(parseTransform().scale - 2.5) < 0.05);
  stage.dispatchEvent(mkTouch('touchstart', [[150, 300]])); stage.dispatchEvent(mkTouch('touchmove', [[230, 360]])); equal(sheet.style.transform, '');
  check(parseTransform().tx > 50); check(parseTransform().ty > 40); stage.dispatchEvent(mkTouch('touchmove', [[700, 900]]));
  stage.dispatchEvent(mkTouch('touchend', [], [[700, 900]])); check(parseTransform().tx <= 225.1 && parseTransform().tx >= 224.9, `expected clamped tx=225, got ${parseTransform().tx}`);
  check(parseTransform().ty <= 175.1 && parseTransform().ty >= 174.9, `expected clamped ty=175, got ${parseTransform().ty}`); equal(state.viewer.open, true);
  stage.dispatchEvent(mkTouch('touchstart', [[50, 300], [250, 300]])); stage.dispatchEvent(mkTouch('touchmove', [[130, 300], [170, 300]]));
  stage.dispatchEvent(mkTouch('touchend', [], [[130, 300], [170, 300]])); equal(box.classList.contains('is-zoomed'), false); equal(img.style.transform, '');
  equal(zoomLabelBtn.textContent, '100%'); stage.dispatchEvent(mkTouch('touchstart', [[220, 260]])); stage.dispatchEvent(mkTouch('touchend', [], [[220, 260]]));
  img.click(); equal(box.classList.contains('is-zoomed'), false); stage.dispatchEvent(mkTouch('touchstart', [[220, 260]]));
  stage.dispatchEvent(mkTouch('touchend', [], [[220, 260]])); equal(box.classList.contains('is-zoomed'), true); const afterDbl = parseTransform();
  check(Math.abs(afterDbl.scale - 2.5) < 0.05); check(afterDbl.tx < 0); stage.dispatchEvent(mkTouch('touchstart', [[220, 260]]));
  stage.dispatchEvent(mkTouch('touchend', [], [[220, 260]])); stage.dispatchEvent(mkTouch('touchstart', [[220, 260]])); stage.dispatchEvent(mkTouch('touchend', [], [[220, 260]]));
  equal(box.classList.contains('is-zoomed'), false); zoomInBtn.click(); equal(box.classList.contains('is-zoomed'), true);
  check(parseTransform().scale > 1.4); zoomOutBtn.click(); equal(box.classList.contains('is-zoomed'), false);
  const wheelIn = Object.assign(new window.Event('wheel', { bubbles: true, cancelable: true }), { deltaY: -200, clientX: 150, clientY: 300 }); stage.dispatchEvent(wheelIn);
  equal(box.classList.contains('is-zoomed'), true); check(parseTransform().scale > 1.3); zoomLabelBtn.click();
  equal(box.classList.contains('is-zoomed'), false); zoomInBtn.click(); equal(box.classList.contains('is-zoomed'), true);
  const grabber = query(sheet, '.rc-viewer-grabber'); grabber.dispatchEvent(mkTouch('touchstart', [[150, 80]])); grabber.dispatchEvent(mkTouch('touchmove', [[150, 175]]));
  grabber.dispatchEvent(mkTouch('touchend', [], [[150, 175]])); equal(state.viewer.open, false);
});
