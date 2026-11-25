import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toStepResult } from '../apps/server/src/flow.js';

test('optional coverage suggestions do not trigger rework', () => {
  assert.equal(toStepResult({ summary: '390px 和 1280px 均通过，可以另测平板。', blockers: [] })?.verdict, 'pass');
});

test('a concrete unmet requirement returns its evidence for repair', () => {
  const result = toStepResult({ blockers: [{ requirement: '390px 无横向溢出', evidence: 'scrollWidth 实测 418px' }] });
  assert.equal(result?.verdict, 'fail');
  assert.deepEqual(result?.issues, ['390px 无横向溢出 — scrollWidth 实测 418px']);
  assert.equal(toStepResult({ blockers: [{ requirement: '390px 无横向溢出' }] }), null);
  assert.equal(toStepResult({}), null);
});
