import test from 'node:test';
import assert from 'node:assert/strict';
import { failureDisposition } from '../apps/supervisor/src/worker-policy.js';
import { ModelUnavailable } from '../packages/delivery/src/models.js';

test('observing transient failures retry within the bounded budget while waits and other stages keep their disposition', () => {
  assert.deepEqual(failureDisposition('observing', new Error('pr_review_source_missing')),
    { reason: 'pr_review_source_missing', retry: true, wait: false });
  assert.deepEqual(failureDisposition('observing', new Error('pr_review_revision_changed')),
    { reason: 'pr_review_revision_changed', retry: false, wait: true });
  assert.deepEqual(failureDisposition('observing', new Error('merge_outcome_unknown')),
    { reason: 'merge_outcome_unknown', retry: false, wait: true });
  assert.deepEqual(failureDisposition('planning', new Error('acceptance_invalid')),
    { reason: 'acceptance_invalid', retry: false, wait: true });
  assert.deepEqual(failureDisposition('coding', new Error('source_policy_denied')),
    { reason: 'source_policy_denied', retry: false, wait: false });
  assert.deepEqual(failureDisposition('planning', new ModelUnavailable('model_unavailable')),
    { reason: 'model_unavailable', retry: true, wait: false });
  const network = failureDisposition('observing', new Error('fetch failed'));
  assert.equal(network.reason, 'external_operation_failed');
  assert.equal(network.retry, true);
  assert.equal(network.wait, false);
});