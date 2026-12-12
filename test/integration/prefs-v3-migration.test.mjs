import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { loadStudioPrefs, saveStudioPrefs, saveUiPrefs } from '../../core/daemon/prefs-bundle.mjs';
import { readRemoteStudioPrefs } from '../../core/daemon/remote/studio-bridge.mjs';
import { DEFAULT_STUDIO_PREFS, migratePrefsToV3 } from '../../studio/shared/prefs-schema.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';

function prefsPaths(t) {
  const dir = makeTempDir('agy-prefs-v3-', t);
  return {
    dir,
    studioPrefsFile: path.join(dir, 'studio-prefs.json'),
    uiPrefsFile: path.join(dir, 'ui-prefs.json'),
  };
}

function writeLegacyPrefs(paths) {
  fs.writeFileSync(paths.studioPrefsFile, JSON.stringify({ schema: 2, motionLevel: 'reduced' }));
  const legacy = JSON.stringify({
    schema: 1,
    stepUnfoldDefaultMigrated: true,
    modules: { claudeUxStepUnfold: false, claudeUxHideSidebarProjects: true, claudeUxInlineUndo: false },
    cjkFontScale: '94.5',
    uiState: { recentCollapsed: true, unifiedRecentCollapsed: false },
    updatedAt: 12345,
  });
  fs.writeFileSync(paths.uiPrefsFile, legacy);
  return legacy;
}

function assertLegacyChoices(prefs) {
  assert.equal(prefs.schema, 3);
  assert.equal(prefs.schemaVersion, 3);
  assert.equal(prefs.motionLevel, 'reduced');
  assert.equal(prefs.uiModules.claudeUxStepUnfold, false);
  assert.equal(prefs.uiModules.claudeUxHideSidebarProjects, true);
  assert.equal(prefs.uiModules.claudeUxInlineUndo, false);
  assert.equal(prefs.cjkFontScale, '94.5');
  assert.deepEqual(prefs.uiState, { recentCollapsed: true, unifiedRecentCollapsed: false });
}

test('pure migration merges legacy UI preferences, applies the default once and strips retired fields', () => {
  const studioPrefs = Object.freeze({ schema: 1, orchestrator3dStyle: 'c-spark', effortMotion: 'fast', obsolete: true });
  const uiPrefs = Object.freeze({
    modules: Object.freeze({ i18n: true, claudeUxStepUnfold: false, customJs: false, invalid: true }),
    cjkFontScale: '94.5%',
    uiState: Object.freeze({ unifiedRecentCollapsed: false, recentCollapsed: 'true', invalid: true }),
    updatedAt: 12345,
  });
  const { prefs, report } = migratePrefsToV3({ studioPrefs, uiPrefs });
  assert.equal(prefs.schema, 3);
  assert.equal(prefs.schemaVersion, 3);
  assert.deepEqual(prefs.uiModules, { ...DEFAULT_STUDIO_PREFS.uiModules, i18n: true, customJs: false });
  assert.equal(prefs.cjkFontScale, '94.5');
  assert.deepEqual(prefs.uiState, { unifiedRecentCollapsed: false });
  assert.equal(prefs.orchestrator3dStyle, 'helix');
  assert.equal(prefs.modelEffortPicker, true);
  for (const key of ['effortMotion', 'obsolete', 'stepUnfoldDefaultMigrated']) assert.equal(Object.hasOwn(prefs, key), false);
  assert.deepEqual(report, [
    'schema_upgraded', 'ui_prefs_merged', 'step_unfold_default_applied', 'effort_motion_removed', 'orchestrator_style_normalized',
  ]);
  const explicit = migratePrefsToV3({ studioPrefs, uiPrefs: { ...uiPrefs, stepUnfoldDefaultMigrated: true } }).prefs;
  assert.equal(explicit.uiModules.claudeUxStepUnfold, false);
  const rerun = migratePrefsToV3({ studioPrefs: explicit, uiPrefs });
  assert.equal(rerun.prefs, explicit);
  assert.deepEqual(rerun.report, []);
});

for (const phase of ['after backup', 'after v3 write']) {
  test(`disk migration resumes ${phase} with the saved UI choices intact`, (t) => {
    const paths = prefsPaths(t);
    const { studioPrefsFile, uiPrefsFile } = paths;
    const backup = `${uiPrefsFile}.v2.bak`;
    const migrated = `${uiPrefsFile}.migrated-v3`;
    const legacy = writeLegacyPrefs(paths);
    const realRename = fs.renameSync;
    const crash = new Error('simulated interruption');
    const rename = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === studioPrefsFile || to === migrated) {
        assert.equal(fs.readFileSync(backup, 'utf8'), legacy);
        if (phase === 'after backup' && to === studioPrefsFile) throw crash;
        if (to === migrated) {
          assertLegacyChoices(JSON.parse(fs.readFileSync(studioPrefsFile, 'utf8')));
          throw crash;
        }
      }
      realRename(from, to);
    });
    assert.throws(() => loadStudioPrefs(paths), (err) => err === crash);
    rename.mock.restore();
    assert.equal(fs.readFileSync(uiPrefsFile, 'utf8'), legacy);
    assert.equal(fs.readFileSync(backup, 'utf8'), legacy);
    assert.equal(fs.existsSync(migrated), false);

    if (phase === 'after v3 write') {
      const v3 = fs.readFileSync(studioPrefsFile, 'utf8');
      fs.writeFileSync(uiPrefsFile, JSON.stringify({ modules: { claudeUxStepUnfold: true }, cjkFontScale: '100' }));
      assertLegacyChoices(loadStudioPrefs(paths));
      assert.equal(fs.readFileSync(studioPrefsFile, 'utf8'), v3);
      assert.equal(fs.existsSync(uiPrefsFile), true);
    } else {
      assert.equal(JSON.parse(fs.readFileSync(studioPrefsFile, 'utf8')).schema, 2);
      assertLegacyChoices(loadStudioPrefs(paths));
      assert.equal(fs.readFileSync(migrated, 'utf8'), legacy);
      assert.equal(fs.existsSync(uiPrefsFile), false);
    }
    assert.equal(fs.readFileSync(backup, 'utf8'), legacy);
  });
}

test('saveUiPrefs merges into v3 preferences and serves the existing Desktop and Remote readers', (t) => {
  const paths = prefsPaths(t);
  const userDir = path.join(paths.dir, 'user');
  fs.mkdirSync(userDir);
  fs.writeFileSync(path.join(userDir, 'config.json'), JSON.stringify({ modules: { claudeUxProjects: false } }));
  const studio = saveStudioPrefs({ motionLevel: 'off' }, paths);
  assert.equal(studio.ok, true);
  const first = saveUiPrefs({
    modules: { claudeUxHideSidebarProjects: true, claudeUxCodeFold: false, invalid: false },
    cjkFontScale: '100',
    uiState: { recentCollapsed: true },
  }, paths);
  const next = saveUiPrefs({ modules: { i18n: true }, uiState: { unifiedRecentCollapsed: false } }, paths);
  assert.equal(next.ok, true);
  assert.ok(next.updatedAt > first.updatedAt);
  assert.equal(next.modules.claudeUxCodeFold, false);
  assert.equal(next.modules.i18n, true);
  assert.equal(next.modules.claudeUxProjects, false);
  assert.equal(Object.hasOwn(next.modules, 'invalid'), false);
  assert.equal(next.cjkFontScale, '100');
  assert.deepEqual(next.uiState, { recentCollapsed: true, unifiedRecentCollapsed: false });
  assert.equal(fs.existsSync(paths.uiPrefsFile), false);
  const persisted = JSON.parse(fs.readFileSync(paths.studioPrefsFile, 'utf8'));
  assert.equal(persisted.schemaVersion, 3);
  assert.equal(persisted.motionLevel, 'off');
  assert.equal(persisted.updatedAt, studio.prefs.updatedAt);
  assert.deepEqual(persisted.uiModules, next.modules);
  assert.equal(readRemoteStudioPrefs(paths).desktopSidebarListStyle, 'flat');

  const bundleUrl = new URL('../../core/daemon/prefs-bundle.mjs', import.meta.url).href;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { getActiveConfig, getCachedBootPayload, rebuildBundleIfNeeded } from ${JSON.stringify(bundleUrl)};
    rebuildBundleIfNeeded();
    console.log(JSON.stringify([getActiveConfig(), getCachedBootPayload().config]));
  `], {
    env: { ...process.env, ANTI_CLAUDE_STATE_DIR: paths.dir, ANTI_CLAUDE_USER_DIR: path.join(paths.dir, 'user') },
    encoding: 'utf8',
  });
  for (const config of JSON.parse(output)) {
    assert.equal(config.modules.claudeUxCodeFold, false);
    assert.equal(config.modules.claudeUxHideSidebarProjects, true);
    assert.equal(config.cjkFontScale, '100');
    assert.deepEqual(config.uiState, next.uiState);
  }
});

test('older Remote and Android preference payloads can carry retired keys', (t) => {
  const paths = prefsPaths(t);
  for (const style of ['c-spark', 'nebula', 'beam', 'orb', 'c-matrix', 'c-louver']) {
    const { ok, prefs } = saveStudioPrefs({
      replace: true,
      prefs: { schema: 2, effortMotion: 'fast', orchestrator3dStyle: style, showEffortBar: false },
    }, paths);
    assert.equal(ok, true);
    assert.equal(prefs.orchestrator3dStyle, 'helix');
    assert.equal(Object.hasOwn(prefs, 'effortMotion'), false);
    assert.equal(readRemoteStudioPrefs(paths).showEffortBar, false);
  }
});

test('stale Studio replace snapshot never overwrites newer UI preferences, and read-only load does not migrate disk', (t) => {
  const paths = prefsPaths(t);
  saveStudioPrefs({ showEffortBar: true, updatedAt: 1000 }, paths);
  const uiRes = saveUiPrefs({ modules: { claudeUxProjects: false }, cjkFontScale: '100', updatedAt: 5000 }, paths);
  assert.equal(uiRes.ok, true);

  // Stale Studio snapshot with older/missing uiPrefsUpdatedAt must preserve newer UI preferences
  const rep = saveStudioPrefs({
    replace: true,
    prefs: { showEffortBar: false, uiModules: { claudeUxProjects: true }, cjkFontScale: null, uiPrefsUpdatedAt: 1000 },
    updatedAt: 2000,
  }, paths);
  assert.equal(rep.ok, true);
  assert.equal(rep.prefs.showEffortBar, false);
  assert.equal(rep.prefs.uiModules.claudeUxProjects, false);
  assert.equal(rep.prefs.cjkFontScale, '100');

  // Read-only loadStudioPrefs({ migrate: false }) leaves legacy ui-prefs.json untouched on disk
  const roPaths = prefsPaths(t);
  fs.writeFileSync(roPaths.uiPrefsFile, JSON.stringify({ modules: { i18n: true }, cjkFontScale: '95', updatedAt: 100 }), 'utf8');
  const roPrefs = loadStudioPrefs({ ...roPaths, migrate: false });
  assert.equal(roPrefs.uiModules.i18n, true);
  assert.equal(fs.existsSync(roPaths.uiPrefsFile), true, 'migrate:false must not rename ui-prefs.json');
  assert.equal(fs.existsSync(`${roPaths.uiPrefsFile}.v2.bak`), false);
});

test('manual newer user/config.json wins over stale ui-prefs.json during v3 migration', (t) => {
  const paths = prefsPaths(t);
  const userConfigFile = path.join(paths.dir, 'user', 'config.json');
  fs.mkdirSync(path.dirname(userConfigFile), { recursive: true });
  fs.writeFileSync(paths.uiPrefsFile, JSON.stringify({
    modules: { claudeUxProjects: true },
    updatedAt: 1000,
  }), 'utf8');
  fs.writeFileSync(userConfigFile, JSON.stringify({
    modules: { claudeUxProjects: false },
  }), 'utf8');
  const future = new Date(Date.now() + 60_000);
  fs.utimesSync(userConfigFile, future, future);
  const migrated = loadStudioPrefs({ ...paths, userConfigFile });
  assert.equal(migrated.uiModules.claudeUxProjects, false);
});
