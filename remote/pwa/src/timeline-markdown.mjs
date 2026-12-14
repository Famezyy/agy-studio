/**
 * AGY Studio Remote PWA — Safe Markdown + Math Renderer
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { extractPreviewablePath } from './file-transfer.mjs';
import { renderLatexToMathDom } from './math-render.mjs';
import { appendNodes, btn, copyBtn, copyTextWithFeedback, createSvgIcon, div, el, imgIcoBadge, setHidden, shortenDisplayPath, span, stopEv } from './ui-helpers.mjs';

const BARE_TOKEN_RE = /https?:\/\/[^\s<>"'`\u3000-\u303f\uff00-\uffef]+|[A-Za-z]:[\\/][^<>:"|?*\s\u3000-\u303f\uff00-\uffef]+|\/[A-Za-z0-9._-]+\/[^\s<>:"|?*\u3000-\u303f\uff00-\uffef]+/gi;
const DISPLAY_ENV_RE = /^\s*\\begin\{(equation\*?|align\*?|aligned|gather\*?|cases|dcases|rcases|array|matrix|pmatrix|bmatrix|Bmatrix|vmatrix|Vmatrix|smallmatrix)\}/;
const ASCII_WORD_RE = /[A-Za-z0-9]/;
const BARE_URL_START_RE = /^https?:\/\/[^\s<>"'`\u3000-\u303f\uff00-\uffef]+/i;
const IMG_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|svg|ico)(?:[#?].*)?$/i;
const SAFE_INLINE_IMG_EXT_RE = /\.(?:png|jpe?g|webp|gif)(?:[#?].*)?$/i;
const SAFE_DATA_IMG_RE = /^data:image\/(?:png|jpe?g|webp|gif);base64,/i;
const REL_INLINE_IMG_RE = /^(?!https?:|file:|data:|javascript:|vbscript:|\/\/)(?!.*(?:^|[\\/])\.\.(?:[\\/]|$))[^\s<>:"|?*]+\.(?:png|jpe?g|webp|gif)(?:[#?].*)?$/i;

const mkMdFileBtn = (cls, text, title, onClick, extra, ...kids) => btn(`rc-md-file-dl${cls ? ` ${cls}` : ''}`, text, onClick, { title, ...extra }, ...kids);
const mkExtLink = (href, text) => el('a.rc-md-link', { href, target: '_blank', rel: 'noopener noreferrer', text });

function appendFileActionButtons(parent, filePath, mdOpts, label = '') {
  if (!filePath || (!mdOpts?.onPreviewFile && !mdOpts?.onDownloadFile)) return;
  const disp = label || shortenDisplayPath(filePath) || filePath;
  if (mdOpts.onPreviewFile) {
    parent.appendChild(IMG_EXT_RE.test(filePath)
      ? mkMdFileBtn('is-preview rc-img-icon-btn', null, `点击预览图片 ${disp}`, () => mdOpts.onPreviewFile(filePath, disp), null, imgIcoBadge(12), span('', '查看图片'), span('rc-img-chev', '›'))
      : mkMdFileBtn('is-preview', '预览', `预览 ${disp}`, () => mdOpts.onPreviewFile(filePath, disp)));
  }
  if (mdOpts.onDownloadFile) parent.appendChild(mkMdFileBtn('is-dl-icon', '下载', `下载 ${disp}`, () => mdOpts.onDownloadFile(filePath), { 'aria-label': `下载 ${disp}` }));
}

function trimTrailingUrlPunct(rawUrl) {
  let url = String(rawUrl || '');
  while (url.length) {
    const last = url[url.length - 1];
    if (/[.,;:!?。，；：！？》】」』]/.test(last) ||
      (last === ')' && (url.match(/\(/g)?.length || 0) < (url.match(/\)/g)?.length || 0)) ||
      (last === ']' && (url.match(/\[/g)?.length || 0) < (url.match(/\]/g)?.length || 0))) {
      url = url.slice(0, -1); continue;
    }
    break;
  }
  return url;
}

function countRun(str, start, ch) { let end = start; while (end < str.length && str[end] === ch) end += 1; return end - start; }
function isEscapedAt(str, idx) { let bs = 0; for (let k = idx - 1; k >= 0 && str[k] === '\\'; k--) bs += 1; return bs % 2 === 1; }

function appendPlainTextWithLinks(parent, text, mdOpts = null) {
  if (!text) return;
  BARE_TOKEN_RE.lastIndex = 0;
  let lastIdx = 0, m;
  const addText = (s) => s && appendNodes(parent, s);
  while ((m = BARE_TOKEN_RE.exec(text)) !== null) {
    const raw = m[0];
    if (/^https?:\/\//i.test(raw)) {
      const cleanUrl = trimTrailingUrlPunct(raw);
      if (cleanUrl.length < 10) continue;
      addText(text.slice(lastIdx, m.index));
      parent.appendChild(mkExtLink(cleanUrl, cleanUrl));
      addText(raw.slice(cleanUrl.length));
    } else {
      if (!mdOpts?.onPreviewFile && !mdOpts?.onDownloadFile) continue;
      const prev = m.index > 0 ? text[m.index - 1] : '';
      if (raw.startsWith('/') ? (prev && !/[\s(\["'：:，,;；「『【（]/.test(prev)) : /[A-Za-z0-9_]/.test(prev)) continue;
      const trimmed = trimTrailingUrlPunct(raw), cleanPath = extractPreviewablePath(trimmed);
      if (!cleanPath) continue;
      addText(text.slice(lastIdx, m.index));
      parent.appendChild(el('code.rc-md-code', trimmed));
      appendFileActionButtons(parent, cleanPath, mdOpts);
      addText(raw.slice(trimmed.length));
    }
    lastIdx = m.index + raw.length;
  }
  addText(text.slice(lastIdx));
}

function extractBrainArtifactFromFileUrl(href) {
  const m = /^file:\/\/.*\/brain\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([A-Za-z0-9._-]{1,128}\.md)(?:#.*)?$/i.exec(String(href || ''));
  return m ? { cascadeId: m[1], fileName: m[2] } : null;
}

function findInlineDollarClose(line, openIdx) {
  if (openIdx + 1 >= line.length || /\s/.test(line[openIdx + 1]) || line[openIdx + 1] === '$') return -1;
  let braceDepth = 0;
  for (let j = openIdx + 1; j < line.length; j++) {
    const ch = line[j];
    if (ch === '`') return -1;
    if (ch === '{' && !isEscapedAt(line, j)) { braceDepth += 1; continue; }
    if (ch === '}' && !isEscapedAt(line, j) && braceDepth > 0) { braceDepth -= 1; continue; }
    if (braceDepth > 0 || ch !== '$' || isEscapedAt(line, j) || line[j + 1] === '$' || /\s/.test(line[j - 1]) || /[0-9]/.test(line[j + 1] || '')) continue;
    return j;
  }
  return -1;
}

function buildBracketMatchMap(src) {
  const map = new Map(), stack = [];
  for (let k = 0; k < src.length; k += 1) {
    const c = src[k];
    if (c === '\\') { k += 1; continue; }
    if (c === '\n') { stack.length = 0; continue; }
    if (c === '[') stack.push(k);
    else if (c === ']' && stack.length) map.set(stack.pop(), k);
  }
  return map;
}

function parseMarkdownLink(src, startIdx, closeBracket) {
  if (closeBracket <= startIdx + 1 || src[closeBracket + 1] !== '(') return null;
  const label = src.slice(startIdx + 1, closeBracket);
  if (label.includes('\n')) return null;
  const urlStart = closeBracket + 2;
  let parenDepth = 0;
  for (let j = urlStart; j < src.length; j += 1) {
    const c = src[j];
    if (/\s/.test(c)) return null;
    if (c === '\\' && j + 1 < src.length) { j += 1; continue; }
    if (c === '(') parenDepth += 1;
    else if (c === ')') {
      if (parenDepth === 0) return j === urlStart ? null : { label, href: src.slice(urlStart, j), raw: src.slice(startIdx, j + 1), end: j + 1 };
      parenDepth -= 1;
    }
  }
  return null;
}

function parseInlineCodeSpan(src, startIdx) {
  const tickLen = countRun(src, startIdx, '`'), tickEnd = startIdx + tickLen;
  for (let search = tickEnd; search < src.length;) {
    const idx = src.indexOf('`', search);
    if (idx === -1) break;
    const runLen = countRun(src, idx, '`'), runEnd = idx + runLen;
    if (runLen === tickLen) {
      let text = src.slice(tickEnd, idx);
      if (text.length >= 2 && text.startsWith(' ') && text.endsWith(' ') && /[^ ]/.test(text)) text = text.slice(1, -1);
      return { matched: true, text, end: runEnd };
    }
    search = runEnd;
  }
  return { matched: false, end: tickEnd };
}

function findClosingLatexDelim(line, startIdx, delim) {
  for (let idx = line.indexOf(delim, startIdx); idx !== -1; idx = line.indexOf(delim, idx + delim.length)) {
    if (!isEscapedAt(line, idx)) return idx;
  }
  return -1;
}

function findEmphasisClose(src, pos, delimChar, delimLen, getLinkAt) {
  const startIdx = pos + delimLen;
  if (!src[startIdx] || /\s/.test(src[startIdx])) return null;
  let k = startIdx, innerOpen = false;
  while (k < src.length) {
    const c = src[k];
    if (c === '\n') break;
    if (c === '\\') {
      const next = src[k + 1];
      const ce = next === '(' ? findClosingLatexDelim(src, k + 2, '\\)') : next === '[' ? findClosingLatexDelim(src, k + 2, '\\]') : -1;
      k = ce > k + 2 ? ce + 2 : k + 2; continue;
    }
    if (c === '`') { k = parseInlineCodeSpan(src, k).end; continue; }
    if (c === '$') {
      const isBlk = src[k + 1] === '$';
      const ce = isBlk ? findClosingLatexDelim(src, k + 2, '$$') : findInlineDollarClose(src, k);
      if (ce > k + (isBlk ? 2 : 1)) { k = ce + (isBlk ? 2 : 1); continue; }
    }
    if (c === '[') { const lm = getLinkAt(k); if (lm) { k = lm.end; continue; } }
    if (c === delimChar) {
      const runLen = countRun(src, k, delimChar), runEnd = k + runLen;
      const before = k > startIdx ? src[k - 1] : '', after = src[runEnd] || '';
      const canClose = Boolean(before) && !/\s/.test(before) && (delimChar !== '_' || !ASCII_WORD_RE.test(after));
      const canOpen = Boolean(after) && !/\s/.test(after) && (delimChar !== '_' || !ASCII_WORD_RE.test(before));
      if (runLen === delimLen && canClose) return { inner: src.slice(startIdx, k), end: runEnd, delimLen };
      if (runLen === 3 && canClose && innerOpen && delimLen < 3) return { inner: src.slice(startIdx, runEnd - delimLen), end: runEnd, delimLen };
      if (runLen + delimLen === 3) innerOpen = innerOpen ? !canClose : canOpen;
      k = runEnd; continue;
    }
    k += 1;
  }
  return null;
}

function matchEmphasis(src, pos, delimChar, getLinkAt) {
  const openRun = countRun(src, pos, delimChar), openEnd = pos + openRun;
  if (!openRun || openRun > 3 || (delimChar === '_' && pos > 0 && ASCII_WORD_RE.test(src[pos - 1])) || !src[openEnd] || /\s/.test(src[openEnd])) return { match: null, skipTo: openEnd };
  for (const len of openRun === 3 ? [3, 2, 1] : [openRun]) {
    const found = findEmphasisClose(src, pos, delimChar, len, getLinkAt);
    if (found?.inner) return { match: found, skipTo: openEnd };
  }
  return { match: null, skipTo: openEnd };
}

function isClosingFence(line, fenceChar, fenceLen) {
  const t = String(line || '').trim();
  return t.length >= fenceLen && countRun(t, 0, fenceChar) === t.length;
}

function resolveMdImagePath(rawSrc, baseDir = '') {
  const s = String(rawSrc || '').trim();
  if (!s || !baseDir || /^(?:https?:|file:|data:|\/|[A-Za-z]:[\\/])/i.test(s)) return s;
  const sep = baseDir.includes('\\') ? '\\' : '/';
  return `${baseDir.replace(/[\\/]+$/, '')}${sep}${s.replace(/^\.[\\/]/, '').replace(/[\\/]+/g, sep)}`;
}

function buildInlineImageFigure({ resolvedSrc, label, isDataImg, mdOpts }) {
  const fig = span('rc-md-img-figure', null, { 'data-state': 'loading' });
  const skel = span('rc-md-img-skel', '正在加载图片…'), imgEl = el('img.rc-md-img.rc-hidden', { alt: label, draggable: 'false' });
  const errEl = span('rc-md-img-err rc-hidden', '图片加载失败');
  const retryBtn = btn('rc-md-img-act rc-hidden', '重试', stopEv(() => loadImage(true)), { 'data-act': 'retry', 'aria-label': `重试加载 ${label}` });
  const openPreview = stopEv(() => mdOpts?.onPreviewFile?.(resolvedSrc, label));
  const stage = mdOpts?.onPreviewFile
    ? btn('rc-md-img-stage', null, openPreview, { title: `点击放大查看 ${label}`, 'aria-label': `放大查看 ${label}` }, skel, imgEl, errEl)
    : span('rc-md-img-stage', null, null, skel, imgEl, errEl);
  const acts = [
    retryBtn,
    mdOpts?.onPreviewFile ? btn('rc-md-img-act', '放大', openPreview, { 'data-act': 'preview', title: `放大查看 ${label}`, 'aria-label': `放大查看 ${label}` }) : null,
    !isDataImg && mdOpts?.onDownloadFile ? btn('rc-md-img-act', '⬇', stopEv(() => mdOpts.onDownloadFile(resolvedSrc)), { 'data-act': 'download', title: `下载 ${label}`, 'aria-label': `下载 ${label}` }) : null,
  ];
  appendNodes(fig, stage, span('rc-md-img-cap', null, null, span('rc-md-img-cap-text', label, { title: label }), span('rc-md-img-cap-acts', null, null, ...acts)));

  const setVis = (stateName, { showSkel = false, showImg = false, showErr = false, msg = '' } = {}) => {
    fig.setAttribute('data-state', stateName);
    setHidden(skel, !showSkel); setHidden(imgEl, !showImg); setHidden(errEl, !showErr); setHidden(retryBtn, !showErr);
    if (showErr) errEl.textContent = msg || '图片加载失败';
  };
  const showLoaded = () => setVis('loaded', { showImg: true });
  const showError = (msg) => setVis('error', { showErr: true, msg });
  imgEl.addEventListener('load', showLoaded);
  imgEl.addEventListener('error', () => showError('图片加载失败（可能已清理或无权限）'));

  let started = false, loadSeq = 0;
  function loadImage(force = false) {
    if (started && !force) return;
    started = true;
    const seq = ++loadSeq, cached = isDataImg ? resolvedSrc : (!force ? mdOpts?.getCachedImageUrl?.(resolvedSrc) : '');
    if (cached) { imgEl.src = cached; return showLoaded(); }
    setVis('loading', { showSkel: true });
    Promise.resolve(mdOpts.resolveImageUrl(resolvedSrc)).then((url) => {
      if (seq !== loadSeq) return;
      const u = String(url || '').trim();
      if (!u) return showError('图片地址无效');
      imgEl.src = u;
      if (SAFE_DATA_IMG_RE.test(u) || (imgEl.complete && imgEl.naturalWidth > 0)) showLoaded();
    }).catch((err) => { if (seq === loadSeq) showError(String(err?.message || '图片加载失败')); });
  }
  fig._rcLoadImg = () => loadImage(false);
  const syncCached = isDataImg ? resolvedSrc : mdOpts?.getCachedImageUrl?.(resolvedSrc) || '';
  if (syncCached) { imgEl.src = syncCached; started = true; showLoaded(); }
  else if (typeof IntersectionObserver === 'function' && mdOpts?.eagerImages !== true) {
    const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) { io.disconnect(); loadImage(false); } }, { rootMargin: '260px' });
    io.observe(fig);
  } else loadImage(false);
  return fig;
}

function appendImageToken(parent, rawAlt, rawSrc, rawMatch, mdOpts) {
  const alt = String(rawAlt || '').trim(), src = String(rawSrc || '').trim();
  const isDataImg = SAFE_DATA_IMG_RE.test(src), isRemoteHttp = /^https?:\/\//i.test(src), isFileUri = /^file:\/\//i.test(src);
  const absPath = extractPreviewablePath(src);
  const isRelImg = Boolean(!isDataImg && !isRemoteHttp && !isFileUri && !absPath && (mdOpts?.resolveImageUrl || mdOpts?.onPreviewFile || mdOpts?.onDownloadFile) && REL_INLINE_IMG_RE.test(src));
  if (!isDataImg && !isRemoteHttp && !isFileUri && !absPath && !isRelImg) return appendNodes(parent, rawMatch);

  const cleanSrc = absPath || src, resolvedSrc = isRelImg ? resolveMdImagePath(cleanSrc, mdOpts?.baseDir || '') : cleanSrc;
  const label = alt || shortenDisplayPath(cleanSrc) || '图片';
  if (isDataImg || (!isRemoteHttp && mdOpts?.resolveImageUrl && SAFE_INLINE_IMG_EXT_RE.test(cleanSrc))) {
    return parent.appendChild(buildInlineImageFigure({ resolvedSrc, label, isDataImg, mdOpts }));
  }
  if (mdOpts?.onPreviewFile || mdOpts?.onDownloadFile) {
    parent.appendChild(span('rc-md-img-pill', null, null,
      mdOpts.onPreviewFile
        ? mkMdFileBtn('is-preview rc-img-icon-btn', null, `点击预览图片 ${label}`, () => mdOpts.onPreviewFile(resolvedSrc, label), { 'aria-label': `预览图片 ${label}` }, imgIcoBadge(13), span('rc-md-img-label', label), span('rc-img-cta', '查看 ›'))
        : span('rc-md-img-label', null, null, imgIcoBadge(13), span('', label)),
      !isRemoteHttp && !isDataImg && mdOpts.onDownloadFile ? mkMdFileBtn('is-dl-icon', '⬇', `下载 ${label}`, () => mdOpts.onDownloadFile(resolvedSrc), { 'aria-label': `下载 ${label}` }) : null));
  } else parent.appendChild(el('code.rc-md-file', `🖼 ${label}`));
}

function appendLinkToken(parent, label, href, rawMatch, mdOpts) {
  const threadMatch = /^codex:\/\/threads\/([A-Za-z0-9._:-]{2,160})(?:[/?#].*)?$/i.exec(href);
  if (threadMatch) {
    const tid = threadMatch[1], disp = label.trim() || tid.slice(0, 12);
    return parent.appendChild(mdOpts?.onSelectConversation
      ? btn('rc-md-thread-link', null, () => mdOpts.onSelectConversation(tid), { title: `切换到会话「${disp}」` }, span('rc-md-thread-ico', '↗', { 'aria-hidden': 'true' }), span('', disp))
      : span('rc-md-thread-link is-static', disp));
  }
  if (/^https?:\/\//i.test(href)) return parent.appendChild(mkExtLink(href, label));
  if (/^file:\/\//i.test(href) || Boolean(extractPreviewablePath(href))) {
    const targetHref = /^file:\/\//i.test(href) ? href : extractPreviewablePath(href);
    const art = mdOpts?.onOpenArtifact && /^file:\/\//i.test(targetHref) ? extractBrainArtifactFromFileUrl(targetHref) : null;
    if (art) return parent.appendChild(btn('rc-md-artifact-link', `📄 ${label}`, () => mdOpts.onOpenArtifact(art.cascadeId, art.fileName), { title: `查看文档 ${art.fileName}` }));
    if (mdOpts?.onPreviewFile) {
      parent.appendChild(IMG_EXT_RE.test(targetHref)
        ? mkMdFileBtn('is-preview rc-img-icon-btn', null, `点击预览图片 ${label}`, () => mdOpts.onPreviewFile(targetHref, label), { 'aria-label': `预览图片 ${label}` }, imgIcoBadge(13), span('', label), span('rc-img-cta', '查看 ›'))
        : mkMdFileBtn('is-preview', `📄 ${label}`, `预览 ${label}`, () => mdOpts.onPreviewFile(targetHref, label)));
      if (mdOpts.onDownloadFile) parent.appendChild(mkMdFileBtn('is-dl-icon', '⬇', `下载 ${label}`, () => mdOpts.onDownloadFile(targetHref), { 'aria-label': `下载 ${label}` }));
      return;
    }
    if (mdOpts?.onDownloadFile) return parent.appendChild(mkMdFileBtn('', `⬇ ${label}`, `下载 ${label}`, () => mdOpts.onDownloadFile(targetHref)));
    return parent.appendChild(el('code.rc-md-file', label));
  }
  parent.appendChild(document.createTextNode(rawMatch));
}

function appendInlineMarkdown(parent, line, depth = 0, mdOpts = null) {
  const src = String(line ?? '');
  let pos = 0, plainStart = 0, bracketMap = null, hasLinkSyntax = null;
  const getLinkAt = (idx) => {
    if (hasLinkSyntax === false) return null;
    if (hasLinkSyntax === null) {
      const sep = src.indexOf('](');
      hasLinkSyntax = sep !== -1 && src.indexOf(')', sep + 2) !== -1;
      if (!hasLinkSyntax) return null;
      bracketMap = buildBracketMatchMap(src);
    }
    const cb = bracketMap.get(idx);
    return cb !== undefined ? parseMarkdownLink(src, idx, cb) : null;
  };
  const flushPlain = (end) => { if (end > plainStart) appendPlainTextWithLinks(parent, src.slice(plainStart, end), mdOpts); };
  const tryLatex = (oLen, cIdx, cLen, display) => {
    if (cIdx <= pos + oLen || !src.slice(pos + oLen, cIdx).trim()) return false;
    flushPlain(pos); parent.appendChild(renderLatexToMathDom(src.slice(pos + oLen, cIdx), { display }));
    pos = plainStart = cIdx + cLen; return true;
  };
  const fillChild = (node, inner) => { if (depth < 4) appendInlineMarkdown(node, inner, depth + 1, mdOpts); else node.textContent = inner; return node; };

  while (pos < src.length) {
    const ch = src[pos];
    if (ch === '\\') {
      const next = src[pos + 1];
      if (next === '$') { flushPlain(pos); parent.appendChild(document.createTextNode('$')); pos = plainStart = pos + 2; continue; }
      if (next === '(' && tryLatex(2, findClosingLatexDelim(src, pos + 2, '\\)'), 2, false)) continue;
      if (next === '[' && tryLatex(2, findClosingLatexDelim(src, pos + 2, '\\]'), 2, true)) continue;
    }
    if (ch === '`') {
      const cs = parseInlineCodeSpan(src, pos);
      if (cs.matched) {
        flushPlain(pos); parent.appendChild(el('code.rc-md-code', cs.text));
        const path = mdOpts?.onPreviewFile || mdOpts?.onDownloadFile ? extractPreviewablePath(cs.text) : '';
        if (path) appendFileActionButtons(parent, path, mdOpts);
        pos = plainStart = cs.end; continue;
      }
      pos = cs.end; continue;
    }
    if ((ch === 'h' || ch === 'H') && (src[pos + 1] === 't' || src[pos + 1] === 'T')) {
      const m = BARE_URL_START_RE.exec(src.slice(pos)), cleanUrl = m ? trimTrailingUrlPunct(m[0]) : '';
      if (cleanUrl.length >= 10) { flushPlain(pos); parent.appendChild(mkExtLink(cleanUrl, cleanUrl)); pos = plainStart = pos + cleanUrl.length; continue; }
    }
    if (ch === '$' && (src[pos + 1] === '$' ? tryLatex(2, findClosingLatexDelim(src, pos + 2, '$$'), 2, true) : tryLatex(1, findInlineDollarClose(src, pos), 1, false))) continue;
    if (ch === '!' && src[pos + 1] === '[') {
      const img = getLinkAt(pos + 1);
      if (img) { flushPlain(pos); appendImageToken(parent, img.label, img.href, `!${img.raw}`, mdOpts); pos = plainStart = img.end; continue; }
    }
    if (ch === '[') {
      const link = getLinkAt(pos);
      if (link) { flushPlain(pos); appendLinkToken(parent, link.label, link.href, link.raw, mdOpts); pos = plainStart = link.end; continue; }
    }
    if ((ch === '*' || ch === '_') && !isEscapedAt(src, pos)) {
      const { match, skipTo } = matchEmphasis(src, pos, ch, getLinkAt);
      if (match) {
        flushPlain(pos);
        parent.appendChild(match.delimLen === 3 ? el('strong', fillChild(el('em'), match.inner)) : fillChild(el(match.delimLen === 2 ? 'strong' : 'em'), match.inner));
        pos = plainStart = match.end; continue;
      }
      pos = skipTo; continue;
    }
    if (ch === '~' && src[pos + 1] === '~') {
      const m = /^~~([^~\n]+)~~/.exec(src.slice(pos));
      if (m) { flushPlain(pos); parent.appendChild(fillChild(el('del.rc-md-del'), m[1])); pos = plainStart = pos + m[0].length; continue; }
    }
    pos += 1;
  }
  flushPlain(src.length);
}

function parseTableCells(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed || !trimmed.includes('|')) return null;
  let inner = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed;
  if (inner.endsWith('|') && !inner.endsWith('\\|')) inner = inner.slice(0, -1);
  const cells = [];
  let cur = '', codeTickLen = 0, mathEnd = -1;
  for (let idx = 0; idx < inner.length; idx++) {
    const ch = inner[idx];
    if (ch === '\\' && inner[idx + 1] === '|') { cur += '|'; idx += 1; continue; }
    if (mathEnd === -1 && ch === '`' && !isEscapedAt(inner, idx)) {
      const runLen = countRun(inner, idx, '`');
      if (codeTickLen > 0) { if (runLen === codeTickLen) codeTickLen = 0; }
      else if (parseInlineCodeSpan(inner, idx).matched) codeTickLen = runLen;
      cur += inner.slice(idx, idx + runLen); idx += runLen - 1; continue;
    }
    if (codeTickLen === 0 && ch === '$' && !isEscapedAt(inner, idx)) {
      if (mathEnd !== -1) { if (idx === mathEnd) mathEnd = -1; }
      else if (inner[idx + 1] !== '$') { const ci = findInlineDollarClose(inner, idx); if (ci !== -1) mathEnd = ci; }
      cur += ch; continue;
    }
    if (codeTickLen === 0 && mathEnd === -1 && ch === '|') { cells.push(cur.trim()); cur = ''; } else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableAlignments(line) {
  const cells = parseTableCells(line);
  if (!cells?.length) return null;
  const aligns = [];
  for (const cell of cells) {
    const c = cell.replace(/\s+/g, '');
    if (!/^:?-{3,}:?$/.test(c)) return null;
    aligns.push(c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left');
  }
  return aligns;
}

const BLOCK_MATH_DELIMS = [
  [/^\s*\$\$(.+?)\$\$\s*$/, /^\s*\$\$(.*)$/, '$$', /^(.*?)\$\$\s*$/],
  [/^\s*\\\[(.+?)\\\]\s*$/, /^\s*\\\[(.*)$/, '\\]', /^(.*?)\\\]\s*$/],
];

function tryConsumeBlockMath(lines, startIdx) {
  const line = lines[startIdx];
  for (const [singleRe, startRe, closeTok, endRe] of BLOCK_MATH_DELIMS) {
    const single = singleRe.exec(line);
    if (single?.[1].trim()) return { latex: single[1], nextIdx: startIdx + 1 };
    const multi = startRe.exec(line);
    if (multi && !multi[1].includes(closeTok)) {
      for (let j = startIdx + 1; j < lines.length; j++) {
        const end = endRe.exec(lines[j]);
        if (end) { const body = [multi[1], ...lines.slice(startIdx + 1, j), end[1]].join('\n').trim(); if (body) return { latex: body, nextIdx: j + 1 }; break; }
      }
    }
  }
  const env = DISPLAY_ENV_RE.exec(line);
  if (env) {
    const endTag = `\\end{${env[1]}}`, same = line.indexOf(endTag, env[0].length);
    if (same !== -1 && !line.slice(same + endTag.length).trim()) return { latex: line.trim(), nextIdx: startIdx + 1 };
    for (let j = startIdx + 1; j < lines.length; j++) {
      const endIdx = lines[j].indexOf(endTag);
      if (endIdx !== -1 && !lines[j].slice(endIdx + endTag.length).trim()) return { latex: lines.slice(startIdx, j + 1).join('\n').trim(), nextIdx: j + 1 };
    }
  }
  return null;
}

function buildMarkdownCarousel(slides, mdOpts) {
  const total = slides.length;
  let activeIdx = 0, scrollRaf = 0;
  const slideEls = slides.map((sText, idx) => el('div.rc-md-carousel-slide', { 'data-slide-idx': String(idx) }, renderSafeMarkdown(sText, mdOpts)));
  const track = el('div.rc-md-carousel-track', { tabindex: '0', 'aria-label': `轮播图（共 ${total} 页）` }, ...slideEls);
  const wrap = el('div.rc-md-carousel', { 'data-total': String(total) });
  if (total <= 1) { wrap.appendChild(track); return wrap; }

  const countEl = span('rc-md-carousel-count', `1 / ${total}`);
  const dotEls = total <= 12 ? slides.map((_, idx) => btn('rc-md-carousel-dot', null, () => goTo(idx), { 'aria-label': `切换到第 ${idx + 1} 张`, 'aria-pressed': String(idx === 0) })) : [];
  const prevBtn = btn('rc-md-carousel-nav', '‹', () => goTo(activeIdx - 1), { 'aria-label': '上一张', title: '上一张', disabled: true });
  const nextBtn = btn('rc-md-carousel-nav', '›', () => goTo(activeIdx + 1), { 'aria-label': '下一张', title: '下一张' });
  const triggerSlideImages = (idx) => { for (const j of [idx, idx + 1, idx - 1]) slideEls[j]?.querySelectorAll('.rc-md-img-figure').forEach((f) => f._rcLoadImg?.()); };
  const syncUi = (idx) => {
    activeIdx = Math.max(0, Math.min(total - 1, idx));
    countEl.textContent = `${activeIdx + 1} / ${total}`;
    prevBtn.disabled = activeIdx <= 0; nextBtn.disabled = activeIdx >= total - 1;
    dotEls.forEach((d, j) => d.setAttribute('aria-pressed', String(j === activeIdx)));
    triggerSlideImages(activeIdx);
  };
  const goTo = (idx) => {
    const next = Math.max(0, Math.min(total - 1, idx));
    syncUi(next);
    const w = track.clientWidth || 0;
    if (w > 0 && typeof track.scrollTo === 'function') track.scrollTo({ left: next * w, behavior: 'smooth' }); else track.scrollLeft = next * w;
  };
  track.addEventListener('scroll', () => {
    if (scrollRaf) return;
    const run = () => { scrollRaf = 0; const w = track.clientWidth || 0; if (w > 0) { const idx = Math.round((track.scrollLeft || 0) / w); if (idx !== activeIdx) syncUi(idx); } };
    if (typeof requestAnimationFrame === 'function') scrollRaf = requestAnimationFrame(run); else run();
  }, { passive: true });
  appendNodes(wrap, div('rc-md-carousel-bar', countEl, dotEls.length ? div('rc-md-carousel-dots', ...dotEls) : null, div('rc-md-carousel-btns', prevBtn, nextBtn)), track);
  triggerSlideImages(0);
  return wrap;
}

function appendParagraph(parent, lines, mdOpts) {
  if (!lines.length) return;
  const p = el('p.rc-md-p');
  lines.forEach((ln, idx) => { if (idx > 0) p.appendChild(document.createElement('br')); appendInlineMarkdown(p, ln, 0, mdOpts); });
  parent.appendChild(p);
  lines.length = 0;
}

export function renderSafeMarkdown(text, mdOpts = null) {
  const root = el('div.rc-md'), lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n'), paraLines = [];
  let i = 0;
  const flushPara = () => appendParagraph(root, paraLines, mdOpts);

  while (i < lines.length) {
    const line = lines[i];
    const fence = /^\s*(`{3,}|~{3,})([^\n]*)$/.exec(line), fChar = fence?.[1][0] || '', fInfo = (fence?.[2] || '').trim();
    if (fence && !(fChar === '`' && fInfo.includes('`'))) {
      flushPara();
      const lang = fInfo.split(/\s+/)[0] || '', codeLines = [];
      for (i += 1; i < lines.length && !isClosingFence(lines[i], fChar, fence[1].length); i += 1) codeLines.push(lines[i]);
      if (i < lines.length) i += 1;
      if (lang.toLowerCase() === 'carousel') {
        const slides = [];
        let cur = [];
        for (const ln of codeLines) {
          if (/^\s*<!--\s*slide\s*-->\s*$/i.test(ln)) { if (cur.some((x) => x.trim())) slides.push(cur.join('\n')); cur = []; }
          else cur.push(ln);
        }
        if (cur.some((x) => x.trim())) slides.push(cur.join('\n'));
        if (slides.length) { root.appendChild(buildMarkdownCarousel(slides, mdOpts)); continue; }
      }
      const codeText = codeLines.join('\n');
      root.appendChild(div('rc-code-block', div('rc-code-head', span('rc-code-lang', lang || 'code'), copyBtn(codeText)), el('pre.rc-pre', codeText)));
      continue;
    }

    const blockMath = tryConsumeBlockMath(lines, i);
    if (blockMath) { flushPara(); root.appendChild(renderLatexToMathDom(blockMath.latex, { display: true })); i = blockMath.nextIdx; continue; }
    if (!line.trim()) { flushPara(); i += 1; continue; }
    if (/^\s*(?:---+|\*\*\*+)\s*$/.test(line)) { flushPara(); root.appendChild(el('hr.rc-md-hr')); i += 1; continue; }

    const hdr = /^\s*(#{1,6})\s+(.+)$/.exec(line);
    if (hdr) { flushPara(); const h = el('div.rc-md-h', { 'data-level': String(hdr[1].length) }); appendInlineMarkdown(h, hdr[2], 0, mdOpts); root.appendChild(h); i += 1; continue; }

    if (/^\s*>\s?(.*)$/.test(line)) {
      flushPara();
      const quoteLines = [];
      for (; i < lines.length; i += 1) { const m = /^\s*>\s?(.*)$/.exec(lines[i]); if (!m) break; quoteLines.push(m[1]); }
      while (quoteLines.length && !quoteLines[0].trim()) quoteLines.shift();
      while (quoteLines.length && !quoteLines[quoteLines.length - 1].trim()) quoteLines.pop();
      const body = div('rc-md-quote-body'), qPara = [];
      for (const qLn of quoteLines) { if (!qLn.trim()) appendParagraph(body, qPara, mdOpts); else qPara.push(qLn); }
      appendParagraph(body, qPara, mdOpts);
      const copyText = quoteLines.join('\n').trim(), q = div('rc-md-quote', body);
      if (copyText) {
        const copyLabel = span('rc-md-quote-copy-label', '复制');
        const cb = btn('rc-md-quote-copy', null, stopEv(() => copyTextWithFeedback(cb, copyText, { idleText: '复制', doneText: '已复制', textTarget: copyLabel })),
          { title: '复制引用内容', 'aria-label': '复制引用内容' }, createSvgIcon('copy', { size: 12, className: 'rc-svg-icon rc-md-quote-copy-ico' }), copyLabel);
        q.appendChild(cb);
      }
      root.appendChild(q); continue;
    }

    const listM = /^(\s*)(?:([-*])|(\d+\.))\s+(.+)$/.exec(line);
    if (listM) {
      flushPara();
      const bodyEl = div('rc-md-li-body');
      appendInlineMarkdown(bodyEl, listM[4], 0, mdOpts);
      root.appendChild(el('div.rc-md-li', { 'data-depth': String(Math.min(2, Math.floor((listM[1] || '').length / 2))) }, span('rc-md-li-marker', listM[3] || '•'), bodyEl));
      i += 1; continue;
    }

    if (i + 1 < lines.length && line.includes('|') && lines[i + 1].includes('-')) {
      const headers = parseTableCells(line), aligns = parseTableAlignments(lines[i + 1]);
      if (headers && aligns && headers.length === aligns.length) {
        flushPara();
        const mkRow = (tag, cells) => el('tr', ...aligns.map((al, ci) => { const cell = el(tag, { 'data-align': al }); appendInlineMarkdown(cell, cells[ci] ?? '', 0, mdOpts); return cell; }));
        const tbody = el('tbody');
        for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes('|'); i += 1) {
          const row = parseTableCells(lines[i]);
          if (!row?.length) break;
          tbody.appendChild(mkRow('td', row));
        }
        root.appendChild(div('rc-md-table-wrap', el('table.rc-md-table', el('thead', mkRow('th', headers)), tbody)));
        continue;
      }
    }

    paraLines.push(line); i += 1;
  }
  flushPara();
  return root;
}
