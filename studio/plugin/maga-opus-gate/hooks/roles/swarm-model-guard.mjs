const SWARM_NAME_MODEL_FAMILY_RE = /^(?:review-)?(opus|carbon)(?!-gate\b)(?:$|[-_\d])/i;

export function evaluateSwarmModelDecl(args) {
  const action = String(args?.action || '').trim().toLowerCase();
  const model = String(args?.model || '').trim();
  // Explicit model switches are allowed even when a worker retains its old name.
  if (action !== 'add' && (action !== 'model' || model)) return { decision: 'allow' };

  const name = String(args?.name || '').trim();
  const expected = SWARM_NAME_MODEL_FAMILY_RE.exec(name)?.[1].toLowerCase();
  if (!expected) {
    if (action === 'add' && !model) {
      return { decision: 'allow', overwrite: { model: 'gemini-4-neon-high' } };
    }
    return { decision: 'allow' };
  }

  const norm = model.toLowerCase().replace(/[^a-z0-9]/g, '');
  const ok = expected === 'opus' ? /claudeopus/.test(norm) : /gemini4carbon/.test(norm);
  if (ok) return { decision: 'allow' };

  const recommended = expected === 'opus' ? 'claude-opus-5-5-high' : 'gemini-4-carbon-high';
  const expectedLabel = expected === 'opus' ? 'Claude Opus' : 'Gemini 4 Carbon';
  const actualDesc = model ? `got \`${String(model)}\`` : 'omitted `model`';
  return {
    decision: 'deny',
    reason:
      `[MAGA Swarm Model Guard] Worker \`${name || expected}\` declares ${expectedLabel} but ${actualDesc}. ` +
      `Explicitly pass \`model: "${recommended}"\` (omitting \`model\` silently inherits the coordinator default).`,
  };
}

export function evaluate(event, ctx) {
  if (event !== 'PreToolUse' || ctx.toolName.toLowerCase() !== 'swarm') return null;
  const { payload, args } = ctx;
  if (payload?.isSubagent || payload?.parentConversationId || payload?.parent_conversation_id) return null;
  return evaluateSwarmModelDecl(args);
}
