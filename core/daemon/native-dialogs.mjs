import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function openExternalUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s || /[\r\n\0]/.test(s)) return { ok: false, error: 'invalid_url' };
  let parsed;
  try { parsed = new URL(s); } catch { return { ok: false, error: 'invalid_url' }; }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'unsupported_protocol' };
  }
  if (!parsed.hostname || /^https?:\/\/\//i.test(s)) return { ok: false, error: 'invalid_url' };
  const href = parsed.href;
  if (process.platform === 'darwin') {
    execFile('open', [href], () => {});
    return { ok: true, url: href };
  }
  if (process.platform === 'win32') {
    execFile('rundll32.exe', ['url.dll,FileProtocolHandler', href], { windowsHide: true }, () => {});
    return { ok: true, url: href };
  }
  execFile('xdg-open', [href], () => {});
  return { ok: true, url: href };
}

function buildWinOwnedDialogPsScript(dialogInit, okExpr) {
  return [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$owner = New-Object System.Windows.Forms.Form',
    '$owner.TopMost = $true',
    '$owner.ShowInTaskbar = $false',
    '$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None',
    '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
    '$owner.Opacity = 0',
    '$owner.Width = 1',
    '$owner.Height = 1',
    ...dialogInit,
    `try { $owner.Show(); $owner.Activate(); if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { ${okExpr} } } finally { $dlg.Dispose(); $owner.Dispose() }`
  ].join('; ');
}

export function buildWinFilePickerPsScript() {
  return buildWinOwnedDialogPsScript(
    ['$dlg = New-Object System.Windows.Forms.OpenFileDialog', '$dlg.Multiselect = $true'],
    '$dlg.FileNames -join "`n"'
  );
}

export function buildWinFolderPickerPsScript() {
  return buildWinOwnedDialogPsScript(
    ['$dlg = New-Object System.Windows.Forms.FolderBrowserDialog'],
    '$dlg.SelectedPath'
  );
}

function pickNative(folder) {
  const windows = process.platform === 'win32';
  const empty = folder ? { folderPath: '' } : { paths: [] };
  const canceled = { ok: true, canceled: true, ...empty };
  if (!windows && process.platform !== 'darwin') {
    return Promise.resolve({ ok: false, error: 'unsupported_platform', ...empty });
  }
  const script = folder
    ? ['activate', 'POSIX path of (choose folder with prompt "选择要加入本项目的本地文件夹")']
    : [
        'activate',
        'set fs to choose file with prompt "选择要添加到项目上下文的参考文件" with multiple selections allowed',
        'set out to ""', 'repeat with f in fs', 'set out to out & POSIX path of f & linefeed',
        'end repeat', 'return out',
      ];
  const args = windows
    ? ['-NoProfile', '-STA', '-Command', folder ? buildWinFolderPickerPsScript() : buildWinFilePickerPsScript()]
    : script.flatMap((line) => ['-e', line]);
  const options = windows ? { timeout: 120000, windowsHide: true, encoding: 'utf8' } : { timeout: 120000 };
  return new Promise((resolve) => {
    execFile(windows ? 'powershell' : 'osascript', args, options, (err, stdout, stderr) => {
      if (err && !windows) {
        const msg = `${err.message || ''}\n${stderr || ''}`;
        if (/User canceled|-128/i.test(msg)) return resolve(canceled);
        const name = folder ? 'pickLocalFolderNative' : 'pickLocalFilesNative';
        console.error(`[Anti-Claude Daemon] ${name} failed:`, msg.trim());
        const fallback = folder ? 'pick_folder_failed' : 'pick_files_failed';
        return resolve({ ok: false, error: msg.trim() || fallback, ...empty });
      }
      if (err || !stdout) return resolve(canceled);
      if (folder) {
        const raw = String(stdout).trim();
        const folderPath = windows ? raw : raw.replace(/\/+$/, '');
        if (!folderPath || !fs.existsSync(folderPath)) return resolve(canceled);
        return resolve({ ok: true, canceled: false, folderPath, name: path.basename(folderPath) || folderPath });
      }
      const paths = String(stdout).split(/\r?\n/).map((s) => s.trim()).filter((s) => s && fs.existsSync(s));
      resolve({ ok: true, canceled: paths.length === 0, paths });
    });
  });
}

export function pickLocalFilesNative() {
  return pickNative(false);
}

export function pickLocalFolderNative() {
  return pickNative(true);
}

export function revealLocalPath(rawPath, { openFolderContents = false } = {}) {
  if (!rawPath || typeof rawPath !== 'string') return { ok: false, error: 'missing_path' };
  const abs = path.resolve(rawPath);
  const st = fs.statSync(abs, { throwIfNoEntry: false });
  if (!st) return { ok: false, error: 'not_found' };
  const openInside = openFolderContents && st.isDirectory();
  if (process.platform === 'darwin') {
    execFile('open', openInside ? [abs] : ['-R', abs], () => {});
    return { ok: true };
  }
  if (process.platform === 'win32') {
    execFile('explorer', openInside ? [abs] : [`/select,${abs}`], { windowsHide: true }, () => {});
    return { ok: true };
  }
  execFile('xdg-open', [openInside ? abs : path.dirname(abs)], () => {});
  return { ok: true };
}
