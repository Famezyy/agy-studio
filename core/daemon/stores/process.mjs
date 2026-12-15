import { execFile } from 'node:child_process';

// Text probes only. Git porcelain callers require untrimmed output.
export function execFileAsync(bin, args, timeoutMs = 10_000, options = {}) {
  return new Promise((resolve) => {
    execFile(bin, args, { ...options, encoding: 'utf8', timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      resolve({
        ok: !err, stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim(),
        ...(err?.code !== undefined ? { code: err.code } : {}),
        error: err ? (err.message || 'exec_failed') : null,
      });
    });
  });
}
