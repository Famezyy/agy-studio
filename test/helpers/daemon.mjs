import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { makeTmpDir } from './git.mjs';

/** Only forward OS essentials. Never inherit ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN. */
export function createIsolatedHome(t, prefix = 'agy-home-') {
  const root = makeTmpDir(t, prefix);
  const homeDir = path.join(root, 'home');
  const stateDir = path.join(root, 'state');
  const brainDir = path.join(homeDir, '.gemini', 'antigravity', 'brain');
  const prefsFile = path.join(stateDir, 'studio-prefs.json');
  for (const dir of [brainDir, stateDir]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(prefsFile, '{}\n');
  const env = {
    HOME: homeDir, USERPROFILE: homeDir,
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    TMPDIR: root, TEMP: root, TMP: root,
    ANTI_CLAUDE_STATE_DIR: stateDir, ANTI_CLAUDE_BRAIN_DIR: brainDir,
    CODEX_HOME: path.join(homeDir, '.codex'),
  };
  for (const key of ['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'LANG', 'LC_ALL', 'TZ']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { root, homeDir, stateDir, brainDir, prefsFile, env };
}

export async function createMockHttpServer(t, handler) {
  const server = http.createServer(handler);
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  let closing;
  const close = () => closing ??= new Promise(resolve => {
    server.close(resolve);
    for (const socket of sockets) socket.destroy();
  });
  t.after(close);
  return { url: `http://127.0.0.1:${port}`, port, close };
}
