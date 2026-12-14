import { dropAttr, hasAttr, writeAttr, ATTR_AGY_PERF, ATTR_AGY_PLATFORM } from './core/dom.mjs';
import { hasDocument } from './core/env.mjs';
import { AGENT_ENTRY_CSS } from '../vendor/agy-capsule/agent_entry.mjs';
import { createDomFlagsFeature } from './core/dom-flags.mjs';
import { CAPSULE_LABELS } from './shared/capsule-labels.mjs';
import { DEFAULT_STUDIO_PREFS } from './shared/prefs-schema.mjs';
import {
  buildPickerShadowCss, createCapsulePickerRuntime, shortenEffortBadge, shortenModelName,
} from './modules/capsule-picker.mjs';
import { createFooterUnifiedRuntime } from './modules/footer-unified.mjs';
import { createOverviewUsageRuntime } from './modules/overview-usage.mjs';
import { createOpusGatePillRuntime } from './modules/opus-gate-pill.mjs';
import { createAutoCompactRuntime } from './modules/auto-compact.mjs';
import { createAnchorsPillRuntime } from './modules/anchors-pill.mjs';
import { createStepPlanBarRuntime } from './modules/step-plan-bar.mjs';
import { createVerifyLandSignalRuntime } from './modules/verify-land-signal.mjs';
import { cleanupLegacyRow1Pills, createAutonomyPillRuntime } from './modules/autonomy-pill.mjs';
import { createProjectUsageRuntime } from './modules/project-usage.mjs';
import { createResumeBannerRuntime } from './modules/resume-banner.mjs';
import { createScrollbarClampRuntime } from './modules/scrollbar-clamp.mjs';
import { createAppearanceRuntime } from './modules/appearance.mjs';
import { createStudioPrefsRuntime } from './modules/studio-prefs.mjs';
import { createStudioSettingsRuntime } from './modules/studio-settings.mjs';
import { createSubagentFooterRuntime } from './modules/subagent-footer.mjs';
import { createCodexLiveCapsuleRuntime } from './modules/codex-live-capsule.mjs';
import {
  EFFORT_BAR_CSS, effortEffects, mountEffortBar, mountOrchestratorSwitch,
} from '../vendor/agy-capsule/effort_bar.mjs';
import { syncModelPicker } from '../vendor/agy-capsule/model_picker.mjs';
import { motionThemes } from '../vendor/agy-capsule/motion_themes.mjs';

export function registerStudio(rt, desktop) {
  const { ctx, kernel, platform: detectedPlatform, metricsQuota, overviewPanel } = rt;
  // Compose once from the same assets the picker imports, avoiding a second embedded copy.
  const shadowCss = buildPickerShadowCss({ effortBarCss: EFFORT_BAR_CSS, agentEntryCss: AGENT_ENTRY_CSS });
  const prefs = ctx.studioPrefs || DEFAULT_STUDIO_PREFS;
  let didSetPerfAttr = false;
  if (hasDocument() && document.documentElement) {
    writeAttr(document.documentElement, ATTR_AGY_PLATFORM, detectedPlatform);
    if (detectedPlatform === 'win32' && !hasAttr(document.documentElement, ATTR_AGY_PERF)) {
      document.documentElement.setAttribute('data-agy-perf', 'lite');
      didSetPerfAttr = true;
    }
  }

  const studioPrefs = createStudioPrefsRuntime({
    desktop,
    initialPrefs: prefs,
    effortEffects,
    cfgMods: rt.MODS,
    pendingHostSeed: ctx.boot?.pendingHostSeed,
    onQuotaDisplayChange: (mode) => {
      rt.state.quotaDisplayMode = mode;
      metricsQuota.onQuotaDisplayModeChanged();
      overviewPanel.onQuotaDisplayModeChanged();
    },
  });

  const picker = createCapsulePickerRuntime({
    kernel, prefs, studioPrefs, labelsByLang: CAPSULE_LABELS, shadowCss, syncModelPicker, effortEffects, motionThemes,
    shortenModelName, shortenEffortBadge,
  });

  const footer = createFooterUnifiedRuntime({ onTierChange: () => kernel.markDirty(['composer', 'subagent'], true) });

  const usage = createOverviewUsageRuntime({ motionThemes, studioPrefs });
  const projectUsage = createProjectUsageRuntime({ motionThemes, studioPrefs });
  let autonomyPill = null;
  const onAutonomySignalChange = () => { if (autonomyPill?.sync?.()) { kernel.markDirty('composer', false); } };
  const resumeBanner = createResumeBannerRuntime({ studioPrefs, onStateChange: onAutonomySignalChange });
  const subagentFooter = createSubagentFooterRuntime({
    motionThemes,
    shortenModelName,
    shortenEffortBadge,
    studioPrefs,
    onLayoutChange: () => kernel.markDirty('composer', false),
  });
  const codexLive = createCodexLiveCapsuleRuntime({ onLayoutChange: () => kernel.markDirty('composer', false) });
  const opusGatePill = createOpusGatePillRuntime({
    studioPrefs,
    openSubagent: subagentFooter.openSubagent,
    isSubagentOpen: subagentFooter.isSubagentOpen,
    onStateChange: onAutonomySignalChange,
    onManualTrigger: ({ section = 'review' } = {}) => autonomyPill?.openMenu?.({ section }),
  });
  const autoCompact = createAutoCompactRuntime({ compact: metricsQuota, studioPrefs, onStateChange: onAutonomySignalChange });
  const anchorsPill = rt.anchors = createAnchorsPillRuntime({ desktop, studioPrefs, onStateChange: onAutonomySignalChange });
  const verifyLandSignal = createVerifyLandSignalRuntime({
    studioPrefs,
    loadWorktreeBindings: rt.projects?.loadConvWorktreeMap,
  });
  const stepPlanBar = createStepPlanBarRuntime({ studioPrefs });
  autonomyPill = createAutonomyPillRuntime({
    studioPrefs,
    motionThemes,
    resumeController: resumeBanner,
    reviewController: opusGatePill,
    compactController: autoCompact,
    handoffController: anchorsPill,
    onPillVisualChange: () => kernel.markDirty('composer', false),
  });
  const scrollbarClamp = createScrollbarClampRuntime();
  const appearance = createAppearanceRuntime({ studioPrefs });
  const studioSettings = rt.settings = createStudioSettingsRuntime({
    runtime: rt, studioPrefs, appearance, mountEffortBar, mountOrchestratorSwitch, motionThemes, shadowCss,
    labelsByLang: CAPSULE_LABELS,
  });

  const domFlags = createDomFlagsFeature();

  kernel.register({ id: 'dom-flags', ...domFlags });

  // Remove any stale legacy Row-1 pill DOM nodes before the first kernel write (hot-reload safety)
  cleanupLegacyRow1Pills();

  kernel.register({
    id: 'capsule-picker',
    topics: picker.topics,
    read: picker.read,
    write: (snapshot, plan) => picker.write(snapshot, plan, () => kernel.markDirty('composer', true)),
    dispose: picker.dispose,
  });
  kernel.register({ id: 'subagent-footer', ...subagentFooter });
  kernel.register({ id: 'codex-live-capsule', ...codexLive });
  kernel.register({ id: 'resume-banner', ...resumeBanner });
  kernel.register({ id: 'opus-gate-pill', ...opusGatePill });
  kernel.register({ id: 'auto-compact', ...autoCompact });
  kernel.register({ id: 'anchors-pill', ...anchorsPill });
  kernel.register({ id: 'verify-land-signal', ...verifyLandSignal });
  kernel.register({ id: 'step-plan-bar', ...stepPlanBar });
  kernel.register({ id: 'autonomy-pill', ...autonomyPill });
  kernel.register({ id: 'scrollbar-clamp', ...scrollbarClamp });
  kernel.register({ id: 'appearance', ...appearance });
  kernel.register({ id: 'footer-unified', ...footer });
  kernel.register({ id: 'overview-usage', ...usage });
  kernel.register({ id: 'project-usage', ...projectUsage });
  kernel.register({ id: 'studio-settings', ...studioSettings });

  const offPrefsSync = studioPrefs.subscribe((_, reason) => {
    if (reason === 'base-module' || reason === 'reset-all' || reason === 'import' || reason === 'daemon-hydrate') {
      kernel.markDirty(['all'], true);
    } else if (reason === 'patch') { kernel.markDirty(['sidebar', 'stream', 'prefs'], false); }
  });

  return () => {
    offPrefsSync();
    studioPrefs.dispose();
    if (hasDocument() && document.documentElement) {
      dropAttr(document.documentElement, ATTR_AGY_PLATFORM);
      if (didSetPerfAttr) { document.documentElement.removeAttribute('data-agy-perf'); didSetPerfAttr = false; }
    }
  };
}
