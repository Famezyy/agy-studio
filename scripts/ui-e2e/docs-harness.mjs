/**
 * Zero-dependency local HTTP harness server for the built VitePress docs site
 * (`docs-site/.vitepress/dist`), mounted under `/agy-studio/` with `cleanUrls: true`.
 */
import fs from 'node:fs';
import { listenLocal, respond, serveFile } from './harness-common.mjs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_DIST_DIR = fileURLToPath(new URL('../../docs-site/.vitepress/dist', import.meta.url));
const BASE_PATH = '/agy-studio';

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf',
  '.json': 'application/json; charset=utf-8', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8', '.wasm': 'application/wasm',
});

function getContentType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

function statSafe(targetPath) {
  try { return fs.statSync(targetPath); } catch { return null; }
}

function isWithinDir(targetPath, rootDir) {
  const rel = path.relative(rootDir, targetPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Resolves a request pathname mounted under `/agy-studio/` to a safe file inside `distDir`.
 * Supports VitePress `cleanUrls: true` (`foo/bar` -> `foo/bar`, `foo/bar.html`, `foo/bar/index.html`)
 * and rejects path traversal or symlinks escaping `distDir`.
 */
export function resolveDocsRequestPath(pathname, distDir, distReal = '') {
  const raw = String(pathname || '');
  let decoded;
  try { decoded = decodeURIComponent(raw); } catch { return { ok: false, status: 400, error: 'bad_request' }; }
  if (decoded.includes('\0') || decoded.includes('\\')) return { ok: false, status: 400, error: 'invalid_path' };
  if (decoded === BASE_PATH) return { ok: false, status: 302, redirect: `${BASE_PATH}/` };
  if (!decoded.startsWith(`${BASE_PATH}/`)) return { ok: false, status: 404, error: 'not_found' };
  const rawRel = decoded.slice(BASE_PATH.length + 1), rawSegments = rawRel.split('/');
  if (rawSegments.some((seg) => seg === '..')) return { ok: false, status: 403, error: 'forbidden' };
  const endsWithSlash = rawRel === '' || rawRel.endsWith('/');
  const cleanSegments = rawSegments.filter((seg) => seg !== '' && seg !== '.');
  const distResolved = path.resolve(distDir), effectiveReal = distReal || fs.realpathSync(distResolved);
  const joined = path.join(...cleanSegments), index = path.join(joined, 'index.html'), html = `${joined}.html`;
  const candidates = !cleanSegments.length ? [index] : endsWithSlash ? [index, html] : [joined, html, index];
  for (const relCandidate of candidates) {
    const absPath = path.resolve(distResolved, relCandidate);
    if (!isWithinDir(absPath, distResolved)) return { ok: false, status: 403, error: 'forbidden' };
    const st = statSafe(absPath);
    if (!st || !st.isFile()) continue;
    let realFile;
    try { realFile = fs.realpathSync(absPath); } catch { continue; }
    if (!isWithinDir(realFile, effectiveReal)) return { ok: false, status: 403, error: 'forbidden' };
    return { ok: true, status: 200, filePath: realFile, size: st.size, contentType: getContentType(realFile) };
  }
  return { ok: false, status: 404, error: 'not_found' };
}

/**
 * Starts a local `127.0.0.1:0` HTTP server serving `docs-site/.vitepress/dist` under `/agy-studio/`.
 * Returns `{ skipped: true }` when dist is absent and `opts.required` is falsy.
 * @param {{ distDir?: string, required?: boolean }} [opts]
 * @returns {Promise<{ baseUrl: string, distDir: string, skipped: boolean, skipReason?: string, close: () => Promise<void> }>}
 */
export async function startDocsHarnessServer(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const distDir = path.resolve(options.distDir || DEFAULT_DIST_DIR);
  if (!statSafe(path.join(distDir, 'index.html'))?.isFile()) {
    if (options.required) throw new Error(`Docs site dist not found at ${distDir}. Run: npm --prefix docs-site ci && npm --prefix docs-site run build`);
    return { baseUrl: '', distDir, skipped: true, skipReason: 'docs-site/.vitepress/dist not built', close: async () => {} };
  }
  const distReal = fs.realpathSync(distDir);
  const server = http.createServer((req, res) => {
    const method = String(req.method || 'GET').toUpperCase();
    if (!['GET', 'HEAD'].includes(method)) return respond(res, 405, 'Method Not Allowed', undefined, { Allow: 'GET, HEAD' });
    let url;
    try { url = new URL(req.url || '/', 'http://127.0.0.1'); }
    catch { return respond(res, 400, 'Bad Request'); }
    const file = resolveDocsRequestPath(url.pathname, distDir, distReal);
    if (file.ok) return serveFile(req, res, file);
    if (file.redirect) {
      res.writeHead(302, { Location: file.redirect + url.search, 'Cache-Control': 'no-store' });
      return res.end();
    }
    const body = file.status === 403 ? 'Forbidden' : file.status === 400 ? 'Bad Request' : 'Not Found';
    respond(res, file.status || 404, method === 'HEAD' ? undefined : body);
  });
  const { baseUrl, close } = await listenLocal(server, BASE_PATH);
  return { baseUrl, close, distDir, skipped: false };
}
