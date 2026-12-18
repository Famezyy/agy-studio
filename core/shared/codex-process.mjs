import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_KILL_GRACE_MS = 1500;

export function resolveCodexExecutable(codexBin = 'codex', opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const fsMod = opts.fsMod || fs;
  const rawBin = String(codexBin || 'codex').trim() || 'codex';
  const envBin = typeof env.CODEX_BIN === 'string' ? env.CODEX_BIN.trim() : '';

  if (platform !== 'win32') return rawBin === 'codex' && envBin ? envBin : rawBin;
  const pathMod = path.win32;
  const firstExisting = (list) => list.find((c) => { try { return fsMod.existsSync(c); } catch { return false; } });
  if (rawBin === 'codex' && envBin && firstExisting([envBin])) return envBin;
  if (rawBin.includes('\\') || rawBin.includes('/') || /\.(?:exe|cmd|bat|com)$/i.test(rawBin)) return rawBin;

  const pathDirs = String(env.PATH || env.Path || '').split(';').map((d) => d.trim()).filter(Boolean);
  const localAppData = String(env.LOCALAPPDATA || '').trim();
  const appData = String(env.APPDATA || '').trim();
  const exeCandidates = localAppData
    ? [pathMod.join(localAppData, 'Programs', 'codex', `${rawBin}.exe`), pathMod.join(localAppData, 'OpenAI', 'Codex', `${rawBin}.exe`), pathMod.join(localAppData, 'npm', `${rawBin}.exe`)]
    : [];
  for (const dir of pathDirs) exeCandidates.push(pathMod.join(dir, `${rawBin}.exe`));
  const foundExe = firstExisting(exeCandidates);
  if (foundExe) return foundExe;

  const shimCandidates = pathDirs.flatMap((dir) => [pathMod.join(dir, `${rawBin}.cmd`), pathMod.join(dir, `${rawBin}.bat`)]);
  if (appData) shimCandidates.push(pathMod.join(appData, 'npm', `${rawBin}.cmd`));
  return firstExisting(shimCandidates) || rawBin;
}

function quoteWinCmdToken(arg) {
  const s = String(arg);
  if (!s) return '""';
  if (!/[\s"&|<>()^%!']/.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

export function resolveCodexSpawnSpec(codexBin = 'codex', args = [], opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const resolvedBin = resolveCodexExecutable(codexBin, opts);
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(resolvedBin)) {
    const comSpec = env.ComSpec || env.COMSPEC || 'cmd.exe';
    const cmdLine = [quoteWinCmdToken(resolvedBin), ...args.map(quoteWinCmdToken)].join(' ');
    return { command: comSpec, args: ['/d', '/s', '/c', `"${cmdLine}"`], spawnOptsPatch: { windowsVerbatimArguments: true }, resolvedBin, usedCmdShim: true };
  }
  return { command: resolvedBin, args, spawnOptsPatch: {}, resolvedBin, usedCmdShim: false };
}

export async function runCodexSessionCliAction(action, threadId, opts = {}) {
  if ((action !== 'archive' && action !== 'unarchive') || typeof threadId !== 'string'
      || threadId.startsWith('-') || !/^[A-Za-z0-9._:-]{1,128}$/.test(threadId)) {
    return { ok: false, error: new TypeError('Invalid Codex session action or thread ID') };
  }
  try {
    const spec = resolveCodexSpawnSpec(opts.codexBin || 'codex', [action, threadId], opts);
    const env = opts.env || process.env;
    const run = opts.execFileFn || execFile;
    return await new Promise(resolve => {
      run(spec.command, spec.args, {
        env: opts.codexHome ? { ...env, CODEX_HOME: opts.codexHome } : env,
        timeout: opts.timeoutMs ?? 5000, windowsHide: true, ...spec.spawnOptsPatch,
      }, error => resolve(error ? { ok: false, error } : { ok: true }));
    });
  } catch (error) {
    return { ok: false, error };
  }
}

export function killProcessTree(pid, opts = {}) {
  const platform = opts.platform || process.platform;
  const killFn = opts.killFn || process.kill;
  const spawnFn = opts.spawnFn || spawn;
  const graceMs = Number.isFinite(opts.killGraceMs) ? Math.max(0, opts.killGraceMs) : DEFAULT_KILL_GRACE_MS;
  const child = opts.child || null;
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve({ killed: false, reason: 'invalid_pid' });

  if (platform === 'win32') {
    const isAliveWin = () => defaultIsPidAlive(pid, killFn);
    return new Promise((resolve) => {
      let settled = false, timer = null;
      const done = (detail) => { if (!settled) { settled = true; if (timer) clearTimeout(timer); resolve(detail); } };
      try {
        const killer = spawnFn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer?.once?.('close', (code) => {
          if (code === 0) return done({ killed: true, method: 'taskkill', code: 0 });
          if (!isAliveWin()) return done({ killed: true, method: 'already_exited', code });
          done({ killed: false, method: 'taskkill_failed', reason: 'taskkill_failed', code });
        });
        killer?.once?.('error', () => {
          try { killFn(pid, 'SIGTERM'); } catch {}
          done(isAliveWin() ? { killed: false, method: 'taskkill_error', reason: 'taskkill_error' } : { killed: true, method: 'kill_fallback' });
        });
        timer = setTimeout(() => {
          done(isAliveWin() ? { killed: false, method: 'taskkill_timeout', reason: 'taskkill_timeout' } : { killed: true, method: 'already_exited' });
        }, Math.max(200, graceMs));
      } catch {
        try { killFn(pid, 'SIGTERM'); } catch {}
        done(isAliveWin() ? { killed: false, method: 'taskkill_error', reason: 'taskkill_error' } : { killed: true, method: 'kill_fallback' });
      }
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (detail) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      child?.removeListener?.('close', onChildClose);
      resolve(detail);
    };
    const onChildClose = () => finish({ killed: true, method: 'sigterm_group' });
    child?.once?.('close', onChildClose);
    const sendGroupOrPid = (sig) => {
      try { killFn(-pid, sig); return 'group'; } catch (err) {
        if (err?.code === 'ESRCH') return 'gone';
        try { killFn(pid, sig); return 'pid'; } catch (err2) { return err2?.code === 'ESRCH' ? 'gone' : 'failed'; }
      }
    };
    if (sendGroupOrPid('SIGTERM') === 'gone') return finish({ killed: true, method: 'already_exited' });
    timer = setTimeout(() => {
      const res = sendGroupOrPid('SIGKILL');
      finish({
        killed: res !== 'failed',
        method: res === 'gone' ? 'sigterm_group' : res === 'failed' ? 'sigkill_failed' : 'sigkill_escalation',
        ...(res === 'failed' ? { reason: 'sigkill_failed' } : {}),
      });
    }, graceMs);
  });
}

export function defaultIsPidAlive(pid, killFn = process.kill) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { killFn(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}
