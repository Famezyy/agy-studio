import test from 'node:test';
import assert, { equal, deepEqual, match, ok as check } from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createConvoActionHandlers } from '../../remote/pwa/src/convo-actions.mjs';
import { mountPwa, query, queryAll } from '../helpers/dom.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';
import { encodeLenField as encodeLen, encodeField } from '../helpers/sqlite-proto.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import * as proto from '../../remote/shared/protocol.mjs';
import * as specs from '../../remote/gateway/ws-rpc-specs.mjs';
import * as routerMod from '../../remote/gateway/ws-router.mjs';
import * as fs from 'node:fs';
import * as composer from '../../remote/pwa/src/codex-composer.mjs';

const REPO = path.resolve(import.meta.dirname, '../..');

const encodeFieldVarint = (num, value) => encodeField(num, 0, value);

function buildStepPayloadBytes({ text = '', media = [], tags = [], createdAtSec = 0 } = {}) {
  const uiParts = []; if (text) { const itemBytes = encodeLen(1, text); uiParts.push(encodeLen(3, itemBytes)); }
  for (const m of media) {
    const mParts = []; if (m.mimeType) mParts.push(encodeLen(1, m.mimeType)); if (m.inlineData) mParts.push(encodeLen(2, m.inlineData));
    if (m.description) mParts.push(encodeLen(4, m.description)); uiParts.push(encodeLen(9, Buffer.concat(mParts)));
  }
  for (const t of tags) uiParts.push(encodeLen(16, t)); const stepParts = [encodeFieldVarint(1, 14), encodeLen(19, Buffer.concat(uiParts))];
  if (createdAtSec > 0) { const tsBytes = encodeFieldVarint(1, createdAtSec); const metaBytes = encodeLen(1, tsBytes); stepParts.push(encodeLen(5, metaBytes)); }
  return new Uint8Array(Buffer.concat(stepParts));
}

test('AGY Artifact Proceed card, native artifactComments send, and Proceeded-with protobuf decoding (zero binary garbage)', async t => {
  const { DatabaseSync } = await import('node:sqlite'); const diskMod = await import('../../core/daemon/remote/disk-fallback.mjs');
  const tapHelpers = await import('../../user/src/modules/remote-tap-helpers.mjs');
  const { createTapWriteActions } = await import('../../user/src/modules/remote-tap-actions.mjs');
  const { validateAndBuildWriteSpec } = await import('../../remote/gateway/ws-rpc-specs.mjs');
  const { renderDetailTimeline } = await import('../../remote/pwa/src/timeline-view.mjs');
  const { createConvoActionHandlers } = await import('../../remote/pwa/src/convo-actions.mjs'); const cid = '22222222-3333-4444-8555-666666666666';
  const tmpDir = makeTempDir('agy-artifact-proceed-');
  try {
    const convDir = path.join(tmpDir, 'conversations'); const brainConvoDir = path.join(tmpDir, 'brain', cid); fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(brainConvoDir, { recursive: true }); const artPath = path.join(brainConvoDir, 'chest_gem_ui_design.md');
    fs.writeFileSync(artPath, '# Chest Gem UI Design\n', 'utf8');
    fs.writeFileSync(`${artPath}.metadata.json`, JSON.stringify({ summary: '金宝箱开箱页与宝石合成页视觉重设计方案，请确认后再落地。', requestFeedback: true, userFacing: true }), 'utf8');
    const dbPath = path.join(convDir, `${cid}.db`); const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0, metadata BLOB, error_details BLOB, step_payload BLOB)');
    const fakeBinaryConfig = Buffer.concat([encodeLen(1, Buffer.from([0x08, 0x80, 0x0b, 0x6a, 0x06, 0xff, 0xfe, ...Buffer.from('agy-customizations')]))]);
    const step0Pay = encodeLen(19, Buffer.concat([encodeLen(3, encodeLen(1, '先画设计图给我确认')), encodeLen(12, fakeBinaryConfig)]));
    const wfArgs = JSON.stringify({ Path: artPath, ArtifactMetadata: { RequestFeedback: true, UserFacing: true, Summary: '金宝箱视觉设计方案' } });
    const step1Meta = encodeLen(4, Buffer.concat([encodeLen(1, 'call_wf_1'), encodeLen(2, 'write_file'), encodeLen(3, wfArgs)]));
    const step2Pay = encodeLen(20, encodeLen(1, '设计图已产出，请确认执行。'));
    const ins = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)'); ins.run(0, 14, 3, null, step0Pay);
    ins.run(1, 132, 3, step1Meta, null); ins.run(2, 15, 3, null, step2Pay); db.close();
    const snapBefore = diskMod.readConversationSnapshotFromDisk(cid, { antigravityDir: tmpDir, limit: 30 }); equal(snapBefore.steps[0].text, '先画设计图给我确认');
    equal(Array.isArray(snapBefore.pendingArtifacts), true); equal(snapBefore.pendingArtifacts.length, 1);
    equal(snapBefore.pendingArtifacts[0].fileName, 'chest_gem_ui_design.md'); equal(snapBefore.pendingArtifacts[0].title, 'Chest Gem Ui Design');
    equal(snapBefore.pendingArtifacts[0].requestFeedback, true); match(snapBefore.pendingArtifacts[0].summary, /金宝箱开箱页/);
    match(snapBefore.pendingArtifacts[0].uri, /^file:\/\//i); const artUri = snapBefore.pendingArtifacts[0].uri;
    const step3Pay = encodeLen(19, Buffer.concat([encodeLen(7, Buffer.concat([encodeLen(1, artUri), encodeFieldVarint(7, 1)])), encodeLen(12, fakeBinaryConfig), encodeLen(13, fakeBinaryConfig)]));
    const db2 = new DatabaseSync(dbPath); db2.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)').run(3, 14, 3, null, step3Pay);
    db2.close(); const snapAfter = diskMod.readConversationSnapshotFromDisk(cid, { antigravityDir: tmpDir, limit: 30 });
    const proceedStep = snapAfter.steps.find((s) => s.idx === 3); check(proceedStep); equal(proceedStep.text, '');
    equal(Array.isArray(proceedStep.artifactFeedback), true); equal(proceedStep.artifactFeedback[0].fileName, 'chest_gem_ui_design.md');
    equal(proceedStep.artifactFeedback[0].approved, true); equal(snapAfter.pendingArtifacts, undefined);
    const tapRec = tapHelpers.extractStepRecord({ type: 14, status: 3, step: { case: 'userInput', value: { items: [], artifactComments: [{ artifactUri: artUri, approvalStatus: 1, comment: '' }] } } }, 3);
    equal(tapRec.text, ''); equal(tapRec.artifactFeedback?.[0]?.title, 'Chest Gem Ui Design'); equal(tapRec.artifactFeedback?.[0]?.approved, true);
    const spec = validateAndBuildWriteSpec('convo.send', { cascadeId: cid, text: '', approvedArtifactUri: artUri, idempotencyKey: 'proc-12345678', turboWriteConfirmed: true });
    equal(spec.ok, true); equal(spec.rpcParams.approvedArtifactUri, artUri);
    const badSpec = validateAndBuildWriteSpec('convo.send', { cascadeId: cid, text: '', approvedArtifactUri: 'https://evil.example/x.md', idempotencyKey: 'proc-bad12345' });
    equal(badSpec.ok, false); equal(badSpec.error, 'invalid_artifact_uri'); const sentPayloads = [];
    const actions = createTapWriteActions({
      uuidRe: /^[0-9a-f-]{36}$/i, maxMediaItems: 4, maxMediaB64Item: 100000, rt: { state: { disposed: false }, hooks: {} }, rtState: { disposed: false }, streams: new Map(),
      safeCall: (fn) => fn(),
      locateHandles: () => ({
        store: { getState: () => ({ trajectorySummaries: { summaries: {} } }) }, lsClient: { sendUserCascadeMessage: async (req) => { sentPayloads.push(req); return {}; } },
        prefStore: null, actionsCtx: null
      }),
      readPresetInfo: () => ({ globalPreset: 1 }), isConversationActiveInDom: () => false, discoverSlashCommandItems: () => [], flushSummaries: () => {},
      readDesktopProjectOrder: () => [], persistDesktopProjectOrder: () => {}, createProjectViaDaemon: async () => ({ ok: false }), getSummaryMeta: () => null
    });
    const sendRes = await actions.sendMessage({ cascadeId: cid, text: '', approvedArtifactUri: artUri }); equal(sendRes.ok, true); equal(sentPayloads.length, 1);
    deepEqual(sentPayloads[0].items, []);
    deepEqual(sentPayloads[0].artifactComments, [{ artifactUri: artUri, scope: { case: 'fullFile', value: {} }, approvalStatus: 1, comment: '' }]);
    mountPwa(t, '<div id="tl"></div><span id="title"></span><span id="sub"></span><span id="badge"></span><div id="ro"></div><span id="rotxt"></span>');
    const refs = {
      timeline: document.getElementById('tl'), detailTitle: document.getElementById('title'), detailSub: document.getElementById('sub'),
      detailStatusBadge: document.getElementById('badge'), readonlyBanner: document.getElementById('ro'), readonlyBannerText: document.getElementById('rotxt')
    };
    const opened = []; const proceeded = []; const wsSent = [];
    const state = {
      selectedId: cid, activeEngine: 'agy', wsStatus: 'connected', hostAttached: true, globalPreset: 3, turboWriteConfirmed: true, identity: { role: 'steer' },
      conversations: [{ id: cid, title: '神魔-新中控', status: 'IDLE', waitingSteps: [] }], snapshots: new Map([[cid, snapBefore]]), streams: new Map()
    };
    const handlers = createConvoActionHandlers({
      state, getWsClient: () => ({ sendMessage: async (id, txt, opts) => { wsSent.push({ id, txt, opts }); return { ok: true }; } }), canSteer: () => true,
      createIdempotencyKey: () => 'proc-ui-1234', setActionNotice: (msg) => { state.actionNotice = msg; }, syncComposerControls: () => {}, renderDetailTimeline: () => {},
      fetchAndRenderSnapshot: () => {}, refreshAllData: () => {}
    });
    renderDetailTimeline({
      state, refs, onSelectConversation: () => {}, onOpenArtifact: (c, f) => opened.push({ c, f }),
      onProceedArtifact: async (c, art) => { proceeded.push(art.uri); await handlers.handleProceedArtifact(c, art); }
    });
    const artCard = query(refs.timeline, '.rc-artifact-card'); check(artCard); match(artCard.textContent, /Chest Gem Ui Design/);
    match(artCard.textContent, /金宝箱开箱页/); query(artCard, '.rc-artifact-card-body').click(); deepEqual(opened, [{ c: cid, f: 'chest_gem_ui_design.md' }]);
    const procBtn = query(artCard, '.rc-artifact-proceed-btn'); check(procBtn); equal(procBtn.disabled, false);
    procBtn.click(); await delay(15); equal(proceeded.length, 1);
    equal(wsSent.length, 1); equal(wsSent[0].txt, ''); equal(wsSent[0].opts.approvedArtifactUri, artUri);
    equal(wsSent[0].opts.turboWriteConfirmed, true); state.snapshots.set(cid, snapAfter);
    renderDetailTimeline({ state, refs, onSelectConversation: () => {}, onOpenArtifact: (c, f) => opened.push({ c, f }) });
    equal(query(refs.timeline, '.rc-artifact-card'), null); const procStepEl = query(refs.timeline, '.rc-step[data-proceed="true"]'); check(procStepEl);
    match(procStepEl.textContent, /已确认执行/); match(procStepEl.textContent, /Chest Gem Ui Design/); equal(procStepEl.textContent.includes('agy-customizations'), false);
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test('remote-tap-helpers decodes pendingAgentMessages (WHEN_IDLE only, preserves media & filters hidden/opt)', async () => {
  const helpers = await import('../../user/src/modules/remote-tap-helpers.mjs'); const imgBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const as = { pendingAgentMessages: [
    { id: 'opt-local-1', deliveryStrategy: helpers.DELIVERY_STRATEGY_WHEN_IDLE, payload: { case: 'stepPayload', value: buildStepPayloadBytes({ text: 'optimistic skip' }) } },
    {
      id: 'srv-inline-1', deliveryStrategy: helpers.DELIVERY_STRATEGY_NEXT_INVOCATION,
      payload: { case: 'stepPayload', value: buildStepPayloadBytes({ text: 'inline steer msg' }) }
    },
    {
      id: 'srv-hidden-1', hideFromUser: true, deliveryStrategy: helpers.DELIVERY_STRATEGY_WHEN_IDLE,
      payload: { case: 'stepPayload', value: buildStepPayloadBytes({ text: 'hidden system msg' }) }
    },
    {
      id: 'srv-q-1', deliveryStrategy: helpers.DELIVERY_STRATEGY_WHEN_IDLE,
      payload: {
        case: 'stepPayload',
        value: buildStepPayloadBytes({ text: '第一条排队消息', media: [{ mimeType: 'image/png', description: 'shot.png', inlineData: imgBytes }], createdAtSec: 1765300000 })
      }
    },
    { id: 'srv-q-2', deliveryStrategy: helpers.DELIVERY_STRATEGY_WHEN_IDLE, payload: { case: 'stepPayload', value: buildStepPayloadBytes({ text: '第二条排队消息' }) } }
  ] };
  const list = helpers.extractPendingAgentMessages(as); equal(list.length, 2); equal(list[0].id, 'srv-q-1');
  equal(list[0].text, '第一条排队消息'); equal(list[0].mediaCount, 1); equal(list[0].deliveryStrategy, 2);
  check(list[0].createdAt.includes('2025-')); equal(list[1].id, 'srv-q-2'); equal(list[1].text, '第二条排队消息');
  equal(list[1].mediaCount, 0); const details = helpers.extractPendingAgentMessageDetails(as); equal(details[0].media.length, 1);
  equal(details[0].media[0].mimeType, 'image/png'); equal(details[0].media[0].payload.case, 'inlineData'); const sig1 = helpers.computeQueuedMessagesSig(list);
  const sig2 = helpers.computeQueuedMessagesSig([{ ...list[0], text: '已编辑消息' }, list[1]]); assert.notEqual(sig1, sig2);
});

test('remote-tap-actions maps sendMode -> deliveryStrategy & executes queue delete/update/sendNow preserving order', async () => {
  const { createTapWriteActions } = await import(pathToFileURL(path.join(REPO, 'user/src/modules/remote-tap-actions.mjs')).href);
  const cid = '11111111-1111-4111-8111-111111111111'; const sendCalls = []; const deleteCalls = [];
  let convoStatus = 'RUNNING';
  let pendingMsgs = [
    {
      id: 'q-1', deliveryStrategy: 2,
      payload: { case: 'stepPayload', value: buildStepPayloadBytes({ text: '原始第一条', media: [{ mimeType: 'image/png', description: 'a.png', inlineData: new Uint8Array([1, 2, 3]) }] }) }
    },
    { id: 'q-2', deliveryStrategy: 2, payload: { case: 'stepPayload', value: buildStepPayloadBytes({ text: '原始第二条' }) } }
  ];
  const lsClient = { sendUserCascadeMessage: async (req) => { sendCalls.push(req); }, deleteAgentMessage: async (req) => { deleteCalls.push(req); } };
  const store = { getState: () => ({ userStatus: { permissionSettings: { globalPreset: 1 } }, trajectorySummaries: { summaries: { [cid]: { status: convoStatus } } } }) };
  const streams = new Map([[cid, { lastStatus: 'RUNNING', lastQueuedMessages: [], ap: { getState: () => ({ pendingAgentMessages: pendingMsgs }) } }]]);
  const actions = createTapWriteActions({
    rt: {}, uuidRe: /^[0-9a-f-]{36}$/i, streams, locateHandles: () => ({ store, lsClient, prefStore: null, actionsCtx: null }), safeCall: (fn) => fn(),
    readPresetInfo: () => ({ globalPreset: 1, adminControls: null }), isConversationActiveInDom: () => false, discoverSlashCommandItems: () => [], flushSummaries: () => {}
  });
  const rQueue = await actions.sendMessage({ cascadeId: cid, text: '排队发', sendMode: 'queue' }); equal(rQueue.ok, true); equal(rQueue.deliveryStrategy, 2);
  equal(rQueue.queued, true); equal(sendCalls.at(-1).deliveryStrategy, 2); const rSteer = await actions.sendMessage({ cascadeId: cid, text: '立即发', sendMode: 'steer' });
  equal(rSteer.ok, true); equal(rSteer.deliveryStrategy, 1); equal(rSteer.queued, false);
  equal(sendCalls.at(-1).deliveryStrategy, 1); convoStatus = 'IDLE'; streams.get(cid).lastStatus = 'IDLE';
  const rIdle = await actions.sendMessage({ cascadeId: cid, text: '空闲发', sendMode: 'queue' }); equal(rIdle.ok, true); equal(rIdle.deliveryStrategy, 1);
  equal(rIdle.queued, false); sendCalls.length = 0; deleteCalls.length = 0;
  const rUpd = await actions.updateQueuedMessage({ cascadeId: cid, messageId: 'q-1', text: '修改后的第一条' }); equal(rUpd.ok, true);
  deepEqual(deleteCalls.map((d) => d.messageId), ['q-1', 'q-2']); equal(sendCalls.length, 2); equal(sendCalls[0].deliveryStrategy, 2);
  equal(sendCalls[0].items[0].chunk.value, '修改后的第一条'); equal(sendCalls[0].media.length, 1); equal(sendCalls[1].deliveryStrategy, 2);
  equal(sendCalls[1].items[0].chunk.value, '原始第二条'); sendCalls.length = 0; deleteCalls.length = 0;
  const rNow = await actions.sendQueuedMessageNow({ cascadeId: cid, messageId: 'q-1' }); equal(rNow.ok, true); equal(rNow.deliveryStrategy, 1);
  deepEqual(deleteCalls, [{ messageId: 'q-1', recipient: cid }]); equal(sendCalls.length, 1); equal(sendCalls[0].deliveryStrategy, 1);
  equal(sendCalls[0].media.length, 1); deleteCalls.length = 0; const rDel = await actions.deleteQueuedMessage({ cascadeId: cid, messageId: 'q-2' });
  equal(rDel.ok, true); deepEqual(deleteCalls, [{ messageId: 'q-2', recipient: cid }]); deleteCalls.length = 0;
  lsClient.sendUserCascadeMessage = async () => { throw new Error('send rejected'); }; const req = { cascadeId: cid, messageId: 'q-1', text: '编辑', messageIds: ['q-1', 'q-2'] };
  for (const op of [actions.updateQueuedMessage, actions.sendQueuedMessageNow, actions.mergeSendQueuedMessages]) { equal((await op(req)).ok, false); equal(deleteCalls.length, 0); }
  lsClient.sendUserCascadeMessage = async (payload) => { sendCalls.push(payload); }; const merged = await actions.mergeSendQueuedMessages(req);
  equal(merged.text, '【任务 1】\n原始第一条\n关联图片：图片1\n\n【任务 2】\n原始第二条'); equal(sendCalls.at(-1).media.length, 1); equal(deleteCalls.length, 2);
});

test('Protocol & Gateway write specs support convo.send sendMode and AGY queue RPCs', async () => {
  for (const m of ['convo.queue.update', 'convo.queue.delete', 'convo.queue.sendNow']) { equal(proto.REMOTE_WRITE_ACTIONS.has(m), true, `REMOTE_WRITE_ACTIONS missing ${m}`); equal(routerMod.isWsWriteMethod(m), true, `WRITE_METHODS missing ${m}`); }
  const cid = '22222222-2222-4222-8222-222222222222';
  const sSend = specs.validateAndBuildWriteSpec('convo.send', { cascadeId: cid, text: 'hello', sendMode: 'queue', idempotencyKey: 'idem-send-1234' }); equal(sSend.ok, true);
  equal(sSend.rpcParams.sendMode, 'queue');
  const sBadMode = specs.validateAndBuildWriteSpec('convo.send', { cascadeId: cid, text: 'hello', sendMode: 'bogus', idempotencyKey: 'idem-send-1234' });
  equal(sBadMode.ok, false); equal(sBadMode.error, 'invalid_send_mode');
  const sUpd = specs.validateAndBuildWriteSpec('convo.queue.update', { cascadeId: cid, messageId: 'srv-msg-1', text: 'updated text', turboWriteConfirmed: true, idempotencyKey: 'idem-qupd-1234' });
  equal(sUpd.ok, true); equal(sUpd.rpcParams.messageId, 'srv-msg-1'); equal(sUpd.rpcParams.text, 'updated text');
  const sDel = specs.validateAndBuildWriteSpec('convo.queue.delete', { cascadeId: cid, messageId: 'srv-msg-1', idempotencyKey: 'idem-qdel-1234' }); equal(sDel.ok, true);
  equal(sDel.rpcParams.messageId, 'srv-msg-1');
  const sNow = specs.validateAndBuildWriteSpec('convo.queue.sendNow', { cascadeId: cid, messageId: 'srv-msg-1', text: 'fallback text', turboWriteConfirmed: true, idempotencyKey: 'idem-qnow-1234' });
  equal(sNow.ok, true); equal(sNow.rpcParams.messageId, 'srv-msg-1');
});

test('PWA AGY busy-send persistence, Settings UI, + menu, footer pill & queue bar/modal', async t => {
  mountPwa(t, '<div id="menu"></div><div id="queue"></div><div id="footer"></div><div id="attach"></div>', { url: 'https://agy.example.test/' });
  const mobMod = await import('../../remote/pwa/src/mobile-appearance.mjs'); const panelMod = await import('../../remote/pwa/src/studio-panel.mjs');
  const compMod = await import('../../remote/pwa/src/codex-composer.mjs'); const barMod = await import('../../remote/pwa/src/composer-bar.mjs');
  equal(mobMod.loadAgyBusySendMode(), 'queue'); mobMod.saveAgyBusySendMode('steer'); equal(mobMod.loadAgyBusySendMode(), 'steer');
  const st = { selectedId: 'cid-a', agyBusySendMode: mobMod.loadAgyBusySendMode(), agyBusySendByCid: mobMod.loadAgyBusySendByCid() };
  deepEqual(mobMod.resolveAgyBusySendMode(st, 'cid-a'), { mode: 'steer', isSessionOverride: false });
  st.agyBusySendByCid = mobMod.saveAgyBusySendForCid(st.agyBusySendByCid, 'cid-a', 'queue');
  deepEqual(mobMod.resolveAgyBusySendMode(st, 'cid-a'), { mode: 'queue', isSessionOverride: true });
  deepEqual(mobMod.resolveAgyBusySendMode(st, 'cid-b'), { mode: 'steer', isSessionOverride: false }); equal(mobMod.loadAgyBusySendByCid()['cid-a'], 'queue');
  const menuEl = document.getElementById('menu'); let pickedGlobal = 'queue';
  const renderSettings = () => panelMod.renderMobileMoreMenu(menuEl, { open: true, section: 'session', activeEngine: 'agy', agyBusySendMode: pickedGlobal, onSelectAgyBusySendMode: (m) => { pickedGlobal = m; renderSettings(); } });
  renderSettings(); const steerBtn = query(menuEl, '[data-agy-busy-opt="steer"]'); check(steerBtn);
  equal(steerBtn.getAttribute('aria-checked'), 'false'); steerBtn.click(); equal(pickedGlobal, 'steer');
  equal(query(menuEl, '[data-agy-busy-opt="steer"]')?.getAttribute('aria-checked'), 'true');
  equal(query(menuEl, '[data-agy-busy-opt="queue"]')?.getAttribute('aria-checked'), 'false'); let toggledTo = ''; const attachEl = document.getElementById('attach');
  const footerEl = document.getElementById('footer');
  barMod.renderComposerFooterBar({ composerFooter: footerEl, attachPopover: attachEl }, {
    canWrite: true, online: true, hasSelection: true,
    extraPills: compMod.buildAgyFooterStatusPills({ mode: 'queue', isSessionOverride: true, canWrite: true, onToggleBusySendMode: (m) => { toggledTo = m; } }),
    extraAttachItems: compMod.buildAgyAttachItems({ mode: 'queue', canWrite: true, onToggleBusySendMode: (m) => { toggledTo = m; } })
  });
  const pillBtn = query(footerEl, '[data-agy-busy-mode="queue"]'); check(pillBtn); equal(pillBtn.getAttribute('data-codex-state'), 'queue');
  pillBtn.click(); equal(toggledTo, 'steer'); toggledTo = '';
  const plusBtn = query(footerEl, '.rc-attach-btn'); check(plusBtn); plusBtn.click();
  const menuOpt = query(attachEl, '[data-codex-opt="busy"]'); check(menuOpt); menuOpt.click();
  equal(toggledTo, 'steer'); const queueEl = document.getElementById('queue');
  const qItems = [{ id: 'm1', text: '排队第一条', mediaCount: 1 }, { id: 'm2', text: '排队第二条', mediaCount: 0 }]; let startedNow = null; let openedSheet = false;
  compMod.renderCodexComposerExtras({
    queueBarEl: queueEl, items: qItems, canWrite: true, isBusy: true, allowStartWhileBusy: true, startLabel: '立即发送', onOpenQueueSheet: () => { openedSheet = true; },
    onStartQueued: (it) => { startedNow = it; }
  });
  equal(queueEl.classList.contains('rc-hidden'), false); check(queueEl.textContent.includes('排队第一条 [图片]')); check(queueEl.textContent.includes('2 条'));
  const barSendNowBtn = Array.from(queryAll(queueEl, 'button')).find((b) => b.textContent === '立即发送'); check(barSendNowBtn); barSendNowBtn.click();
  equal(startedNow?.id, 'm1'); const manageBtn = Array.from(queryAll(queueEl, 'button')).find((b) => b.textContent === '管理'); manageBtn.click();
  equal(openedSheet, true); let edited = null; let deleted = null;
  let modalSent = null;
  const modal = compMod.openCodexQueueModal({
    threadTitle: '测试 AGY 会话', items: qItems, isBusy: true, canWrite: true, allowStartWhileBusy: true, startLabel: '立即发送', dialogLabel: 'AGY 待发队列管理',
    onUpdateItem: async (it, txt) => { edited = { id: it.id, txt }; }, onDeleteItem: async (it) => { deleted = it.id; }, onStartItem: async (it) => { modalSent = it.id; }
  });
  const dialog = query(document, '[aria-label="AGY 待发队列管理"]'); check(dialog); equal(query(dialog, '[aria-label="上移"]'), null);
  const firstCard = query(dialog, '[data-queue-id="m1"]'); check(firstCard.textContent.includes('图片 ×1')); const ta = query(firstCard, 'textarea');
  ta.value = '编辑后的内容'; const saveBtn = Array.from(queryAll(firstCard, 'button')).find((b) => b.textContent === '保存'); saveBtn.click();
  await delay(10); deepEqual(edited, { id: 'm1', txt: '编辑后的内容' }); const secondCard = query(dialog, '[data-queue-id="m2"]');
  const delBtn = Array.from(queryAll(secondCard, 'button')).find((b) => b.textContent === '删除'); delBtn.click(); await delay(10);
  equal(deleted, 'm2'); const sendNowModalBtn = Array.from(query(dialog, '[data-queue-id="m1"]').querySelectorAll('button')).find((b) => b.textContent === '立即发送');
  sendNowModalBtn.click(); await delay(10); equal(modalSent, 'm1');
  modal.close();
});

test('Multi-session drafts persist across AGY/Codex, app backgrounding, and render themed 编辑中 badge in sidebar', async t => {
  mountPwa(t, '<div id="list"></div><textarea id="inp"></textarea>', { url: 'https://agy.example.test/' });
  const sheets = await import('../../remote/pwa/src/mobile-sheets.mjs'); const layout = await import('../../remote/pwa/src/app-layout.mjs');
  const sidebar = await import('../../remote/pwa/src/sidebar-view.mjs'); const cidA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const cidB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'; const cidC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'; const tid1 = 'thread-codex-1';
  const tid2 = 'thread-codex-2'; sheets.saveConversationDraft(cidA, 'AGY 会话 A 草稿'); sheets.saveConversationDraft(cidB, 'AGY 会话 B 草稿');
  sheets.saveConversationDraft(cidC, '   '); sheets.saveConversationDraft(`codex:${tid1}`, 'Codex 线程 1 草稿'); sheets.saveConversationDraft(`codex:${tid2}`, 'Codex 线程 2 草稿');
  equal(sheets.loadConversationDraft(cidA), 'AGY 会话 A 草稿'); equal(sheets.loadConversationDraft(cidB), 'AGY 会话 B 草稿'); equal(sheets.loadConversationDraft(cidC), '');
  equal(sheets.loadConversationDraft(`codex:${tid1}`), 'Codex 线程 1 草稿'); equal(sheets.loadConversationDraft(`codex:${tid2}`), 'Codex 线程 2 草稿');
  const agySet = sheets.listDraftConversationIds('agy'); deepEqual([...agySet].sort(), [cidA, cidB]); const cxSet = sheets.listDraftConversationIds('codex');
  deepEqual([...cxSet].sort(), [tid1, tid2]); const inp = document.getElementById('inp');
  const appState = {
    activeEngine: 'agy', selectedId: cidC, draftText: '', draftMedia: [], draftMediaByCid: new Map(),
    codex: { selectedThreadId: tid1, draftText: '', draftMedia: [], draftMediaByThread: new Map() }
  };
  inp.value = '切到微信前正在输入的话'; equal(layout.flushActiveDraft(appState, { draftInput: inp }), true); equal(appState.draftText, '切到微信前正在输入的话');
  equal(sheets.loadConversationDraft(cidC), '切到微信前正在输入的话'); appState.activeEngine = 'codex'; inp.value = 'Codex 后台保留草稿';
  equal(layout.flushActiveDraft(appState, { draftInput: inp }), true); equal(appState.codex.draftText, 'Codex 后台保留草稿');
  equal(sheets.loadConversationDraft(`codex:${tid1}`), 'Codex 后台保留草稿'); const mediaCid = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const agyCombined = sheets.collectEngineDraftIds({ engine: 'agy', activeId: cidC, activeText: '', activeMedia: [], mediaById: new Map([[mediaCid, [{ id: 'img1' }]]]) });
  equal(agyCombined.has(cidA), true); equal(agyCombined.has(cidB), true); equal(agyCombined.has(mediaCid), true);
  equal(agyCombined.has(cidC), false); const listEl = document.getElementById('list');
  const mockState = {
    selectedId: cidA, filter: 'all', searchQuery: '', includeSubagents: false, selectedProjectId: '', sidebarGroupBy: 'project', pinnedCollapsed: false,
    collapsedProjects: new Set(), expandedProjectGroups: new Set(), mobileTab: 'chats', studioOverview: { projects: [{ id: 'p1', name: 'demo-proj' }], worktreeByCid: {} },
    conversations: [
      { id: cidA, title: '置顶编辑会话', status: 'IDLE', stepCount: 4, pinned: true, projectId: 'p1', lastModifiedTime: '2026-12-10T09:00:00Z', waitingSteps: [] },
      { id: cidB, title: '普通编辑会话', status: 'IDLE', stepCount: 6, pinned: false, projectId: 'p1', lastModifiedTime: '2026-12-10T08:00:00Z', waitingSteps: [] },
      { id: cidC, title: '无草稿会话', status: 'IDLE', stepCount: 2, pinned: false, projectId: 'p1', lastModifiedTime: '2026-12-10T07:00:00Z', waitingSteps: [] }
    ]
  };
  sidebar.renderSidebarListView({ state: mockState, refs: { sidebarList: listEl }, resolvedLayoutMode: 'mobile', draftIds: new Set([cidA, cidB]), onSelectConversation: () => {} });
  const rows = Array.from(queryAll(listEl, '.rc-convo-item')); equal(rows.length, 3); const pinnedRow = rows.find((r) => r.textContent.includes('置顶编辑会话'));
  const regularDraftRow = rows.find((r) => r.textContent.includes('普通编辑会话')); const plainRow = rows.find((r) => r.textContent.includes('无草稿会话'));
  equal(pinnedRow?.getAttribute('data-has-draft'), 'true'); equal(pinnedRow?.querySelector('.rc-convo-draft-badge')?.textContent, '编辑中');
  equal(regularDraftRow?.getAttribute('data-has-draft'), 'true'); equal(regularDraftRow?.querySelector('.rc-convo-top .rc-convo-draft-badge')?.textContent, '编辑中');
  equal(plainRow?.getAttribute('data-has-draft'), 'false'); equal(plainRow?.querySelector('.rc-convo-draft-badge'), null);
  const tlCss = fs.readFileSync(path.join(REPO, 'remote/pwa/src/styles/timeline.css'), 'utf8');
  const lgCss = fs.readFileSync(path.join(REPO, 'remote/pwa/src/styles/liquid-glass.css'), 'utf8');
  match(tlCss, /\.rc-convo-draft-badge\{[^}]*var\(--rc-accent\)[^}]*var\(--rc-accent-soft\)/); match(lgCss, /\.rc-convo-draft-badge\{[^}]*var\(--rc-accent\)[^}]*var\(--g-ls/);
});

test('Queue modal preserves textarea DOM, focus, and unsaved edits across live refreshes, structural updates, and transient empty saves', async t => {
  mountPwa(t, '<div id="qbar"></div>', { url: 'https://agy.example.test/' }); const qbar = document.getElementById('qbar'); let openCalls = 0;
  composer.renderCodexComposerExtras({
    queueBarEl: qbar, items: [{ id: 'q1', text: '排队一' }, { id: 'q2', text: '排队二' }], canWrite: true, isBusy: true, allowStartWhileBusy: true, startLabel: '立即发送',
    onOpenQueueSheet: () => { openCalls += 1; }
  });
  const manageBtn1 = Array.from(queryAll(qbar, 'button')).find((b) => b.textContent === '管理'); check(manageBtn1);
  composer.renderCodexComposerExtras({
    queueBarEl: qbar, items: [{ id: 'q1', text: '排队一' }, { id: 'q2', text: '排队二' }], canWrite: true, isBusy: true, allowStartWhileBusy: true, startLabel: '立即发送',
    onOpenQueueSheet: () => { openCalls += 10; }
  });
  const manageBtn2 = Array.from(queryAll(qbar, 'button')).find((b) => b.textContent === '管理'); equal(manageBtn1, manageBtn2); manageBtn2.click();
  equal(openCalls, 10); const savedCalls = []; let releaseSlowSave = null;
  let closedCount = 0;
  const modal = composer.openCodexQueueModal({
    threadTitle: '队列编辑测试', items: [{ id: 'q1', text: '第一条原文' }, { id: 'q2', text: '第二条原文' }], isBusy: true, canWrite: true, allowStartWhileBusy: true, startLabel: '立即发送',
    onUpdateItem: async (it, txt) => { savedCalls.push({ id: it.id, text: txt }); if (releaseSlowSave === 'arm') { await new Promise((resolve) => { releaseSlowSave = resolve; }); } },
    onClose: () => { closedCount += 1; }
  });
  check(modal); const row2 = query(document, '[data-queue-id="q2"]'); const ta2 = row2?.querySelector('textarea');
  check(ta2); ta2.focus(); ta2.value = '第二条正在编辑未保存';
  ta2.dispatchEvent(new window.Event('input', { bubbles: true })); equal(document.activeElement, ta2);
  for (let i = 0; i < 4; i += 1) { modal.updateItems([{ id: 'q1', text: '第一条原文' }, { id: 'q2', text: '第二条原文' }]); }
  const ta2AfterSame = query(document, '[data-queue-id="q2"] textarea'); equal(ta2AfterSame, ta2); equal(document.activeElement, ta2);
  equal(ta2.value, '第二条正在编辑未保存'); modal.updateItems([{ id: 'q2', text: '第二条原文' }, { id: 'q3', text: '新加入第三条' }]); equal(query(document, '[data-queue-id="q1"]'), null);
  const row2Moved = query(document, '[data-queue-id="q2"]'); equal(row2Moved?.querySelector('textarea'), ta2); equal(document.activeElement, ta2);
  equal(ta2.value, '第二条正在编辑未保存'); equal(row2Moved?.querySelector('.rc-codex-q-badge')?.textContent, '#1 下一条发送'); check(query(document, '[data-queue-id="q3"]'));
  const ta3 = query(document, '[data-queue-id="q3"] textarea'); ta3.value = '第三条也有未保存草稿'; ta3.dispatchEvent(new window.Event('input', { bubbles: true }));
  releaseSlowSave = 'arm'; const saveBtn2 = Array.from(queryAll(row2Moved, 'button')).find((b) => b.textContent === '保存'); saveBtn2.click();
  await delay(0); modal.updateItems([]); check(query(document, '[data-queue-id="q3"]'));
  releaseSlowSave(); await delay(0); deepEqual(savedCalls, [{ id: 'q2', text: '第二条正在编辑未保存' }]);
  equal(query(document, '[data-queue-id="q3"] textarea')?.value, '第三条也有未保存草稿'); const backdrop = query(document, '.rc-modal-backdrop'); check(backdrop);
  ta3.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true })); backdrop.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); equal(closedCount, 0);
  backdrop.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); equal(closedCount, 1);
  const codexCtrlSrc = fs.readFileSync(path.join(REPO, 'remote/pwa/src/codex-controller.mjs'), 'utf8'); match(codexCtrlSrc, /activeQueueModal && activeQueueModal\.tid === tid/);
  match(codexCtrlSrc, /hasOpenQueueModal:\s*\(\)\s*=>\s*Boolean\(activeQueueModal\)/);
  const tapSrc = fs.readFileSync(path.join(REPO, 'user/src/modules/remote-tap.mjs'), 'utf8'); match(tapSrc, /\.\.\.\(hasQueueInfo \? \{ queuedMessages \} : \{\}\)/);
  const tapSessionSrc = fs.readFileSync(path.join(REPO, 'remote/pwa/src/tap-session.mjs'), 'utf8'); match(tapSessionSrc, /rc-codex-queue-modal/);
});

test('AGY sequential queue dispatches strictly 1-by-1 on idle, supports reorder & newline merge-send, and pauses on cancel', async () => {
  const { createTapQueueManager } = await import(pathToFileURL(path.join(REPO, 'user/src/modules/remote-tap-queue.mjs')).href);
  const { createTapWriteActions } = await import(pathToFileURL(path.join(REPO, 'user/src/modules/remote-tap-actions.mjs')).href);
  for (const m of ['convo.queue.reorder', 'convo.queue.mergeSend']) { equal(proto.REMOTE_WRITE_ACTIONS.has(m), true, `REMOTE_WRITE_ACTIONS missing ${m}`); equal(routerMod.isWsWriteMethod(m), true, `WRITE_METHODS missing ${m}`); }
  const cid = '33333333-3333-4333-8333-333333333333';
  const reorderSpec = specs.validateAndBuildWriteSpec('convo.queue.reorder', { cascadeId: cid, messageIds: ['agq-2', 'agq-1'], idempotencyKey: 'qord_test_1' });
  equal(reorderSpec.ok, true); deepEqual(reorderSpec.rpcParams.messageIds, ['agq-2', 'agq-1']);
  const mergeSpec = specs.validateAndBuildWriteSpec('convo.queue.mergeSend', { cascadeId: cid, messageIds: ['agq-1', 'agq-3'], textOverrides: { 'agq-3': '覆盖后的第三条' }, turboWriteConfirmed: true, idempotencyKey: 'qmerge_test_1' });
  equal(mergeSpec.ok, true); deepEqual(mergeSpec.rpcParams.messageIds, ['agq-1', 'agq-3']); equal(mergeSpec.rpcParams.textOverrides['agq-3'], '覆盖后的第三条');
  let convoStatus = 'IDLE'; const sendCalls = []; const emitted = [];
  const streams = new Map();
  const store = { getState: () => ({ userStatus: { permissionSettings: { globalPreset: 1 } }, trajectorySummaries: { summaries: { [cid]: { status: convoStatus, waitingSteps: [] } } } }) };
  const lsClient = { sendUserCascadeMessage: async (req) => { sendCalls.push(req); }, deleteAgentMessage: async () => {}, cancelCascadeInvocation: async () => { convoStatus = 'IDLE'; } };
  const queueStore = { queuesByCid: new Map(), pausedByCancel: new Set(), awaitingTurnStartUntil: new Map(), seq: 0 };
  const queueManager = createTapQueueManager({
    streams, locateHandles: () => ({ store, lsClient, prefStore: null }), safeCall: (fn) => fn(), readPresetInfo: () => ({ globalPreset: 1, adminControls: null }),
    discoverSlashCommandItems: () => [], emitEvent: (kind, data) => emitted.push({ kind, data }), flushSummaries: () => {}, autoDispatchDelayMs: 25, awaitStartMs: 250,
    storeState: queueStore
  });
  const actions = createTapWriteActions({
    rt: {}, uuidRe: /^[0-9a-f-]{36}$/i, streams, locateHandles: () => ({ store, lsClient, prefStore: null, actionsCtx: null }), safeCall: (fn) => fn(),
    readPresetInfo: () => ({ globalPreset: 1, adminControls: null }), isConversationActiveInDom: () => false, discoverSlashCommandItems: () => [], flushSummaries: () => {},
    queueManager
  });
  try {
    const r0 = await actions.sendMessage({ cascadeId: cid, text: '首条消息', sendMode: 'queue' }); equal(r0.ok, true); equal(r0.queued, false);
    equal(r0.deliveryStrategy, 1); equal(sendCalls.length, 1); equal(sendCalls[0].items[0].chunk.value, '首条消息');
    const r1 = await actions.sendMessage({ cascadeId: cid, text: '排队第一条', sendMode: 'queue' }); equal(r1.ok, true); equal(r1.queued, true);
    equal(sendCalls.length, 1); convoStatus = 'RUNNING'; queueManager.observeConversation(cid);
    const r2 = await actions.sendMessage({ cascadeId: cid, text: '排队第二条', sendMode: 'queue' });
    const r3 = await actions.sendMessage({ cascadeId: cid, text: '排队第三条', sendMode: 'queue' }); equal(r2.queued, true); equal(r3.queued, true);
    equal(queueManager.getCombinedQueue(cid).length, 3); equal(sendCalls.length, 1); const id1 = r1.queuedMessage.id;
    const id2 = r2.queuedMessage.id; const id3 = r3.queuedMessage.id; const reord = await actions.reorderQueuedMessages({ cascadeId: cid, messageIds: [id2, id1, id3] });
    equal(reord.ok, true); deepEqual(reord.queuedMessages.map((x) => x.id), [id2, id1, id3]); convoStatus = 'IDLE';
    queueManager.observeConversation(cid); await delay(70); equal(sendCalls.length, 2);
    equal(sendCalls[1].items[0].chunk.value, '排队第二条'); equal(sendCalls[1].deliveryStrategy, 1); deepEqual(queueManager.getCombinedQueue(cid).map((x) => x.id), [id1, id3]);
    convoStatus = 'RUNNING'; queueManager.observeConversation(cid); await delay(40);
    equal(sendCalls.length, 2); convoStatus = 'IDLE'; queueManager.observeConversation(cid);
    await delay(70); equal(sendCalls.length, 3); equal(sendCalls[2].items[0].chunk.value, '排队第一条');
    deepEqual(queueManager.getCombinedQueue(cid).map((x) => x.id), [id3]); convoStatus = 'RUNNING'; queueManager.observeConversation(cid);
    await actions.cancelConversation({ cascadeId: cid }); queueManager.observeConversation(cid); await delay(70);
    equal(sendCalls.length, 3); equal(queueManager.getCombinedQueue(cid).length, 1); convoStatus = 'RUNNING';
    queueManager.observeConversation(cid); const r4 = await actions.sendMessage({ cascadeId: cid, text: '保留的第四条', sendMode: 'queue' });
    const r5 = await actions.sendMessage({ cascadeId: cid, text: '合并的第五条', sendMode: 'queue' });
    const mRes = await actions.mergeSendQueuedMessages({ cascadeId: cid, messageIds: [id3, r5.queuedMessage.id], textOverrides: { [r5.queuedMessage.id]: '编辑后的第五条' } });
    equal(mRes.ok, true); equal(mRes.mergedCount, 2); equal(mRes.text, '排队第三条\n编辑后的第五条');
    equal(sendCalls.length, 4); equal(sendCalls[3].items[0].chunk.value, '排队第三条\n编辑后的第五条'); equal(sendCalls[3].deliveryStrategy, 1);
    deepEqual(queueManager.getCombinedQueue(cid).map((x) => x.id), [r4.queuedMessage.id]); check(emitted.some((e) => e.kind === 'agy_queue'));
    const media = [{ name: 'phone.png', mimeType: 'image/png', dataBase64: 'AQID' }]; const file = '[已上传附件]\n- detail.log: C:\\work\\detail.log';
    const q = await actions.sendMessage({ cascadeId: cid, text: file, sendMode: 'queue', media }); const messageId = q.queuedMessage.id;
    const edit = (params) => actions.updateQueuedMessage({ cascadeId: cid, messageId, ...params }); equal((await edit({ text: '说明' })).text, '说明\n\n' + file);
    equal(queueManager.peekManaged(cid, messageId).media.length, 1);
    equal((await edit({ text: '', replaceFiles: true, imageEdit: { count: 1, remove: [], add: media } })).ok, true);
    equal(queueManager.peekManaged(cid, messageId).media.length, 2); equal((await edit({ text: '', imageEdit: { count: 2, remove: [0], add: [] } })).ok, true);
    equal(queueManager.peekManaged(cid, messageId).media.length, 1);
    const merged = await actions.mergeSendQueuedMessages({ cascadeId: cid, messageIds: [messageId, r4.queuedMessage.id] });
    equal(merged.text, '【任务 1】\n保留的第四条\n\n【任务 2】\n关联图片：图片1'); equal(sendCalls.at(-1).media.length, 1); const messageIds = [];
    for (let i = 0; i < 4; i++) { const queued = await actions.sendMessage({ cascadeId: cid, text: '', sendMode: 'queue', media: Array(4).fill(media[0]) }); messageIds.push(queued.queuedMessage.id); }
    const excess = await actions.mergeSendQueuedMessages({ cascadeId: cid, messageIds }); equal(excess.error, 'too_many_media_items');
    equal(queueManager.getCombinedQueue(cid).length, 4);
  } finally { queueManager.dispose(); }
});

test('Queue UI multi-select merge-send joins checked items with newline, keeps selection across updates, and validates Codex mergeSend RPC', async t => {
  mountPwa(t, '<div id="qbar"></div>', { url: 'https://agy.example.test/' });
  const { createCodexRpcHandler, CODEX_WRITE_METHODS } = await import(pathToFileURL(path.join(REPO, 'remote/gateway/codex-rpc-handler.mjs')).href);
  equal(CODEX_WRITE_METHODS.has('codex.thread.queue.mergeSend'), true); let forwarded = null;
  const rpcHandler = createCodexRpcHandler({ codexAdapter: { queueMergeSend: async (p) => { forwarded = p; return { ok: true, mode: 'turn_started', mergedCount: p.queuedSubmissionIds.length, items: [] }; } } });
  const rpcRes = await rpcHandler.handle('codex.thread.queue.mergeSend', { threadId: 'th-1', queuedSubmissionIds: ['qs-1', 'qs-3'], textOverrides: { 'qs-3': '改动三' } }, { device: { role: 'steer', deviceId: 'dev-1' } });
  equal(rpcRes.ok, true); deepEqual(forwarded, { threadId: 'th-1', queuedSubmissionIds: ['qs-1', 'qs-3'], textOverrides: { 'qs-3': '改动三' } });
  const qbar = document.getElementById('qbar'); let mergeSheetOpened = 0;
  composer.renderCodexComposerExtras({ queueBarEl: qbar, items: [{ id: 'q1', text: '仅一条' }], canWrite: true, isBusy: true, onOpenQueueSheet: () => {}, onOpenMergeSheet: () => { mergeSheetOpened += 1; } });
  equal(Array.from(queryAll(qbar, 'button')).some((b) => b.textContent === '合并发送'), false);
  composer.renderCodexComposerExtras({
    queueBarEl: qbar, items: [{ id: 'q1', text: '第一条' }, { id: 'q2', text: '第二条' }], canWrite: true, isBusy: true, onOpenQueueSheet: () => {},
    onOpenMergeSheet: () => { mergeSheetOpened += 1; }
  });
  const barMergeBtn = Array.from(queryAll(qbar, 'button')).find((b) => b.textContent === '合并发送'); check(barMergeBtn); barMergeBtn.click();
  equal(mergeSheetOpened, 1); let mergeCall = null;
  const modal = composer.openCodexQueueModal({
    threadTitle: '合并发送测试', items: [{ id: 'q1', text: '任务一' }, { id: 'q2', text: '任务二' }, { id: 'q3', text: '任务三' }], isBusy: true, canWrite: true,
    onMergeSendItems: async (picked, mergedText, textOverrides) => { mergeCall = { ids: picked.map((x) => x.id), mergedText, textOverrides }; }
  });
  const chk1 = query(document, '[data-queue-id="q1"] .rc-codex-q-check'); const chk2 = query(document, '[data-queue-id="q2"] .rc-codex-q-check');
  const chk3 = query(document, '[data-queue-id="q3"] .rc-codex-q-check'); const ta3 = query(document, '[data-queue-id="q3"] textarea');
  const mergeBtn = Array.from(queryAll(document, '.rc-codex-q-merge-bar button')).find((b) => b.textContent.startsWith('合并发送')); check(chk1 && chk2 && chk3 && ta3 && mergeBtn);
  equal(mergeBtn.disabled, true); chk1.checked = true; chk1.dispatchEvent(new window.Event('change', { bubbles: true }));
  equal(mergeBtn.disabled, true); chk3.checked = true; chk3.dispatchEvent(new window.Event('change', { bubbles: true }));
  equal(mergeBtn.disabled, false); equal(mergeBtn.textContent, '合并发送 (2)'); ta3.value = '任务三（已改）';
  ta3.dispatchEvent(new window.Event('input', { bubbles: true }));
  modal.updateItems([{ id: 'q1', text: '任务一' }, { id: 'q2', text: '任务二' }, { id: 'q3', text: '任务三' }, { id: 'q4', text: '任务四' }]);
  equal(query(document, '[data-queue-id="q1"] .rc-codex-q-check')?.checked, true); equal(query(document, '[data-queue-id="q3"] .rc-codex-q-check')?.checked, true);
  equal(query(document, '[data-queue-id="q2"] .rc-codex-q-check')?.checked, false); equal(query(document, '[data-queue-id="q3"] textarea')?.value, '任务三（已改）'); mergeBtn.click();
  await delay(0); deepEqual(mergeCall, { ids: ['q1', 'q3'], mergedText: '任务一\n任务三（已改）', textOverrides: { q3: '任务三（已改）' } });
  equal(query(document, '[data-queue-id="q1"]'), null); equal(query(document, '[data-queue-id="q3"]'), null); check(query(document, '[data-queue-id="q2"]'));
  check(query(document, '[data-queue-id="q4"]')); modal.close();
});

test('demoting steer to observe rejects an open queue merge before any write', async () => {
  const state = { selectedId: 'active', identity: { role: 'steer' } }; const ws = { mergeSendQueuedMessages: () => assert.fail('read-only merge reached the gateway') };
  const actions = createConvoActionHandlers({ state, getWsClient: () => ws, canSteer: () => state.identity.role === 'steer' }); state.identity.role = 'observe';
  await assert.rejects(actions.handleMergeSendQueuedMessages('active', [{ id: 'a' }, { id: 'b' }]), { message: '连接已断开或没有写入权限' });
});
