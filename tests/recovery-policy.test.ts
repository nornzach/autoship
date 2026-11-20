import test from 'node:test';
import assert from 'node:assert/strict';
import { canReplanRun, isModelCapacityWait } from '../packages/contracts/src/recovery.js';

test('replan eligibility covers capacity waits, exhausted coding routes and rejected browser acceptance specs', () => {
  assert.equal(isModelCapacityWait({ status: 'waiting_model_capacity', stage: 'planning', reason: 'run_model_call_limit' }), true);
  assert.equal(canReplanRun({ status: 'waiting_model_capacity', stage: 'planning', reason: 'run_model_call_limit' }), true);
  assert.equal(canReplanRun({ status: 'failed', stage: 'coding', reason: 'all_model_routes_unavailable' }), true);
  assert.equal(canReplanRun({ status: 'waiting_model_capacity', stage: 'planning', reason: 'browser_acceptance_rejected' }), true);
  assert.equal(canReplanRun({ status: 'waiting_model_capacity', stage: 'planning', reason: 'acceptance_invalid' }), false);
  assert.equal(canReplanRun({ status: 'failed', stage: 'observing', reason: 'pr_review_source_changed' }), false);
  assert.equal(canReplanRun({ status: 'succeeded', stage: 'observing', reason: 'merged' }), false);
});