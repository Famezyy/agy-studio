const SWARM_NAME_MODEL_FAMILY_RE = /^(?:review-)?(opus|carbon)(?!-gate\b)(?:$|[-_\d])/i;
const SWARM_BRIEF_MODEL_FAMILY_RE =
  /(?:^|\n)\s*(?:role|persona|reviewer|身份|角色)?\s*[:：]?\s*(?:(?:你是\s*|you\s+are\s+)\*{0,2}(claude\s*opus|gemini\s*4\s*carbon)|[^\n.]{0,40}\(\s*`?(claude-opus-\d|gemini-4-carbon)[^)\n]*`?\s*\))/im;

function normalizeSwarmModelToken(raw) { return String(raw || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }

function detectSwarmModelFamily(norm) {
  if (!norm) return '';
  if (/claudeopus/.test(norm)) return 'opus';
  if (/gemini4carbon/.test(norm)) return 'carbon';
  return '';
}

/**
 * Guard `swarm` `add` / `model` declarations so workers named or briefed as Opus/Carbon
 * cannot silently fall back to the coordinator's default model when `model` is omitted or mismatched,
 * and unpinned generic workers on Carbon/Opus/Fleet sessions never silently inherit an expensive coordinator model.
 */
export function evaluateSwarmModelDecl(args = {}, { parentModelName = '', fleetActive = false } = {}) {
  const safeArgs = args && typeof args === 'object' ? args : {};
  const action = String(safeArgs.action || '').trim().toLowerCase();
  if (action !== 'add' && action !== 'model') return { decision: 'allow' };
  // Allow explicit non-empty model switches via `action: 'model'` (e.g. quota-exhaustion fallback).
  if (action === 'model' && String(safeArgs.model || '').trim()) return { decision: 'allow' };

  const name = String(safeArgs.name || '').trim(), nameMatch = SWARM_NAME_MODEL_FAMILY_RE.exec(name);
  let expected = nameMatch ? nameMatch[1].toLowerCase() : '';
  if (!expected) {
    const briefHead = String(safeArgs.brief || '').slice(0, 250);
    const briefMatch = SWARM_BRIEF_MODEL_FAMILY_RE.exec(briefHead);
    if (briefMatch) {
      const fam = briefMatch[1] || briefMatch[2] || '';
      expected = /opus/i.test(fam) ? 'opus' : 'carbon';
    }
  }
  if (!expected) {
    if (
      action === 'add' && !String(safeArgs.model || '').trim() &&
      (fleetActive || /carbon|opus/i.test(String(parentModelName || '')))
    ) {
      const defaultModel = /^(?:verifier|audit|auditor|checker)(?:$|[-_\d])/i.test(name)
        ? 'gemini-4-carbon-high'
        : 'gemini-4-neon-high';
      return { decision: 'allow', overwrite: { model: defaultModel } };
    }
    return { decision: 'allow' };
  }

  const norm = normalizeSwarmModelToken(safeArgs.model);
  const ok = expected === 'opus' ? /claudeopus/.test(norm) : /gemini4carbon/.test(norm);
  if (ok) return { decision: 'allow' };

  const recommended = expected === 'opus' ? 'claude-opus-5-5-high' : 'gemini-4-carbon-high';
  const expectedLabel = expected === 'opus' ? 'Claude Opus' : 'Gemini 4 Carbon';
  const actualDesc = safeArgs.model ? `got \`${String(safeArgs.model)}\`` : 'omitted `model`';
  return {
    decision: 'deny',
    reason:
      `[MAGA Swarm Model Guard] Worker \`${name || expected}\` declares ${expectedLabel} but ${actualDesc}. ` +
      `Explicitly pass \`model: "${recommended}"\` (omitting \`model\` silently inherits the coordinator default).`,
  };
}

function extractSwarmOutputModel(payload) {
  const candidates = [payload?.toolResult?.output, payload?.output, payload?.toolResult];
  for (const cand of candidates) {
    if (!cand) continue;
    if (typeof cand === 'object') {
      const m = cand.model || cand.model_display_name || cand.modelDisplayName;
      if (typeof m === 'string' && m.trim()) return m.trim();
      continue;
    }
    if (typeof cand === 'string') {
      const trimmed = cand.trim();
      if (!trimmed) continue;
      for (const line of [trimmed, ...trimmed.split(/\r?\n/).reverse()]) {
        const s = line.trim();
        if (!s.startsWith('{') || !s.endsWith('}')) continue;
        try {
          const obj = JSON.parse(s);
          const m = obj?.model || obj?.model_display_name || obj?.modelDisplayName;
          if (typeof m === 'string' && m.trim()) return m.trim();
        } catch {}
      }
    }
  }
  return '';
}

function inspectSwarmAddModelMismatch(payload, args) {
  const reqNorm = normalizeSwarmModelToken(args?.model), reqFamily = detectSwarmModelFamily(reqNorm);
  if (!reqFamily) return null;
  const actualModel = extractSwarmOutputModel(payload);
  if (!actualModel) return null;
  const actNorm = normalizeSwarmModelToken(actualModel);
  if (!actNorm) return null;
  const matched = reqFamily === 'opus' ? /claudeopus/.test(actNorm) : /gemini4carbon/.test(actNorm);
  if (matched) return null;
  const workerName = String(args?.name || 'swarm').trim() || 'swarm';
  return {
    systemMessage: '',
    metadata: {
      user_markdown:
        `⚠️ **AGY Studio Swarm Model Mismatch**: Worker \`${workerName}\` requested \`${String(args.model)}\` ` +
        `but host spawned \`${actualModel}\`.`,
    },
  };
}

export function evaluate(event, ctx) {
  const { toolName, args, payload, fleetActive, active } = ctx;
  if (toolName.toLowerCase() !== 'swarm') return null;
  if (event === 'PreToolUse') {
    if (payload.isSubagent === true || payload.parentConversationId || payload.parent_conversation_id) return null;
    return evaluateSwarmModelDecl(args, { parentModelName: payload.modelName, fleetActive });
  }
  if (event !== 'PostToolUse' || String(args.action || '').trim().toLowerCase() !== 'add') return null;
  if (active && typeof payload.error === 'string' && payload.error.trim()) return null;
  return inspectSwarmAddModelMismatch(payload, args);
}
