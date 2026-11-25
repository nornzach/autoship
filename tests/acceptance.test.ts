import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readAcceptance, verifyCommands } from '../apps/server/src/acceptance.js';
import type { Run } from '../packages/contracts/src/index.js';

test('implementation criteria require ordered steps, an expected result and an executable check', () => {
  const criterion = { steps: ['输入 2 和 4', '计算中位数'], expected: '结果为 3', command: 'npm test -- median' };
  assert.deepEqual(readAcceptance([criterion]), [criterion]);
  for (const invalid of [[], [{ ...criterion, steps: [] }], [{ ...criterion, expected: ' ' }], [{ ...criterion, command: null }]]) assert.equal(readAcceptance(invalid), undefined);
});

test('coding and replay cannot replace planned checks or rerun a stateful acceptance script under a different command', () => {
  const run = { decision: { acceptance: [{ command: 'test-median' }], verify: ['regression'] }, result: { verify: ['env -u AGENT_KEY sh verify-db.sh', 'test-median'] } } as Run;
  assert.deepEqual(verifyCommands(run), ['test-median', 'regression']);
  assert.deepEqual(verifyCommands({ ...run, replayOf: 'original' }), ['test-median', 'regression']);
  assert.deepEqual(verifyCommands(run, 'sh verify-db.sh'), ['sh verify-db.sh', 'test-median', 'regression']);
});
