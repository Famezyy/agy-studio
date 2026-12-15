import { rpcError } from '../rpc/errors.mjs';
import { UUID_RE } from '../env.mjs';
import { evalOnHost, resolvePrimaryHostEntry } from '../host-tap.mjs';
import { isTurboPreset, SILENT_RESUME_PROMPT, validQueueImageEdit, validateMediaItems } from '../../../remote/shared/protocol.mjs';
import { collectResumeState } from '../services/resume-detector.mjs';
import { MAX_FIELD_CHARS } from './disk-fallback.mjs';
import { isCascadeWriteRecent, withCascadeWriteLock } from './cascade-lock.mjs';
import { collectStudioOverview, getRemoteResumeState, readRemoteStudioPrefs } from './studio-bridge.mjs';

function validateRemoteMediaList(rawMedia) {
  const checked = validateMediaItems(rawMedia);
  if (!checked.ok) throw rpcError(checked.error);
  return checked.items;
}

export function requireCascadeId(params) {
  const cascadeId = typeof params?.cascadeId === 'string' ? params.cascadeId.trim() : '';
  if (!UUID_RE.test(cascadeId)) throw rpcError('invalid_cascade_id');
  return cascadeId;
}

function requireMessageId(params) {
  const messageId = typeof params?.messageId === 'string' ? params.messageId.trim() : '';
  if (!messageId || messageId.length > 160) throw rpcError('invalid_message_id');
  return messageId;
}

function requireMessageIds(params) {
  const messageIds = Array.isArray(params?.messageIds)
    ? params.messageIds.map((x) => (typeof x === 'string' ? x.trim() : '')).filter((id) => id && id.length <= 160)
    : [];
  if (messageIds.length === 0 || messageIds.length > 50) throw rpcError('invalid_message_ids');
  return messageIds;
}

async function requireTurboConfirmation(host, params) {
  const capRes = await evalOnHost(host, 'window.__agRemoteTap ? window.__agRemoteTap.getCapabilities() : null', 2000);
  const preset = capRes.ok && capRes.value && typeof capRes.value === 'object' ? capRes.value.globalPreset : null;
  if (isTurboPreset(preset) && params.turboWriteConfirmed !== true) {
    throw rpcError('turbo_write_confirmation_required');
  }
}

function tapResult(r, fallback) {
  if (!r.ok || !r.value?.ok) throw rpcError(r.value?.error || r.error || fallback);
  return r.value;
}

export function createConversationHandlers({ getBridgeState, invokeTapOnHost, resolveHostForCascade }) {
  async function handleConvoCreate(params = {}) {
    if (typeof params?.text !== 'string') throw rpcError('invalid_text');
    const text = params.text;
    if (!text.trim() || text.length > MAX_FIELD_CHARS) throw rpcError('invalid_text_length');
    const projectId = typeof params?.projectId === 'string' ? params.projectId.trim() : '';
    if (projectId && !/^[A-Za-z0-9._:-]{1,128}$/.test(projectId)) throw rpcError('invalid_project_id');

    const host = await resolvePrimaryHostEntry({ maxCacheAgeMs: 0 });
    if (!host) throw rpcError('host_offline');
    await requireTurboConfirmation(host, params);

    const r = await invokeTapOnHost(
      host,
      'convo.create',
      {
        text, ...(projectId ? { projectId } : {}),
        turboWriteConfirmed: Boolean(params.turboWriteConfirmed),
      },
      12_000
    );
    return tapResult(r, 'create_failed');
  }

  async function handleConvoSend(params = {}) {
    const cascadeId = requireCascadeId(params);
    if (typeof params?.text !== 'string') throw rpcError('invalid_text');
    const text = params.text;
    const approvedArtifactUri =
      typeof params?.approvedArtifactUri === 'string' ? params.approvedArtifactUri.trim() : '';
    if (
      approvedArtifactUri &&
      (!/^file:\/\//i.test(approvedArtifactUri) ||
        approvedArtifactUri.length > 1024 ||
        /[\r\n\0]/.test(approvedArtifactUri) ||
        !approvedArtifactUri.toLowerCase().includes(cascadeId.toLowerCase()))
    ) {
      throw rpcError('invalid_artifact_uri');
    }
    const media = validateRemoteMediaList(params?.media);
    if ((!text.trim() && media.length === 0 && !approvedArtifactUri) || text.length > MAX_FIELD_CHARS) {
      throw rpcError('invalid_text_length');
    }

    const rawSendMode = typeof params?.sendMode === 'string' ? params.sendMode.trim().toLowerCase() : '';
    const sendMode = rawSendMode === 'queue' || rawSendMode === 'steer' || rawSendMode === 'auto' ? rawSendMode : '';
    if (rawSendMode && !sendMode) throw rpcError('invalid_send_mode');

    return withCascadeWriteLock(
      cascadeId,
      'remote:send',
      async () => {
        const host = await resolveHostForCascade(cascadeId);
        await requireTurboConfirmation(host, params);

        const r = await invokeTapOnHost(
          host,
          'convo.send',
          {
            cascadeId, text, ...(media.length ? { media } : {}),
            ...(approvedArtifactUri ? { approvedArtifactUri } : {}), ...(sendMode ? { sendMode } : {}),
            turboWriteConfirmed: Boolean(params.turboWriteConfirmed),
          },
          media.length ? 18_000 : 10_000
        );
        return tapResult(r, 'send_failed');
      },
      { markCooldownOnSuccess: true }
    );
  }

  async function handleConvoQueueDelete(params = {}) {
    const cascadeId = requireCascadeId(params);
    const messageId = requireMessageId(params);
    return withCascadeWriteLock(cascadeId, 'remote:queue_delete', async () => {
      const host = await resolveHostForCascade(cascadeId);
      const r = await invokeTapOnHost(host, 'convo.queue.delete', { cascadeId, messageId }, 8000);
      return tapResult(r, 'queue_delete_failed');
    });
  }

  async function handleConvoQueueUpdate(params = {}) {
    const cascadeId = requireCascadeId(params);
    const messageId = requireMessageId(params);
    if (typeof params?.text !== 'string') throw rpcError('invalid_text');
    const text = params.text;
    const edit = params.imageEdit;
    if (edit !== undefined && !validQueueImageEdit(edit)) throw rpcError('invalid_queue_image_edit');
    const imageEdit = edit && { count: edit.count, remove: edit.remove, add: validateRemoteMediaList(edit.add) };
    if ((!text.trim() && !imageEdit) || text.length > MAX_FIELD_CHARS) {
      throw rpcError('invalid_text_length');
    }
    return withCascadeWriteLock(cascadeId, 'remote:queue_update', async () => {
      const host = await resolveHostForCascade(cascadeId);
      await requireTurboConfirmation(host, params);
      const r = await invokeTapOnHost(
        host,
        'convo.queue.update',
        {
          cascadeId, messageId, text, turboWriteConfirmed: Boolean(params.turboWriteConfirmed),
          ...(imageEdit ? { imageEdit } : {}),
          ...(params.replaceFiles === true ? { replaceFiles: true } : {}),
        },
        12_000
      );
      return tapResult(r, 'queue_update_failed');
    });
  }

  async function handleConvoQueueReorder(params = {}) {
    const cascadeId = requireCascadeId(params);
    const messageIds = requireMessageIds(params);
    return withCascadeWriteLock(cascadeId, 'remote:queue_reorder', async () => {
      const host = await resolveHostForCascade(cascadeId);
      const r = await invokeTapOnHost(host, 'convo.queue.reorder', { cascadeId, messageIds }, 8000);
      return tapResult(r, 'queue_reorder_failed');
    });
  }

  async function handleConvoQueueSendNow(params = {}) {
    const cascadeId = requireCascadeId(params);
    const messageId = requireMessageId(params);
    const text = typeof params?.text === 'string' ? params.text.slice(0, MAX_FIELD_CHARS) : '';
    return withCascadeWriteLock(
      cascadeId,
      'remote:queue_send_now',
      async () => {
        const host = await resolveHostForCascade(cascadeId);
        await requireTurboConfirmation(host, params);
        const r = await invokeTapOnHost(
          host,
          'convo.queue.sendNow',
          {
            cascadeId, messageId, ...(text ? { text } : {}),
            turboWriteConfirmed: Boolean(params.turboWriteConfirmed),
          },
          12_000
        );
        return tapResult(r, 'queue_send_now_failed');
      },
      { markCooldownOnSuccess: true }
    );
  }

  async function handleConvoQueueMergeSend(params = {}) {
    const cascadeId = requireCascadeId(params);
    const messageIds = requireMessageIds(params);
    const textOverrides =
      params?.textOverrides && typeof params.textOverrides === 'object' && !Array.isArray(params.textOverrides)
        ? params.textOverrides
        : null;
    return withCascadeWriteLock(
      cascadeId,
      'remote:queue_merge_send',
      async () => {
        const host = await resolveHostForCascade(cascadeId);
        await requireTurboConfirmation(host, params);
        const r = await invokeTapOnHost(
          host,
          'convo.queue.mergeSend',
          {
            cascadeId, messageIds, ...(textOverrides ? { textOverrides } : {}),
            turboWriteConfirmed: Boolean(params.turboWriteConfirmed),
          },
          15_000
        );
        return tapResult(r, 'queue_merge_send_failed');
      },
      { markCooldownOnSuccess: true }
    );
  }

  function sanitizeAskQuestionAnswers(raw) {
    if (!Array.isArray(raw)) return null;
    if (raw.length > 12) return null;
    const out = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') return null;
      const sel = Array.isArray(item.selectedOptionIds)
        ? item.selectedOptionIds.slice(0, 20).map((x) => String(x || '').trim()).filter(Boolean)
        : [];
      const writeIn = typeof item.writeInResponse === 'string' ? item.writeInResponse.trim().slice(0, 2000) : '';
      out.push({ selectedOptionIds: sel, writeInResponse: writeIn, skipped: Boolean(item.skipped) });
    }
    return out;
  }

  async function handleConvoApprove(params = {}) {
    const cascadeId = requireCascadeId(params);
    const decision = params?.decision;
    const validDecision =
      decision === 'allow_once' ||
      decision === 'deny' ||
      decision === 'answer_question' ||
      decision === 'cancel_question';
    if (!validDecision) throw rpcError('invalid_decision');
    const stepIndex = params?.stepIndex;
    if (!Number.isInteger(stepIndex) || stepIndex < 0) throw rpcError('invalid_step_index');
    const waitingStepHash = typeof params?.waitingStepHash === 'string' ? params.waitingStepHash.trim().toLowerCase() : '';
    if (!/^[0-9a-f]{16}$/.test(waitingStepHash)) throw rpcError('invalid_waiting_step_hash');
    let answers;
    if (decision === 'answer_question') {
      answers = sanitizeAskQuestionAnswers(params?.answers);
      if (!answers || answers.length === 0) throw rpcError('invalid_answers');
    }

    return withCascadeWriteLock(cascadeId, 'remote:approve', async () => {
      const host = await resolveHostForCascade(cascadeId);
      const rpcPayload = { cascadeId, stepIndex, waitingStepHash, decision };
      if (answers) rpcPayload.answers = answers;
      const r = await invokeTapOnHost(host, 'convo.approve', rpcPayload, 10000);
      return tapResult(r, 'approve_failed');
    });
  }

  async function handleConvoCancel(params = {}) {
    const cascadeId = requireCascadeId(params);
    return withCascadeWriteLock(cascadeId, 'remote:cancel', async () => {
      const host = await resolveHostForCascade(cascadeId);
      const r = await invokeTapOnHost(
        host,
        'convo.cancel',
        { cascadeId, killBackgroundTasks: Boolean(params?.killBackgroundTasks) },
        8000
      );
      return tapResult(r, 'cancel_failed');
    });
  }

  async function handleConvoResumeState(params = {}) {
    const cascadeId = requireCascadeId(params);
    let liveBusy = false;
    let liveWaiting = false;
    const primary = await resolvePrimaryHostEntry();
    if (primary) {
      const r = await evalOnHost(
        primary,
        'window.__agRemoteTap ? window.__agRemoteTap.listSummaries({ includeSubagents: true }) : null',
        2500
      );
      const list = r.ok && r.value?.ok && Array.isArray(r.value.conversations) ? r.value.conversations : [];
      const sum = list.find((c) => c && c.id === cascadeId);
      if (sum) {
        liveBusy = /RUNNING|BUSY|CANCEL/i.test(String(sum.status || ''));
        liveWaiting = Array.isArray(sum.waitingSteps) && sum.waitingSteps.length > 0;
      }
    }
    return getRemoteResumeState(cascadeId, {
      liveBusy, liveWaiting,
      ...(getBridgeState()?.conversationsDir ? { conversationsDir: getBridgeState().conversationsDir } : {}),
    });
  }

  async function handleConvoResume(params = {}) {
    const cascadeId = requireCascadeId(params);
    const expectedLastIdx = params?.expectedLastIdx;
    if (!Number.isInteger(expectedLastIdx) || expectedLastIdx < 0) {
      throw rpcError('invalid_expected_last_idx');
    }

    return withCascadeWriteLock(
      cascadeId,
      'remote:resume',
      async () => {
        if (isCascadeWriteRecent(cascadeId)) throw rpcError('resume_state_changed');
        const host = await resolveHostForCascade(cascadeId);
        await requireTurboConfirmation(host, params);

        const sumRes = await evalOnHost(
          host,
          'window.__agRemoteTap ? window.__agRemoteTap.listSummaries({ includeSubagents: true }) : null',
          2000
        );
        const sumList = sumRes.ok && sumRes.value?.ok && Array.isArray(sumRes.value.conversations) ? sumRes.value.conversations : [];
        const liveSum = sumList.find((c) => c && c.id === cascadeId);
        if (
          liveSum &&
          (/RUNNING|BUSY|CANCEL/i.test(String(liveSum.status || '')) ||
            (Array.isArray(liveSum.waitingSteps) && liveSum.waitingSteps.length > 0))
        ) {
          throw rpcError('resume_state_changed');
        }

        const st = collectResumeState(
          { cascadeId, force: true },
          getBridgeState()?.conversationsDir ? { conversationsDir: getBridgeState().conversationsDir } : undefined
        );
        if (!st?.ok || !st.interrupted || st.lastIdx !== expectedLastIdx) {
          throw rpcError('resume_state_changed');
        }

        const r = await invokeTapOnHost(
          host,
          'convo.send',
          {
            cascadeId, text: SILENT_RESUME_PROMPT,
            turboWriteConfirmed: Boolean(params.turboWriteConfirmed),
          },
          9000
        );
        tapResult(r, 'resume_failed');
        return {
          ok: true, cascadeId, resumedFromIdx: expectedLastIdx, reason: String(st.reason || 'aborted'),
        };
      },
      { markCooldownOnSuccess: true }
    );
  }

  async function handleConvoCompact(params = {}) {
    const cascadeId = requireCascadeId(params);
    return withCascadeWriteLock(
      cascadeId,
      'remote:compact',
      async () => {
        const host = await resolveHostForCascade(cascadeId);
        const r = await invokeTapOnHost(host, 'convo.compact', { cascadeId }, 8000);
        return tapResult(r, 'compact_failed');
      },
      { markCooldownOnSuccess: true }
    );
  }

  async function handleConvoAnnotate(params = {}) {
    const cascadeId = requireCascadeId(params);
    const rawPatch = params?.patch && typeof params.patch === 'object' && !Array.isArray(params.patch) ? params.patch : null;
    if (!rawPatch) throw rpcError('invalid_annotation_patch');
    const patch = {};
    if (typeof rawPatch.pinned === 'boolean') patch.pinned = rawPatch.pinned;
    if (typeof rawPatch.archived === 'boolean') patch.archived = rawPatch.archived;
    if (typeof rawPatch.unread === 'boolean') patch.unread = rawPatch.unread;
    if (typeof rawPatch.title === 'string') {
      const clean = rawPatch.title.replace(/[\r\n]+/g, ' ').trim().slice(0, 160);
      if (!clean) throw rpcError('invalid_title');
      patch.title = clean;
    }
    if (Object.keys(patch).length === 0) throw rpcError('invalid_annotation_patch');
    return withCascadeWriteLock(cascadeId, 'remote:annotate', async () => {
      const host = await resolveHostForCascade(cascadeId);
      const r = await invokeTapOnHost(host, 'convo.annotate', { cascadeId, patch }, 8000);
      return tapResult(r, 'annotate_failed');
    });
  }

  async function handleStudioOverview(params = {}) {
    return collectStudioOverview(params, {
      ...(getBridgeState()?.studioOpts || {}),
      ...(getBridgeState()?.conversationsDir ? { conversationsDir: getBridgeState().conversationsDir } : {}),
    });
  }

  async function handleModelsList(params = {}) {
    const rawCid = typeof params?.cascadeId === 'string' ? params.cascadeId.trim() : '';
    if (rawCid && !UUID_RE.test(rawCid)) throw rpcError('invalid_cascade_id');
    const host = rawCid ? await resolveHostForCascade(rawCid) : await resolvePrimaryHostEntry();
    if (!host) throw rpcError('host_not_attached');
    const r = await invokeTapOnHost(host, 'models.list', rawCid ? { cascadeId: rawCid } : {}, 5000);
    tapResult(r, 'models_list_failed');
    return { ...r.value, studioPrefs: readRemoteStudioPrefs(getBridgeState()?.studioOpts) };
  }

  async function handleModelsSelect(params = {}) {
    const rawCid = typeof params?.cascadeId === 'string' ? params.cascadeId.trim() : '';
    if (rawCid && !UUID_RE.test(rawCid)) throw rpcError('invalid_cascade_id');
    const model = params?.model;
    const validModel =
      (typeof model === 'number' && Number.isFinite(model)) ||
      (typeof model === 'string' && model.trim().length > 0 && model.trim().length <= 128);
    if (!validModel) throw rpcError('invalid_model');
    const customLabel = typeof params?.customLabel === 'string' ? params.customLabel.trim().slice(0, 128) : '';
    const plannerModel = params?.plannerModel;
    const invokeSelect = async () => {
      const host = rawCid ? await resolveHostForCascade(rawCid) : await resolvePrimaryHostEntry();
      if (!host) throw rpcError('host_not_attached');
      const r = await invokeTapOnHost(
        host,
        'models.select',
        {
          ...(rawCid ? { cascadeId: rawCid } : {}), model,
          ...(plannerModel !== undefined && plannerModel !== null && plannerModel !== '' ? { plannerModel } : {}),
          ...(customLabel ? { customLabel } : {}),
        },
        8000
      );
      return tapResult(r, 'model_select_failed');
    };
    if (rawCid) return withCascadeWriteLock(rawCid, 'remote:model_select', invokeSelect);
    return invokeSelect();
  }

  return {
    handleConvoCreate, handleConvoSend, handleConvoQueueUpdate, handleConvoQueueDelete,
    handleConvoQueueReorder, handleConvoQueueSendNow, handleConvoQueueMergeSend,
    handleConvoApprove, handleConvoCancel, handleConvoResumeState, handleConvoResume,
    handleConvoCompact, handleConvoAnnotate, handleStudioOverview, handleModelsList,
    handleModelsSelect,
  };
}
