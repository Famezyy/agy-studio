// Step decoding and bounded transcript enrichment. Database ownership stays in disk-fallback.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readJsonOrFallback } from '../env.mjs';
import { splitHallucinatedSystemTail } from '../../../studio/shared/eos-leak-guard.mjs';
import { isNonEmptyToolArgs, normalizeStepStatus, normalizeStepType, truncateText } from '../../../remote/shared/step-normalize.mjs';
import { parsePbMap, readUtf8 as asUtf8 } from '../../shared/proto-wire.mjs';

function decodeProtoTimestamp(buf) {
  if (!(buf instanceof Uint8Array)) return '';
  const m = parsePbMap(buf);
  const sec = m.get(1)?.[0];
  const ns = m.get(2)?.[0] || 0;
  if (!Number.isFinite(sec) || sec <= 0) return '';
  return new Date(sec * 1000 + Math.floor(ns / 1e6)).toISOString();
}

function formatArtifactTitle(fileName) {
  const base = String(fileName || '').replace(/\.(?:md|markdown|txt)$/i, '').trim();
  if (!base) return 'Artifact';
  return base
    .replace(/[_-]+/g, ' ')
    .replace(/\b[a-z]/g, (c) => c.toUpperCase())
    .trim();
}

function decodeArtifactUriToPath(uri) {
  const raw = String(uri || '').trim();
  if (!raw) return '';
  if (!/^file:\/\//i.test(raw)) return raw.replace(/\\/g, '/');
  try {
    let p = decodeURIComponent(new URL(raw).pathname);
    if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
    return p;
  } catch { return raw.replace(/^file:\/\//i, ''); }
}

function toArtifactFileUri(rawPathOrUri) {
  const raw = String(rawPathOrUri || '').trim();
  if (!raw) return '';
  if (/^file:\/\//i.test(raw)) return raw;
  const norm = raw.replace(/\\/g, '/');
  const winMatch = /^([A-Za-z]):\/(.*)$/.exec(norm);
  if (winMatch) {
    const drive = winMatch[1].toLowerCase();
    const rest = winMatch[2]
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `file:///${drive}%3A/${rest}`;
  }
  try { return pathToFileURL(raw).href; } catch { return `file://${norm.startsWith('/') ? '' : '/'}${norm}`; }
}

function decodeArtifactCommentsFromPb(bufs) {
  if (!Array.isArray(bufs) || bufs.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const buf of bufs) {
    if (!(buf instanceof Uint8Array)) continue;
    const cm = parsePbMap(buf);
    const uri = asUtf8(cm.get(1)?.[0]).trim();
    if (!uri) continue;
    const localPath = decodeArtifactUriToPath(uri);
    const fileName = path.basename(localPath || uri);
    const approvalStatus = Number(cm.get(7)?.[0] ?? 0);
    const comment = (asUtf8(cm.get(4)?.[0]) || asUtf8(cm.get(3)?.[0])).trim();
    const key = `${uri.toLowerCase()}|${approvalStatus}|${comment}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      uri, path: localPath || uri, fileName: fileName || 'artifact.md',
      title: formatArtifactTitle(fileName), approved: approvalStatus === 1,
      ...(comment ? { comment: truncateText(comment, 512) } : {}),
    });
    if (out.length >= 8) break;
  }
  return out;
}

export function decodeProtoStepFields(row) {
  const metaMap = row.metadata ? parsePbMap(row.metadata) : new Map();
  const payloadMap = row.step_payload ? parsePbMap(row.step_payload) : new Map();
  const createdAt = decodeProtoTimestamp(metaMap.get(1)?.[0]);
  let text = '';
  let thinking = '';
  const toolCalls = [];
  let mediaCount = 0;
  const mediaNames = [];
  const images = [];
  let artifactFeedback = [];

  if (row.step_type === 14) {
    const f19 = payloadMap.get(19)?.[0];
    if (f19 instanceof Uint8Array) {
      const m19 = parsePbMap(f19);
      const userResp = asUtf8(m19.get(2)?.[0]);
      if (userResp) {
        text = userResp;
      } else {
        const parts = [];
        // Field 3 is repeated TextOrScopeItem (chunk.text = field 1); field 12 is binary client config.
        for (const itemBuf of m19.get(3) || []) {
          if (!(itemBuf instanceof Uint8Array)) continue;
          const itemMap = parsePbMap(itemBuf);
          const txt = asUtf8(itemMap.get(1)?.[0]);
          if (txt && !/[\u0000\uFFFD]/.test(txt)) parts.push(txt);
        }
        text = parts.join('');
      }
      artifactFeedback = decodeArtifactCommentsFromPb(m19.get(7) || []);
      const mediaBufs = m19.get(9) || [];
      if (mediaBufs.length > 0) {
        mediaCount = mediaBufs.length;
        for (const mediaBuf of mediaBufs) {
          if (!(mediaBuf instanceof Uint8Array)) continue;
          const mm = parsePbMap(mediaBuf);
          const uri = asUtf8(mm.get(5)?.[0]).trim();
          const name = (asUtf8(mm.get(4)?.[0]).trim() || (uri ? path.basename(uri) : 'image')).slice(0, 80);
          if (mediaNames.length < 12) mediaNames.push(name);
          if (uri && images.length < 6) images.push({ path: uri, name });
        }
      }
    }
  } else if (row.step_type === 15) {
    const f20 = payloadMap.get(20)?.[0];
    if (f20 instanceof Uint8Array) {
      const m20 = parsePbMap(f20);
      text = asUtf8(m20.get(8)?.[0]) || asUtf8(m20.get(1)?.[0]);
      thinking = asUtf8(m20.get(3)?.[0]);
      for (const tcBuf of m20.get(7) || []) {
        const tcMap = parsePbMap(tcBuf);
        const name = asUtf8(tcMap.get(2)?.[0]);
        if (!name) continue;
        toolCalls.push({
          id: asUtf8(tcMap.get(1)?.[0]),
          name: name.includes(':') ? name.split(':').pop() : name,
          args: truncateText(asUtf8(tcMap.get(3)?.[0]), 4096)
        });
      }
    }
  } else if (row.step_type === 132) {
    const tcBuf = metaMap.get(4)?.[0];
    const tcMap = tcBuf instanceof Uint8Array ? parsePbMap(tcBuf) : new Map();
    const rawName = asUtf8(tcMap.get(2)?.[0]);
    const f140 = payloadMap.get(140)?.[0];
    const m140 = f140 instanceof Uint8Array ? parsePbMap(f140) : new Map();
    const outBuf = m140.get(2)?.[0];
    const mOut = outBuf instanceof Uint8Array ? parsePbMap(outBuf) : new Map();
    const output = asUtf8(mOut.get(1)?.[0]) || asUtf8(mOut.get(3)?.[0]);
    if (rawName || output) {
      toolCalls.push({
        id: asUtf8(tcMap.get(1)?.[0]),
        name: rawName.includes(':') ? rawName.split(':').pop() : rawName || 'tool',
        args: truncateText(asUtf8(tcMap.get(3)?.[0]), 4096), output: truncateText(output, 8192),
      });
    }
  } else if (row.step_type === 17) {
    const f24 = payloadMap.get(24)?.[0];
    if (f24 instanceof Uint8Array) {
      const m24 = parsePbMap(f24);
      const f3 = m24.get(3)?.[0];
      if (f3 instanceof Uint8Array) {
        const m3 = parsePbMap(f3);
        text = asUtf8(m3.get(2)?.[0]) || asUtf8(m3.get(1)?.[0]) || asUtf8(m3.get(3)?.[0]);
      }
      if (!text) {
        text = asUtf8(m24.get(2)?.[0]) || asUtf8(m24.get(1)?.[0]);
      }
    }
    if (!text) text = asUtf8(row.error_details);
  }

  let error = null;
  if (row.error_details && row.error_details.length > 0) {
    const errMap = parsePbMap(row.error_details);
    const msg = asUtf8(errMap.get(1)?.[0]) || asUtf8(errMap.get(2)?.[0]) || asUtf8(row.error_details);
    if (msg) error = { message: truncateText(msg, 2048) };
  }
  if (!error && text && row.step_type === 17) {
    error = { message: truncateText(text, 2048) };
  }

  return { createdAt, text, thinking, toolCalls, error, mediaCount, mediaNames, images, artifactFeedback };
}

function mediaFields({ mediaCount, mediaNames, images }) {
  if (!(mediaCount > 0)) return {};
  return { mediaCount, mediaNames, ...(images.length ? { images } : {}) };
}

function extractTranscriptMedia(tx) {
  const list = Array.isArray(tx?.media) ? tx.media : [];
  if (list.length === 0) return { mediaCount: 0, mediaNames: [], images: [] };
  const mediaNames = [];
  const images = [];
  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    const uri = String(m.uri || m.path || '').trim();
    const name = String(m.description || m.displayName || m.name || (uri ? path.basename(uri) : 'image')).slice(0, 80);
    if (mediaNames.length < 12) mediaNames.push(name);
    if (uri && images.length < 6) images.push({ path: uri, name });
  }
  return { mediaCount: list.length, mediaNames, images };
}

export function normalizeTranscriptToolCalls(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList.map((tc) => ({
    id: String(tc?.id || ''), name: String(tc?.name || 'tool'),
    args: truncateText(typeof tc?.args === 'string' ? tc.args : JSON.stringify(tc?.args ?? {}), 4096),
  }));
}

function splitPlannerEosLeak(rawText) {
  if (!rawText) return { text: '', eosLeak: null };
  const split = splitHallucinatedSystemTail(rawText);
  if (!split.hasLeak) return { text: rawText, eosLeak: null };
  return {
    text: split.cleanText,
    eosLeak: {
      lines: Math.max(1, Number(split.leakedLines || 1)),
      preview: truncateText(split.leakedText, 2048)
    }
  };
}

export function parseArtifactFromToolArgs(rawArgs, stepIdx, brainConvoDir = '') {
  if (!rawArgs) return null;
  let obj = null;
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    obj = rawArgs;
  } else if (typeof rawArgs === 'string') {
    const t = rawArgs.trim();
    if (!t || !t.includes('ArtifactMetadata')) return null;
    try { obj = JSON.parse(t); } catch { return null; }
  }
  if (!obj || typeof obj !== 'object') return null;
  const meta = obj.ArtifactMetadata ?? obj.artifactMetadata;
  if (!meta || typeof meta !== 'object') return null;
  const rawPath = String(obj.Path ?? obj.path ?? obj.TargetFile ?? '').trim();
  if (!rawPath) return null;
  const localPath = decodeArtifactUriToPath(rawPath);
  const fileName = path.basename(localPath);
  if (!fileName) return null;
  let userFacing = meta.UserFacing !== false && meta.userFacing !== false;
  let requestFeedback = Boolean(meta.RequestFeedback === true || meta.requestFeedback === true);
  let summary = String(meta.Summary ?? meta.summary ?? '').trim();
  if (brainConvoDir) {
    const sidecar = readJsonOrFallback(path.join(brainConvoDir, `${fileName}.metadata.json`), null);
    if (sidecar && typeof sidecar === 'object') {
      if (typeof sidecar.userFacing === 'boolean') userFacing = sidecar.userFacing;
      if (typeof sidecar.requestFeedback === 'boolean') requestFeedback = sidecar.requestFeedback;
      if (typeof sidecar.summary === 'string' && sidecar.summary.trim()) summary = sidecar.summary.trim();
    }
  }
  if (!userFacing) return null;
  return {
    uri: toArtifactFileUri(localPath), path: localPath, fileName, title: formatArtifactTitle(fileName),
    summary: truncateText(summary, 500), requestFeedback, userFacing: true,
    ...(Number.isInteger(stepIdx) ? { stepIdx } : {}),
  };
}

export const isEmptyToolArgs = (raw) => typeof raw !== 'string' || !isNonEmptyToolArgs(raw);

function unwrapTranscriptUserText(raw) {
  const s = String(raw || '');
  if (!s) return '';
  const m = s.match(/<USER_REQUEST>\r?\n?([\s\S]*)\r?\n?<\/USER_REQUEST>/);
  if (m) return m[1].trim();
  return s.replace(/\s*<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>\s*$/g, '').trim();
}

export function decodeSnapshotRow(row, safeTx, getTxMap) {
  const pb = decodeProtoStepFields(row);
  const stepType = normalizeStepType(row.step_type);
  const hasArtifactFeedback = Array.isArray(pb.artifactFeedback) && pb.artifactFeedback.length > 0;
  const needsTxFallback =
    (stepType === 'USER_INPUT' && !pb.text && !hasArtifactFeedback) ||
    (stepType === 'PLANNER_RESPONSE' && !pb.text && pb.toolCalls.length === 0) ||
    (stepType === 'TOOL_CALL' && pb.toolCalls.length === 0) ||
    pb.toolCalls.some((tc) => isEmptyToolArgs(tc.args)) ||
    !pb.createdAt;
  const tx = needsTxFallback && safeTx ? getTxMap().get(row.idx) : null;
  const finalType = normalizeStepType(row.step_type, '', tx?.type);
  const normStatus = normalizeStepStatus(row.status, tx?.status);
  const rawTxContent = typeof tx?.content === 'string' ? tx.content : '';
  const txContent = finalType === 'USER_INPUT' ? unwrapTranscriptUserText(rawTxContent) : rawTxContent;
  const txTools =
    Array.isArray(tx?.tool_calls) && tx.tool_calls.length > 0 ? normalizeTranscriptToolCalls(tx.tool_calls) : [];
  let toolCalls = pb.toolCalls;
  if (pb.toolCalls.length === 0) {
    toolCalls = txTools;
  } else if (txTools.length > 0) {
    const txById = new Map(txTools.filter((t) => t.id).map((t) => [t.id, t]));
    toolCalls = pb.toolCalls.map((tc, i) => {
      if (!isEmptyToolArgs(tc.args)) return tc;
      const match = (tc.id && txById.get(tc.id)) || txTools[i];
      return match && !isEmptyToolArgs(match.args) ? { ...tc, args: match.args } : tc;
    });
  }
  // Avoid duplicating TOOL_CALL output from transcript.jsonl into step.text when toolCalls already carry it.
  const allowTxText = (finalType !== 'TOOL_CALL' || toolCalls.length === 0) && !(finalType === 'USER_INPUT' && hasArtifactFeedback);
  const rawText = pb.text || (allowTxText ? txContent : '');
  const { text, eosLeak } =
    finalType === 'PLANNER_RESPONSE' ? splitPlannerEosLeak(rawText) : { text: rawText, eosLeak: null };
  const mediaInfo =
    pb.mediaCount > 0
      ? pb
      : finalType === 'USER_INPUT'
        ? extractTranscriptMedia(tx)
        : { mediaCount: 0, mediaNames: [], images: [] };
  return {
    idx: Number(row.idx), type: finalType, status: normStatus,
    createdAt: pb.createdAt || tx?.created_at || '', text: truncateText(text),
    thinking: truncateText(pb.thinking || ''), toolCalls, ...(eosLeak ? { eosLeak } : {}),
    ...(hasArtifactFeedback ? { artifactFeedback: pb.artifactFeedback } : {}),
    ...mediaFields(mediaInfo), error: pb.error,
  };
}

export function decodeTranscriptStep(tx) {
  const stepType = String(tx.type || 'GENERIC');
  const rawContent = String(tx.content || '');
  const resolved =
    stepType === 'USER_INPUT'
      ? { text: unwrapTranscriptUserText(rawContent), eosLeak: null }
      : stepType === 'PLANNER_RESPONSE' || stepType === '15'
        ? splitPlannerEosLeak(rawContent)
        : { text: rawContent, eosLeak: null };
  const mediaInfo = stepType === 'USER_INPUT' ? extractTranscriptMedia(tx) : { mediaCount: 0, mediaNames: [], images: [] };
  return {
    idx: Number(tx.step_index), type: stepType, status: String(tx.status || 'DONE'),
    createdAt: String(tx.created_at || ''), text: truncateText(resolved.text),
    thinking: '',
    toolCalls: normalizeTranscriptToolCalls(tx.tool_calls),
    ...(resolved.eosLeak ? { eosLeak: resolved.eosLeak } : {}), ...mediaFields(mediaInfo),
    error: null,
  };
}
