import '../hermetic-preload.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import '../../core/daemon/rpc/domains/project.mjs';
import { resolveRpc } from '../../core/daemon/rpc/registry.mjs';
import { RPC_CONTRACT } from '../../studio/shared/rpc-contract.mjs';

test('project RPCs exclude ledger and map from the contract and daemon', () => {
  for (const name of [
    'project.ledger.read', 'project.ledger.synthesize',
    'project.map.read', 'project.map.synthesize',
  ]) {
    assert.equal(Object.hasOwn(RPC_CONTRACT, name), false, name);
    assert.equal(resolveRpc(name), undefined, name);
  }
});

test('project RPCs retain context, workspace, tasks and suggestions', () => {
  for (const name of [
    'project.context.list', 'project.context.read', 'project.context.save',
    'project.workspace.read', 'project.task.save', 'project.task.delete',
    'project.suggestions.get', 'project.suggestionsConfig.get',
    'project.suggestionsConfig.save', 'project.suggestionsConfig.test',
  ]) {
    assert.ok(Object.hasOwn(RPC_CONTRACT, name), name);
    assert.equal(resolveRpc(name)?.canonicalName, name);
  }
});
