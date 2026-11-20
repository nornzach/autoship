import test from 'node:test';
import assert from 'node:assert/strict';
import { verificationStepKey } from '../packages/store/src/executor-store.js';
import { DomainError } from '../packages/core/src/invariants.js';

const key = (stage: string, step: string, suffix?: string) =>
  verificationStepKey(stage as never, suffix === undefined ? { step } : { step, suffix });

test('executor verification step keys bound the resolution recheck to known stages and suffixes', async suite => {
  await suite.test('issue-resolution recheck suffixes are accepted at the stages that run them', () => {
    for (const stage of ['planning', 'verification', 'observing']) {
      for (const suffix of ['resolution-parent-53', 'resolution-main-53', 'resolution-merged-53',
        'resolution-history-53-1', 'resolution-history-53-2', 'resolution-rewrite-1', 'resolution-rewrite-2', 'resolution-already-satisfied']) {
        assert.equal(key(stage, 'acceptance', suffix), `acceptance:${suffix}`);
      }
      assert.equal(key(stage, 'regression', 'resolution-regression'), 'regression:resolution-regression');
      assert.equal(key(stage, 'regression', 'resolution-merge-regression'), 'regression:resolution-merge-regression');
    }
  });

  await suite.test('existing planning and verification step keys keep working', () => {
    assert.equal(key('planning', 'acceptance', 'baseline'), 'acceptance:baseline');
    assert.equal(key('planning', 'acceptance', 'baseline-r3'), 'acceptance:baseline-r3');
    assert.equal(key('planning', 'isolation'), 'isolation');
    assert.equal(key('verification', 'acceptance', 'verification-0'), 'acceptance:verification-0');
    assert.equal(key('verification', 'policy', 'policy'), 'policy:policy');
    assert.equal(key('verification', 'regression', 'regression'), 'regression:regression');
  });

  await suite.test('unbounded or foreign suffixes and stages fail closed', () => {
    const rejected: [string, string, string?][] = [
      ['planning', 'acceptance', 'resolution-already-satisfied-extra'],
      ['planning', 'acceptance', 'resolution-parent-abc'],
      ['planning', 'acceptance', 'resolution-history-53-3'],
      ['planning', 'acceptance', 'resolution-rewrite-9'],
      ['planning', 'acceptance', 'arbitrary-command'],
      ['planning', 'acceptance', 'baseline-r4'],
      ['planning', 'policy', 'resolution-main-53'],
      ['coding', 'acceptance', 'resolution-main-53'],
      ['relations', 'regression', 'resolution-regression'],
    ];
    for (const [stage, step, suffix] of rejected) {
      assert.throws(() => key(stage, step, suffix), (error: unknown) => error instanceof DomainError && error.code === 'invalid_executor_job_step');
    }
  });
});