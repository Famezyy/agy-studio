export const isLocalUuidCascadeId = cid => typeof cid === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cid);
export const isRemoteCascadeId = cid => typeof cid === 'string' && /^rc~[^~\s/]+~[^~\s/]+$/i.test(cid);
export const isValidCascadeId = cid => isLocalUuidCascadeId(cid) || isRemoteCascadeId(cid);

export function toSafeTokenCount(value) {
  if (typeof value === 'bigint' || (typeof value === 'string' && /^\d+$/.test(value))) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function formatContextTokens(tokens) {
  const v = toSafeTokenCount(tokens);
  if (v === null) return '';
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  return v >= 1000 ? (v / 1000).toFixed(1) + 'k' : String(v);
}

export function formatContextLimit(tokens) {
  const v = toSafeTokenCount(tokens);
  if (v === null) return '';
  return v >= 1e6 ? Number((v / 1e6).toFixed(1)) + 'M' : Math.round(v / 1000) + 'k';
}

// Only exact identifiers with a fixed input window. Display names and family aliases are ambiguous.
export const KNOWN_MODEL_CONTEXT_LIMITS = Object.freeze({
  'gemini-2.5-pro': 1_048_576,
  'gemini-2.5-flash': 1_048_576,
  'gemini-2.5-flash-lite': 1_048_576,
});

export function resolveContextLimit({ contextLimitOverride, verifiedCallLimit, modelName, planModel, exactModelLimits } = {}) {
  const known = (limit, source) => ({ limit, source, limitLabel: formatContextLimit(limit) });
  const override = toSafeTokenCount(contextLimitOverride);
  if (override) return known(override, 'override');
  const call = toSafeTokenCount(verifiedCallLimit);
  if (call) return known(call, 'call');
  const limits = exactModelLimits || KNOWN_MODEL_CONTEXT_LIMITS;
  for (const id of [modelName, planModel]) {
    if (!id) continue;
    const key = String(id).trim().toLowerCase().replace(/^models\//, '');
    const limit = toSafeTokenCount(limits instanceof Map ? limits.get(key) : Object.hasOwn(limits, key) && limits[key]);
    if (limit) return known(limit, 'model-map');
  }
  return { limit: null, source: 'unknown', limitLabel: '' };
}
