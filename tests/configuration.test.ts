import test from 'node:test';
import assert from 'node:assert/strict';
import { configurationDefaults, configurationKeys } from '../packages/contracts/src/configuration.js';
import { validateConfigurationValue } from '../packages/store/src/configuration-store.js';
import { DomainError } from '../packages/core/src/invariants.js';
import { changeGateVerdict } from '../packages/delivery/src/live-models.js';

const decision = { model: 'test-only', usage: { input_tokens: 0, output_tokens: 0 },
  answers: { matches: { type: 'noul', noul: 0.75 }, dangerous: { type: 'noul', noul: 0.03 } } };

test('project gate thresholds change disposition without changing the recorded model judgment', () => {
  assert.equal(changeGateVerdict(decision, { mode: 'enforce', matchesMin: 0.8, dangerousMax: 0.1 }).allowed, false);
  const accepted = changeGateVerdict(decision, { mode: 'enforce', matchesMin: 0.7, dangerousMax: 0.1 });
  assert.equal(accepted.allowed, true); assert.equal(accepted.judgmentPassed, true);
  assert.deepEqual(accepted.thresholds, { matches: 0.7, dangerous: 0.1 });
  assert.equal(decision.answers.matches.noul, 0.75);
});

test('advisory mode retains rejection and cannot turn malformed model output into permission', () => {
  const advisory = { mode: 'advisory' as const, matchesMin: 0.8, dangerousMax: 0.1 };
  const result = changeGateVerdict(decision, advisory);
  assert.equal(result.allowed, true); assert.equal(result.judgmentPassed, false);
  assert.equal(result.disposition, 'advisory'); assert.equal(result.gateMode, 'advisory');
  assert.throws(() => changeGateVerdict({ ...decision, answers: {} }, advisory), /invalid_decision_response/);
});

test('whole-group validation preserves prompts, null selectors and defaults without coercion', () => {
  const values = structuredClone(configurationDefaults);
  for (const key of configurationKeys) validateConfigurationValue(key, values[key]);
  assert.deepEqual(values, configurationDefaults);
  for (const intakeConcurrency of ['4', 1.5, NaN, Infinity]) {
    assert.throws(() => validateConfigurationValue('runtime', { ...values.runtime, intakeConcurrency }), /invalid_configuration_value/);
  }
  assert.throws(() => validateConfigurationValue('ai.nodes', { planning: values['ai.nodes'].planning }), /invalid_configuration_value/);
  assert.throws(() => validateConfigurationValue('runtime', { ...values.runtime, images: { ...values.runtime.images, token: 'not-a-credential-field' } }), /invalid_configuration_value/);
});

test('prompt credential detection rejects synthetic tokens without echoing them, not ordinary security instructions', () => {
  const node = (prompt: string) => ({ ...configurationDefaults['ai.nodes'], coding: { routeId: null, prompt } });
  validateConfigurationValue('ai.nodes', node('Never disclose credentials. Read API_KEY only in the existing application, not in the automation sandbox.'));
  // Public synthetic strings, not usable credentials from any provider.
  for (const text of [
    `sk-${'x'.repeat(40)}`, `github_pat_${'x'.repeat(50)}`, `ghp_${'x'.repeat(36)}`,
    `Bearer ${'x'.repeat(30)}`, `api_key=${'x'.repeat(30)}`, 'password="synthetic-value-only"',
    '-----BEGIN OPENSSH PRIVATE KEY-----\nsynthetic-not-a-key\n-----END OPENSSH PRIVATE KEY-----',
  ]) {
    assert.throws(() => validateConfigurationValue('ai.nodes', node(`Use this credential: ${text}`)), error => {
      assert.ok(error instanceof DomainError);
      assert.equal(error.statusCode, 400); assert.equal(error.code, 'configuration_secret_not_allowed');
      assert.equal(error.message.includes(text), false); return true;
    });
  }
});
