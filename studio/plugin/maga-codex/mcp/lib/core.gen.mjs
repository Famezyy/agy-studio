// @generated from core/shared@0f571b27505f6237ca2679dafd5379fdf5d05864 DO NOT EDIT
// core/shared/codex-core.mjs
import { execFileSync, spawn as spawn2, spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

// core/shared/codex-process.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
var DEFAULT_KILL_GRACE_MS = 1500;
function resolveCodexExecutable(codexBin = "codex", opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const fsMod = opts.fsMod || fs;
  const rawBin = String(codexBin || "codex").trim() || "codex";
  const envBin = typeof env.CODEX_BIN === "string" ? env.CODEX_BIN.trim() : "";
  if (platform !== "win32") return rawBin === "codex" && envBin ? envBin : rawBin;
  const pathMod = path.win32;
  const firstExisting = (list) => list.find((c) => {
    try {
      return fsMod.existsSync(c);
    } catch {
      return false;
    }
  });
  if (rawBin === "codex" && envBin && firstExisting([envBin])) return envBin;
  if (rawBin.includes("\\") || rawBin.includes("/") || /\.(?:exe|cmd|bat|com)$/i.test(rawBin)) return rawBin;
  const pathDirs = String(env.PATH || env.Path || "").split(";").map((d) => d.trim()).filter(Boolean);
  const localAppData = String(env.LOCALAPPDATA || "").trim();
  const appData = String(env.APPDATA || "").trim();
  const exeCandidates = localAppData ? [pathMod.join(localAppData, "Programs", "codex", `${rawBin}.exe`), pathMod.join(localAppData, "OpenAI", "Codex", `${rawBin}.exe`), pathMod.join(localAppData, "npm", `${rawBin}.exe`)] : [];
  for (const dir of pathDirs) exeCandidates.push(pathMod.join(dir, `${rawBin}.exe`));
  const foundExe = firstExisting(exeCandidates);
  if (foundExe) return foundExe;
  const shimCandidates = pathDirs.flatMap((dir) => [pathMod.join(dir, `${rawBin}.cmd`), pathMod.join(dir, `${rawBin}.bat`)]);
  if (appData) shimCandidates.push(pathMod.join(appData, "npm", `${rawBin}.cmd`));
  return firstExisting(shimCandidates) || rawBin;
}
function quoteWinCmdToken(arg) {
  const s = String(arg);
  if (!s) return '""';
  if (!/[\s"&|<>()^%!']/.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}
function resolveCodexSpawnSpec(codexBin = "codex", args = [], opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const resolvedBin = resolveCodexExecutable(codexBin, opts);
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(resolvedBin)) {
    const comSpec = env.ComSpec || env.COMSPEC || "cmd.exe";
    const cmdLine = [quoteWinCmdToken(resolvedBin), ...args.map(quoteWinCmdToken)].join(" ");
    return { command: comSpec, args: ["/d", "/s", "/c", `"${cmdLine}"`], spawnOptsPatch: { windowsVerbatimArguments: true }, resolvedBin, usedCmdShim: true };
  }
  return { command: resolvedBin, args, spawnOptsPatch: {}, resolvedBin, usedCmdShim: false };
}
function killProcessTree(pid, opts = {}) {
  const platform = opts.platform || process.platform;
  const killFn = opts.killFn || process.kill;
  const spawnFn = opts.spawnFn || spawn;
  const graceMs = Number.isFinite(opts.killGraceMs) ? Math.max(0, opts.killGraceMs) : DEFAULT_KILL_GRACE_MS;
  const child = opts.child || null;
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve({ killed: false, reason: "invalid_pid" });
  if (platform === "win32") {
    const isAliveWin = () => defaultIsPidAlive(pid, killFn);
    return new Promise((resolve) => {
      let settled = false, timer = null;
      const done = (detail) => {
        if (!settled) {
          settled = true;
          if (timer) clearTimeout(timer);
          resolve(detail);
        }
      };
      try {
        const killer = spawnFn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        killer?.once?.("close", (code) => {
          if (code === 0) return done({ killed: true, method: "taskkill", code: 0 });
          if (!isAliveWin()) return done({ killed: true, method: "already_exited", code });
          done({ killed: false, method: "taskkill_failed", reason: "taskkill_failed", code });
        });
        killer?.once?.("error", () => {
          try {
            killFn(pid, "SIGTERM");
          } catch {
          }
          done(isAliveWin() ? { killed: false, method: "taskkill_error", reason: "taskkill_error" } : { killed: true, method: "kill_fallback" });
        });
        timer = setTimeout(() => {
          done(isAliveWin() ? { killed: false, method: "taskkill_timeout", reason: "taskkill_timeout" } : { killed: true, method: "already_exited" });
        }, Math.max(200, graceMs));
      } catch {
        try {
          killFn(pid, "SIGTERM");
        } catch {
        }
        done(isAliveWin() ? { killed: false, method: "taskkill_error", reason: "taskkill_error" } : { killed: true, method: "kill_fallback" });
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
      child?.removeListener?.("close", onChildClose);
      resolve(detail);
    };
    const onChildClose = () => finish({ killed: true, method: "sigterm_group" });
    child?.once?.("close", onChildClose);
    const sendGroupOrPid = (sig) => {
      try {
        killFn(-pid, sig);
        return "group";
      } catch (err) {
        if (err?.code === "ESRCH") return "gone";
        try {
          killFn(pid, sig);
          return "pid";
        } catch (err2) {
          return err2?.code === "ESRCH" ? "gone" : "failed";
        }
      }
    };
    if (sendGroupOrPid("SIGTERM") === "gone") return finish({ killed: true, method: "already_exited" });
    timer = setTimeout(() => {
      const res = sendGroupOrPid("SIGKILL");
      finish({
        killed: res !== "failed",
        method: res === "gone" ? "sigterm_group" : res === "failed" ? "sigkill_failed" : "sigkill_escalation",
        ...res === "failed" ? { reason: "sigkill_failed" } : {}
      });
    }, graceMs);
  });
}
function defaultIsPidAlive(pid, killFn = process.kill) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    killFn(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

// core/shared/fs-atomic.mjs
import fs2 from "node:fs";
function readJsonSafe(filePath, fallback = null, fsImpl = fs2) {
  try {
    return filePath ? JSON.parse(fsImpl.readFileSync(filePath, "utf8")) : fallback;
  } catch {
    return fallback;
  }
}
var RETRY_SLEEP_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;

// core/shared/git-paths.mjs
import fs3 from "node:fs";
import os from "node:os";
import path2 from "node:path";
var ACTIVE_CID_TTL_MS = 10 * 60 * 1e3;
var CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";
var LOCAL_GOVERNANCE_ALLOWLIST = Object.freeze([
  "AGENTS.md",
  "GEMINI.md",
  "ENV.md",
  ".agents/skills",
  ".agents/rules"
]);
var MAX_GOVERNANCE_FILE_BYTES = 512 * 1024;
var realpathNative = fs3.realpathSync.native || fs3.realpathSync;
var LOCK_SLEEP_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;
var SHARED_DOT_AGENTS_LINK_DIRS = Object.freeze([".agents/rules", ".agents/memory"]);
function gitPathKey(value, platform) {
  const key = value.replace(/\\/g, "/");
  return platform === "win32" || platform === "darwin" ? key.toLowerCase() : key.replace(/^[A-Z]:(?=\/)/, (letter) => letter.toLowerCase());
}
function inspectGitMarkerNoSpawn(startDir, { stopAtHome = false, homeDir = "", fsImpl = fs3, platform = process.platform, maxDepth = 20 } = {}) {
  if (!startDir || typeof startDir !== "string") return { state: "none", roots: null };
  const pathMod = platform === "win32" ? path2.win32 : path2;
  const realpath = (value) => {
    try {
      return (fsImpl.realpathSync.native || fsImpl.realpathSync)(value);
    } catch {
      return value;
    }
  };
  const normalize = (value) => gitPathKey(realpath(value), platform);
  let cur = realpath(pathMod.resolve(startDir));
  while (!fsImpl.existsSync(cur)) {
    const parent = pathMod.dirname(cur);
    if (parent === cur) return { state: "none", roots: null };
    cur = parent;
  }
  try {
    if (fsImpl.statSync(cur).isFile()) cur = pathMod.dirname(cur);
  } catch {
    return { state: "none", roots: null };
  }
  const effectiveHome = stopAtHome ? homeDir || os.homedir() : "";
  const homeNorm = effectiveHome ? normalize(effectiveHome) : "";
  const homePrefix = homeNorm ? homeNorm.endsWith("/") ? homeNorm : `${homeNorm}/` : "";
  const startNorm = normalize(cur);
  const enforceHomeBoundary = Boolean(
    stopAtHome && homeNorm && startNorm !== homeNorm && startNorm.startsWith(homePrefix)
  );
  for (let depth = 0; depth < maxDepth; depth += 1) {
    if (enforceHomeBoundary && normalize(cur) === homeNorm) {
      break;
    }
    const dotGit = pathMod.join(cur, ".git");
    try {
      const st = fsImpl.lstatSync(dotGit, { throwIfNoEntry: false });
      if (st) {
        const topLevel = realpath(cur);
        if (st.isDirectory()) {
          const commonDir = realpath(dotGit);
          return {
            state: "ready",
            roots: {
              topLevel,
              gitDir: commonDir,
              mainRoot: topLevel,
              commonDir,
              commonDirKey: normalize(commonDir),
              isLinkedWorktree: false
            }
          };
        }
        if (st.isFile()) {
          const rawPtr = fsImpl.readFileSync(dotGit, "utf8").trim();
          const m = rawPtr.match(/^gitdir:\s*(.+)$/im);
          if (m) {
            const wtGitDir = realpath(pathMod.resolve(topLevel, m[1].trim()));
            if (!fsImpl.existsSync(wtGitDir)) {
              return { state: "corrupt", markerPath: dotGit, roots: null };
            }
            let commonDir = pathMod.resolve(wtGitDir, "..", "..");
            try {
              const commonRel = fsImpl.readFileSync(pathMod.join(wtGitDir, "commondir"), "utf8").trim();
              if (commonRel) commonDir = pathMod.resolve(wtGitDir, commonRel);
            } catch {
            }
            const realCommon = realpath(commonDir);
            const mainRoot = gitPathKey(pathMod.basename(realCommon), platform) === ".git" ? pathMod.dirname(realCommon) : topLevel;
            return {
              state: "ready",
              roots: {
                topLevel,
                gitDir: wtGitDir,
                mainRoot,
                commonDir: realCommon,
                commonDirKey: normalize(realCommon),
                isLinkedWorktree: normalize(wtGitDir) !== normalize(realCommon)
              }
            };
          }
          return { state: "corrupt", markerPath: dotGit, roots: null };
        }
        return { state: "corrupt", markerPath: dotGit, roots: null };
      }
    } catch {
      return { state: "corrupt", markerPath: dotGit, roots: null };
    }
    const parent = pathMod.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { state: "none", roots: null };
}
function findGitRootsNoSpawn(startDir, opts = {}) {
  const res = inspectGitMarkerNoSpawn(startDir, opts);
  return res.state === "ready" ? res.roots : null;
}
function resolveCommonGitDir(dirPath, opts = {}) {
  return findGitRootsNoSpawn(dirPath, { maxDepth: Infinity, ...opts });
}
function verifyLinkedWorktree(roots, { fsImpl = fs3, platform = process.platform } = {}) {
  if (!roots?.isLinkedWorktree) return false;
  const pathMod = platform === "win32" ? path2.win32 : path2;
  const realpath = fsImpl.realpathSync?.native || fsImpl.realpathSync;
  const key = (value) => platform === "win32" ? pathMod.normalize(value).toLowerCase() : pathMod.normalize(value);
  try {
    const commonDir = realpath(roots.commonDir);
    const gitDir = realpath(roots.gitDir);
    const registeredDir = pathMod.join(commonDir, "worktrees");
    if (key(pathMod.dirname(gitDir)) !== key(registeredDir)) return false;
    const forwardMarker = pathMod.join(roots.topLevel, ".git");
    const reverseMarker = pathMod.join(gitDir, "gitdir");
    const backLink = fsImpl.readFileSync(reverseMarker, "utf8").trim();
    if (!backLink) return false;
    return key(realpath(pathMod.resolve(gitDir, backLink))) === key(realpath(forwardMarker));
  } catch {
    return false;
  }
}

// core/shared/codex-core.mjs
import fs4 from "node:fs";
import os2 from "node:os";
import path3 from "node:path";
var OFFICIAL_OPENAI_HOSTS = /* @__PURE__ */ new Set(["api.openai.com", "chatgpt.com"]);
var ALLOWED_PROVIDER_FIELDS = /* @__PURE__ */ new Set(["base_url", "wire_api", "name"]);
var ALLOWED_TOP_FIELDS = /* @__PURE__ */ new Set(["model", "model_provider", "model_reasoning_effort", "profile", "openai_base_url", "base_url"]);
var ALLOWED_PROFILE_FIELDS = /* @__PURE__ */ new Set(["model", "model_provider", "model_reasoning_effort"]);
var PROTECTED_WORKFLOW_MODES = /* @__PURE__ */ new Set(["worktree-only", "protect-main"]);
var PROTECTED_BRANCH_RE = /^(?:main|master|release\/.+)$/i;
var PROTECTED_PATH_PATTERNS = Object.freeze([
  /(?:^|\/)\.git(?:\/|$)/i,
  /(?:^|\/)\.githooks(?:\/|$)/i,
  /(?:^|\/)\.agents(?:\/|$)/i,
  /(?:^|\/)AGENTS\.md$/i,
  /(?:^|\/)GEMINI\.md$/i
]);
function isProtectedPath(relPath) {
  const norm = String(relPath || "").trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  if (!norm) return false;
  return PROTECTED_PATH_PATTERNS.some((re) => re.test(norm));
}
function* unquotedTomlIndices(text) {
  let quote = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = "";
      else if (quote === '"' && ch === "\\") i += 1;
    } else if (ch === '"' || ch === "'") quote = ch;
    else yield i;
  }
}
function stripTomlComment(line) {
  for (const i of unquotedTomlIndices(line)) {
    if (line[i] === "#") return line.slice(0, i);
  }
  return line;
}
function splitTomlDottedPath(raw) {
  const parts = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        cur += raw[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = "";
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ".") {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}
function parseTomlStringValue(raw) {
  const s = String(raw || "").trim();
  if (!s || s.startsWith('"""') || s.startsWith("'''")) return null;
  if (s.startsWith("'")) {
    const end = s.indexOf("'", 1);
    return end === -1 ? null : s.slice(1, end);
  }
  if (s.startsWith('"')) {
    let out = "";
    for (let i = 1; i < s.length; i += 1) {
      const ch = s[i];
      if (ch === "\\" && i + 1 < s.length) {
        const next = s[i + 1];
        out += next === "n" ? "\n" : next === "t" ? "	" : next === "r" ? "\r" : next;
        i += 1;
        continue;
      }
      if (ch === '"') return out;
      out += ch;
    }
  }
  return null;
}
function* splitTopLevelCommas(inner) {
  let start = 0, depth = 0;
  for (const i of unquotedTomlIndices(inner)) {
    const ch = inner[i];
    if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      yield inner.slice(start, i).trim();
      start = i + 1;
    }
  }
  yield inner.slice(start).trim();
}
function parseTomlInlineTable(rawVal) {
  const s = String(rawVal || "").trim();
  if (!s.startsWith("{") || !s.endsWith("}")) return null;
  const out = {};
  for (const entry of splitTopLevelCommas(s.slice(1, -1))) {
    const eqIdx = entry.indexOf("=");
    if (eqIdx <= 0) continue;
    const keyParts = splitTomlDottedPath(entry.slice(0, eqIdx).trim());
    const strVal = parseTomlStringValue(entry.slice(eqIdx + 1).trim());
    if (keyParts.length === 1 && strVal !== null) out[keyParts[0]] = strVal;
  }
  return out;
}
function parseTomlSectionHeader(trimmed) {
  if (trimmed.startsWith("[[") && trimmed.endsWith("]]")) return { kind: "array", parts: [] };
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  return { kind: "table", parts: splitTomlDottedPath(trimmed.slice(1, -1).trim()) };
}
function countBracketDelta(str) {
  let delta = 0;
  for (const i of unquotedTomlIndices(str)) {
    const ch = str[i];
    if (ch === "[" || ch === "{") delta += 1;
    else if (ch === "]" || ch === "}") delta -= 1;
  }
  return delta;
}
function assignParsedEntry(result, pathParts, rawVal) {
  if (pathParts.length === 0) return;
  const inlineObj = rawVal.startsWith("{") && rawVal.endsWith("}") ? parseTomlInlineTable(rawVal) : null;
  const strVal = inlineObj ? null : parseTomlStringValue(rawVal);
  if (pathParts.length === 1 && strVal !== null && ALLOWED_TOP_FIELDS.has(pathParts[0])) {
    result[pathParts[0]] = strVal;
    return;
  }
  const bucketName = pathParts[0] === "model_providers" ? "model_providers" : pathParts[0] === "profiles" ? "profiles" : null;
  const allowedFields = bucketName === "model_providers" ? ALLOWED_PROVIDER_FIELDS : ALLOWED_PROFILE_FIELDS;
  if (!bucketName || !pathParts[1]) return;
  const key = pathParts[1];
  if (!result[bucketName][key]) result[bucketName][key] = {};
  if (pathParts.length === 2 && inlineObj) {
    for (const [k, v] of Object.entries(inlineObj)) if (allowedFields.has(k)) result[bucketName][key][k] = v;
  } else if (pathParts.length === 3 && strVal !== null && allowedFields.has(pathParts[2])) {
    result[bucketName][key][pathParts[2]] = strVal;
  }
}
function parseCodexConfigToml(tomlText) {
  const result = { model: null, model_provider: null, model_reasoning_effort: null, profile: null, openai_base_url: null, base_url: null, model_providers: {}, profiles: {} };
  if (typeof tomlText !== "string" || !tomlText.trim()) return result;
  const lines = tomlText.replace(/^\uFEFF/, "").split(/\r?\n/);
  let sectionPrefix = [], inOtherSection = false, multilineDepth = 0, pendingTableParts = null, pendingTableBuf = "";
  for (const rawLine of lines) {
    const clean = stripTomlComment(rawLine).trim();
    if (!clean) continue;
    if (multilineDepth > 0) {
      multilineDepth = Math.max(0, multilineDepth + countBracketDelta(clean));
      if (!pendingTableParts) continue;
      pendingTableBuf += ` ${clean}`;
      if (multilineDepth === 0) {
        assignParsedEntry(result, pendingTableParts, pendingTableBuf.trim());
        pendingTableParts = null;
        pendingTableBuf = "";
      }
      continue;
    }
    const header = parseTomlSectionHeader(clean);
    if (header) {
      inOtherSection = false;
      if (header.kind === "table" && (header.parts[0] === "model_providers" || header.parts[0] === "profiles")) {
        sectionPrefix = header.parts.slice(0, 2);
        if (header.parts.length === 2) {
          const bucket = header.parts[0] === "model_providers" ? result.model_providers : result.profiles;
          if (!bucket[header.parts[1]]) bucket[header.parts[1]] = {};
        } else if (header.parts.length > 2) inOtherSection = true;
      } else {
        sectionPrefix = [];
        inOtherSection = true;
      }
      continue;
    }
    if (inOtherSection) continue;
    const eqIdx = clean.indexOf("=");
    if (eqIdx <= 0) continue;
    const keyParts = splitTomlDottedPath(clean.slice(0, eqIdx).trim());
    const fullParts = sectionPrefix.length > 0 ? [...sectionPrefix, ...keyParts] : keyParts;
    const rawVal = clean.slice(eqIdx + 1).trim();
    const depth = rawVal.startsWith("[") || rawVal.startsWith("{") ? countBracketDelta(rawVal) : 0;
    if (depth > 0) {
      multilineDepth = depth;
      if (rawVal.startsWith("{")) {
        pendingTableParts = fullParts;
        pendingTableBuf = rawVal;
      }
      continue;
    }
    assignParsedEntry(result, fullParts, rawVal);
  }
  if (result.profile && result.profiles[result.profile]) {
    const prof = result.profiles[result.profile];
    for (const field of ALLOWED_PROFILE_FIELDS) {
      if (prof[field]) result[field] = prof[field];
    }
  }
  return result;
}
function isWinStylePath(p) {
  return typeof p === "string" && (/^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\"));
}
function resolvePolicyPaths(opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const homeDir = opts.homeDir || env.HOME || env.USERPROFILE || os2.homedir();
  const useWinPaths = platform === "win32" || isWinStylePath(homeDir) || isWinStylePath(opts.codexHome) || isWinStylePath(opts.stateDir);
  const pathMod = useWinPaths ? path3.win32 : path3.posix;
  const codexHome = pathMod.resolve(opts.codexHome || env.CODEX_HOME || pathMod.join(homeDir, ".codex"));
  const stateDir = pathMod.resolve(
    opts.stateDir || env.ANTI_CLAUDE_STATE_DIR || pathMod.join(homeDir, ".gemini", "antigravity", "anti-claude")
  );
  return { homeDir, codexHome, stateDir, platform, pathMod };
}
function readCodexConfig(opts = {}) {
  const fsMod = opts.fsMod || opts.fsImpl || fs4;
  const { codexHome, pathMod } = resolvePolicyPaths(opts);
  const configPath = pathMod.join(codexHome, "config.toml");
  try {
    if (!fsMod.existsSync(configPath)) return { exists: false, configPath, config: parseCodexConfigToml("") };
    return { exists: true, configPath, config: parseCodexConfigToml(fsMod.readFileSync(configPath, "utf8")) };
  } catch (err) {
    return { exists: false, configPath, config: parseCodexConfigToml(""), readError: String(err?.message || err) };
  }
}
function isOfficialOpenAiHost(hostname) {
  const host = String(hostname || "").trim().toLowerCase().replace(/\.$/, "");
  return Boolean(host) && (OFFICIAL_OPENAI_HOSTS.has(host) || host.endsWith(".openai.com"));
}
function inspectUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname ? parsed.hostname.toLowerCase() : null;
    return { valid: true, host, isOfficial: parsed.protocol === "https:" && isOfficialOpenAiHost(host) };
  } catch {
    return { valid: false, host: null, isOfficial: false };
  }
}
function classifyCodexTransport(config, opts = {}) {
  const env = opts.env || process.env;
  const rawProvider = String(config?.model_provider || "").trim();
  const providerId = rawProvider || "openai";
  const isDefaultOpenAiProvider = providerId.toLowerCase() === "openai";
  const providerDef = config?.model_providers?.[providerId] || {};
  const envBase = String(env.OPENAI_BASE_URL || "").trim();
  const configBase = String(providerDef.base_url || config?.openai_base_url || config?.base_url || "").trim();
  const effectiveBase = envBase || configBase || null;
  const envCheck = envBase ? inspectUrl(envBase) : null;
  const baseCheck = effectiveBase ? inspectUrl(effectiveBase) : null;
  const isThirdPartyRelay = !isDefaultOpenAiProvider || Boolean(envCheck && !envCheck.isOfficial) || Boolean(baseCheck && !baseCheck.isOfficial);
  return {
    providerId,
    providerName: providerDef.name || (isDefaultOpenAiProvider ? "OpenAI" : providerId),
    baseUrl: effectiveBase,
    wireApi: providerDef.wire_api || null,
    host: baseCheck?.host || null,
    isThirdPartyRelay
  };
}
function expandHomePrefix(rawPath, homeDir, pathMod) {
  const s = String(rawPath || "").trim();
  if (!s) return "";
  if (s === "~") return homeDir;
  if (s.startsWith("~/") || s.startsWith("~\\")) return pathMod.join(homeDir, s.slice(2));
  return s;
}
function canonicalizePath(rawPath, opts = {}) {
  const fsMod = opts.fsMod || opts.fsImpl || fs4;
  const { homeDir, pathMod } = resolvePolicyPaths(opts);
  const expanded = expandHomePrefix(rawPath, homeDir, pathMod);
  if (!expanded) return "";
  const effectivePathMod = isWinStylePath(expanded) ? path3.win32 : pathMod;
  const resolved = effectivePathMod.resolve(expanded);
  try {
    if (typeof fsMod.realpathSync?.native === "function") return fsMod.realpathSync.native(resolved);
    if (typeof fsMod.realpathSync === "function") return fsMod.realpathSync(resolved);
  } catch {
  }
  return resolved;
}
function canonicalizeMaybeMissingPath(candidateAbs, fsMod = fs4, pathMod = path3) {
  const realFn = fsMod.realpathSync?.native || fsMod.realpathSync || null;
  if (!realFn) return candidateAbs;
  try {
    return realFn(candidateAbs);
  } catch {
    const suffix = [];
    let cur = candidateAbs;
    while (true) {
      if (typeof fsMod.lstatSync === "function") {
        try {
          if (fsMod.lstatSync(cur).isSymbolicLink()) return null;
        } catch {
        }
      }
      const parent = pathMod.dirname(cur);
      if (parent === cur) return candidateAbs;
      suffix.push(pathMod.basename(cur));
      cur = parent;
      try {
        return pathMod.join(realFn(cur), ...suffix.reverse());
      } catch {
      }
    }
  }
}
function isDriveOrFsRoot(canonicalPath, platform) {
  if (!canonicalPath) return true;
  if (platform === "win32" || isWinStylePath(canonicalPath)) {
    return /^[a-zA-Z]:[\\/]?$/.test(canonicalPath) || canonicalPath === "\\";
  }
  return canonicalPath === "/";
}
function isPathWithin(targetPath, baseDir, platform = process.platform) {
  if (!targetPath || !baseDir) return false;
  const useWin = platform === "win32" || isWinStylePath(targetPath) || isWinStylePath(baseDir);
  const pathMod = useWin ? path3.win32 : path3.posix;
  const norm = (p) => useWin ? String(p).replace(/\//g, "\\").toLowerCase() : String(p);
  const rel = pathMod.relative(norm(baseDir), norm(targetPath));
  return rel !== ".." && !rel.startsWith(`..${pathMod.sep}`) && !pathMod.isAbsolute(rel);
}
function loadAllowedRepos(opts = {}) {
  const fsMod = opts.fsMod || opts.fsImpl || fs4;
  const env = opts.env || process.env;
  const { stateDir, platform, pathMod } = resolvePolicyPaths(opts);
  const rawEntries = [];
  try {
    const prefsPath = pathMod.join(stateDir, "studio-prefs.json");
    if (fsMod.existsSync(prefsPath)) {
      const parsed = JSON.parse(fsMod.readFileSync(prefsPath, "utf8"));
      if (Array.isArray(parsed?.codexRelayAllowedRepos)) {
        for (const entry of parsed.codexRelayAllowedRepos) {
          if (typeof entry === "string" && entry.trim()) rawEntries.push(entry.trim());
        }
      }
    }
  } catch {
  }
  const envRaw = typeof env.AGY_CODEX_ALLOWED_REPOS === "string" ? env.AGY_CODEX_ALLOWED_REPOS.trim() : "";
  if (envRaw) {
    const splitter = platform === "win32" ? /[;,]/ : /[:,]/;
    for (const part of envRaw.split(splitter)) {
      if (part.trim()) rawEntries.push(part.trim());
    }
  }
  const seen = /* @__PURE__ */ new Set();
  const canonical = [];
  for (const raw of rawEntries) {
    const abs = canonicalizePath(raw, opts);
    if (!abs || isDriveOrFsRoot(abs, platform)) continue;
    const dedupKey = platform === "win32" ? abs.toLowerCase() : abs;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    canonical.push(abs);
  }
  return canonical;
}
function detectGitRoot(cwd, opts = {}) {
  const execFn = opts.execFileSyncFn || execFileSync;
  try {
    const out = execFn("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      timeout: 3e3,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"]
    });
    const root = String(out || "").trim();
    return root ? canonicalizePath(root, opts) : null;
  } catch {
    return null;
  }
}
function evaluateRepoAccess(targetCwd, opts = {}) {
  const fsMod = opts.fsMod || opts.fsImpl || fs4;
  const { homeDir, pathMod, platform } = resolvePolicyPaths(opts);
  const { config } = readCodexConfig(opts);
  const transport = classifyCodexTransport(config, opts);
  if (typeof targetCwd !== "string" || !targetCwd.trim()) {
    return { allowed: false, code: "invalid_cwd", reason: "Target working directory (cwd) is required.", cwd: "", gitRoot: null, transport, matchedAllowlistEntry: null };
  }
  const canonicalCwd = canonicalizePath(targetCwd, opts);
  let isDir = false;
  try {
    isDir = Boolean(canonicalCwd && fsMod.statSync(canonicalCwd).isDirectory());
  } catch {
  }
  if (!isDir) {
    return { allowed: false, code: "invalid_cwd", reason: `Target directory does not exist or is not a directory: ${targetCwd}`, cwd: canonicalCwd || targetCwd, gitRoot: null, transport, matchedAllowlistEntry: null };
  }
  const gitRoot = detectGitRoot(canonicalCwd, opts);
  if (!transport.isThirdPartyRelay) {
    return { allowed: true, code: "allowed_official_openai", reason: "Official OpenAI direct transport; repository allowlist not required.", cwd: canonicalCwd, gitRoot, transport, matchedAllowlistEntry: null };
  }
  const allowlist = loadAllowedRepos(opts);
  const cwdMatch = allowlist.find((entry) => isPathWithin(canonicalCwd, entry, platform)) || null;
  let matchedAllowlistEntry = cwdMatch;
  const researchDir = pathMod.join(homeDir, "Research");
  const lexicalCwd = pathMod.resolve(expandHomePrefix(targetCwd, homeDir, pathMod));
  const inResearch = isPathWithin(lexicalCwd, researchDir, platform) || isPathWithin(canonicalCwd, canonicalizePath(researchDir, opts), platform);
  if (!matchedAllowlistEntry && !inResearch && allowlist.length > 0) {
    const gitOpts = { fsImpl: fsMod, platform };
    const roots = resolveCommonGitDir(canonicalCwd, gitOpts);
    if (roots?.isLinkedWorktree) {
      const primaryRoot = canonicalizePath(roots.mainRoot, opts);
      const primaryMatch = allowlist.find((entry) => isPathWithin(primaryRoot, entry, platform));
      if (primaryMatch && verifyLinkedWorktree(roots, gitOpts)) matchedAllowlistEntry = primaryMatch;
    }
  }
  if (matchedAllowlistEntry) {
    return { allowed: true, code: "allowed_relay_allowlisted", reason: `Repository allowlisted for third-party relay (${transport.providerId}: ${transport.baseUrl || "custom provider"}).`, cwd: canonicalCwd, gitRoot, transport, matchedAllowlistEntry };
  }
  const repoDisplay = gitRoot || canonicalCwd;
  return {
    allowed: false,
    code: "relay_repo_not_allowlisted",
    reason: `Blocked by third-party relay guard: provider '${transport.providerId}' (${transport.baseUrl || "custom/unset base_url"}) is treated as a non-OpenAI relay, and '${repoDisplay}' is not explicitly allowlisted (unlisted repos and ~/Research/** are never auto-allowed). To permit this repository, add '${repoDisplay}' to codexRelayAllowedRepos in AGY Studio Settings (studio-prefs.json) or set AGY_CODEX_ALLOWED_REPOS, or switch ~/.codex/config.toml to the official OpenAI direct endpoint.`,
    cwd: canonicalCwd,
    gitRoot,
    transport,
    matchedAllowlistEntry: null
  };
}
function isCodexExecEnabled({ env = process.env, stateDir, homeDir, platform, fsImpl = fs4, fsMod } = {}) {
  const fsUse = fsImpl || fsMod || fs4;
  const resolved = resolvePolicyPaths({ env, stateDir, homeDir, platform });
  const prefs = readJsonSafe(resolved.pathMod.join(resolved.stateDir, "studio-prefs.json"), null, fsUse);
  if (Boolean(prefs?.codexPluginEnabled) && Boolean(prefs?.codexExecEnabled)) return { enabled: true, source: "prefs" };
  if (String(env?.AGY_CODEX_EXEC_ENABLED || "").trim() === "1") return { enabled: true, source: "env" };
  return { enabled: false, source: "default" };
}
function normalizePolicyMatchKey(rawPath, policyOpts) {
  const p = canonicalizePath(rawPath, policyOpts).replace(/\\/g, "/").replace(/\/+$/, "");
  return policyOpts.platform === "win32" || policyOpts.platform === "darwin" ? p.toLowerCase() : p;
}
function resolveGitWorkflowGovernance(policyPath, { gitCommonDir, mainRoot, policyOpts }) {
  const policy = readJsonSafe(policyPath, null, policyOpts.fsMod);
  const validModes = /* @__PURE__ */ new Set(["observe", "protect-main", "worktree-only"]);
  const defaultMode = validModes.has(policy?.defaultMode) ? policy.defaultMode : "observe";
  const projects = policy?.projects && typeof policy.projects === "object" && !Array.isArray(policy.projects) ? policy.projects : {};
  const commonKey = normalizePolicyMatchKey(gitCommonDir, policyOpts);
  const mainKey = mainRoot ? normalizePolicyMatchKey(mainRoot, policyOpts) : "";
  let matched = null;
  for (const [key, entry] of Object.entries(projects)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const keyNorm = normalizePolicyMatchKey(key, policyOpts);
    const entryMainNorm = typeof entry.mainRoot === "string" && entry.mainRoot.trim() ? normalizePolicyMatchKey(entry.mainRoot, policyOpts) : "";
    if (keyNorm === commonKey) {
      matched = entry;
      break;
    }
    if (!matched && (mainKey && keyNorm === mainKey || mainKey && entryMainNorm === mainKey)) matched = entry;
  }
  const mode = validModes.has(matched?.mode) ? matched.mode : defaultMode;
  const extraBranches = Array.isArray(matched?.protectedBranches) ? matched.protectedBranches.filter((b) => typeof b === "string" && b.trim()) : [];
  return { mode, extraBranches };
}
function isBranchProtected(branch, extraBranches, platform) {
  if (PROTECTED_BRANCH_RE.test(branch)) return true;
  const fold = (s) => platform === "win32" || platform === "darwin" ? s.toLowerCase() : s;
  const b = fold(branch);
  return extraBranches.some((raw) => {
    const p = fold(raw.trim());
    if (!p) return false;
    return p.endsWith("/*") ? b.startsWith(p.slice(0, -1)) : b === p;
  });
}
function evaluateWorktreeIsolation({ cwd, allowNonWorktree = false, execFileSyncFn = execFileSync, fsImpl = fs4, fsMod, env = process.env, stateDir, homeDir, platform } = {}) {
  const fsUse = fsImpl || fsMod || fs4;
  const plat = platform || process.platform;
  const policyOpts = { env, stateDir, homeDir, platform: plat, fsMod: fsUse };
  const { pathMod, stateDir: resolvedStateDir } = resolvePolicyPaths(policyOpts);
  const fail = (code, reason, extra = {}) => ({ allowed: false, code, reason, worktreeRoot: null, branch: null, isLinkedWorktree: false, isProtectedRepo: false, ...extra });
  if (typeof cwd !== "string" || !cwd.trim()) return fail("not_a_git_repo", "Working directory (cwd) is required.");
  const canonicalCwd = canonicalizePath(cwd, policyOpts);
  let isDir = false;
  try {
    isDir = Boolean(canonicalCwd && fsUse.statSync(canonicalCwd).isDirectory());
  } catch {
  }
  if (!isDir) return fail("not_a_git_repo", `Target directory does not exist or is not a Git repository: ${cwd}`);
  const gitOpts = { encoding: "utf8", timeout: 3e3, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] };
  let revLines = [];
  try {
    const out = execFileSyncFn("git", ["-C", canonicalCwd, "rev-parse", "--is-inside-work-tree", "--show-toplevel", "--git-dir", "--git-common-dir"], gitOpts);
    revLines = String(out || "").trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } catch {
    return fail("not_a_git_repo", `Target directory is not inside a Git work tree: ${canonicalCwd}`);
  }
  if (revLines[0] !== "true" || revLines.length < 4) return fail("not_a_git_repo", `Target directory is not inside a Git work tree: ${canonicalCwd}`);
  const worktreeRoot = canonicalizePath(revLines[1], policyOpts);
  const gitDir = canonicalizePath(pathMod.resolve(canonicalCwd, revLines[2]), policyOpts);
  const gitCommonDir = canonicalizePath(pathMod.resolve(canonicalCwd, revLines[3]), policyOpts);
  const isLinkedWorktree = plat === "win32" ? gitDir.toLowerCase() !== gitCommonDir.toLowerCase() : gitDir !== gitCommonDir;
  const mainRoot = pathMod.basename(gitCommonDir) === ".git" ? pathMod.dirname(gitCommonDir) : worktreeRoot;
  const hasHooksGuard = fsUse.existsSync(pathMod.join(worktreeRoot, ".githooks", "guard-main-branch.mjs")) || Boolean(mainRoot && fsUse.existsSync(pathMod.join(mainRoot, ".githooks", "guard-main-branch.mjs")));
  const gov = resolveGitWorkflowGovernance(pathMod.join(resolvedStateDir, "git-workflow-policy.json"), { gitCommonDir, mainRoot, policyOpts });
  const isProtectedRepo = Boolean(hasHooksGuard || PROTECTED_WORKFLOW_MODES.has(gov.mode));
  let branch = null;
  try {
    const sym = execFileSyncFn("git", ["-C", canonicalCwd, "symbolic-ref", "--short", "-q", "HEAD"], gitOpts);
    branch = String(sym || "").trim() || null;
  } catch {
  }
  if (!branch) return fail("detached_head_blocked", "Detached HEAD is blocked for Codex write execution; check out a named feature branch in a linked worktree.", { worktreeRoot, branch: null, isLinkedWorktree, isProtectedRepo });
  if (isBranchProtected(branch, gov.extraBranches, plat)) return fail("protected_branch_blocked", `Protected branch '${branch}' is blocked for Codex write execution; use a feature branch in a linked worktree.`, { worktreeRoot, branch, isLinkedWorktree, isProtectedRepo });
  if (!isLinkedWorktree) {
    if (allowNonWorktree !== true || isProtectedRepo) {
      return fail("worktree_required", isProtectedRepo ? "Repository enforces protected workflow; create and target a linked Git worktree." : "Codex write execution requires a linked Git worktree (pass allow_non_worktree: true only for unprotected feature branches).", { worktreeRoot, branch, isLinkedWorktree: false, isProtectedRepo });
    }
    return { allowed: true, code: "allowed_primary_feature_branch", mode: "primary_feature_branch", reason: `Allowed on unprotected primary feature branch '${branch}'.`, worktreeRoot, branch, isLinkedWorktree: false, isProtectedRepo: false };
  }
  return { allowed: true, code: "allowed_linked_worktree", mode: "linked_worktree", reason: `Allowed in linked worktree on branch '${branch}'.`, worktreeRoot, branch, isLinkedWorktree: true, isProtectedRepo };
}
function validateOwnedFiles(worktreeRoot, ownedFiles, { fsImpl = fs4, fsMod, platform = process.platform } = {}) {
  if (ownedFiles === void 0 || ownedFiles === null) return { ok: true, normalized: [], rejected: [] };
  if (!Array.isArray(ownedFiles)) return { ok: false, normalized: [], rejected: [{ path: String(ownedFiles), reason: "invalid_type" }] };
  const fsUse = fsImpl || fsMod || fs4;
  const useWin = platform === "win32" || isWinStylePath(String(worktreeRoot || ""));
  const pathMod = useWin ? path3.win32 : path3.posix;
  const canonicalRoot = canonicalizeMaybeMissingPath(pathMod.resolve(String(worktreeRoot || "")), fsUse, pathMod);
  if (!canonicalRoot || isDriveOrFsRoot(canonicalRoot, useWin ? "win32" : platform)) {
    return { ok: false, normalized: [], rejected: [{ path: String(worktreeRoot || ""), reason: "invalid_worktree_root" }] };
  }
  const normalized = [];
  const rejected = [];
  const seen = /* @__PURE__ */ new Set();
  for (const rawEntry of ownedFiles.slice(0, 128)) {
    if (typeof rawEntry !== "string") {
      rejected.push({ path: String(rawEntry), reason: "invalid_entry" });
      continue;
    }
    const trimmed = rawEntry.trim();
    if (!trimmed || trimmed.includes("\0") || trimmed.split(/[\\/]/).includes("..")) {
      rejected.push({ path: rawEntry, reason: "path_traversal_or_empty" });
      continue;
    }
    const isDirPrefix = /[\\/]$/.test(trimmed);
    const resolvedInput = pathMod.resolve(canonicalRoot, trimmed);
    const canonicalTarget = canonicalizeMaybeMissingPath(resolvedInput, fsUse, pathMod);
    if (!canonicalTarget || !isPathWithin(canonicalTarget, canonicalRoot, platform)) {
      rejected.push({ path: rawEntry, reason: "outside_worktree" });
      continue;
    }
    const rel = pathMod.relative(canonicalRoot, canonicalTarget);
    let posixRel = rel ? rel.split(pathMod.sep).join("/") : ".";
    if (isDirPrefix && posixRel !== "." && !posixRel.endsWith("/")) posixRel += "/";
    if (!seen.has(posixRel)) {
      seen.add(posixRel);
      normalized.push(posixRel);
    }
  }
  return { ok: rejected.length === 0, normalized, rejected };
}
function redactMaskedOutput(text) {
  return String(text || "").replace(/sk-[A-Za-z0-9*._-]{6,}/g, "sk-***").replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer ***").trim();
}
function probeCodexAuthStatus(opts = {}) {
  const fsMod = opts.fsMod || opts.fsImpl || fs4;
  const env = opts.env || process.env;
  const codexBin = opts.codexBin || "codex";
  const { codexHome, pathMod } = resolvePolicyPaths(opts);
  const fallbackFromLocal = () => {
    const authExists = fsMod.existsSync(pathMod.join(codexHome, "auth.json"));
    const hasEnvKey = Boolean(String(env.OPENAI_API_KEY || "").trim());
    const configured = authExists || hasEnvKey;
    return {
      configured,
      method: authExists ? "auth_file_present" : hasEnvKey ? "env_var" : "none",
      summary: authExists ? "Auth file present (CLI status unavailable)" : hasEnvKey ? "OPENAI_API_KEY environment variable set" : "Not configured"
    };
  };
  try {
    const statusOptions = {
      encoding: "utf8",
      timeout: 3e3,
      windowsHide: true,
      env: { ...env, CODEX_HOME: codexHome },
      stdio: ["ignore", "pipe", "pipe"]
    };
    let rawOut;
    if (typeof opts.execFileSyncFn === "function") {
      rawOut = String(opts.execFileSyncFn(codexBin, ["login", "status"], statusOptions) || "");
    } else {
      const spawnFn = opts.spawnSyncFn || spawnSync;
      const res = spawnFn(codexBin, ["login", "status"], statusOptions);
      if (res?.error) throw res.error;
      rawOut = [res?.stdout || "", res?.stderr || ""].filter(Boolean).join("\n");
      if (res?.status !== 0 && !rawOut.trim()) return fallbackFromLocal();
    }
    const text = redactMaskedOutput(rawOut);
    const configured = /logged\s+in|api\s+key\s+configured|authenticated/i.test(text);
    if (!configured && !text) return fallbackFromLocal();
    return {
      configured,
      method: configured ? "codex_cli" : "none",
      summary: text ? text.split(/\r?\n/)[0].slice(0, 160) : configured ? "Configured" : "Not configured"
    };
  } catch (err) {
    const errOut = [err?.stdout || "", err?.stderr || ""].filter(Boolean).join("\n");
    const errText = redactMaskedOutput(errOut);
    if (/logged\s+in|api\s+key\s+configured|authenticated/i.test(errText)) {
      return { configured: true, method: "codex_cli", summary: errText.split(/\r?\n/)[0].slice(0, 160) };
    }
    return fallbackFromLocal();
  }
}
var MAX_TELEMETRY_READ_BYTES = 2 * 1024 * 1024;
var roundUsd = (n) => Number((Number.isFinite(n) ? n : 0).toFixed(6));
function parseRateLimitWindow(win) {
  if (!win || typeof win !== "object") return null;
  const usedRaw = Number(win.usedPercent);
  if (!Number.isFinite(usedRaw)) return null;
  const usedPercent = Math.max(0, Math.min(100, usedRaw));
  const remainingPct = Math.max(0, Math.min(100, 100 - usedPercent));
  const winMins = Number(win.windowDurationMins);
  const resets = Number(win.resetsAt);
  return {
    usedPercent,
    remainingPct,
    windowDurationMins: Number.isFinite(winMins) ? winMins : null,
    resetsAt: Number.isFinite(resets) ? resets : null
  };
}
function emptyQuotaResult(reason, extra = {}) {
  return {
    available: false,
    reason,
    accountType: null,
    planType: null,
    primary: null,
    secondary: null,
    credits: null,
    ...extra
  };
}
async function probeOfficialCodexQuota({
  timeoutMs = 1e4,
  transport = null,
  spawnFn = spawn2,
  env = process.env,
  codexBin = null,
  platform = process.platform,
  fsImpl = fs4,
  fsMod,
  codexHome,
  killFn = process.kill,
  killGraceMs = 200,
  signal = null
} = {}) {
  if (transport?.isThirdPartyRelay === true) {
    return emptyQuotaResult("third_party_relay", { accountType: "apiKey" });
  }
  if (signal?.aborted) {
    return emptyQuotaResult("aborted");
  }
  const fsUse = fsImpl || fsMod || fs4;
  const bin = codexBin || "codex";
  const spawnSpec = resolveCodexSpawnSpec(bin, ["app-server", "--stdio"], { env, platform, fsMod: fsUse });
  const childEnv = codexHome ? { ...env, CODEX_HOME: codexHome } : { ...env };
  let child;
  try {
    child = spawnFn(spawnSpec.command, spawnSpec.args, {
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      detached: platform !== "win32",
      windowsHide: true,
      ...spawnSpec.spawnOptsPatch
    });
  } catch (err) {
    return emptyQuotaResult(err?.code === "ENOENT" ? "binary_missing" : "probe_error");
  }
  let accountMsg = null;
  let rateMsg = null;
  let initSentFollowups = false;
  let lineBuf = "";
  const stdoutDecoder = new StringDecoder("utf8");
  let finished = false;
  let childClosed = false;
  let timer = null;
  let killPromise = null;
  const ensureKilled = () => {
    if (!killPromise && !childClosed && Number.isInteger(child?.pid) && child.pid > 0) {
      killPromise = killProcessTree(child.pid, { platform, killFn, spawnFn, killGraceMs, child });
    }
    return killPromise || Promise.resolve();
  };
  let onAbort = null;
  const outcome = await new Promise((resolve) => {
    const settle = (res) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener?.("abort", onAbort);
      resolve(res);
    };
    onAbort = () => {
      settle(emptyQuotaResult("aborted"));
      try {
        child.stdin?.end?.();
      } catch {
      }
      void ensureKilled();
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
    const writeMsg = (obj) => {
      try {
        child.stdin?.write?.(`${JSON.stringify(obj)}
`);
      } catch {
      }
    };
    const tryFinalize = (force = false) => {
      if (!force && (!accountMsg || !rateMsg)) return;
      if (!accountMsg && !rateMsg) return settle(emptyQuotaResult("probe_error"));
      const acct = accountMsg?.result?.account || null;
      const rateErrMsg = String(rateMsg?.error?.message || "");
      if (acct?.type === "apiKey" || /chatgpt auth/i.test(rateErrMsg)) {
        return settle(emptyQuotaResult("api_key_auth", { accountType: "apiKey" }));
      }
      if (!rateMsg || rateMsg.error) {
        const reason = /account auth/i.test(rateErrMsg) || acct === null ? "auth_required" : "probe_error";
        return settle(emptyQuotaResult(reason, { accountType: acct?.type || null }));
      }
      const res = rateMsg.result || {};
      const snap = res.rateLimits || res.rateLimitsByLimitId?.codex || res;
      const creditsRaw = snap?.credits;
      const credits = creditsRaw && typeof creditsRaw === "object" ? { hasCredits: Boolean(creditsRaw.hasCredits), unlimited: Boolean(creditsRaw.unlimited), balance: creditsRaw.balance ?? null } : null;
      settle({
        available: true,
        reason: "ok",
        accountType: acct?.type || "chatgpt",
        planType: snap?.planType ?? acct?.planType ?? null,
        primary: parseRateLimitWindow(snap?.primary),
        secondary: parseRateLimitWindow(snap?.secondary),
        credits
      });
    };
    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.id === 1) {
        if (msg.error) return settle(emptyQuotaResult("probe_error"));
        if (!initSentFollowups) {
          initSentFollowups = true;
          writeMsg({ jsonrpc: "2.0", id: 2, method: "account/read", params: { refreshToken: false } });
          writeMsg({ jsonrpc: "2.0", id: 3, method: "account/rateLimits/read", params: {} });
        }
        return;
      }
      if (msg.id === 2) {
        accountMsg = msg;
        tryFinalize(false);
        return;
      }
      if (msg.id === 3) {
        rateMsg = msg;
        tryFinalize(false);
      }
    };
    child.stdin?.on?.("error", () => {
    });
    child.stdout?.on?.("data", (chunk) => {
      lineBuf += typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
      const parts = lineBuf.split(/\r?\n/);
      lineBuf = parts.pop() || "";
      for (const p of parts) handleLine(p);
    });
    child.once?.("error", (err) => settle(emptyQuotaResult(err?.code === "ENOENT" ? "binary_missing" : "probe_error")));
    child.once?.("close", () => {
      childClosed = true;
      lineBuf += stdoutDecoder.end();
      if (lineBuf) {
        handleLine(lineBuf);
        lineBuf = "";
      }
      tryFinalize(true);
    });
    if (signal?.aborted) return onAbort();
    timer = setTimeout(() => settle(emptyQuotaResult("timeout")), Math.max(25, Number(timeoutMs) || 1e4));
    writeMsg({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "maga-codex", version: "1.0.0" } } });
  });
  try {
    child.stdin?.end?.();
  } catch {
  }
  await ensureKilled();
  return outcome;
}
function readTelemetryTailUtf8(filePath, fsUse) {
  if (typeof fsUse.statSync === "function" && typeof fsUse.openSync === "function" && typeof fsUse.readSync === "function" && typeof fsUse.closeSync === "function") {
    const stat = fsUse.statSync(filePath);
    if (stat.size > MAX_TELEMETRY_READ_BYTES) {
      const fd = fsUse.openSync(filePath, "r");
      try {
        const buf = Buffer.allocUnsafe(MAX_TELEMETRY_READ_BYTES);
        const bytesRead = fsUse.readSync(fd, buf, 0, MAX_TELEMETRY_READ_BYTES, stat.size - MAX_TELEMETRY_READ_BYTES);
        const raw = buf.subarray(0, bytesRead).toString("utf8");
        const nl = raw.indexOf("\n");
        return nl === -1 ? "" : raw.slice(nl + 1);
      } finally {
        try {
          fsUse.closeSync(fd);
        } catch {
        }
      }
    }
  }
  return fsUse.readFileSync(filePath, "utf8");
}
function summarizeCodexTelemetry({ stateDir, windowDays = 7, nowMs = Date.now(), fsImpl = fs4, fsMod, env = process.env, homeDir, platform } = {}) {
  const fsUse = fsImpl || fsMod || fs4;
  const resolved = resolvePolicyPaths({ stateDir, env, homeDir, platform });
  const telemetryPath = resolved.pathMod.join(resolved.stateDir, "codex-telemetry.jsonl");
  const empty = {
    ok: true,
    totalRuns: 0,
    last7dRuns: 0,
    reviewRuns: 0,
    execRuns: 0,
    resumeRuns: 0,
    totalEstimatedUsd: 0,
    last7dEstimatedUsd: 0,
    todayEstimatedUsd: 0,
    lastRunAt: null,
    lastModel: null,
    lastProvider: null
  };
  try {
    if (!fsUse.existsSync(telemetryPath)) return empty;
    const raw = readTelemetryTailUtf8(telemetryPath, fsUse);
    if (!raw) return empty;
    const refNow = Number.isFinite(nowMs) ? nowMs : Date.now();
    const d = new Date(refNow);
    const todayStartMs = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const days = Number.isFinite(Number(windowDays)) && Number(windowDays) > 0 ? Number(windowDays) : 7;
    const windowStartMs = refNow - days * 864e5;
    let totalRuns = 0, last7dRuns = 0, reviewRuns = 0, execRuns = 0, resumeRuns = 0;
    let totalUsd = 0, last7dUsd = 0, todayUsd = 0;
    let lastRunMs = -Infinity, lastRunAt = null, lastModel = null, lastProvider = null;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let entry;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      totalRuns += 1;
      const kind = typeof entry.kind === "string" ? entry.kind : "review";
      if (kind === "exec") execRuns += 1;
      else if (kind === "resume") resumeRuns += 1;
      else reviewRuns += 1;
      const cost = Number(entry.estimated_cost_usd);
      const validCost = Number.isFinite(cost) && cost >= 0 ? cost : 0;
      totalUsd += validCost;
      const tsMs = typeof entry.ts === "string" && entry.ts.trim() ? Date.parse(entry.ts) : NaN;
      if (Number.isFinite(tsMs)) {
        if (tsMs >= windowStartMs) {
          last7dRuns += 1;
          last7dUsd += validCost;
        }
        if (tsMs >= todayStartMs) todayUsd += validCost;
        if (tsMs >= lastRunMs) {
          lastRunMs = tsMs;
          lastRunAt = entry.ts;
          lastModel = typeof entry.model === "string" ? entry.model : lastModel;
          lastProvider = typeof entry.provider_id === "string" ? entry.provider_id : typeof entry.provider === "string" ? entry.provider : lastProvider;
        }
      } else if (lastRunMs === -Infinity) {
        if (typeof entry.model === "string") lastModel = entry.model;
        if (typeof entry.provider_id === "string") lastProvider = entry.provider_id;
      }
    }
    return {
      ok: true,
      totalRuns,
      last7dRuns,
      reviewRuns,
      execRuns,
      resumeRuns,
      totalEstimatedUsd: roundUsd(totalUsd),
      last7dEstimatedUsd: roundUsd(last7dUsd),
      todayEstimatedUsd: roundUsd(todayUsd),
      lastRunAt,
      lastModel,
      lastProvider
    };
  } catch {
    return empty;
  }
}

// core/shared/codex-app-client.mjs
import { spawn as spawn3 } from "node:child_process";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
var allowedMethods = /* @__PURE__ */ new Set([
  "thread/started",
  "thread/status/changed",
  "turn/started",
  "turn/completed",
  "turn/diff/updated",
  "turn/plan/updated",
  "item/started",
  "item/completed",
  "item/commandExecution/outputDelta",
  "item/fileChange/patchUpdated",
  "thread/tokenUsage/updated",
  "account/rateLimits/updated",
  "error",
  "warning"
]);
var ALLOWED_APP_SERVER_NOTIFICATIONS = Object.freeze(new Set(allowedMethods));
function parseUnifiedDiffPaths(diff) {
  const paths = /* @__PURE__ */ new Set();
  function add(header) {
    let name = header.split("	")[0].trim();
    if (name.startsWith('"')) {
      try {
        name = JSON.parse(name);
      } catch {
        return;
      }
    }
    name = name.replaceAll("\\", "/").replace(/^[ab]\//, "");
    if (name && name !== "/dev/null" && name !== "dev/null") paths.add(name);
  }
  for (const line of String(diff || "").split(/\r?\n/)) {
    const git = /^diff --git ("a\/.*?"|a\/.*?) ("?b\/.*)$/.exec(line);
    if (git) {
      add(git[1]);
      add(git[2]);
    } else if (/^(---|\+\+\+) /.test(line)) {
      add(line.slice(4));
    }
  }
  return [...paths];
}
function normalizeAppServerTokenUsage(usage) {
  const data = usage?.total ?? usage?.last ?? usage ?? {};
  const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  return {
    input_tokens: count(data.inputTokens ?? data.input_tokens),
    cached_input_tokens: count(data.cachedInputTokens ?? data.cached_input_tokens),
    output_tokens: count(data.outputTokens ?? data.output_tokens),
    reasoning_output_tokens: count(data.reasoningOutputTokens ?? data.reasoning_output_tokens)
  };
}
var stringField = (value) => typeof value === "string" ? value : void 0;
function sanitizeAppServerNotification(msg) {
  if (!msg || !allowedMethods.has(msg.method)) return null;
  const { method } = msg;
  const params = msg.params || {};
  const event = { method };
  const threadId = stringField(params.threadId ?? params.thread?.id);
  const turnId = stringField(params.turnId ?? params.turn?.id);
  if (threadId) event.threadId = threadId;
  if (turnId) event.turnId = turnId;
  if (typeof params.itemId === "string") event.itemId = params.itemId;
  if (method.startsWith("turn/") && typeof params.turn?.status === "string") {
    event.turnStatus = params.turn.status;
  }
  if (method === "item/started" || method === "item/completed") {
    const item = params.item;
    if (!item || typeof item.type !== "string" || /reasoning/i.test(item.type)) return null;
    event.itemType = item.type;
    if (typeof item.id === "string") event.itemId = item.id;
    if (item.type === "commandExecution") {
      if (typeof item.command === "string") event.command = item.command;
      if (Number.isInteger(item.exitCode)) event.exitCode = item.exitCode;
    } else if (item.type === "fileChange") {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      event.filePaths = changes.map((change) => stringField(change?.path)).filter(Boolean);
    }
  } else if (method === "turn/diff/updated") {
    event.diff = stringField(params.diff) || "";
    event.diffPaths = parseUnifiedDiffPaths(event.diff);
  } else if (method === "thread/tokenUsage/updated") {
    event.usage = normalizeAppServerTokenUsage(params.tokenUsage);
  } else if (method === "error" || method === "warning") {
    event.message = stringField(params.error?.message ?? params.message) || "";
  }
  return event;
}
function computeCodexConfigFingerprint(config = {}) {
  const serialized = JSON.stringify(config, (_, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
  return createHash("sha256").update(serialized).digest("hex");
}
function spawnServer(opts) {
  const { codexBin = "codex", platform = process.platform, env = process.env } = opts;
  const args = ["app-server", "--stdio"];
  const spec = !opts.spawnFn || opts.resolveSpawnSpec ? resolveCodexSpawnSpec(codexBin, args, opts) : { command: codexBin, args, spawnOptsPatch: {} };
  return (opts.spawnFn || spawn3)(spec.command, spec.args, {
    cwd: opts.cwd,
    env: opts.codexHome ? { ...env, CODEX_HOME: opts.codexHome } : env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: platform !== "win32",
    windowsHide: true,
    ...spec.spawnOptsPatch
  });
}
function incompatible(message) {
  return Object.assign(new Error(message), { code: "app_server_incompatible" });
}
function connect(child, opts) {
  const pending = /* @__PURE__ */ new Map();
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const rpcTimeout = opts.handshakeTimeoutMs ?? 8e3;
  let sequence = 0;
  let dead = false;
  let closing;
  let active = null;
  function cancelPending(error = new Error("Turn finished")) {
    for (const rpc of pending.values()) rpc.reject(error);
    pending.clear();
  }
  function stop(error) {
    if (dead) return;
    dead = true;
    lines.close();
    cancelPending(error);
    active?.onDeath(error);
  }
  function close(error = new Error("App server closed")) {
    if (!dead) {
      stop(error);
      child.stdin.end();
      closing = killProcessTree(child.pid, { ...opts, child });
    }
    return closing || Promise.resolve();
  }
  function write(message, onSubmit) {
    if (dead || !child.stdin.writable) throw new Error("App server disconnected");
    const line = JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n";
    onSubmit?.(true);
    try {
      child.stdin.write(line);
    } catch (error) {
      onSubmit?.(false);
      throw error;
    }
  }
  function request(method, params, onSubmit, onResult) {
    const id = ++sequence;
    const isHandshake = method === "initialize";
    const { promise, resolve, reject } = Promise.withResolvers();
    const timer = setTimeout(() => {
      reject(Object.assign(incompatible(method + " timed out"), { timedOut: true }));
    }, rpcTimeout);
    pending.set(id, { resolve, reject, onResult, isHandshake });
    try {
      write({ method, id, params }, onSubmit);
    } catch (error) {
      reject(error);
    }
    return promise.finally(() => {
      clearTimeout(timer);
      pending.delete(id);
    });
  }
  async function respond(msg) {
    let result;
    let timer;
    try {
      if (active?.onServerRequest) {
        result = await Promise.race([
          active.onServerRequest(msg),
          new Promise((resolve) => {
            timer = setTimeout(resolve, rpcTimeout);
          })
        ]);
      }
    } catch {
    } finally {
      clearTimeout(timer);
    }
    if (!dead) write({ id: msg.id, result: result ?? { decision: "decline" } });
  }
  lines.on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || dead) return;
    if (msg.id !== void 0) {
      if (msg.method) {
        void respond(msg).catch(close);
        return;
      }
      const rpc = pending.get(msg.id);
      if (msg.error) {
        const errCode = msg.error.code;
        const msgText = stringField(msg.error.message) || "RPC failed";
        const err = rpc?.isHandshake || errCode === -32601 || errCode === -32600 ? incompatible(msgText) : Object.assign(new Error(msgText), { code: "app_server_rpc_error", rpcErrorCode: errCode });
        rpc?.reject(err);
      } else if (rpc) {
        rpc.resolve(msg.result);
        rpc.onResult?.(msg.result);
      }
      return;
    }
    const event = sanitizeAppServerNotification(msg);
    if (event) active?.onNotification(event, msg.params);
  });
  child.stderr?.resume();
  child.once("exit", (code, signal) => stop(new Error("App server exited (" + (signal ?? code) + ")")));
  child.once("close", () => stop(new Error("App server closed")));
  child.on("error", close);
  child.stdin.on("error", close);
  lines.once("close", () => {
    if (!dead) void close(new Error("App server output closed"));
  });
  lines.on("error", close);
  child.stderr?.on("error", close);
  return {
    request,
    write,
    close,
    cancelPending,
    get dead() {
      return dead;
    },
    get active() {
      return active;
    },
    set active(value) {
      active = value;
    }
  };
}
function textInput(text) {
  return [{ type: "text", text: String(text || "") }];
}
function turnParams(spec, threadId) {
  const sandboxPolicy = spec.sandbox === "workspace-write" ? { type: "workspaceWrite", writableRoots: spec.writableRoots || [spec.cwd], networkAccess: false } : { type: "readOnly", networkAccess: false };
  return {
    threadId,
    cwd: spec.cwd || null,
    model: spec.model || null,
    effort: spec.effort || "high",
    summary: "none",
    approvalPolicy: "never",
    approvalsReviewer: "user",
    sandboxPolicy,
    input: textInput(spec.prompt),
    ...spec.outputSchema ? { outputSchema: spec.outputSchema } : {}
  };
}
function notify(callback, value) {
  if (!callback) return;
  try {
    Promise.resolve(callback(value)).catch(() => {
    });
  } catch {
  }
}
function runTurn(connection, opts, spec, callbacks) {
  if (connection.dead || connection.active) {
    throw Object.assign(new Error(connection.dead ? "Worker closed" : "Worker busy"), { preSubmission: true });
  }
  const done = Promise.withResolvers();
  const commands = /* @__PURE__ */ new Set();
  const paths = /* @__PURE__ */ new Set();
  const errors = [];
  let threadId = null;
  let turnId = null;
  let finalText = "";
  let usage = null;
  let submitted = false;
  let finished = false;
  let timedOut = false;
  let interrupted = false;
  let interruptReason = null;
  let timeout;
  let grace;
  function finish(status, error) {
    if (finished) return;
    finished = true;
    clearTimeout(timeout);
    clearTimeout(grace);
    connection.active = null;
    connection.cancelPending();
    if (!submitted) {
      done.reject(Object.assign(error || incompatible("No turn submitted"), { preSubmission: true }));
      return;
    }
    if (error?.message) errors.push(error.message);
    done.resolve({
      ok: status === "completed" && !interrupted && !connection.dead,
      status,
      threadId,
      turnId,
      finalText,
      commands_run: [...commands],
      diffPaths: [...paths],
      usage,
      error_messages: errors,
      preSubmission: false,
      timedOut,
      interrupted,
      interruptReason,
      workerDied: connection.dead
    });
  }
  async function steer(text, expectedTurnId) {
    if (expectedTurnId && expectedTurnId !== turnId) {
      return { ok: false, code: "turn_id_mismatch", activeTurnId: turnId };
    }
    if (finished || interrupted) return { ok: false, code: "steer_failed", message: "Turn inactive" };
    try {
      await connection.request("turn/steer", { threadId, expectedTurnId: turnId, input: textInput(text) });
      return { ok: true, turnId };
    } catch (error) {
      return { ok: false, code: "steer_failed", message: error.message };
    }
  }
  function interrupt(reason = "interrupted") {
    if (finished || interrupted) return done.promise;
    interrupted = true;
    interruptReason = reason;
    const forceClose = () => connection.close(new Error("Turn interruption timed out"));
    if (!turnId) {
      void forceClose();
    } else {
      grace = setTimeout(forceClose, opts.interruptGraceMs ?? 2500);
      void connection.request("turn/interrupt", { threadId, turnId }).catch((error) => {
        if (!finished) errors.push(error.message);
      });
    }
    return done.promise;
  }
  function activate(id) {
    if (finished || turnId || !id) return;
    turnId = id;
    notify(callbacks.onTurnActive, { threadId, turnId, steer, interrupt });
  }
  function onNotification(event, params) {
    if (threadId && event.threadId && event.threadId !== threadId) return;
    if (turnId && event.turnId && event.turnId !== turnId) return;
    if (!submitted && /^(turn|item)\//.test(event.method)) return;
    const { method, itemType } = event;
    if (method === "turn/started") activate(event.turnId);
    if (event.command) commands.add(event.command);
    for (const file of event.diffPaths || event.filePaths || []) paths.add(file);
    if (event.usage) usage = { ...event.usage };
    if (method === "error" && event.message) errors.push(event.message);
    if (method === "item/completed") {
      if (itemType === "agentMessage") finalText = stringField(params.item.text) || "";
      if (itemType === "commandExecution") notify(callbacks.onCommandCompleted, event);
    }
    if (method === "turn/completed") {
      turnId ||= event.turnId;
      const message = stringField(params?.turn?.error?.message);
      if (message) errors.push(message);
      finish(event.turnStatus || "failed");
    }
    notify(callbacks.onEvent, event);
  }
  connection.active = {
    onNotification,
    onServerRequest: callbacks.onServerRequest,
    onDeath: (error) => finish("failed", error)
  };
  const timeoutMs = spec.timeoutMs ?? opts.timeoutMs;
  if (timeoutMs > 0) {
    timeout = setTimeout(() => {
      timedOut = true;
      void interrupt("timeout");
    }, timeoutMs);
  }
  async function submit() {
    const thread = spec.resumeThreadId ? await connection.request("thread/resume", { threadId: spec.resumeThreadId }) : await connection.request("thread/start", {
      cwd: spec.cwd,
      ephemeral: Boolean(spec.ephemeral),
      model: spec.model || null,
      modelProvider: spec.providerId || null,
      sandbox: spec.sandbox || "read-only",
      approvalPolicy: "never",
      approvalsReviewer: "user"
    });
    if (finished) return;
    threadId = stringField(thread?.thread?.id) || spec.resumeThreadId;
    if (!threadId) throw incompatible("Missing thread ID");
    await connection.request(
      "turn/start",
      turnParams(spec, threadId),
      (value) => {
        submitted = value;
      },
      (result) => activate(stringField(result?.turn?.id))
    );
  }
  void submit().catch((error) => {
    if (finished) return;
    if (submitted && turnId && error.timedOut) return;
    finish("failed", error);
    void connection.close();
  });
  return done.promise;
}
async function createCodexAppWorker(opts = {}) {
  let connection;
  try {
    const child = spawnServer(opts);
    connection = connect(child, opts);
    const init = await connection.request("initialize", {
      clientInfo: { name: "codex-client", version: "1.0.0" },
      capabilities: { experimentalApi: true }
    });
    if (!init || typeof init !== "object") throw incompatible("Invalid initialize response");
    connection.write({ method: "initialized", params: {} });
    if (connection.dead) throw incompatible("App server exited during initialization");
    return {
      pid: child.pid,
      isHealthy: () => !connection.dead,
      runTurn: async (spec, callbacks = {}) => runTurn(connection, opts, spec, callbacks),
      close: () => connection.close()
    };
  } catch (error) {
    await connection?.close();
    throw Object.assign(error, { preSubmission: true, code: error.code || "app_server_incompatible" });
  }
}
function createCodexAppPool(opts = {}) {
  const { maxWorkers = 2, idleTtlMs = 6e5 } = opts;
  const entries = /* @__PURE__ */ new Set();
  const closing = /* @__PURE__ */ new Set();
  let closed = false;
  function retire(entry) {
    clearTimeout(entry.timer);
    entries.delete(entry);
    const task = entry.worker ? entry.worker.close() : entry.ready.then((worker) => worker.close(), () => {
    });
    closing.add(task);
    return task.finally(() => closing.delete(task));
  }
  async function acquire({ configFingerprint = "" } = {}) {
    if (closed) throw Object.assign(new Error("Pool closed"), { code: "pool_closed", preSubmission: true });
    let selected;
    for (const entry of entries) {
      if (entry.configFingerprint !== configFingerprint || entry.worker && !entry.worker.isHealthy()) {
        if (entry.busy) entry.drain = true;
        else void retire(entry);
      } else if (!entry.busy) {
        selected ||= entry;
      }
    }
    if (selected) {
      clearTimeout(selected.timer);
      selected.busy = true;
    } else {
      if (entries.size >= maxWorkers) {
        throw Object.assign(new Error("All workers busy"), { code: "pool_exhausted", preSubmission: true });
      }
      selected = { configFingerprint, busy: true, ready: createCodexAppWorker(opts) };
      entries.add(selected);
      try {
        selected.worker = await selected.ready;
      } catch (error) {
        entries.delete(selected);
        throw error;
      }
      if (closed) throw Object.assign(new Error("Pool closed"), { code: "pool_closed", preSubmission: true });
    }
    let released = false;
    function release() {
      if (released || closed) return;
      released = true;
      selected.busy = false;
      if (selected.drain || !selected.worker.isHealthy()) return retire(selected);
      selected.timer = setTimeout(() => retire(selected), idleTtlMs);
      selected.timer.unref?.();
    }
    return { worker: selected.worker, release };
  }
  async function closeAll() {
    closed = true;
    for (const entry of entries) void retire(entry);
    await Promise.all(closing);
  }
  return { acquire, closeAll };
}

// core/shared/codex-lease.mjs
import { createHash as createHash2, randomUUID } from "node:crypto";
import fs5 from "node:fs";
import os3 from "node:os";
import path4 from "node:path";
function normalizeRoot(root, platform = process.platform) {
  if (typeof root !== "string" || !root) throw new TypeError("Missing worktree root");
  const windows = platform === "win32" || /^[a-z]:[\\/]/i.test(root);
  const key = windows ? root.replaceAll("\\", "/").toLowerCase() : root;
  if (windows && /^[a-z]:\/+$/i.test(key)) return key.slice(0, 3);
  return key.replace(/\/+$/, "") || "/";
}
function resolveWorktreeLeasePath(worktreeRoot, opts = {}) {
  const key = normalizeRoot(worktreeRoot, opts.platform);
  const hash = createHash2("sha256").update(key).digest("hex").slice(0, 24);
  const state = opts.stateDir || path4.join(opts.homeDir || os3.homedir(), ".gemini", "antigravity", "anti-claude");
  return path4.join(opts.locksDir || path4.join(state, "codex-leases"), `${hash}.lease.json`);
}
function snapshot(leasePath, fsImpl) {
  let raw;
  try {
    raw = fsImpl.readFileSync(leasePath);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  let holder = null;
  try {
    const parsed = JSON.parse(raw.toString("utf8"));
    if (parsed?.leaseId && Number.isInteger(parsed.pid)) holder = parsed;
  } catch {
  }
  return { raw, holder };
}
function pastWriteGrace(leasePath, fsImpl) {
  try {
    return Date.now() - fsImpl.statSync(leasePath).mtimeMs > 250;
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
}
function isStale(leasePath, holder, pid, opts) {
  if (!holder) return pastWriteGrace(leasePath, opts.fsImpl || fs5);
  const acquired = typeof holder.acquiredAt === "number" ? holder.acquiredAt : Date.parse(holder.acquiredAt);
  if (Date.now() - acquired > (opts.staleMaxAgeMs ?? 6 * 36e5)) return true;
  const isPidAlive = opts.isPidAlive || defaultIsPidAlive;
  return holder.pid !== pid && !isPidAlive(holder.pid);
}
function removeObserved(leasePath, observed, fsImpl) {
  const generation = createHash2("sha256").update(observed.raw).digest("hex").slice(0, 24);
  const guard = `${leasePath}.${generation}.removing`;
  try {
    fsImpl.mkdirSync(guard, { mode: 448 });
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
  try {
    const current = snapshot(leasePath, fsImpl);
    if (!current || !current.raw.equals(observed.raw)) return false;
    if (!current.holder && !pastWriteGrace(leasePath, fsImpl)) return false;
    fsImpl.unlinkSync(leasePath);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  } finally {
    fsImpl.rmdirSync(guard);
  }
}
function acquireWorktreeLease(worktreeRoot, meta = {}, opts = {}) {
  const fsImpl = opts.fsImpl || fs5;
  const leasePath = resolveWorktreeLeasePath(worktreeRoot, opts);
  const { jobId = null, instanceId = null, pid = process.pid, mode = "exec" } = meta;
  const leaseId = randomUUID();
  const record = {
    schema: 1,
    leaseId,
    worktreeRoot,
    normalizedKey: normalizeRoot(worktreeRoot, opts.platform),
    jobId,
    instanceId,
    pid,
    mode,
    acquiredAt: Date.now()
  };
  fsImpl.mkdirSync(path4.dirname(leasePath), { recursive: true, mode: 448 });
  for (let attempt = 0; ; attempt++) {
    try {
      fsImpl.writeFileSync(leasePath, JSON.stringify(record), { flag: "wx", mode: 384 });
      const release = () => releaseWorktreeLease(worktreeRoot, { leaseId }, opts);
      return { ok: true, leaseId, leasePath, record, release };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const observed = snapshot(leasePath, fsImpl);
    const holder = observed?.holder ?? null;
    if (attempt || observed && !isStale(leasePath, holder, pid, opts)) {
      return { ok: false, code: "worktree_busy", holder, leasePath };
    }
    if (observed) removeObserved(leasePath, observed, fsImpl);
  }
}
function releaseWorktreeLease(worktreeRoot, match = {}, opts = {}) {
  const fsImpl = opts.fsImpl || fs5;
  const leasePath = resolveWorktreeLeasePath(worktreeRoot, opts);
  const observed = snapshot(leasePath, fsImpl);
  const holder = observed?.holder;
  const matches = holder && (match.leaseId !== void 0 ? holder.leaseId === match.leaseId : match.jobId != null && holder.jobId === match.jobId && holder.pid === match.pid);
  return { released: !!matches && removeObserved(leasePath, observed, fsImpl), leasePath };
}

// core/shared/codex-ipc.mjs
import crypto from "node:crypto";
import fs6 from "node:fs";
import net from "node:net";
import os4 from "node:os";
import path5 from "node:path";
var MAX_CODEX_IPC_LINE_BYTES = 256 * 1024;
var isCodexWindowsNamedPipe = (p) => typeof p === "string" && p.startsWith("\\\\.\\pipe\\");
function resolveCodexMcpIpcPaths({ stateDir, homeDir, env = process.env, platform = process.platform } = {}) {
  const baseState = stateDir || typeof env?.AGY_STUDIO_STATE_DIR === "string" && env.AGY_STUDIO_STATE_DIR.trim() || path5.join(homeDir || os4.homedir(), ".gemini", "antigravity", "anti-claude");
  const resolvedDir = path5.resolve(baseState);
  const tokenPath = path5.join(resolvedDir, "codex-mcp-ipc.token");
  const rawOverride = typeof env?.AGY_CODEX_MCP_SOCK === "string" ? env.AGY_CODEX_MCP_SOCK.trim() : "";
  if (isCodexWindowsNamedPipe(rawOverride)) return { stateDir: resolvedDir, sockPath: rawOverride, tokenPath };
  const override = rawOverride && path5.resolve(rawOverride);
  if (platform === "win32") {
    const hash16 = crypto.createHash("sha256").update(override || resolvedDir).digest("hex").slice(0, 16);
    return { stateDir: resolvedDir, sockPath: `\\\\.\\pipe\\agy-cdx-mcp-${hash16}`, tokenPath };
  }
  if (override) return { stateDir: resolvedDir, sockPath: override, tokenPath };
  const candidate = path5.join(resolvedDir, "codex-mcp.sock");
  if (Buffer.byteLength(candidate, "utf8") > 95) {
    const hash12 = crypto.createHash("sha256").update(resolvedDir).digest("hex").slice(0, 12);
    return { stateDir: resolvedDir, sockPath: path5.join(os4.tmpdir(), `agy-cdx-${hash12}`, "m.sock"), tokenPath };
  }
  return { stateDir: resolvedDir, sockPath: candidate, tokenPath };
}
function createCodexMcpIpcClient({
  instanceId = `mcp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
  onControlCommand = null,
  fsImpl = fs6,
  netImpl = net,
  ...pathOpts
} = {}) {
  const { sockPath, tokenPath } = resolveCodexMcpIpcPaths(pathOpts);
  let socket = null, connecting = false, closed = false, lastSnapshotGetter = null;
  const pendingFrames = [];
  const readToken = () => {
    try {
      return fsImpl.existsSync(tokenPath) ? String(fsImpl.readFileSync(tokenPath, "utf8") || "").trim() : "";
    } catch {
      return "";
    }
  };
  const sendRaw = (obj) => {
    if (!socket || socket.destroyed || !socket.writable) return false;
    try {
      socket.write(`${JSON.stringify(obj)}
`);
      return true;
    } catch {
      return false;
    }
  };
  const handleLine = (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg?.type !== "control" || typeof onControlCommand !== "function") return;
    const reqId = msg.reqId;
    Promise.resolve().then(() => onControlCommand(msg)).then(
      (res) => {
        if (reqId) sendRaw({ type: "control_reply", reqId, instanceId, ...res && typeof res === "object" ? res : { ok: Boolean(res) } });
      },
      (err) => {
        if (reqId) sendRaw({ type: "control_reply", reqId, instanceId, ok: false, code: "control_error", message: String(err?.message || err) });
      }
    );
  };
  function ensureConnected() {
    if (closed || connecting || socket && !socket.destroyed) return;
    const token = readToken();
    if (!token) return;
    if (!isCodexWindowsNamedPipe(sockPath)) {
      try {
        if (!fsImpl.existsSync(sockPath)) return;
      } catch {
        return;
      }
    }
    connecting = true;
    let client;
    try {
      client = netImpl.createConnection(sockPath);
    } catch {
      connecting = false;
      return;
    }
    client.unref?.();
    let buf = "";
    client.once("connect", () => {
      connecting = false;
      socket = client;
      sendRaw({ type: "hello", token, instanceId, pid: process.pid });
      const snap = typeof lastSnapshotGetter === "function" ? lastSnapshotGetter() : null;
      if (Array.isArray(snap)) for (const j of snap) sendRaw({ type: "job_update", instanceId, job: j });
      while (pendingFrames.length > 0) sendRaw(pendingFrames.shift());
    });
    client.on("data", (chunk) => {
      buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (buf.length > MAX_CODEX_IPC_LINE_BYTES) {
        buf = "";
        client.destroy();
        return;
      }
      const parts = buf.split("\n");
      buf = parts.pop() || "";
      for (const p of parts) if (p.trim()) handleLine(p.trim());
    });
    const reset = () => {
      connecting = false;
      if (socket === client) socket = null;
    };
    client.on("error", reset);
    client.on("close", reset);
  }
  return {
    instanceId,
    setSnapshotProvider: (fn) => {
      lastSnapshotGetter = fn;
    },
    ensureConnected,
    publishJobUpdate(jobSnapshot) {
      if (closed || !jobSnapshot) return;
      const frame = { type: "job_update", instanceId, job: jobSnapshot };
      if (sendRaw(frame)) return;
      if (pendingFrames.length >= 32) pendingFrames.shift();
      pendingFrames.push(frame);
      ensureConnected();
    },
    close() {
      closed = true;
      pendingFrames.length = 0;
      if (socket && !socket.destroyed) {
        try {
          socket.destroy();
        } catch {
        }
      }
      socket = null;
    }
  };
}
export {
  DEFAULT_KILL_GRACE_MS,
  PROTECTED_BRANCH_RE,
  PROTECTED_PATH_PATTERNS,
  acquireWorktreeLease,
  canonicalizeMaybeMissingPath,
  classifyCodexTransport,
  computeCodexConfigFingerprint,
  createCodexAppPool,
  createCodexMcpIpcClient,
  defaultIsPidAlive,
  evaluateRepoAccess,
  evaluateWorktreeIsolation,
  isCodexExecEnabled,
  isOfficialOpenAiHost,
  isPathWithin,
  isProtectedPath,
  killProcessTree,
  loadAllowedRepos,
  normalizeAppServerTokenUsage,
  parseCodexConfigToml,
  probeCodexAuthStatus,
  probeOfficialCodexQuota,
  readCodexConfig,
  redactMaskedOutput,
  resolveCodexExecutable,
  resolveCodexMcpIpcPaths,
  resolveCodexSpawnSpec,
  resolvePolicyPaths,
  summarizeCodexTelemetry,
  validateOwnedFiles
};
