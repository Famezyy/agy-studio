import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  COMPUTER_TOOL_NAMES as PROTOCOL_TOOL_NAMES,
  ERROR_CODES,
  MAX_OBSERVATION_PAGE_BYTES,
  MAX_PREVIEW_IMAGE_BYTES,
  RESULT_OUTCOMES,
  measureUtf8Bytes,
} from '../../core/shared/automation-protocol.mjs';
import {
  ALLOWED_CUA_CAPABILITIES,
  FORBIDDEN_CUA_CAPABILITIES,
  MAC_SYSTEM_CUA_BINARY_PATH,
  PINNED_CUA_DRIVER_VERSION,
  buildBoundedCapabilityManifest,
  buildMacCuaLaunchAgentPlist,
  buildWinCuaScheduledTaskSpec,
  createCuaRuntimeSupervisor,
  createDefaultCuaDriverClient,
  resolveStudioCuaPaths,
  serializeCuaDriverManifest,
  verifyCuaDriverChecksum,
} from '../../core/daemon/services/automation/computer/runtime.mjs';
import { createComposedComputerAdapter } from '../../core/daemon/services/automation/index.mjs';
import {
  createWindowIdentityGuard,
  evaluateTargetGuards,
  isGovernedBrowserTarget,
  mapNormalizedToWindowPixels,
  verifyWindowContinuity,
} from '../../core/daemon/services/automation/computer/identity.mjs';
import { createComputerAdapter } from '../../core/daemon/services/automation/computer/actions.mjs';
import {
  COMPUTER_TOOLS,
  COMPUTER_TOOL_NAMES,
  validateToolCall,
} from '../../studio/plugin/maga-computer-use/mcp/tools.mjs';
import {
  createComputerMcpServer,
  dispatchJsonRpcMessage,
} from '../../studio/plugin/maga-computer-use/mcp/server.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLUGIN_DIR = path.join(REPO_ROOT, 'studio', 'plugin', 'maga-computer-use');

const withTempDir = async (fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cua-test-'));
  try { return await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};

function collectPatternStrings(schema, out = []) {
  if (!schema || typeof schema !== 'object') return out;
  if (typeof schema.pattern === 'string') out.push(schema.pattern);
  for (const val of Object.values(schema)) {
    if (Array.isArray(val)) val.forEach((item) => collectPatternStrings(item, out));
    else if (val && typeof val === 'object') collectPatternStrings(val, out);
  }
  return out;
}

describe('computer runtime supervisor (cua-driver isolation & manifests)', () => {
  it('builds macOS Aqua LaunchAgent targeting CuaDriver.app directly with KeepAlive=false and private socket', { skip: process.platform !== 'darwin' }, async () => {
    await withTempDir((tmp) => {
      const stateDir = path.join(tmp, 'state');
      const homeDir = path.join(tmp, 'home');
      const plist = buildMacCuaLaunchAgentPlist({ stateDir, homeDir });
      assert.equal(plist.config.LimitLoadToSessionType, 'Aqua');
      assert.equal(plist.config.KeepAlive, false);
      assert.equal(plist.config.RunAtLoad, false);
      assert.match(plist.config.ProgramArguments[0], /CuaDriver\.app\/Contents\/MacOS\/cua-driver$/);
      assert.ok(plist.config.ProgramArguments.includes('--socket'));
      assert.ok(plist.config.ProgramArguments.includes('--pid-file'));
      assert.notEqual(plist.config.ProgramArguments[2], '/tmp/cua-driver.sock');
      assert.match(plist.plistXml, /<key>KeepAlive<\/key>\s*<false\/>/);
      assert.throws(() => buildMacCuaLaunchAgentPlist({ stateDir, homeDir, appBinaryPath: '/Users/dev/.fnm/node-versions/v22/bin/node' }), /CuaDriver\.app/);
      assert.throws(() => buildMacCuaLaunchAgentPlist({ stateDir, homeDir, sockPath: '/tmp/cua-driver.sock' }), /isolated/);
    });
  });

  it('keeps temp-dir paths hermetic by default and resolves /Applications/CuaDriver.app when allowSystemApp is enabled', { skip: process.platform !== 'darwin' }, async () => {
    await withTempDir((tmp) => {
      const stateDir = path.join(tmp, 'state');
      const homeDir = path.join(tmp, 'home');
      const fakeFs = {
        existsSync: (p) => p === MAC_SYSTEM_CUA_BINARY_PATH,
      };
      const hermetic = resolveStudioCuaPaths({ stateDir, homeDir, platform: 'darwin', fsImpl: fakeFs });
      assert.equal(hermetic.appBinaryPath, hermetic.studioAppBinaryPath);
      assert.equal(hermetic.systemAppBinaryPath, MAC_SYSTEM_CUA_BINARY_PATH);

      const resolved = resolveStudioCuaPaths({
        stateDir, homeDir, platform: 'darwin', fsImpl: fakeFs, allowSystemApp: true,
      });
      assert.equal(resolved.appBinaryPath, MAC_SYSTEM_CUA_BINARY_PATH);

      const plist = buildMacCuaLaunchAgentPlist({
        stateDir, homeDir, fsImpl: fakeFs, allowSystemApp: true,
      });
      assert.equal(plist.config.ProgramArguments[0], MAC_SYSTEM_CUA_BINARY_PATH);
      assert.equal(plist.config.KeepAlive, false);
      assert.equal(plist.config.LimitLoadToSessionType, 'Aqua');
      assert.notEqual(plist.config.ProgramArguments[2], '/tmp/cua-driver.sock');
    });
  });

  it('builds Windows standard-integrity interactive logon task spec and rejects Session 0, locked desktops, and elevated contexts', async () => {
    await withTempDir((tmp) => {
      const stateDir = path.join(tmp, 'state');
      const win = buildWinCuaScheduledTaskSpec({
        stateDir, homeDir: tmp, userId: 'WORKSTATION\\user',
        sessionContext: { sessionId: 1, desktopLocked: false, elevated: false, integrityLevel: 'medium' },
      });
      assert.equal(win.spec.LogonType, 'InteractiveToken');
      assert.equal(win.spec.RunLevel, 'LeastPrivilege');
      assert.equal(win.spec.RestartOnFailure, false);
      assert.match(win.spec.ArgList[1], /^\\\\\.\\pipe\\agy-studio-cua-[0-9a-f]{16}$/);
      assert.match(win.taskXml, /<LogonType>InteractiveToken<\/LogonType>/);
      assert.match(win.taskXml, /<RunLevel>LeastPrivilege<\/RunLevel>/);

      assert.throws(() => buildWinCuaScheduledTaskSpec({ stateDir, sessionContext: { sessionId: 0 } }), (e) => e.code === ERROR_CODES.POLICY_BLOCKED);
      assert.throws(() => buildWinCuaScheduledTaskSpec({ stateDir, sessionContext: { sessionId: 1, desktopLocked: true } }), (e) => e.code === ERROR_CODES.TARGET_SUSPENDED);
      assert.throws(() => buildWinCuaScheduledTaskSpec({ stateDir, sessionContext: { sessionId: 1, elevated: true } }), (e) => e.code === ERROR_CODES.ELEVATION_REFUSED);
    });
  });

  it('verifies pinned cua-driver SHA-256 checksums and builds bounded manifests excluding forbidden capabilities', async () => {
    await withTempDir((tmp) => {
      const binPath = path.join(tmp, 'CuaDriver');
      const payload = Buffer.from(`fake-cua-driver-${PINNED_CUA_DRIVER_VERSION}`);
      fs.writeFileSync(binPath, payload);
      const digest = crypto.createHash('sha256').update(payload).digest('hex');
      assert.equal(verifyCuaDriverChecksum(binPath, `sha256:${digest}`).ok, true);
      assert.equal(verifyCuaDriverChecksum(binPath, '0'.repeat(64)).code, ERROR_CODES.POLICY_BLOCKED);

      const manifest = buildBoundedCapabilityManifest({
        allowedApps: [
          { bundleId: 'com.apple.TextEdit', displayName: 'TextEdit' },
          { bundleId: 'com.google.Chrome', displayName: 'Google Chrome' },
          { executableName: 'msedge.exe', displayName: 'Microsoft Edge' },
        ],
        idleTtlMs: 300_000, absTtlMs: 1_200_000, sessionId: 'sess-01',
      });
      assert.equal(manifest.ephemeral, true);
      assert.equal(manifest.mode, 'bounded');
      assert.deepEqual(manifest.grantedCapabilities, [...ALLOWED_CUA_CAPABILITIES]);
      for (const cap of FORBIDDEN_CUA_CAPABILITIES) {
        assert.ok(manifest.deniedCapabilities.includes(cap));
        assert.ok(!manifest.grantedCapabilities.includes(cap));
        assert.throws(() => buildBoundedCapabilityManifest({ requestedCapabilities: ['window_observe', cap] }), (e) => e.code === ERROR_CODES.POLICY_BLOCKED);
      }
      assert.throws(() => buildBoundedCapabilityManifest({ mode: 'unrestricted' }), (e) => e.code === ERROR_CODES.POLICY_BLOCKED);
      assert.equal(manifest.allowedApps.length, 1);
      assert.equal(manifest.excludedApps.length, 2);
    });
  });

  it('invokes cua-driver revoke with private socket and enforces expected-PID fallback strictly for Studio PID', async () => {
    await withTempDir(async (tmp) => {
      const stateDir = path.join(tmp, 'state');
      const paths = resolveStudioCuaPaths({ stateDir, homeDir: tmp, platform: 'darwin' });
      fs.mkdirSync(paths.runtimeDir, { recursive: true });
      fs.writeFileSync(paths.pidFile, JSON.stringify({ pid: 42424, processStartTime: '2026-12-16T18:00:00Z' }));

      const execCalls = [];
      const killCalls = [];
      let failRevoke = false;
      const supervisor = createCuaRuntimeSupervisor({
        stateDir, homeDir: tmp, platform: 'darwin',
        execFileImpl: async (bin, args, opts) => {
          execCalls.push({ bin, args, opts });
          if (failRevoke) throw new Error('socket closed');
          return { stdout: 'revoked', stderr: '' };
        },
        killImpl: (pid, sig) => killCalls.push({ pid, sig }),
        readProcessMetaImpl: async (pid) => ({ pid, processStartTime: '2026-12-16T18:00:00Z' }),
      });

      supervisor.registerRunningProcess({ pid: 42424, processStartTime: '2026-12-16T18:00:00Z' });
      const r1 = await supervisor.revokeSession('sess-abc');
      assert.equal(r1.ok, true);
      assert.deepEqual(execCalls[0].args, ['revoke', '--socket', paths.sockPath, '--session', 'sess-abc']);
      assert.equal(execCalls[0].opts.windowsHide, true);

      failRevoke = true;
      fs.writeFileSync(paths.pidFile, JSON.stringify({ pid: 99999, processStartTime: '2026-12-16T18:00:00Z' }));
      const rMismatch = await supervisor.revokeAll();
      assert.equal(rMismatch.ok, false);
      assert.equal(rMismatch.fallback.reason, 'pid_mismatch_refused');
      assert.equal(killCalls.length, 0);

      fs.writeFileSync(paths.pidFile, JSON.stringify({ pid: 42424, processStartTime: '2026-12-16T18:00:00Z' }));
      const rFallback = await supervisor.revokeAll();
      assert.equal(rFallback.ok, true);
      assert.equal(rFallback.method, 'expected_pid_stop_fallback');
      assert.deepEqual(killCalls, [{ pid: 42424, sig: 'SIGTERM' }]);
    });
  });
});

describe('window identity, mixed-DPI transform & refusal guards', () => {
  it('blocks governed browser targets and refuses elevated, minimized-keyboard, off-Space, and ambiguous Electron targets', () => {
    assert.equal(isGovernedBrowserTarget({ bundleId: 'com.google.Chrome' }), true);
    assert.equal(isGovernedBrowserTarget({ bundleId: 'org.chromium.Chromium' }), true);
    assert.equal(isGovernedBrowserTarget({ executableName: 'msedge.exe' }), true);
    assert.equal(isGovernedBrowserTarget({ bundleId: 'com.apple.TextEdit' }), false);

    assert.equal(evaluateTargetGuards({ bundleId: 'com.google.Chrome', windowId: 'w1' }).code, ERROR_CODES.POLICY_BLOCKED);
    assert.equal(evaluateTargetGuards({ windowId: 'w1', elevated: true }).code, ERROR_CODES.ELEVATION_REFUSED);
    assert.equal(evaluateTargetGuards({ windowId: 'w1', minimized: true }, { action: 'computer_key', requiresRawKeyboard: true }).code, ERROR_CODES.TARGET_SUSPENDED);
    assert.equal(evaluateTargetGuards({ windowId: 'w1', onActiveSpace: false }).code, ERROR_CODES.TARGET_OBSCURED);
    const elec = evaluateTargetGuards({ isElectron: true, siblingWindowCount: 3, windowId: '' }, { exactWindowIdProvided: false });
    assert.equal(elec.code, ERROR_CODES.TARGET_OBSCURED);
    assert.equal(elec.reason, 'ambiguous_electron_window');
  });

  it('maps normalized coordinates across mixed-DPI captures and enforces 5-tuple continuity', () => {
    const retina = mapNormalizedToWindowPixels({ captureBounds: { x: 100, y: 50, width: 800, height: 600 }, dpiScale: 2, x: 0.25, y: 0.5 });
    assert.equal(retina.windowPixelX, 400);
    assert.equal(retina.windowPixelY, 600);
    assert.equal(retina.screenPixelX, 600);
    assert.equal(retina.screenPixelY, 700);

    const win150 = mapNormalizedToWindowPixels({ captureBounds: { x: 1920, y: 0, width: 1000, height: 800 }, dpiScale: 1.5, x: 0.5, y: 0.25 });
    assert.equal(win150.windowPixelX, 750);
    assert.equal(win150.windowPixelY, 300);
    assert.throws(() => mapNormalizedToWindowPixels({ captureBounds: { x: 0, y: 0, width: 100, height: 100 }, dpiScale: 1, x: 1.2, y: 0.5 }), /\[0, 1\]/);

    const base = { runtimeGen: 2, pid: 500, processStartTime: 't0', windowId: 'w-9', snapshotRev: 'snap-1' };
    assert.equal(verifyWindowContinuity(base, { ...base }).ok, true);
    const stale = verifyWindowContinuity(base, { ...base, pid: 501 });
    assert.equal(stale.code, ERROR_CODES.TARGET_STALE);
    assert.equal(stale.mismatchField, 'pid');
  });
});

describe('computer adapter (11 actions, Chinese/Unicode readback & race-free preview)', () => {
  function createMockDriver() {
    const calls = [];
    const baseWindow = {
      runtimeGen: 1, pid: 7777, processStartTime: '2026-12-16T18:10:00Z',
      windowId: 'win-notes-1', bundleId: 'com.apple.Notes', displayName: 'Notes', title: 'Notes',
      captureBounds: { x: 120, y: 80, width: 1000, height: 700 }, dpiScale: 2,
      onActiveSpace: true, minimized: false, elevated: false,
    };
    return {
      calls,
      baseWindow,
      listApps: async () => [{ bundleId: 'com.apple.Notes', displayName: 'Notes' }, { bundleId: 'com.google.Chrome', displayName: 'Google Chrome' }],
      listWindows: async () => [{ ...baseWindow }, { ...baseWindow, windowId: 'win-chrome-1', bundleId: 'com.google.Chrome', displayName: 'Google Chrome' }],
      observeWindow: async (req) => {
        calls.push({ op: 'observeWindow', req });
        if (req.window_id === 'win-chrome-1') return { ...baseWindow, windowId: 'win-chrome-1', bundleId: 'com.google.Chrome' };
        const count = req.max_nodes ?? 3;
        const nodes = Array.from({ length: count }, (_, i) => ({
          elementToken: `tok-${req.max_nodes === 2 ? 'new' : 'old'}-${i}`,
          role: i === 0 ? 'AXTextArea' : 'AXButton',
          label: `Item ${i} ${'x'.repeat(count > 10 ? 500 : 8)}`,
        }));
        return { ...baseWindow, nodes };
      },
      get_window_state: async (req) => {
        calls.push({ op: 'get_window_state', req });
        return { ...baseWindow, imageBase64: Buffer.from('tiny-webp').toString('base64'), mimeType: 'image/webp', width: 1000, height: 700 };
      },
      click: async (req) => { calls.push({ op: 'click', req }); return { verified: true, postState: { focused: true } }; },
      typeText: async (req) => { calls.push({ op: 'typeText', req }); return { verified: true, readbackText: req.text, imeCompositionPreserved: req.preserve_ime_composition }; },
      pressKey: async (req) => { calls.push({ op: 'pressKey', req }); return { verified: true }; },
      scroll: async (req) => { calls.push({ op: 'scroll', req }); return { verified: true }; },
      drag: async (req) => { calls.push({ op: 'drag', req }); return { verified: true }; },
      invokeMenu: async (req) => { calls.push({ op: 'invokeMenu', req }); return { verified: true }; },
      waitFor: async (req) => { calls.push({ op: 'waitFor', req }); return { matched: true }; },
      release: async (req) => { calls.push({ op: 'release', req }); return { ok: true }; },
    };
  }

  it('paginates <= 48 KiB, blocks browser bypass, supports Chinese readback, invalidates stale tokens, and keeps preview race-free', async () => {
    const driver = createMockDriver();
    const identity = createWindowIdentityGuard();
    const revokedSessions = [];
    const adapter = createComputerAdapter({
      driverClient: driver, identity,
      runtime: { revokeSession: async (id) => { revokedSessions.push(id); return { ok: true }; } },
    });

    assert.equal((await adapter.computer_apps()).excludedBrowsers.length, 1);
    assert.equal((await adapter.computer_windows()).excludedBrowserWindows, 1);
    assert.equal((await adapter.computer_observe({ window_id: 'win-chrome-1' })).code, ERROR_CODES.POLICY_BLOCKED);

    const bigObs = await adapter.computer_observe({ window_id: 'win-notes-1', max_nodes: 200 });
    assert.equal(bigObs.truncated, true);
    assert.ok(bigObs.nextCursor);
    assert.ok(measureUtf8Bytes(bigObs) <= MAX_OBSERVATION_PAGE_BYTES);

    const obs = await adapter.computer_observe({ window_id: 'win-notes-1', max_nodes: 3 });
    const snap1 = obs.snapshotRev;

    const preview = await adapter.capturePreviewFrame('win-notes-1');
    assert.equal(preview.ok, true);
    const previewCall = driver.calls.find((c) => c.op === 'get_window_state' && c.req.display_only === true);
    assert.deepEqual(previewCall.req, { window_id: 'win-notes-1', include_accessibility_tree: false, display_only: true });
    assert.equal(identity.getBinding('win-notes-1').snapshotRev, snap1);

    const chinese = '你好世界 — 中文输入法测试 🚀';
    const typed = await adapter.computer_type({ window_id: 'win-notes-1', snapshot_rev: snap1, element_token: 'tok-old-0', text: chinese, preserve_ime: true });
    assert.equal(typed.ok, true);
    assert.equal(typed.readbackText, chinese);
    assert.equal(typed.imeCompositionPreserved, true);

    const clicked = await adapter.computer_click({ window_id: 'win-notes-1', snapshot_rev: snap1, x: 0.5, y: 0.5 });
    assert.equal(clicked.mappedPoint.windowPixelX, 1000);
    assert.equal(clicked.mappedPoint.windowPixelY, 700);
    assert.equal((await adapter.computer_click({ window_id: 'win-notes-1', snapshot_rev: snap1, actions: [{ x: 0.1, y: 0.1 }] })).code, ERROR_CODES.POLICY_BLOCKED);
    assert.equal((await adapter.computer_key({ window_id: 'win-notes-1', snapshot_rev: snap1, key: 'Return' })).ok, true);
    assert.equal((await adapter.computer_scroll({ window_id: 'win-notes-1', snapshot_rev: snap1, delta_y: -120 })).ok, true);
    assert.equal((await adapter.computer_drag({ window_id: 'win-notes-1', snapshot_rev: snap1, from_x: 0.1, from_y: 0.2, to_x: 0.8, to_y: 0.6 })).toPoint.windowPixelX, 1600);
    assert.equal((await adapter.computer_menu({ window_id: 'win-notes-1', snapshot_rev: snap1, menu_path: ['File', 'Export'] })).ok, true);
    assert.equal((await adapter.computer_wait({ window_id: 'win-notes-1', condition: 'idle', timeout_ms: 500 })).ok, true);

    // New observe invalidates previous snapshot's element tokens.
    const obs2 = await adapter.computer_observe({ window_id: 'win-notes-1', max_nodes: 2 });
    const staleClick = await adapter.computer_click({ window_id: 'win-notes-1', snapshot_rev: obs2.snapshotRev, element_token: 'tok-old-0' });
    assert.equal(staleClick.ok, false);
    assert.equal(staleClick.code, ERROR_CODES.TARGET_STALE);

    // Oversized preview image is rejected.
    driver.get_window_state = async () => ({ ...driver.baseWindow, imageBase64: Buffer.alloc(MAX_PREVIEW_IMAGE_BYTES + 1024, 1).toString('base64') });
    assert.equal((await adapter.capturePreviewFrame('win-notes-1')).code, ERROR_CODES.PAYLOAD_TOO_LARGE);

    const rel = await adapter.computer_release({ window_id: 'win-notes-1', session_id: 'sess-rel-1' });
    assert.equal(rel.outcome, RESULT_OUTCOMES.REVOKED);
    assert.deepEqual(revokedSessions, ['sess-rel-1']);
    assert.equal(identity.getBinding('win-notes-1'), null);
  });
});

describe('maga-computer-use plugin (11 RE2-valid MCP tools, server & neutrality)', () => {
  it('declares all 11 protocol tool names with RE2-valid patterns and forwards MCP JSON-RPC calls via injectable client', async () => {
    assert.deepEqual([...COMPUTER_TOOL_NAMES], [...PROTOCOL_TOOL_NAMES]);
    assert.equal(COMPUTER_TOOLS.length, 11);

    const re2Forbidden = /\(\?[=!<]|\\[1-9]/;
    for (const tool of COMPUTER_TOOLS) {
      assert.equal(tool.inputSchema.additionalProperties, false);
      for (const pat of collectPatternStrings(tool.inputSchema)) {
        assert.equal(re2Forbidden.test(pat), false, `Non-RE2 pattern in ${tool.name}: ${pat}`);
        assert.doesNotThrow(() => new RegExp(pat));
      }
    }
    assert.throws(() => validateToolCall('computer_click', { window_id: 'w1', snapshot_rev: 's1' }), /element_token/);
    assert.equal(validateToolCall('computer_type', { window_id: 'w1', snapshot_rev: 's1', text: '测试文本' }).text, '测试文本');

    const listResp = await dispatchJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(listResp.result.tools.length, 11);

    const forwarded = [];
    const input = new PassThrough();
    const output = new PassThrough();
    let outText = '';
    output.on('data', (c) => { outText += c.toString('utf8'); });
    const srv = createComputerMcpServer({
      input, output,
      clientFactory: async () => ({
        async request(op, args, opts) { forwarded.push({ op, args, opts }); return { ok: true, result: { ok: true, outcome: 'verified', op } }; },
        close() {},
      }),
    });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'computer_observe', arguments: { window_id: 'win-1', task_id: 'task-42' } } })}\n`);
    await srv.waitIdle();
    await srv.shutdown('test_done');

    const parsed = JSON.parse(outText.trim().split('\n')[0]);
    assert.equal(parsed.id, 2);
    assert.equal(parsed.result.isError, false);
    assert.equal(forwarded[0].op, 'computer_observe');
    assert.equal(forwarded[0].opts.taskId, 'task-42');
  });

  it('keeps maga-computer-use plugin files 100% self-contained (Law 2) and domain-neutral (Law 3)', () => {
    const pluginFiles = ['plugin.json', 'mcp_config.json', 'rules/AGENTS.md', 'agents/gui-operator.md', 'mcp/tools.mjs', 'mcp/server.mjs'];
    const forbiddenTerms = ['srun', 'sbatch', 'latexmk', 'wt:new', 'prefs-bundle', 'cdp-attach', 'kernel.mjs', 'Developer/MAGA', '冒烟', 'core model/eval'];
    const importRe = /(?:import\s+[^'"]*from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g;

    for (const rel of pluginFiles) {
      const text = fs.readFileSync(path.join(PLUGIN_DIR, rel), 'utf8');
      for (const term of forbiddenTerms) assert.equal(text.includes(term), false, `Forbidden term "${term}" in ${rel}`);
      if (rel.endsWith('.mjs')) {
        for (const match of text.matchAll(importRe)) {
          assert.ok(match[1].startsWith('node:') || match[1].startsWith('./'), `Disallowed import "${match[1]}" in ${rel}`);
        }
      }
    }

    const mcpCfg = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'mcp_config.json'), 'utf8'));
    assert.equal(mcpCfg.mcpServers['maga-computer-use'].command, 'node');
    assert.deepEqual(mcpCfg.mcpServers['maga-computer-use'].args, ['${PLUGIN_ROOT}/mcp/server.mjs']);
    assert.deepEqual(Object.keys(mcpCfg.mcpServers['maga-computer-use'].tools), [...PROTOCOL_TOOL_NAMES]);

    const agentMd = fs.readFileSync(path.join(PLUGIN_DIR, 'agents', 'gui-operator.md'), 'utf8');
    assert.match(agentMd, /^---\nname: gui-operator\n/);
    for (const toolName of PROTOCOL_TOOL_NAMES) assert.ok(agentMd.includes(`- ${toolName}`));
  });
});

describe('createDefaultCuaDriverClient & default composed computer adapter transport', () => {
  it('speaks real cua-driver 0.76.3 NDJSON call framing, translates window/observe/type/release, serializes v3 manifest, and returns runtime_unavailable when unreachable', async () => {
    await withTempDir(async (tmp) => {
      const sockPath = path.join(tmp, 'cua-driver.sock');
      const writtenRequests = [];

      const v3 = serializeCuaDriverManifest(buildBoundedCapabilityManifest({
        allowedApps: [{ bundleId: 'com.apple.TextEdit' }, { bundleId: 'com.google.Chrome' }],
        absTtlMs: 3_600_000,
        idleTtlMs: 900_000,
      }));
      assert.equal(v3.version, 3);
      assert.equal(v3.expires_after, '60m');
      assert.equal(v3.idle_timeout, '15m');
      assert.equal('pinnedDriverVersion' in v3, false);
      assert.equal('mode' in v3, false);
      assert.ok(v3.allow.tools.includes('get_window_state'));
      assert.ok(v3.deny.tools.includes('clipboard_read'));
      assert.ok(v3.deny.tools.includes('browser_prepare'));
      assert.equal(v3.resources.desktop.display, true);
      assert.deepEqual(v3.resources.apps, [{ bundle_id: 'com.apple.TextEdit', windows: 'all', launch: false, terminate: 'deny' }]);

      const mockNetImpl = {
        createConnection(targetPath) {
          assert.equal(targetPath, sockPath);
          const sock = new EventEmitter();
          sock.unref = () => sock;
          sock.destroy = () => { sock.destroyed = true; };
          sock.write = (chunk) => {
            const req = JSON.parse(String(chunk).trim());
            writtenRequests.push(req);
            queueMicrotask(() => {
              let structuredContent = {};
              const content = [];
              if (req.name === 'list_apps') {
                structuredContent = { apps: [{ bundle_id: 'com.apple.Notes', name: 'Notes', pid: 4321, running: true }] };
              } else if (req.name === 'list_windows') {
                structuredContent = {
                  windows: [{
                    window_id: 777,
                    pid: 4321,
                    app_name: 'Notes',
                    title: 'Scratch',
                    bounds: { x: 10, y: 20, width: 640, height: 480 },
                    is_on_screen: true,
                    on_current_space: true,
                  }],
                };
              } else if (req.name === 'get_window_state') {
                structuredContent = {
                  snapshot_id: 's0000001a',
                  window: { title: 'Scratch', bounds: { x: 10, y: 20, width: 640, height: 480 } },
                  elements: [{ element_index: 3, element_token: 's0000001a:3', role: 'AXTextArea', label: 'Body', value: '你好 AGY' }],
                };
              } else if (req.name === 'type_text') {
                structuredContent = { ok: true, value: '你好 AGY' };
              }
              sock.emit('data', Buffer.from(`${JSON.stringify({ ok: true, result: { content, structuredContent } })}\n`));
            });
            return true;
          };
          queueMicrotask(() => sock.emit('connect'));
          return sock;
        },
      };

      const composed = createComposedComputerAdapter({
        stateDir: tmp,
        homeDir: tmp,
        platform: 'darwin',
        netImpl: mockNetImpl,
        cuaRuntime: {
          sockPath,
          pinnedVersion: PINNED_CUA_DRIVER_VERSION,
          getState: () => ({ expectedPid: null, sockPath }),
          readRecordedPid: () => null,
          revokeAll: async () => ({ ok: true }),
        },
      });
      assert.equal(composed.driverClient.isDefaultTransport, true);
      assert.equal(composed.driverClient.sockPath, sockPath);

      const appsRes = await composed.execute('computer_apps', {});
      assert.equal(appsRes.ok, true);
      assert.equal(appsRes.apps.length, 1);
      assert.equal(appsRes.apps[0].bundleId, 'com.apple.Notes');
      assert.equal(writtenRequests[0].method, 'call');
      assert.equal(writtenRequests[0].name, 'list_apps');
      assert.equal(writtenRequests[0].args.session, 'agy-studio');

      const winsRes = await composed.execute('computer_windows', { bundle_id: 'com.apple.Notes' });
      assert.equal(winsRes.ok, true);
      assert.equal(winsRes.windows[0].windowId, '777');

      const obsRes = await composed.execute('computer_observe', { window_id: '777' });
      assert.equal(obsRes.ok, true);
      assert.equal(obsRes.snapshotRev, 's0000001a');
      assert.equal(obsRes.nodes[0].elementToken, 's0000001a:3');

      const typeRes = await composed.execute('computer_type', {
        window_id: '777',
        snapshot_rev: 's0000001a',
        element_token: 's0000001a:3',
        text: '你好 AGY',
      });
      assert.equal(typeRes.ok, true);
      assert.equal(typeRes.readbackMatched, true);

      // When private socket is unreachable, client returns structured runtime_unavailable.
      const unavailableClient = createDefaultCuaDriverClient({
        sockPath,
        netImpl: {
          createConnection() {
            const stream = new PassThrough();
            stream.unref = () => stream;
            queueMicrotask(() => {
              stream.emit('error', Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' }));
            });
            return stream;
          },
        },
      });
      await assert.rejects(
        unavailableClient.listApps({}),
        (err) => err?.code === 'runtime_unavailable' && err?.causeCode === 'ENOENT',
      );
    });
  });
});
