import test from 'node:test';
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { makeTempDir } from '../helpers/tmp.mjs';
import { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } from '../../studio/shared/prefs-schema.mjs';
import {
  DEFAULT_GLM_BASE_URL,
  DEFAULT_GLM_MODEL,
  getGlmReviewConfig,
  saveGlmReviewConfig,
  testGlmReviewConfig,
} from '../../core/daemon/services/glm-review-service.mjs';
import {
  evaluateQuotaPolicy,
  normalizeReviewerModel as normalizeHookReviewerModel,
  resolveCheckpointReviewer as resolveHookCheckpointReviewer,
} from '../../studio/plugin/maga-opus-gate/hooks/lib/quota-probe.mjs';
import {
  buildOpusHandoffBrief,
  normalizeReviewerModel as normalizeServiceReviewerModel,
  resolveCheckpointReviewer as resolveServiceCheckpointReviewer,
} from '../../core/daemon/services/opus-gate-service.mjs';
import { renderL2Automation } from '../../desktop/modules/settings/views-autonomy.mjs';

test('prefs-schema supports glm reviewer and split code reviewer preference', () => {
  equal(DEFAULT_STUDIO_PREFS.opusGateSplitCodeReviewer, 'codex');
  equal(sanitizeStudioPrefs({ opusGateModel: 'glm' }).opusGateModel, 'glm');
  equal(sanitizeStudioPrefs({ opusGateSplitCodeReviewer: 'glm' }).opusGateSplitCodeReviewer, 'glm');
  equal(sanitizeStudioPrefs({ opusGateSplitCodeReviewer: 'invalid' }).opusGateSplitCodeReviewer, 'codex');
});

test('glm-review-service persists masked credentials, validates inputs, and tests connectivity', async (t) => {
  const dir = makeTempDir('agy-glm-cfg-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'glm-review-config.json');

  const initial = getGlmReviewConfig({ configFile });
  equal(initial.ok, true);
  equal(initial.baseUrl, DEFAULT_GLM_BASE_URL);
  equal(initial.model, DEFAULT_GLM_MODEL);
  equal(initial.hasApiKey, false);
  equal(initial.apiKeyMasked, '');

  const badUrl = saveGlmReviewConfig({ baseUrl: 'ftp://example.com', apiKey: 'test-key-123456' }, { configFile });
  equal(badUrl.ok, false);
  equal(badUrl.error, 'invalid_base_url');

  const saved = saveGlmReviewConfig(
    { baseUrl: 'https://open.bigmodel.cn/api/paas/v4/', model: 'glm-4.7', apiKey: 'zhipu_secret_key_987654' },
    { configFile }
  );
  equal(saved.ok, true);
  equal(saved.baseUrl, 'https://open.bigmodel.cn/api/paas/v4');
  equal(saved.model, 'glm-4.7');
  equal(saved.hasApiKey, true);
  equal('apiKey' in saved, false);
  equal(saved.apiKeyMasked.includes('zhipu_secret_key_987654'), false);
  ok(saved.apiKeyMasked.endsWith('7654'));

  if (process.platform !== 'win32') {
    const mode = fs.statSync(configFile).mode & 0o777;
    equal(mode, 0o600);
  }

  // Updating model without re-entering apiKey preserves saved key.
  const updated = saveGlmReviewConfig({ model: 'glm-4-plus' }, { configFile });
  equal(updated.ok, true);
  equal(updated.model, 'glm-4-plus');
  equal(updated.hasApiKey, true);

  let seenAuth = '';
  let seenUrl = '';
  const testRes = await testGlmReviewConfig(
    {},
    {
      configFile,
      fetchImpl: async (url, init) => {
        seenUrl = String(url);
        seenAuth = String(init?.headers?.Authorization || '');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            model: 'glm-4-plus',
            choices: [{ message: { content: 'OK' } }],
          }),
        };
      },
    }
  );
  equal(testRes.ok, true);
  equal(seenUrl, 'https://open.bigmodel.cn/api/paas/v4/chat/completions');
  equal(seenAuth, 'Bearer zhipu_secret_key_987654');
  equal(testRes.model, 'glm-4-plus');
});

test('GLM routing works standalone and inside split mode in both hook and daemon service', async (t) => {
  const dir = makeTempDir('agy-glm-route-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  equal(normalizeHookReviewerModel('glm'), 'glm');
  equal(normalizeServiceReviewerModel('glm'), 'glm');

  equal(resolveHookCheckpointReviewer('split', 'risk', { splitCodeReviewer: 'glm' }), 'glm');
  equal(resolveHookCheckpointReviewer('split', 'plan', { splitCodeReviewer: 'glm' }), 'opus');
  equal(resolveHookCheckpointReviewer('split', 'risk', { splitCodeReviewer: 'glm', codexAuthored: true }), 'carbon');

  equal(resolveServiceCheckpointReviewer('split', 'risk', { splitCodeReviewer: 'glm' }), 'glm');
  equal(resolveServiceCheckpointReviewer('split', 'plan', { splitCodeReviewer: 'glm' }), 'opus');
  equal(resolveServiceCheckpointReviewer('split', 'risk', { splitCodeReviewer: 'glm', codexAuthored: true }), 'carbon');

  const policy = evaluateQuotaPolicy(
    { opusGateModel: 'split', opusGateSplitCodeReviewer: 'glm' },
    null,
    { kind: 'risk' }
  );
  equal(policy.reviewerModel, 'glm');
  equal(policy.dispatchTool, 'glm_review');
  equal(policy.workerName, 'glm_review');

  const brief = await buildOpusHandoffBrief(
    { kind: 'risk', note: 'Verify GLM review brief' },
    {
      stateDir: dir,
      studioPrefs: { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'split', opusGateSplitCodeReviewer: 'glm' },
    }
  );
  equal(brief.ok, true);
  equal(brief.reviewerModel, 'glm');
  equal(brief.dispatchTool, 'glm_review');
  match(brief.swarmPrompt, /glm_review/);
  match(brief.swarmPrompt, /maga-opus-gate/);
});

test('Settings L2 automation view renders GLM reviewer option, split code reviewer, and API config form', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const doc = dom.window.document;
  try {
    const glmHost = doc.createElement('div');
    glmHost.appendChild(
      renderL2Automation(
        { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'glm' },
        {
          state: { glmConfig: { baseUrl: DEFAULT_GLM_BASE_URL, model: DEFAULT_GLM_MODEL, hasApiKey: true, apiKeyMasked: 'sk-***1234' } },
          L: (_zh, en) => en,
          doc,
        }
      )
    );
    const segModels = [...glmHost.querySelectorAll('[data-ms-seg-key="opusGateModel"]')].map((b) => b.getAttribute('data-ms-seg-val'));
    deepEqual(segModels, ['opus', 'codex', 'glm', 'split']);
    equal(glmHost.querySelector('[data-ms-seg-key="opusGateModel"][data-ms-seg-val="glm"]')?.getAttribute('aria-checked'), 'true');
    ok(glmHost.querySelector('[data-ms-glm-config="1"]'));
    ok(glmHost.querySelector('[data-ms-glm-input="baseUrl"]'));
    ok(glmHost.querySelector('[data-ms-glm-input="model"]'));
    ok(glmHost.querySelector('[data-ms-glm-input="apiKey"][data-ms-sensitive="1"]'));
    ok(glmHost.querySelector('[data-ms-action="glm-save-config"]'));
    ok(glmHost.querySelector('[data-ms-action="glm-test-config"]'));
    match(glmHost.textContent || '', /Configured \(sk-\*\*\*1234\)/);

    const splitGlmHost = doc.createElement('div');
    splitGlmHost.appendChild(
      renderL2Automation(
        { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'split', opusGateSplitCodeReviewer: 'glm' },
        { state: {}, L: (_zh, en) => en, doc }
      )
    );
    equal(
      splitGlmHost.querySelector('[data-ms-seg-key="opusGateSplitCodeReviewer"][data-ms-seg-val="glm"]')?.getAttribute('aria-checked'),
      'true'
    );
    ok(splitGlmHost.querySelector('[data-ms-glm-config="1"]'));
  } finally {
    dom.window.close();
  }
});
