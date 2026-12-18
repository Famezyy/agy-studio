import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createMockHttpServer } from '../helpers/daemon.mjs';
import { synthesizeProjectMap } from '../../core/daemon/services/project-map-synthesis.mjs';
import { resolveRpc } from '../../core/daemon/rpc/registry.mjs';
import '../../core/daemon/rpc/domains/project.mjs';
import { createRpcClient } from '../../studio/shared/rpc-client.mjs';

function fixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-m4-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const input = {
    provider: 'openai-compatible', model: 'deepseek-1214', baseUrl: 'http://127.0.0.1:9999',
    dirPath: path.join(stateDir, 'repo'), locale: 'en',
    evidence: [
      { id: 'a', title: 'Fix scanning', updatedAt: 15, statusKind: 'idle', branch: 'fix/scan' },
      { id: 'b', title: 'Review tests', updatedAt: 10, statusKind: 'pending' },
    ],
  };
  return { stateDir, input, dir: path.join(stateDir, 'project-map-cache') };
}

function modelOutput(summary = 'Index the project') {
  return {
    brief: {
      summary, currentFocus: 'Scanning', blocker: 'No blockers', nextAction: 'Test',
      generatedAt: -1, basedOnCount: 1000, evidenceIds: ['a', 'b', 'unknown', 'a'],
      completion: true, statusKind: 'complete', edges: ['a'], reasoning: 'MODEL_PRIVATE',
    },
    tracks: [{
      id: 'scan', label: 'Index', conversationIds: ['b', 'unknown'], evidenceIds: ['a'],
      causalEdges: ['a'], done: true, reasoning_content: 'MODEL_PRIVATE',
    }],
    edges: ['a'], causalEdges: ['b'], completed: true, reasoning_content: 'MODEL_PRIVATE',
  };
}

function chat(data = modelOutput()) {
  const content = typeof data === 'string' ? data : JSON.stringify(data);
  return { choices: [{ message: { content, reasoning_content: 'ENVELOPE_PRIVATE' } }] };
}

function cacheText(dir) {
  return fs.readdirSync(dir).map(file => fs.readFileSync(path.join(dir, file), 'utf8')).join('\n');
}

async function mock(t, respond) {
  const calls = [];
  const { url: baseUrl, close } = await createMockHttpServer(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const call = { url: req.url, headers: req.headers, body };
    calls.push(call);
    const result = await respond(call, calls.length);
    res.setHeader('content-type', 'application/json');
    res.end(typeof result === 'string' ? result : JSON.stringify(result));
  });
  return { calls, baseUrl, close };
}

test('AC1 disabled by default and via the canonical 30s RPC without I/O', async t => {
  const { input, stateDir, dir } = fixture(t);
  const fetchImpl = t.mock.fn();
  const disabled = { ok: true, disabled: true, brief: null, tracks: [] };
  assert.deepEqual(await synthesizeProjectMap({}, { stateDir, fetchImpl }), disabled);
  assert.deepEqual(await synthesizeProjectMap({ ...input, provider: 'disabled' }, { stateDir, fetchImpl }), disabled);
  assert.equal(fetchImpl.mock.callCount(), 0);
  const client = createRpcClient({ call(name, payload, timeout) {
    assert.equal(name, 'project.map.synthesize');
    assert.equal(timeout, 30000);
    return resolveRpc(name).handler(payload);
  } });
  assert.deepEqual(await client.project.map.synthesize({}), disabled);
  assert.equal(fs.existsSync(dir), false);
});

test('AC2 DeepSeek 1214 loopback accepts JSON and fails closed on malformed and unreachable responses', async t => {
  const { input, stateDir, dir } = fixture(t);
  const { calls, baseUrl, close } = await mock(t, (_, n) => [chat(), 'invalid', chat('{'), chat({})][n - 1]);
  const urls = [];
  const opts = { stateDir, fetchImpl(url, init) {
    urls.push(url);
    if (url === baseUrl + '/v1/chat/completions') return fetch(url, init);
    throw new Error('unexpected destination');
  } };
  const args = { ...input, baseUrl: baseUrl + '/v1/', apiKey: 'local-key', force: true };
  const result = await synthesizeProjectMap(args, opts);
  assert.equal(result.ok, true);
  assert.equal(result.brief.summary, 'Index the project');
  assert.equal(result.tracks[0].label, 'Index');
  assert.equal(calls[0].headers.authorization, 'Bearer local-key');
  assert.equal(calls[0].url, '/v1/chat/completions');
  const body = JSON.parse(calls[0].body);
  assert.equal(body.model, 'deepseek-1214');
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.doesNotMatch(JSON.stringify(result) + cacheText(dir), /reasoning|PRIVATE|local-key/);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await synthesizeProjectMap(args, opts), { ok: false, error: 'invalid_model_json' });
  }
  await close();
  assert.deepEqual(await synthesizeProjectMap(args, opts), { ok: false, error: 'network_error' });
  assert.deepEqual(urls, Array(5).fill(baseUrl + '/v1/chat/completions'));
});

test('AC2 invalid endpoints and redirects cannot select a fallback provider', async t => {
  const { input, stateDir, dir } = fixture(t);
  const attempts = [];
  const opts = { stateDir, fetchImpl(url, init) {
    attempts.push([url, init.redirect]);
    return new Response(null, { status: 302, headers: { location: 'https://example.invalid' } });
  } };
  for (const baseUrl of [undefined, '', 'bad', 'http://example.invalid', 'http://localhost.example.invalid',
    'file:///tmp', 'http://u:pw@localhost', 'https://example.invalid/?key=a', 'http://localhost/#foo']) {
    assert.deepEqual(await synthesizeProjectMap({ ...input, baseUrl }, opts),
      { ok: false, error: 'invalid_endpoint' });
  }
  assert.deepEqual(attempts, []);
  assert.deepEqual(await synthesizeProjectMap(input, opts), { ok: false, error: 'provider_http_error' });
  assert.deepEqual(attempts, [[input.baseUrl + '/v1/chat/completions', 'error']]);
  assert.equal(fs.existsSync(dir), false);
});

test('AC3 Gemini loopback requests structured JSON and reads only visible parts', async t => {
  const { input, stateDir, dir } = fixture(t);
  const { calls, baseUrl } = await mock(t, () => ({
    candidates: [{ content: { parts: [{ thought: true, text: 'PRIVATE' }, { text: JSON.stringify(modelOutput()) }] } }],
  }));
  const result = await synthesizeProjectMap({
    ...input, baseUrl, model: 'gemini-test', provider: 'gemini', apiKey: 'gemini-key',
  }, { stateDir });
  assert.equal(result.ok, true);
  assert.equal(result.brief.currentFocus, 'Scanning');
  assert.equal(calls[0].url, '/v1beta/models/gemini-test:generateContent');
  assert.equal(calls[0].headers['x-goog-api-key'], 'gemini-key');
  const { generationConfig } = JSON.parse(calls[0].body);
  assert.equal(generationConfig.responseMimeType, 'application/json');
  assert.ok(generationConfig.responseSchema.properties.brief.properties.evidenceIds);
  assert.doesNotMatch(cacheText(dir), /gemini-key|PRIVATE/);
});

function privateEvidence() {
  const hidden = {};
  for (const key of ['thinking', 'rawThinking', 'reasoning', 'reasoning_content', 'm20.3', 'm20']) {
    Object.defineProperty(hidden, key, { enumerable: true, get() {
      throw new Error('accessed forbidden field ' + key);
    } });
  }
  return [
    Object.assign(hidden, {
      id: 'a', title: 'Fix /Users/secret/path', statusKind: 'idle', branch: 'feature/a',
      artifactTitles: ['Design', 'C:\\secret\\file', '\\\\server\\secret\\test'],
      visibleSummary: 'Visible excerpt /Users/secret/path', body: 'HIDDEN_BODY',
    }),
    { id: 'b', title: 'REMOTE_TITLE', isRemote: true, visibleExcerpt: 'REMOTE_BODY' },
    { id: 'rc~host~chat', title: 'REMOTE_REF' },
  ];
}

test('AC4 I12 filters actual HTTP bodies, disk and responses with explicit remote and excerpt consent', async t => {
  const { input, stateDir, dir } = fixture(t);
  const { calls, baseUrl } = await mock(t, () => chat(modelOutput('Review /Users/secret/path')));
  const args = { ...input, baseUrl, evidence: privateEvidence() };
  const result = await synthesizeProjectMap(args, { stateDir });
  assert.equal(result.ok, true);
  assert.equal(result.brief.basedOnCount, 1);
  assert.deepEqual(result.brief.evidenceIds, ['a']);
  assert.deepEqual(result.tracks, []);
  const privateText = /thinking|reasoning|m20\.3|secret|PRIVATE|REMOTE_|Visible excerpt|HIDDEN_BODY|\/Users\//i;
  assert.doesNotMatch(calls[0].body + cacheText(dir) + JSON.stringify(result), privateText);
  const sent = JSON.parse(JSON.parse(calls[0].body).messages[1].content);
  assert.deepEqual(sent.evidence, [{
    id: 'a', title: 'Fix [path]', statusKind: 'idle', branch: 'feature/a',
    artifactTitles: ['Design', '[path]', '[path]'],
  }]);
  const authorized = await synthesizeProjectMap({
    ...args, privacyPolicy: { allowRemote: true, allowExcerpts: true },
  }, { stateDir });
  assert.equal(authorized.brief.basedOnCount, 3);
  assert.match(calls[1].body, /REMOTE_BODY/);
  assert.match(calls[1].body, /Visible excerpt/);
  assert.doesNotMatch(calls[1].body + cacheText(dir), /secret|HIDDEN_BODY|PRIVATE/);
  const revoked = await synthesizeProjectMap({ ...args, cacheOnly: true }, { stateDir });
  assert.equal(revoked.cached, null);
  assert.equal(calls.length, 2);
});

test('AC4 AC5 V1 allowlists evidence and outputs, preserving deterministic blockers and worktrees', async t => {
  const { input, stateDir, dir } = fixture(t);
  const bodies = [];
  const opts = { stateDir, fetchImpl: async (_, init) => {
    bodies.push(init.body);
    return Response.json(chat(modelOutput('Review C:\\secret\\path')));
  } };
  const args = { ...input, deterministicBlocker: 'Waiting for approval' };
  const result = await synthesizeProjectMap(args, opts);
  assert.deepEqual(Object.keys(result).sort(),
    ['brief', 'fingerprint', 'fromCache', 'model', 'ok', 'provider', 'stale', 'tracks']);
  assert.ok(result.brief.generatedAt > 0);
  assert.deepEqual(result.brief, {
    summary: 'Review [path]', currentFocus: 'Scanning', nextAction: 'Test', blocker: 'Waiting for approval',
    generatedAt: result.brief.generatedAt, basedOnCount: 2, evidenceIds: ['a', 'b'],
  });
  assert.deepEqual(result.tracks, [{ id: 'scan', label: 'Index', conversationIds: ['b'], evidenceIds: ['a'] }]);
  const remote = await synthesizeProjectMap({ ...input, evidence: privateEvidence() }, opts);
  assert.equal(remote.brief.basedOnCount, 1);
  const tree = await synthesizeProjectMap({ ...args, worktreeShas: ['abc'] }, opts);
  assert.deepEqual(tree.tracks, []);
  assert.doesNotMatch(bodies.join('') + cacheText(dir) + JSON.stringify(result),
    /edges|causalEdges|completion"|reasoning|thinking|m20\.3|secret|PRIVATE|REMOTE_|HIDDEN_BODY|Visible excerpt/i);
});

test('AC6 index hits and stale reads do no provider work or visible prose collection', async t => {
  const { input, stateDir, dir } = fixture(t);
  const fetchImpl = t.mock.fn(async () => Response.json(chat()));
  const opts = { stateDir, fetchImpl };
  const args = { ...input, gitHead: 'abc', worktreeShas: ['1', '2'], artifactDigests: ['x', 'y'] };
  const first = await synthesizeProjectMap(args, opts);
  assert.equal(first.fromCache, false);
  const index = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
  assert.equal(Object.values(index)[0].fingerprint, first.fingerprint);
  assert.equal(JSON.stringify(index).includes('Index the project'), false);
  const hitArgs = {
    ...args, cacheOnly: true, focus: 'b', worktreeShas: ['2', '1'], artifactDigests: ['y', 'x'],
    evidence: [input.evidence[1], {
      id: 'a', updatedAt: 15, unread: true, statusKind: 'unread',
      get title() { throw new Error('read title'); },
      get visibleSummary() { throw new Error('read summary'); },
    }],
  };
  const hit = await synthesizeProjectMap(hitArgs, opts);
  assert.deepEqual(hit, { ...first, fromCache: true });
  for (const change of [
    { evidence: [input.evidence[0]] }, { evidence: [{ ...input.evidence[0], updatedAt: 16 }, input.evidence[1]] },
    { membershipRev: 2 }, { classificationRev: 2 }, { gitHead: 'def' }, { worktreeShas: ['3'] },
    { artifactDigests: ['z'] }, { locale: 'zh' }, { provider: 'gemini' }, { endpointId: 'other' },
    { baseUrl: 'http://localhost:7890' }, { model: 'other' }, { promptVersion: 2 }, { schemaVersion: 2 },
  ]) {
    const stale = await synthesizeProjectMap({ ...hitArgs, ...change }, opts);
    assert.equal(stale.stale, true, JSON.stringify(change));
    assert.equal(stale.cached.fingerprint, first.fingerprint);
    assert.equal(stale.cached.fromCache, true);
  }
  const restricted = await synthesizeProjectMap({ ...hitArgs, privacyPolicy: 'more-private' }, opts);
  assert.equal(restricted.stale, true);
  assert.equal(restricted.cached, null);
  assert.equal(fetchImpl.mock.callCount(), 1);
});

test('AC7 slow HTTP result is superseded and cannot overwrite a newer fingerprint', { timeout: 5000 }, async t => {
  const { input, stateDir, dir } = fixture(t);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { baseUrl, calls } = await mock(t, async (_, n) => {
    if (n === 1) {
      started.resolve();
      await release.promise;
      return chat(modelOutput('Old result'));
    }
    return chat(modelOutput('New result'));
  });
  const old = synthesizeProjectMap({ ...input, baseUrl }, { stateDir });
  await started.promise;
  const args = { ...input, baseUrl, membershipRev: 2 };
  const newer = await synthesizeProjectMap(args, { stateDir });
  release.resolve();
  assert.deepEqual(await old, { ok: false, error: 'superseded' });
  const hit = await synthesizeProjectMap({ ...args, cacheOnly: true }, { stateDir });
  assert.deepEqual(hit, { ...newer, fromCache: true });
  assert.equal(hit.brief.summary, 'New result');
  assert.doesNotMatch(cacheText(dir), /Old result/);
  assert.equal(calls.length, 2);
});

test('AC7 dedup uses full fingerprints, limits providers to two and rejects late writes', async t => {
  const { input, stateDir, dir } = fixture(t);
  const gates = [];
  let peak = 0;
  let active = 0;
  const opts = { stateDir, fetchImpl: async () => {
    const gate = Promise.withResolvers();
    gates.push(gate);
    peak = Math.max(peak, ++active);
    const summary = await gate.promise;
    active--;
    return Response.json(chat(modelOutput(summary)));
  } };
  const old = synthesizeProjectMap(input, opts);
  const same = synthesizeProjectMap({ ...input, unread: true }, opts);
  const args = { ...input, gitHead: 'new' };
  const current = synthesizeProjectMap(args, opts);
  const other = synthesizeProjectMap({ ...input, dirPath: 'other' }, opts);
  assert.equal(gates.length, 2);
  gates[1].resolve('Current');
  assert.equal((await current).brief.summary, 'Current');
  assert.equal(gates.length, 3);
  gates[2].resolve('Other');
  gates[0].resolve('Late');
  assert.equal((await other).brief.summary, 'Other');
  assert.deepEqual(await old, { ok: false, error: 'superseded' });
  assert.deepEqual(await same, await old);
  assert.equal(peak, 2);
  assert.equal((await synthesizeProjectMap({ ...args, cacheOnly: true }, opts)).brief.summary, 'Current');
  assert.doesNotMatch(cacheText(dir), /Late/);
});
