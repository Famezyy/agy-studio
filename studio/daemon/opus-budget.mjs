/**
 * AGY Studio — Opus Quota Budget & Surgical Scalpel Brief Builder
 *
 * Extracted from the retired `gold-receipt.mjs` module to decouple Claude Opus
 * budget guarding and claim-anchored surgical briefs cleanly. Zero CoT inspection (I12).
 */

function normalizePosixRel(raw) {
  return String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Evaluates Claude Opus weekly quota floor without substituting another model.
 * Uses strict `<` (`weeklyRemainingPct < floor` blocks; equality passes) and treats
 * missing/null weekly telemetry as `unknown` (non-blocking).
 */
export function checkOpusBudget(quotaState, opts = {}) {
  const minWeeklyFloorPct = Number(opts.minWeeklyFloorPct ?? 15);
  const priorityTier = String(opts.priorityTier || 'high_risk_boundary');
  const blindspotMatch = Boolean(opts.blindspotMatch);

  const rawWeekly = quotaState?.claude?.weeklyRemainingPct;
  const weeklyPct =
    rawWeekly === null || rawWeekly === undefined || rawWeekly === '' || !Number.isFinite(Number(rawWeekly))
      ? null
      : Number(rawWeekly);

  const reasons = [];
  if (weeklyPct !== null && weeklyPct < minWeeklyFloorPct) {
    reasons.push(`claude_weekly_floor_reached (${weeklyPct}% < ${minWeeklyFloorPct}%)`);
  }
  if (priorityTier === 'premortem_escalation' && !blindspotMatch && weeklyPct !== null && weeklyPct < 25) {
    reasons.push(`premortem_requires_blindspot_below_25pct (${weeklyPct}%)`);
  }

  const allowed = reasons.length === 0;
  return {
    allowed,
    quotaUnknown: weeklyPct === null,
    recommendedModel: allowed ? 'claude-opus-5-5-high' : null,
    reasons,
  };
}

function truncateTextToBudget(text, maxLen) {
  const s = String(text || '');
  if (s.length <= maxLen) return { text: s, truncated: false };
  const suffix = '\n... [truncated for scalpel budget]';
  const keep = Math.max(0, maxLen - suffix.length);
  return { text: `${s.slice(0, keep)}${suffix}`, truncated: true };
}

const CLAIM_FILE_LINE_RE =
  /(?:[A-Za-z0-9_.\-/\\]+\.[A-Za-z][A-Za-z0-9]{0,7}|[A-Za-z0-9_.-]+[\\/][A-Za-z0-9_.\-/\\]+):\d+/g;

function extractClaimFilePaths(rawClaimsList) {
  const seen = new Set();
  const ordered = [];
  for (const claim of Array.isArray(rawClaimsList) ? rawClaimsList : []) {
    const str = String(claim || '');
    for (const m of str.matchAll(CLAIM_FILE_LINE_RE)) {
      const colonIdx = m[0].lastIndexOf(':');
      const rel = normalizePosixRel(colonIdx > 0 ? m[0].slice(0, colonIdx) : m[0]);
      if (rel && !seen.has(rel)) {
        seen.add(rel);
        ordered.push(rel);
      }
    }
  }
  return ordered;
}

function prioritizeDiffByClaims(rawDiff, rawClaimsList) {
  const diffStr = String(rawDiff || '');
  if (!diffStr || !Array.isArray(rawClaimsList) || rawClaimsList.length === 0) return diffStr;
  const citedPaths = extractClaimFilePaths(rawClaimsList);
  if (citedPaths.length === 0) return diffStr;

  const chunks = diffStr.split(/(?=^diff --git )/m);
  if (chunks.length <= 1) return diffStr;

  const prefix = chunks[0].startsWith('diff --git ') ? '' : chunks.shift();
  const extractChunkPath = (chunk) => {
    const firstLine = chunk.split(/\r?\n/, 1)[0] || '';
    const m = /^diff --git (?:"?a\/.+?"?|a\/\S+) (?:"?b\/(.+?)"?|b\/(\S+))$/.exec(firstLine);
    return normalizePosixRel((m && (m[1] || m[2])) || '');
  };

  const citedOrder = new Map(citedPaths.map((p, i) => [p, i]));
  const cited = [];
  const uncited = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const ch = chunks[i];
    const chPath = extractChunkPath(ch);
    let rank = citedOrder.has(chPath) ? citedOrder.get(chPath) : -1;
    if (rank === -1 && chPath) {
      for (const [cp, idx] of citedOrder.entries()) {
        if (chPath.endsWith(`/${cp}`) || cp.endsWith(`/${chPath}`)) {
          rank = idx;
          break;
        }
      }
    }
    if (rank >= 0) cited.push({ rank, idx: i, ch });
    else uncited.push(ch);
  }
  if (cited.length === 0) return diffStr;
  cited.sort((a, b) => a.rank - b.rank || a.idx - b.idx);
  const reordered = [...cited.map((item) => item.ch), ...uncited].join('');
  return prefix ? `${prefix}${reordered}` : reordered;
}

/**
 * Builds an anti-distortion 6/7-section brief for surgical Opus 5.5 review.
 * Upstream conclusion is omitted by default to prevent framing bias.
 */
export function buildOpusScalpelBrief(input, opts = {}) {
  const verbatim = typeof input?.userPromptVerbatim === 'string' ? input.userPromptVerbatim.trim() : '';
  if (!verbatim) {
    return { ok: false, error: 'missing_verbatim_prompt' };
  }

  const maxChars = Number(opts.maxChars) > 0 ? Number(opts.maxChars) : 12_000;
  const maxTokens = Number(opts.maxTokens) > 0 ? Number(opts.maxTokens) : 4_000;
  const effectiveCharCap = Math.min(maxChars, maxTokens * 4);
  const includeConclusion = opts.includeConclusion === true;

  const rawClaimsInput =
    input.unverifiedUpstreamClaims ?? input.upstreamClaims ?? input.unverifiedClaims ?? input.claims ?? [];
  const rawClaimsList = Array.isArray(rawClaimsInput)
    ? rawClaimsInput.map((c) => String(c || '').trim()).filter(Boolean)
    : String(rawClaimsInput || '')
        .split(/\r?\n/)
        .map((c) => c.trim())
        .filter(Boolean);

  let rawDiff = prioritizeDiffByClaims(
    String(
      input.highRiskRawDiffHunks ?? input.highRiskDiffHunks ?? input.rawDiffHunks ?? input.diffHunks ?? input.diffText ?? ''
    ).trim(),
    rawClaimsList
  );
  let rawProbe = String(
    input.rawTestProbeOutput ??
      input.rawTestOutput ??
      input.rawProbeOutput ??
      input.testProbeOutput ??
      input.testOutput ??
      input.probeOutput ??
      ''
  ).trim();

  let uncitedClaimCount = 0;
  const formattedClaims = rawClaimsList.map((claim) => {
    const hasCitation =
      /(?:[A-Za-z0-9_.\-/\\]+\.[A-Za-z][A-Za-z0-9]{0,7}|[A-Za-z0-9_.-]+[\\/][A-Za-z0-9_.\-/\\]+):\d+/.test(claim);
    if (!hasCitation) {
      uncitedClaimCount += 1;
      return `- [UNCITED] ${claim}`;
    }
    return `- ${claim}`;
  });

  let steelman = String(
    input.minorityLoserSteelman ?? input.minoritySteelman ?? input.loserSteelman ?? input.steelman ?? ''
  ).trim();
  let omitted = String(input.omittedContextManifest ?? input.omittedContext ?? input.omittedFiles ?? '').trim();
  let conclusion = String(input.upstreamConclusion ?? input.conclusion ?? '').trim();

  const headerNote =
    'Escape valve: read at most <= 2 exact file paths ONLY if claims contradict raw diff or probe output.';

  const truncatedSections = [];
  let claimsText = formattedClaims.length ? formattedClaims.join('\n') : '(none)';
  let promptBody = verbatim;
  const buildBody = (pBody, d, pr, cText, st, o, conc) => {
    const sections = [
      { title: '## 1. User Prompt (Verbatim)', body: pBody },
      { title: '## 2. High-Risk Raw Diff Hunks', body: d || '(none)' },
      { title: '## 3. Raw Test / Probe Output', body: pr || '(none)' },
      {
        title: '## 4. Unverified Upstream Claims (file:line)',
        body: cText,
      },
      { title: '## 5. Minority / Loser Steelman', body: st || '(none)' },
      { title: '## 6. Omitted Context Manifest', body: o || '(none)' },
    ];
    if (includeConclusion) {
      sections.push({ title: '## 7. Upstream Conclusion', body: conc || '(none)' });
    }
    const md = `${headerNote}\n\n${sections.map((s) => `${s.title}\n${s.body}`).join('\n\n')}\n`;
    return { md, sectionsOrder: sections.map((s) => s.title) };
  };

  let built = buildBody(promptBody, rawDiff, rawProbe, claimsText, steelman, omitted, conclusion);
  if (built.md.length > effectiveCharCap) {
    const varTotal =
      rawDiff.length + rawProbe.length + omitted.length + claimsText.length + steelman.length + (includeConclusion ? conclusion.length : 0);
    const fixedOverhead = built.md.length - varTotal;
    const remainingBudget = Math.max(400, effectiveCharCap - fixedOverhead - 160);

    const diffBudget = Math.max(200, Math.floor(remainingBudget * 0.42));
    const probeBudget = Math.max(150, Math.floor(remainingBudget * 0.23));
    const claimsBudget = Math.max(100, Math.floor(remainingBudget * 0.12));
    const steelmanBudget = Math.max(80, Math.floor(remainingBudget * 0.08));
    const omitBudget = Math.max(80, Math.floor(remainingBudget * 0.08));
    const concBudget = Math.max(80, remainingBudget - diffBudget - probeBudget - claimsBudget - steelmanBudget - omitBudget);

    const cutIfNeeded = (val, budget, name) => {
      const cut = truncateTextToBudget(val, budget);
      if (cut.truncated) truncatedSections.push(name);
      return cut.text;
    };

    rawDiff = cutIfNeeded(rawDiff, diffBudget, 'High-Risk Raw Diff Hunks');
    rawProbe = cutIfNeeded(rawProbe, probeBudget, 'Raw Test / Probe Output');
    claimsText = cutIfNeeded(claimsText, claimsBudget, 'Unverified Upstream Claims');
    steelman = cutIfNeeded(steelman, steelmanBudget, 'Minority / Loser Steelman');
    omitted = cutIfNeeded(omitted, omitBudget, 'Omitted Context Manifest');
    if (includeConclusion) {
      conclusion = cutIfNeeded(conclusion, concBudget, 'Upstream Conclusion');
    }

    built = buildBody(promptBody, rawDiff, rawProbe, claimsText, steelman, omitted, conclusion);
    if (built.md.length > effectiveCharCap) {
      const maxPrompt = Math.max(120, effectiveCharCap - (built.md.length - promptBody.length) - 40);
      promptBody = cutIfNeeded(promptBody, maxPrompt, 'User Prompt (Verbatim)');
      built = buildBody(promptBody, rawDiff, rawProbe, claimsText, steelman, omitted, conclusion);
    }
  }

  const quotaDecision = opts.quotaState ? checkOpusBudget(opts.quotaState, opts.budgetOpts || opts) : null;
  const estimatedTokens = Math.max(1, Math.ceil(built.md.length / 3.5));

  return {
    ok: true,
    markdown: built.md,
    estimatedTokens,
    truncatedSections,
    uncitedClaimCount,
    quotaDecision,
    sectionsOrder: built.sectionsOrder,
  };
}
