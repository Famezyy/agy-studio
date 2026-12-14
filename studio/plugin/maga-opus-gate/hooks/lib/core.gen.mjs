// @generated from core/shared@1f3fdb1d405bdc113d829428f4694fb8e9987979 DO NOT EDIT
// core/shared/git-paths.mjs
import fs2 from "node:fs";
import os from "node:os";
import path from "node:path";

// core/shared/fs-atomic.mjs
import fs from "node:fs";
function readJsonSafe(filePath, fallback = null, fsImpl = fs) {
  try {
    return filePath ? JSON.parse(fsImpl.readFileSync(filePath, "utf8")) : fallback;
  } catch {
    return fallback;
  }
}
var RETRY_SLEEP_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;

// core/shared/git-paths.mjs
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
var realpathNative = fs2.realpathSync.native || fs2.realpathSync;
function getRealPathPreserveCase(p) {
  const resolved = path.resolve(String(p || ""));
  try {
    return realpathNative(resolved);
  } catch {
    return resolved;
  }
}
function normalizePolicyKey(p) {
  return gitPathKey(getRealPathPreserveCase(p), process.platform);
}
var LOCK_SLEEP_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;
var SHARED_DOT_AGENTS_LINK_DIRS = Object.freeze([".agents/rules", ".agents/memory"]);
function gitPathKey(value, platform) {
  const key = value.replace(/\\/g, "/");
  return platform === "win32" || platform === "darwin" ? key.toLowerCase() : key.replace(/^[A-Z]:(?=\/)/, (letter) => letter.toLowerCase());
}
function inspectGitMarkerNoSpawn(startDir, { stopAtHome = false, homeDir = "", fsImpl = fs2, platform = process.platform, maxDepth = 20 } = {}) {
  if (!startDir || typeof startDir !== "string") return { state: "none", roots: null };
  const pathMod = platform === "win32" ? path.win32 : path;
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

// core/shared/repo-profile.mjs
var VALID_WORKFLOW_MODES = Object.freeze(["observe", "protect-main", "worktree-only"]);
var VALID_REVIEW_GATES = Object.freeze(["inherit", "off", "semi", "auto"]);
var VALID_REVIEW_GATE_SET = new Set(VALID_REVIEW_GATES);
var VALID_SHELL_LOCK_GATES = Object.freeze(["hook", "launcher"]);
var VALID_SHELL_LOCK_GATE_SET = new Set(VALID_SHELL_LOCK_GATES);
var VALID_REMOTE_KILL_GATES = Object.freeze(["guarded", "dedicated"]);
var VALID_REMOTE_KILL_GATE_SET = new Set(VALID_REMOTE_KILL_GATES);
var LEGACY_PROFILE_MODES = Object.freeze({
  "live-daemon": "worktree-only",
  "app-repo": "protect-main",
  "research-cluster": "observe"
});
function resolveProjectMode(entry, fallbackMode = "observe") {
  if (VALID_WORKFLOW_MODES.includes(entry?.mode)) return entry.mode;
  const profile = typeof entry?.profile === "string" ? entry.profile.trim() : "";
  return Object.hasOwn(LEGACY_PROFILE_MODES, profile) ? LEGACY_PROFILE_MODES[profile] : fallbackMode;
}
function sanitizeProjectGates(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  if (typeof raw.review === "string" && VALID_REVIEW_GATE_SET.has(raw.review.trim())) {
    out.review = raw.review.trim();
  }
  if (typeof raw.shellLocks === "string" && VALID_SHELL_LOCK_GATE_SET.has(raw.shellLocks.trim())) {
    out.shellLocks = raw.shellLocks.trim();
  }
  if (typeof raw.remoteKill === "string" && VALID_REMOTE_KILL_GATE_SET.has(raw.remoteKill.trim())) {
    out.remoteKill = raw.remoteKill.trim();
  }
  return Object.keys(out).length > 0 ? out : null;
}
function resolveProjectGates(entry, mode = resolveProjectMode(entry)) {
  const explicit = sanitizeProjectGates(entry?.gates);
  let review = explicit?.review;
  const reviewSource = typeof entry?.gates?.reviewSource === "string" ? entry.gates.reviewSource.trim() : "";
  const overrideReason = typeof entry?.overrideReason === "string" ? entry.overrideReason.trim() : "";
  const legacyAutomaticReview = reviewSource === "auto" || !reviewSource && review === "semi" && /^evolution:/i.test(overrideReason);
  if (legacyAutomaticReview && (review === "semi" || review === "auto")) {
    review = "inherit";
  }
  const observingProject = Boolean(entry) && mode === "observe";
  return {
    review: review || (observingProject ? "off" : "inherit"),
    shellLocks: explicit?.shellLocks || (observingProject ? "launcher" : "hook"),
    remoteKill: explicit?.remoteKill || "guarded"
  };
}
function resolveEntryRootKey(key, entry) {
  if (entry && typeof entry === "object" && typeof entry.displayRoot === "string" && entry.displayRoot.trim()) {
    return normalizePolicyKey(getRealPathPreserveCase(entry.displayRoot.trim()));
  }
  const normKey = normalizePolicyKey(key);
  if (normKey.endsWith("/.git")) {
    return normKey.slice(0, -"/.git".length);
  }
  return normKey;
}
function findMatchingProjectEntry(projects, { commonDirKey = "", mainRoot = "" } = {}) {
  if (!projects || typeof projects !== "object") {
    return { entry: null, source: "default" };
  }
  const normMain = mainRoot ? normalizePolicyKey(mainRoot) : "";
  if (commonDirKey && projects[commonDirKey]) {
    return { entry: projects[commonDirKey], source: "project" };
  }
  if (normMain && projects[normMain]) {
    return { entry: projects[normMain], source: "project" };
  }
  for (const [k, entry] of Object.entries(projects)) {
    if (!entry || typeof entry !== "object") continue;
    const ck = normalizePolicyKey(k);
    if (commonDirKey && ck === commonDirKey || normMain && ck === normMain) {
      return { entry, source: "project" };
    }
    if (normMain && entry.displayRoot && normalizePolicyKey(getRealPathPreserveCase(entry.displayRoot)) === normMain) {
      return { entry, source: "project" };
    }
  }
  let bestEntry = null;
  let bestDepthLen = -1;
  for (const [k, entry] of Object.entries(projects)) {
    if (!entry || typeof entry !== "object") continue;
    const normEntryKey = normalizePolicyKey(k);
    if (commonDirKey && normEntryKey && commonDirKey.startsWith(`${normEntryKey}/modules/`)) {
      if (normEntryKey.length > bestDepthLen) {
        bestEntry = entry;
        bestDepthLen = normEntryKey.length;
      }
      continue;
    }
    const entryRoot = resolveEntryRootKey(k, entry);
    if (normMain && entryRoot && entryRoot.length > 1 && normMain !== entryRoot && normMain.startsWith(`${entryRoot}/`)) {
      if (entryRoot.length > bestDepthLen) {
        bestEntry = entry;
        bestDepthLen = entryRoot.length;
      }
    }
  }
  if (bestEntry) {
    return { entry: bestEntry, source: "ancestor" };
  }
  return { entry: null, source: "default" };
}

// core/shared/cid.mjs
import { createHash } from "node:crypto";
function sha1Short(text, n = 12) {
  return createHash("sha1").update(String(text ?? "")).digest("hex").slice(0, n);
}

// core/shared/proto-wire.mjs
function parseProtoFields(buf) {
  const out = /* @__PURE__ */ new Map();
  if (!buf) return out;
  const bytes = buf instanceof Uint8Array ? buf : Buffer.from(buf);
  const len = bytes.length;
  let pos = 0;
  const readVarint = () => {
    let result = 0;
    let shift = 0;
    while (pos < len) {
      const b = bytes[pos++];
      result += (b & 127) * Math.pow(2, shift);
      if ((b & 128) === 0) return result;
      shift += 7;
      if (shift > 53) {
        while (pos < len && (bytes[pos++] & 128) !== 0) {
        }
        return result;
      }
    }
    return result;
  };
  while (pos < len) {
    const tag = readVarint();
    if (!tag) break;
    const fieldNo = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (wireType === 0) {
      let arr = out.get(fieldNo);
      if (!arr) {
        arr = [];
        out.set(fieldNo, arr);
      }
      arr.push(readVarint());
    } else if (wireType === 1) {
      if (pos + 8 > len) break;
      pos += 8;
    } else if (wireType === 2) {
      const subLen = readVarint();
      if (subLen < 0 || pos + subLen > len) break;
      let arr = out.get(fieldNo);
      if (!arr) {
        arr = [];
        out.set(fieldNo, arr);
      }
      arr.push(bytes.subarray(pos, pos + subLen));
      pos += subLen;
    } else if (wireType === 5) {
      if (pos + 4 > len) break;
      pos += 4;
    } else {
      break;
    }
  }
  return out;
}
function parseProtoFieldsLast(buf) {
  const out = /* @__PURE__ */ new Map();
  for (const [fieldNo, vals] of parseProtoFields(buf).entries()) {
    if (vals.length > 0) out.set(fieldNo, vals[vals.length - 1]);
  }
  return out;
}

// core/shared/shell-parser.mjs
import os2 from "node:os";
import path2 from "node:path";
var ENV_ASSIGNMENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
var VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
var GIT_GLOBAL_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env"
]);
function expandHome(inputPath, homeDir) {
  if (!inputPath || typeof inputPath !== "string") return inputPath;
  if (inputPath === "~") return homeDir ?? os2.homedir();
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path2.join(homeDir ?? os2.homedir(), inputPath.slice(2));
  }
  return inputPath;
}
function splitShellSegmentsWithOffsets(commandLine, platform = process.platform, mode = "workflow") {
  if (!commandLine || typeof commandLine !== "string") return [];
  const escape = platform === "win32" ? "`" : "\\";
  const workflow = mode === "workflow";
  const evidence = mode === "evidence";
  const spans = mode === "statements" || mode === "pipeline";
  const segments = [];
  let start = 0, sepBefore = "", quote = "", commentAt = -1;
  function flush(end, sepAfter, width = sepAfter.length) {
    const raw = commandLine.slice(start, commentAt < 0 ? end : commentAt);
    const text = spans ? raw : raw.trim();
    if (text || spans || evidence && sepAfter) segments.push({ text, sepBefore, sepAfter, start, end });
    start = end + width;
    sepBefore = sepAfter;
    commentAt = -1;
  }
  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i], next = commandLine[i + 1], prev = commandLine[i - 1];
    if (ch === escape && quote !== "'") {
      i += workflow && escape === "\\" && next === "\r" && commandLine[i + 2] === "\n" ? 2 : 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (workflow && ch === "#" && (!i || /[\s;|&()]/.test(prev))) {
      commentAt = i;
      while (i + 1 < commandLine.length && !/[\r\n]/.test(commandLine[i + 1])) i += 1;
      continue;
    }
    if (mode === "pipeline") {
      if (ch === "|") flush(i, "|");
      continue;
    }
    if (mode === "landing" && "(){}".includes(ch)) {
      flush(i, ch);
    } else if (ch === ";" || ch === "\n" || !evidence && ch === "\r") {
      flush(i, ";");
    } else if ((ch === "&" || ch === "|") && next === ch) {
      flush(i, ch + ch);
      i += 1;
    } else if (mode !== "statements") {
      if (workflow && ch === ">" && next === "|") i += 1;
      else if (ch === "&" && prev !== ">" && (evidence || prev !== "<") && next !== ">") flush(i, "&");
      else if (ch === "|") {
        const combined = workflow && next === "&";
        flush(i, "|", combined ? 2 : 1);
        if (combined) i += 1;
      }
    }
  }
  flush(commandLine.length, "");
  return segments;
}
function splitTopStatements(command) {
  return splitShellSegmentsWithOffsets(String(command || ""), "linux", "statements").map(({ text }) => text.trim()).filter(Boolean);
}
function splitPipelineStages(statement) {
  return splitShellSegmentsWithOffsets(String(statement || ""), "linux", "pipeline").map(({ text }) => text.trim()).filter(Boolean);
}
function tryExpandDollar(segment, idx, shellVars) {
  if (!shellVars || shellVars.size === 0) return null;
  const next = segment[idx + 1];
  if (!next || next === "(" || next === "`") return null;
  if (next === "{") {
    const closeIdx = segment.indexOf("}", idx + 2);
    if (closeIdx === -1) return null;
    const inner = segment.slice(idx + 2, closeIdx);
    if (!VAR_NAME_RE.test(inner) || !shellVars.has(inner)) return null;
    return { value: shellVars.get(inner), nextIndex: closeIdx };
  }
  if (!/[A-Za-z_]/.test(next)) return null;
  let end = idx + 2;
  while (end < segment.length && /[A-Za-z0-9_]/.test(segment[end])) {
    end += 1;
  }
  const name = segment.slice(idx + 1, end);
  if (!shellVars.has(name)) return null;
  return { value: shellVars.get(name), nextIndex: end - 1 };
}
function tokenizeSegment(segment, shellVars = null, platform = process.platform, literal = false) {
  if (!segment || typeof segment !== "string") return [];
  const isWin = platform === "win32";
  const tokens = [];
  let current = "";
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  const pushToken = () => {
    if (hasToken) {
      tokens.push(current);
      current = "";
      hasToken = false;
    }
  };
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (escaped) {
      current += ch;
      hasToken = true;
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
        hasToken = true;
      }
      continue;
    }
    if (inDouble) {
      if (!isWin && ch === "\\") {
        const next = segment[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`" || literal && next === "\n") {
          escaped = true;
        } else if (next === "\n") {
          i += 1;
        } else if (!literal && next === "\r" && segment[i + 2] === "\n") {
          i += 2;
        } else {
          current += ch;
          hasToken = true;
        }
        continue;
      }
      if (isWin && ch === "`") {
        const next = segment[i + 1];
        if (literal && next || next === '"' || next === "`" || next === "$") {
          escaped = true;
        } else {
          current += ch;
          hasToken = true;
        }
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      } else if (ch === "$") {
        const exp = tryExpandDollar(segment, i, shellVars);
        if (exp) {
          current += exp.value;
          i = exp.nextIndex;
        } else {
          current += ch;
        }
        hasToken = true;
      } else {
        current += ch;
        hasToken = true;
      }
      continue;
    }
    if (!isWin && ch === "\\") {
      if (!literal && segment[i + 1] === "\n") {
        i += 1;
        continue;
      }
      if (!literal && segment[i + 1] === "\r" && segment[i + 2] === "\n") {
        i += 2;
        continue;
      }
      escaped = true;
      hasToken = true;
      continue;
    }
    if (isWin && ch === "`") {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (ch === "$") {
      const exp = tryExpandDollar(segment, i, shellVars);
      if (exp) {
        current += exp.value;
        i = exp.nextIndex;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (escaped) {
    current += isWin ? "`" : "\\";
    hasToken = true;
  }
  pushToken();
  return tokens;
}
function tokenizeSimpleShell(segment, platform = "linux") {
  return tokenizeSegment(String(segment || ""), null, platform, true);
}
function resolveDirectoryChange(cmdTokens, currentDir, prevDir, { platform = process.platform, expandTarget = expandHome, landing = false } = {}) {
  if (!Array.isArray(cmdTokens) || cmdTokens.length === 0) return null;
  const isWin = platform === "win32";
  const cmdHeadLower = isWin ? String(cmdTokens[0] || "").toLowerCase() : String(cmdTokens[0] || "");
  const isDirCmd = cmdHeadLower === "cd" || landing && cmdHeadLower === "pushd" || isWin && (cmdHeadLower === "set-location" || cmdHeadLower === "sl" || cmdHeadLower === "chdir" || cmdHeadLower === "push-location" || cmdHeadLower === "pushd");
  if (!isDirCmd) return null;
  if (landing) {
    let target = "";
    for (let i = 1; i < cmdTokens.length; i += 1) {
      const arg = cmdTokens[i];
      if (arg === "--" && i + 1 < cmdTokens.length) {
        target = cmdTokens[i + 1];
        break;
      }
      if (isWin && /^-(?:literal)?path:/i.test(arg)) {
        target = arg.slice(arg.indexOf(":") + 1);
        break;
      }
      if (isWin && /^\/d$/i.test(arg)) continue;
      if (!arg.startsWith("-")) {
        target = arg;
        break;
      }
    }
    return { nextDir: resolveCdTarget(currentDir, target, platform), prevDir: currentDir };
  }
  let argIdx = 1;
  if (cmdTokens[argIdx] === "--") argIdx += 1;
  if (isWin) {
    while (argIdx < cmdTokens.length) {
      const flagLower = String(cmdTokens[argIdx] || "").toLowerCase();
      if (flagLower === "/d" || flagLower === "-path" || flagLower === "-literalpath") {
        argIdx += 1;
        continue;
      }
      break;
    }
    if (cmdTokens[argIdx] === "--") argIdx += 1;
  }
  const rawTarget = cmdTokens[argIdx];
  let nextDir = currentDir;
  if (!rawTarget) {
    nextDir = os2.homedir();
  } else if (rawTarget === "-") {
    nextDir = prevDir;
  } else {
    nextDir = resolveDirForPlatform(currentDir, rawTarget, isWin, expandTarget);
  }
  return { nextDir, prevDir: currentDir };
}
function resolveDirForPlatform(baseDir, rawTarget, isWin, expandTarget = expandHome) {
  const expanded = expandTarget(rawTarget);
  if (isWin && /^[A-Za-z]:$/.test(expanded)) return `${expanded}\\`;
  if (isWin && /^[A-Za-z]:[\\/]/.test(expanded)) return path2.win32.normalize(expanded);
  if (isWin && /^[A-Za-z]:[\\/]/.test(String(baseDir || ""))) {
    return path2.win32.resolve(baseDir, expanded);
  }
  return path2.resolve(baseDir, expanded);
}
function parseGitArguments(tokens, cwd, platform, { landing = false } = {}) {
  let targetDir = cwd;
  let i = 1;
  for (; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!landing && tok === "--") {
      i += 1;
      break;
    }
    if (!tok.startsWith("-") || !landing && tok === "-") break;
    let dir;
    if ((tok === "-C" || tok === "--work-tree") && i + 1 < tokens.length) dir = tokens[++i];
    else if (tok.startsWith("-C") && tok.length > 2) dir = tok.slice(2);
    else if (tok.startsWith("--work-tree=")) dir = tok.slice("--work-tree=".length) || void 0;
    else if ((GIT_GLOBAL_VALUE_FLAGS.has(tok) || landing && tok === "--exec-path") && i + 1 < tokens.length) i += 1;
    if (dir !== void 0) {
      targetDir = landing ? resolveCdTarget(cwd, dir, platform) : resolveDirForPlatform(targetDir, dir, platform === "win32");
    }
  }
  const subcommand = tokens[i] || "";
  return { targetDir, subcommand, subArgs: subcommand ? tokens.slice(i + 1) : [] };
}
function resolveCdTarget(baseDir, rawTarget, platform = process.platform) {
  const target = String(rawTarget || "").trim();
  if (!target || target === "-") return baseDir;
  return resolveDirForPlatform(baseDir || process.cwd(), target, platform === "win32");
}
var SSH_VALUE_FLAGS = new Set([
  "B",
  "b",
  "c",
  "D",
  "E",
  "e",
  "F",
  "I",
  "i",
  "J",
  "L",
  "l",
  "m",
  "O",
  "o",
  "p",
  "Q",
  "R",
  "S",
  "W",
  "w"
].map((ch) => "-" + ch));
function dollarParenClose(src, start, isWin) {
  let depth = 1, quote = "";
  for (let i = start + 2; i < src.length; i += 1) {
    const ch = src[i];
    if (!isWin && ch === "\\" && quote !== "'") i += 1;
    else if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")" && --depth === 0) return i;
  }
  return src.length;
}
function scanBalancedDollarParen(src, startIdx) {
  return Math.min(src.length, dollarParenClose(src, startIdx, false) + 1);
}

// core/shared/shell-remote.mjs
var MAX_UNWRAP_DEPTH = 4;
var DOCKER_EXEC_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "-e",
  "--env",
  "--env-file",
  "-w",
  "--workdir",
  "-u",
  "--user",
  "--detach-keys"
]);
var PDSH_VALUE_FLAGS = /* @__PURE__ */ new Set(["-w", "-x", "-R", "-f", "-l", "-t", "-u", "-g", "-X", "-o"]);
var XARGS_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "-a",
  "--arg-file",
  "-d",
  "--delimiter",
  "-E",
  "-I",
  "-J",
  "-L",
  "--max-lines",
  "-n",
  "--max-args",
  "-P",
  "--max-procs",
  "-R",
  "-S",
  "-s",
  "--max-chars",
  "--process-slot-var"
]);
var TIMEOUT_VALUE_FLAGS = /* @__PURE__ */ new Set(["-s", "--signal", "-k", "--kill-after"]);
var STDBUF_VALUE_FLAGS = /* @__PURE__ */ new Set(["-i", "--input", "-o", "--output", "-e", "--error"]);
var NICE_VALUE_FLAGS = /* @__PURE__ */ new Set(["-n", "--adjustment"]);
var REMOTE_EXEC_BINS = /* @__PURE__ */ new Set(["ssh", "pdsh", "clush"]);
var ENV_FLAGS = /* @__PURE__ */ new Set(["-u", "--unset", "-C", "--chdir"]);
var SUDO_FLAGS = /* @__PURE__ */ new Set(["-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-C", "-r", "-t", "-U", "-T"]);
var SIMPLE_WRAPPERS = /* @__PURE__ */ new Set(["env", "command", "nohup", "time", "setsid"]);
var SHELL_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
var REDIRECT_OPERATOR_RE = /^(?:\d*(?:>>?|<<?|<>|<<<)|&>>?)$/;
var REDIRECT_TOKEN_RE = /^(?:\d*(?:>>?&?-?|<<?-?|<>|<<<)|&>>?)/;
function valueOfWord(word) {
  return typeof word === "string" ? word : word.value;
}
function skipOptions(words, start, valueFlags, allowAssignments = false) {
  let i = start;
  while (i < words.length) {
    const flag = valueOfWord(words[i]);
    if (!flag.startsWith("-") && !(allowAssignments && SHELL_ASSIGN_RE.test(flag))) break;
    i += 1;
    if (flag === "--") break;
    if (valueFlags?.has(flag) && i < words.length) i += 1;
  }
  return i;
}
function stripShellWrappers(words, { forWait = false } = {}) {
  let i = 0;
  while (i < words.length) {
    const value = valueOfWord(words[i]);
    const raw = typeof words[i] === "string" ? value : words[i].raw;
    if (SHELL_ASSIGN_RE.test(value)) {
      i += 1;
      continue;
    }
    if (forWait && REDIRECT_TOKEN_RE.test(raw)) {
      i += REDIRECT_OPERATOR_RE.test(raw) ? 2 : 1;
      continue;
    }
    const bin = forWait ? extractBinBase(value) : shellBasename(value);
    if (SIMPLE_WRAPPERS.has(bin) || forWait && bin === "exec") {
      i = skipOptions(words, i + 1, bin === "env" ? ENV_FLAGS : null, true);
    } else if (bin === "timeout" || bin === "gtimeout") {
      i = skipOptions(words, i + 1, TIMEOUT_VALUE_FLAGS) + 1;
    } else if (bin === "sudo" || bin === "nice" || bin === "stdbuf") {
      const flags = bin === "sudo" ? SUDO_FLAGS : bin === "nice" ? NICE_VALUE_FLAGS : STDBUF_VALUE_FLAGS;
      i = skipOptions(words, i + 1, flags);
    } else break;
  }
  return words.slice(i);
}
function shellBasename(token) {
  return String(token || "").replace(/^['"]|['"]$/g, "").split(/[\\/]/).pop().toLowerCase();
}
function extractBinBase(token) {
  return shellBasename(token).replace(/\.(?:exe|cmd|bat|ps1)$/i, "");
}
function inlineStart(words, forWait) {
  if (!words.length) return -1;
  const name = valueOfWord(words[0]);
  const bin = forWait ? extractBinBase(name) : name.split(/[\\/]/).pop().replace(/\.(?:exe|cmd|bat|ps1)$/i, "").toLowerCase();
  if (!["sh", "bash", "zsh", "dash"].includes(bin)) return -1;
  for (let i = 1; i < words.length; i += 1) {
    const flag = valueOfWord(words[i]);
    if (/^-[a-z]*c$/i.test(flag) && i + 1 < words.length) return i + 1;
    if (!flag.startsWith("-")) break;
  }
  return -1;
}
function inlineShellCommand(tokens, { forWait = false } = {}) {
  const start = inlineStart(tokens, forWait);
  if (forWait) return start < 0 ? "" : tokens[start].value;
  return start < 0 ? "" : tokens.slice(start).join(" ");
}
function remoteExecCommand(words, { docker = false, forWait = false } = {}) {
  const i = docker ? skipOptions(words, 2, DOCKER_EXEC_VALUE_FLAGS) : skipOptions(words, 1, SSH_VALUE_FLAGS);
  const remote = words.slice(i + 1);
  if (!forWait) return inlineShellCommand(remote) || remote.join(" ");
  if (remote.length === 1) return remote[0].value;
  const start = inlineStart(remote, true);
  return start < 0 ? remote.map((word) => word.raw).join(" ") : remote[start].value;
}
function collectRemoteTokens(rawTokens, rawStage, out, depth) {
  if (depth > MAX_UNWRAP_DEPTH) return;
  const tokens = stripShellWrappers(rawTokens);
  if (!tokens.length) return;
  const bin = extractBinBase(tokens[0]);
  if (!bin) return;
  if (bin === "xargs") {
    const innerTokens = tokens.slice(skipOptions(tokens, 1, XARGS_VALUE_FLAGS));
    if (innerTokens.length > 0 && depth < MAX_UNWRAP_DEPTH) {
      collectRemoteTokens(innerTokens, rawStage, out, depth + 1);
      return;
    }
  }
  if (bin === "docker" && (tokens[1] || "").toLowerCase() === "exec") {
    const inner = remoteExecCommand(tokens, { docker: true });
    if (inner) collectRemoteStatements(inner, out, depth + 1);
    return;
  }
  const inlineShell = inlineShellCommand(tokens);
  if (inlineShell) {
    collectRemoteStatements(inlineShell, out, depth + 1);
    return;
  }
  out.push({ bin, tokens, raw: rawStage });
}
function collectRemoteStatements(cmdStr, out, depth) {
  if (!cmdStr || !cmdStr.trim() || depth > MAX_UNWRAP_DEPTH) return;
  for (const stmt of splitTopStatements(cmdStr)) {
    for (const stage of splitPipelineStages(stmt)) {
      collectRemoteTokens(tokenizeSimpleShell(stage), stage, out, depth);
    }
  }
}
function* shellHereInputs(line, mode) {
  let quote = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "\\" && quote !== "'") {
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (mode === "wait" && ch === "#" && (!i || /\s/.test(line[i - 1]))) break;
    if (ch !== "<" || line[i + 1] !== "<" || mode !== "landing" && line[i - 1] === "<") continue;
    if (line[i + 2] === "<") {
      if (mode === "remote") yield { rhs: line.slice(i + 3).trim() };
      continue;
    }
    const match = /^<<(-?)\s*(?:'([^']+)'|"([^"]+)"|(\\?)([A-Za-z_][A-Za-z0-9_-]*))/.exec(line.slice(i));
    if (!match || mode === "landing" && match[4]) continue;
    const end = i + match[0].length;
    yield { start: i, end, delim: match[2] || match[3] || match[5], stripTabs: match[1] === "-" };
    if (mode !== "remote") i = end - 1;
  }
}
function findUnquotedHeredocOrString(line, wantHereString = false) {
  for (const entry of shellHereInputs(line, "remote")) {
    if (wantHereString && "rhs" in entry) return entry.rhs;
    if (!wantHereString && entry.delim) return entry.delim;
  }
  return "";
}
function splitRemoteHeredocBodies(src) {
  const normalLines = [];
  const remoteBodies = [];
  let delim = "";
  let isRemote = false;
  let bodyLines = [];
  for (const line of String(src || "").split(/\r?\n/)) {
    if (delim) {
      if (line.trim() === delim) {
        if (isRemote && bodyLines.length) remoteBodies.push(bodyLines.join("\n"));
        delim = "";
        isRemote = false;
        bodyLines = [];
      } else {
        bodyLines.push(line);
      }
      continue;
    }
    normalLines.push(line);
    const openerDelim = findUnquotedHeredocOrString(line, false);
    if (openerDelim) {
      let lineIsRemote = false;
      for (const stmt of splitTopStatements(line)) {
        if (!findUnquotedHeredocOrString(stmt, false)) continue;
        for (const stage of splitPipelineStages(stmt)) {
          const tokens = stripShellWrappers(tokenizeSimpleShell(stage));
          if (tokens.length && REMOTE_EXEC_BINS.has(extractBinBase(tokens[0]))) {
            lineIsRemote = true;
            break;
          }
        }
        if (lineIsRemote) break;
      }
      delim = openerDelim;
      isRemote = lineIsRemote;
      bodyLines = [];
    }
  }
  if (delim && isRemote && bodyLines.length) {
    remoteBodies.push(bodyLines.join("\n"));
  }
  return { normalText: normalLines.join("\n"), remoteBodies };
}
function extractRemoteSubcommands(cmdLine) {
  const out = [];
  const src = String(cmdLine || "").trim();
  if (!src) return out;
  const { normalText, remoteBodies } = splitRemoteHeredocBodies(src);
  for (const stmt of splitTopStatements(normalText)) {
    for (const stage of splitPipelineStages(stmt)) {
      const tokens = stripShellWrappers(tokenizeSimpleShell(stage));
      if (!tokens.length) continue;
      const bin = extractBinBase(tokens[0]);
      if (!REMOTE_EXEC_BINS.has(bin)) continue;
      const hereStringRhs = findUnquotedHeredocOrString(stage, true);
      if (hereStringRhs) {
        const rhsTokens = tokenizeSimpleShell(hereStringRhs);
        if (rhsTokens.length) collectRemoteStatements(rhsTokens.join(" "), out, 0);
        continue;
      }
      if (bin === "ssh") {
        collectRemoteStatements(remoteExecCommand(tokens), out, 0);
      } else {
        const i = skipOptions(tokens, 1, PDSH_VALUE_FLAGS);
        collectRemoteStatements(tokens.slice(i).join(" "), out, 0);
      }
    }
  }
  for (const body of remoteBodies) {
    collectRemoteStatements(body, out, 0);
  }
  return out;
}
export {
  ENV_ASSIGNMENT_RE,
  MAX_UNWRAP_DEPTH,
  REDIRECT_OPERATOR_RE,
  REDIRECT_TOKEN_RE,
  SHELL_ASSIGN_RE,
  extractBinBase,
  extractRemoteSubcommands,
  findGitRootsNoSpawn,
  findMatchingProjectEntry,
  inlineShellCommand,
  normalizePolicyKey,
  parseGitArguments,
  parseProtoFieldsLast,
  readJsonSafe,
  remoteExecCommand,
  resolveCdTarget,
  resolveDirectoryChange,
  resolveProjectGates,
  scanBalancedDollarParen,
  sha1Short,
  shellHereInputs,
  skipOptions,
  splitPipelineStages,
  splitShellSegmentsWithOffsets,
  splitTopStatements,
  stripShellWrappers,
  tokenizeSimpleShell
};
