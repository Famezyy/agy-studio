/** Installer manifest persistence and recovery from current deployment backups. */
import fs from 'node:fs';
import path from 'node:path';
import {
  AGY_CLI_STATUSLINE_NAME,
  BACKUP_DIR,
  BASE_DIR,
  SELF_REPO,
  STATE_DIR,
  STATE_FILE,
  STATE_SCHEMA,
  USER_LAYER_FILES,
  readJsonSafe,
  readTextSafe,
  sha256File,
  writeJsonAtomic,
} from './paths.mjs';

export function newState() {
  return {
    schema: STATE_SCHEMA,
    installedAt: Date.now(),
    repoUrl: SELF_REPO,
    options: { desktop: true, cli: false, cliStatusLine: true, stepUnlock: false, autoUpdate: true },
    files: {},
    cli: {},
    settings: {},
    sync: {}
  };
}

export function recoverStateFromDisk() {
  const hasBase = fs.existsSync(BASE_DIR);
  const hasBackup = fs.existsSync(BACKUP_DIR);
  if (!hasBase && !hasBackup) return null;
  const recovered = newState();
  let foundAny = false;
  for (const f of USER_LAYER_FILES) {
    const baseFile = path.join(BASE_DIR, f);
    const bakFile = path.join(BACKUP_DIR, f);
    const hasBaseFile = fs.existsSync(baseFile);
    const hasBakFile = fs.existsSync(bakFile);
    if (!hasBaseFile && !hasBakFile) continue;
    foundAny = true;
    recovered.files[f] = {
      existedBefore: hasBakFile,
      deployedSha: hasBaseFile ? sha256File(baseFile) : ''
    };
  }
  const cliBase = path.join(BASE_DIR, AGY_CLI_STATUSLINE_NAME);
  const cliBak = path.join(BACKUP_DIR, AGY_CLI_STATUSLINE_NAME);
  if (fs.existsSync(cliBase) || fs.existsSync(cliBak)) {
    foundAny = true;
    recovered.cli.statusLineScript = {
      existedBefore: fs.existsSync(cliBak),
      deployedSha: fs.existsSync(cliBase) ? sha256File(cliBase) : ''
    };
  }
  return foundAny ? recovered : null;
}

export function loadState() {
  const raw = readTextSafe(STATE_FILE);
  if (raw !== null) {
    const st = readJsonSafe(STATE_FILE, null);
    if (st && st.schema === STATE_SCHEMA) return st;
    /* Preserve corrupt or incompatible state file instead of silently treating as fresh install */
    try {
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      fs.writeFileSync(path.join(STATE_DIR, `install-state.corrupt-${ts}.json`), raw, 'utf8');
    } catch {}
    return recoverStateFromDisk();
  }
  return null;
}

export function saveState(state) {
  writeJsonAtomic(STATE_FILE, state);
}
