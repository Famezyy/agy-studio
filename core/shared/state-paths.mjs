/** Runtime locations shared by services that do not need daemon startup state. */
import os from 'node:os';
import path from 'node:path';

export const HOME = os.homedir();
export const STATE_DIR = path.resolve(
  process.env.ANTI_CLAUDE_STATE_DIR || path.join(HOME, '.gemini', 'antigravity', 'anti-claude')
);
export const STUDIO_PREFS_FILE = path.join(STATE_DIR, 'studio-prefs.json');
export const ANTIGRAVITY_BRAIN_DIR = path.resolve(
  process.env.ANTI_CLAUDE_BRAIN_DIR || path.join(HOME, '.gemini', 'antigravity', 'brain')
);
export const NATIVE_PROJECTS_DIR = path.resolve(
  process.env.ANTI_CLAUDE_NATIVE_PROJECTS_DIR || path.join(HOME, '.gemini', 'config', 'projects')
);
