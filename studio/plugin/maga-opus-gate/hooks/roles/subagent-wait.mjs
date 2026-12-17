import { evaluateChildBudget } from '../lib/child-budget.mjs';
import { checkSubagentClusterGuard, checkSubagentRunCommandWaitGuard } from '../lib/fleet-p0.mjs';
import { checkCreateConversationGuard } from './fleet-guards.mjs';

export const MAX_CHILD_SEND_MESSAGE_CHARS = 6144;

const FLEET_CHILD_TYPES = new Set(['scout', 'worker', 'runner']);
const READONLY_CHILD_TYPES = new Set(['scout']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function evaluate(event, ctx) {
  if (!ctx.fleetActive || (event !== 'PreToolUse' && event !== 'PreInvocation')) return null;
  if (event === 'PreToolUse') {
    const { toolName, args, repoPolicy } = ctx;
    const lowerTool = String(toolName || '').trim().toLowerCase();
    if (lowerTool === 'invoke_subagent') {
      return {
        decision: 'deny',
        reason:
          '[MAGA Fleet · Depth Limit] Subagents and swarm workers cannot spawn nested subagents (max_depth = 1). ' +
          'Complete the scoped task directly or report back to the parent.',
      };
    }
    if (lowerTool === 'send_message') {
      const parentId = String(ctx.childParentId || '').trim();
      const typeName = String(ctx.childTypeName || '').trim().toLowerCase();
      if (UUID_RE.test(parentId) && typeName && FLEET_CHILD_TYPES.has(typeName)) {
        const recipient = String(args?.Recipient ?? args?.recipient ?? '').trim();
        const lowerRecip = recipient.toLowerCase();
        const lowerParent = parentId.toLowerCase();
        if (
          recipient && lowerRecip !== lowerParent &&
          (lowerRecip === 'parent' || !UUID_RE.test(recipient) || lowerRecip.slice(0, 8) === lowerParent.slice(0, 8))
        ) {
          const safeRecipient = recipient.replace(/[\r\n\t]+/g, ' ').slice(0, 128);
          return {
            decision: 'deny',
            reason:
              `[MAGA Fleet · Invalid Recipient] Recipient "${safeRecipient}" is invalid for this subagent. ` +
              `Send your receipt to exact parent UUID \`${parentId}\` (if repeated delivery fails, end with a concise structured final response).`,
          };
        }
      }
      const msg = String(args?.Message ?? args?.message ?? '');
      if (msg.length > MAX_CHILD_SEND_MESSAGE_CHARS) {
        const actual = msg.length;
        const excess = actual - MAX_CHILD_SEND_MESSAGE_CHARS;
        return {
          decision: 'deny',
          reason: READONLY_CHILD_TYPES.has(typeName)
            ? `[MAGA Fleet · Receipt Cap] Subagent send_message is ${actual}/${MAX_CHILD_SEND_MESSAGE_CHARS} chars (over by ${excess}). ` +
              'Rewrite once to <=3500 chars; keep verdict, file:line evidence, remaining risk, and next step; ' +
              'group repeated path prefixes and cite existing paths or reproducible read-only commands instead of pasting dumps; ' +
              'send one receipt (preserve all 5 HANDOFF_NEEDED fields when handing off).'
            : `[MAGA Fleet · Receipt Cap] Subagent send_message is ${actual}/${MAX_CHILD_SEND_MESSAGE_CHARS} chars (over by ${excess}). ` +
              'Rewrite once to <=3500 chars (write bulky raw logs/JSON to a scratch file and link the path); ' +
              'keep verdict, file:line evidence, remaining risk, and next step; group repeated path prefixes; ' +
              'send one receipt (preserve all 5 HANDOFF_NEEDED fields when handing off).',
        };
      }
    }
    if (lowerTool === 'run_command') {
      const ccDeny = checkCreateConversationGuard(String(args?.CommandLine || args?.command || '').trim());
      if (ccDeny) return ccDeny;
    }
    const waitDeny = checkSubagentRunCommandWaitGuard(toolName, args);
    if (waitDeny) return waitDeny;
    const clusterAsk = ctx.commandGuardMode === 'strict'
      ? checkSubagentClusterGuard(toolName, args, repoPolicy)
      : null;
    const budgetRes = evaluateChildBudget(event, ctx);
    return budgetRes || clusterAsk;
  }
  return evaluateChildBudget(event, ctx);
}
