import fs from 'node:fs';
import path from 'node:path';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const viewport = (width, height, mobile = false, deviceScaleFactor = 2) => ({ width, height, deviceScaleFactor, mobile });
export const themeLocale = (theme, lang) => ({ theme: theme === 'dark' ? 'dark' : 'light', lang: lang === 'en' ? 'en' : 'zh' });
export const fixtureProfile = (name) => ['empty', 'stress'].includes(name) ? name : 'normal';
export const usageHistory = (count, makeDay) => Array.from({ length: count }, (_, i) => makeDay(count - i - 1));

export function isFaviconUrl(url) {
  const s = String(url || '').trim();
  try { return new URL(s).pathname.toLowerCase().endsWith('/favicon.ico'); } catch { return /\/favicon\.ico(?:[?#]|$)/i.test(s); }
}

export async function listenLocal(server, prefix = '') {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address();
  function close() {
    const done = new Promise((resolve) => server.close(() => resolve()));
    server.closeAllConnections?.();
    return done;
  }
  return { baseUrl: `http://127.0.0.1:${port}${prefix}`, port, close };
}

export function respond(res, status, body, type = 'text/plain; charset=utf-8', headers = {}) {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

export function serveFile(req, res, file, cache = 'no-store') {
  res.writeHead(200, { 'Content-Type': file.contentType, 'Content-Length': file.size, 'Cache-Control': cache });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file.filePath).on('error', () => res.end()).pipe(res);
}

export async function snap(page, dir, name, screenshots) {
  const file = path.join(dir, `${name}.png`);
  await page.screenshot(file);
  screenshots.push(file);
  return file;
}

export function mkAssert(name, ok, { code = 'assertion_failed', selector = '', message = '', detail = null } = {}) {
  return { name, ok: Boolean(ok), code, selector, message: message || name, detail };
}

export function finishScenario({ findings = [] }, assertions, screenshots, extra = [], meta = null) {
  const all = [...findings, ...extra];
  const ok = !all.some((f) => f?.severity === 'error') && assertions.every((a) => a.ok);
  return { ok, findings: all, assertions, screenshots, meta };
}

export function makeScenario(surface, config, runImpl) {
  return { surface, ...config, async run({ page, auditPage, screenshotDir }) {
    const findings = [], assertions = [], screenshots = [], meta = {};
    const snapPng = (name) => snap(page, screenshotDir, name, screenshots);
    const check = (ok, name, opts) => { assertions.push(mkAssert(name, ok, opts)); };
    const audit = async (tag, opts = {}) => {
      const docs = surface === 'docs';
      const settings = {
        colorScheme: config.colorScheme || 'dark', checkTapTargets: Boolean(config.viewport?.mobile), minTapTargetPx: 32, strictContrast: true,
        ...(docs && { checkBrokenMedia: true, checkBrokenAnchors: true, checkUnlabelledControls: true, checkContrast: true }), ...opts,
      };
      if (docs) settings.ignoreSelectors = ['.visually-hidden', ...(Array.isArray(opts.ignoreSelectors) ? opts.ignoreSelectors : [])];
      const res = await auditPage(page, settings);
      const list = docs && Array.isArray(res?.findings) ? res.findings : res?.issues;
      for (const item of Array.isArray(list) ? list : []) {
        const code = docs ? item?.code || item?.check : item?.check || item?.code;
        const detail = docs ? item?.detail || item?.details : item?.details || item?.detail;
        findings.push({ severity: item?.severity || 'warning', code: code || 'audit_issue', selector: item?.selector || '',
          message: (tag ? `[${tag}] ` : '') + String(item?.message || ''), detail: detail || null });
      }
      return res;
    };
    await runImpl({ page, audit, check, snap: snapPng, findings, assertions, screenshots, meta });
    return surface === 'docs' ? finishScenario({ findings }, assertions, screenshots, [], meta) : { findings, assertions, screenshots, meta };
  } };
}

export function waitVisible(page, selector, timeoutMs = 8000) {
  return page.waitForSelector(selector, { timeoutMs, visible: true });
}

// Keep the phase-2 dependency injection interface while sharing per-run state.
export function desktopCases(baseUrl, { makeScenario, openHarness, snap, finishScenario }) {
  return (id, title, width, height, colorScheme, tags, exercise) =>
    makeScenario(`desktop-${id}`, title, { width, height, colorScheme, tags: tags.split(' ') },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [], findings = [];
        const open = (selector, params = {}) => openHarness(page, baseUrl,
          { platform: 'darwin', profile: 'normal', ...themeLocale(colorScheme, params.lang), ...params }, selector);
        const capture = async (name, options) => {
          if (name) await snap(page, screenshotDir, name, screenshots);
          const result = await auditPage(page, typeof options === 'string' ? { scopeSelector: options } : options);
          findings.push(...(result?.findings || []));
        };
        const drawer = async () => {
          await page.click('#agy-studio-sidebar-entry');
          await page.waitForSelector('#agy-maga-settings-drawer[data-open="1"]', { timeoutMs: 5000 });
          await page.waitForFn(`(() => {
            const el = document.querySelector('#agy-maga-settings-drawer[data-open="1"]');
            if (!el) return false;
            const tr = getComputedStyle(el).transform;
            if (!tr || tr === 'none') return true;
            const m = tr.match(/^matrix\\(([^)]+)\\)$/);
            return Boolean(m && Math.abs(Number(m[1].split(',')[4] || 0)) < 1);
          })()`, { timeoutMs: 2500 });
        };
        const finish = (meta, assertions) => finishScenario({ findings }, assertions, screenshots, [], meta);
        return exercise({ page, open, capture, drawer, finish, shot: (name) => snap(page, screenshotDir, name, screenshots) });
      });
}

export async function clickFor(page, trigger, target, timeoutMs, visible = true) {
  await page.click(trigger);
  return page.waitForSelector(target, { timeoutMs, visible });
}

export async function clickAndSettle(page, selector, ms) {
  await page.click(selector);
  await sleep(ms);
}

export async function keyAndSettle(page, key, ms) {
  await page.pressKey(key);
  await sleep(ms);
}
