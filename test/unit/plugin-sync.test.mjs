import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stableNodePath } from '../../core/install/paths.mjs';
import { extractPluginHookNodeBin, syncManagedPlugin } from '../../studio/daemon/plugin-sync.mjs';

const STABLE_NODE = '/opt/homebrew/bin/node';
const CURRENT_CELLAR_NODE = '/opt/homebrew/Cellar/node/26.14.0/bin/node';
const STALE_CELLAR_NODE = '/opt/homebrew/Cellar/node/26.13.1_4/bin/node';

function fakeHomebrewFs() {
  const realPaths = new Map([
    [STABLE_NODE, CURRENT_CELLAR_NODE],
    [CURRENT_CELLAR_NODE, CURRENT_CELLAR_NODE],
  ]);
  return {
    realpathSync(filePath) {
      if (realPaths.has(filePath)) return realPaths.get(filePath);
      const error = new Error(`ENOENT: ${filePath}`);
      error.code = 'ENOENT';
      throw error;
    },
    existsSync(filePath) {
      return filePath === STABLE_NODE || filePath === CURRENT_CELLAR_NODE;
    },
  };
}

test('stableNodePath normalizes current and removed Homebrew Cellar Node paths', () => {
  const options = { platform: 'darwin', fsImpl: fakeHomebrewFs() };
  assert.equal(stableNodePath(CURRENT_CELLAR_NODE, options), STABLE_NODE);
  assert.equal(stableNodePath(STALE_CELLAR_NODE, options), STABLE_NODE);
  assert.equal(stableNodePath(STABLE_NODE, options), STABLE_NODE);
});

test('managed plugin sync cannot write a stale Homebrew Cellar Node path back into hooks.json', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-plugin-node-path-'));
  try {
    const pluginName = 'maga-homebrew-test';
    const pluginSrcDir = path.join(root, 'source', pluginName);
    const pluginsDir = path.join(root, 'installed');
    fs.mkdirSync(pluginSrcDir, { recursive: true });
    fs.writeFileSync(path.join(pluginSrcDir, 'plugin.json'), '{"name":"maga-homebrew-test"}\n');
    fs.writeFileSync(
      path.join(pluginSrcDir, 'hooks.json'),
      `${JSON.stringify({
        [pluginName]: {
          Stop: [{ type: 'command', command: 'node ./hooks/check.mjs', timeout: 5 }],
        },
      }, null, 2)}\n`
    );

    let resolverInput = '';
    const result = syncManagedPlugin(
      { pluginName, pluginFiles: ['plugin.json', 'hooks.json'] },
      {
        pluginSrcDir,
        pluginsDir,
        nodeExecPath: STALE_CELLAR_NODE,
        nodePathResolver: (execPath) => {
          resolverInput = execPath;
          return stableNodePath(execPath, { platform: 'darwin', fsImpl: fakeHomebrewFs() });
        },
      }
    );

    assert.equal(result.ok, true);
    assert.equal(resolverInput, STALE_CELLAR_NODE);
    assert.equal(result.nodeBin, STABLE_NODE);
    const syncedText = fs.readFileSync(path.join(pluginsDir, pluginName, 'hooks.json'), 'utf8');
    assert.equal(syncedText.includes('/Cellar/'), false);
    assert.equal(extractPluginHookNodeBin(pluginName, JSON.parse(syncedText)), STABLE_NODE);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
