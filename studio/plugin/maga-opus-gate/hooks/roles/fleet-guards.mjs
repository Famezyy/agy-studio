import { jsonRows } from '../lib/git-landing.mjs';
import { readTranscriptTailUtf8 } from '../lib/conversation-state.mjs';

export const MODEL_GUARD_CONFIG = Object.freeze({
  DEFAULT_MAIN_SESSION_MODEL: 'gemini-4-neon-xhigh', DISALLOWED_CREATE_CONV_ALIASES: new Set(['pro']),
  OPUS_MODEL_RE: /claude[-_\s]?opus|\bopus\b/i,
  INHERITING_SUBAGENT_TYPES: new Set(['worker', 'runner']),
});

const HTTP_INVOKE_RE = /\b(?:curl|fetch|wget|axios|urllib|requests|httpx|Invoke-RestMethod|Invoke-WebRequest)\b|\bhttps?\.request\b/i;
const CREATE_CONV_ENDPOINT_RE = /ConversationService\/CreateConversation\b/;
const UNESCAPED_MODEL_RE = /(?:["']model["']|\bmodel)\s*:\s*(["'])([^"'\r\n\\{},]+)\1/gi;
const ESCAPED_MODEL_RE = /\\"model\\"\s*:\s*\\"([^"\\\r\n{},]+)\\"/gi;

function extractCreateConvModels(cmdLine) {
  const models = [];
  for (const m of cmdLine.matchAll(UNESCAPED_MODEL_RE)) {
    const val = String(m[2] || '').trim();
    if (val) models.push(val);
  }
  for (const m of cmdLine.matchAll(ESCAPED_MODEL_RE)) {
    const val = String(m[1] || '').trim();
    if (val) models.push(val);
  }
  return models;
}

export function checkCreateConversationGuard(cmdLine) {
  if (!cmdLine || !HTTP_INVOKE_RE.test(cmdLine) || !CREATE_CONV_ENDPOINT_RE.test(cmdLine)) return null;
  const models = extractCreateConvModels(cmdLine);
  if (!models.length) return null;

  const { DEFAULT_MAIN_SESSION_MODEL, DISALLOWED_CREATE_CONV_ALIASES, OPUS_MODEL_RE } = MODEL_GUARD_CONFIG;
  if (models.some((m) => OPUS_MODEL_RE.test(m))) {
    return {
      decision: 'deny',
      reason:
        '[MAGA Fleet · CreateConversation Guard] Creating a top-level Opus conversation is disallowed to protect Opus quota. ' +
        `Pass \`"model": "${DEFAULT_MAIN_SESSION_MODEL}"\` and summon \`review-opus\` via \`swarm\` (\`opus-gate\`) inside the session instead.`,
    };
  }
  if (models.some((m) => DISALLOWED_CREATE_CONV_ALIASES.has(m.toLowerCase()))) {
    return {
      decision: 'deny',
      reason:
        '[MAGA Fleet · CreateConversation Guard] `"model": "pro"` silently routes to Hydrogen. ' +
        `Pass explicit \`"model": "${DEFAULT_MAIN_SESSION_MODEL}"\` (or \`"flash"\` for lightweight automation).`,
    };
  }
  return null;
}

function readLatestPlannerModel(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return '';
  try {
    const lines = readTranscriptTailUtf8(transcriptPath).split(/\r?\n/);
    for (const row of jsonRows(lines.reverse())) {
      if (row.type !== 'PLANNER_RESPONSE') continue;
      const model = String(row.model || row.modelName || row.model_name || '').trim();
      if (model) return model;
    }
  } catch {}
  return '';
}

export function evaluate(event, ctx) {
  if (event !== 'PreToolUse') return null;
  const { toolName, args, payload } = ctx;
  const lowerTool = String(toolName || '').trim().toLowerCase();

  if (lowerTool === 'run_command') {
    const cmdLine = String(args?.CommandLine || args?.command || '').trim();
    return checkCreateConversationGuard(cmdLine);
  }

  if (!ctx.fleetActive || lowerTool !== 'invoke_subagent') return null;
  const typeName = String(args?.TypeName ?? args?.typeName ?? '').trim();
  if (!MODEL_GUARD_CONFIG.INHERITING_SUBAGENT_TYPES.has(typeName.toLowerCase())) return null;
  const parentModel = readLatestPlannerModel(payload?.transcriptPath) || String(payload?.modelName || '').trim();
  if (!MODEL_GUARD_CONFIG.OPUS_MODEL_RE.test(parentModel)) return null;
  return {
    decision: 'ask',
    reason:
      `[MAGA Fleet · Opus Subagent Guard] Active parent runs on Claude Opus and \`${typeName}\` uses \`model: inherit\`, which will burn Opus quota. ` +
      'Confirm only if intentional, or switch parent to Gemini Neon before delegating.',
  };
}
