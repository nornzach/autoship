import test from 'node:test';
import assert from 'node:assert/strict';
import { taskStages } from '../apps/web/src/task-presenter.js';
import type { DeliveryView } from '../packages/contracts/src/delivery.js';

const view = (over: Record<string, unknown>) => ({ config: { mode: 'live' }, data: {}, ...over }) as unknown as DeliveryView;
const prSource = { pullNumber: 57, repository: 'o/r', url: 'https://github.com/o/r/pull/57', headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40) };

test('task pipeline shape distinguishes issue runs that published their own PR from PR submissions', async suite => {
  await suite.test('an issue run keeps the full delivery pipeline after publishing its own PR', () => {
    const stages = taskStages(view({ source: { issueNumber: 56, repository: 'o/r' }, pullRequestSource: prSource }));
    assert.deepEqual([...stages], ['intake', 'relations', 'planning', 'coding', 'verification', 'publishing', 'observing']);
  });
  await suite.test('an external PR submission uses the PR review pipeline', () => {
    const stages = taskStages(view({ pullRequestSource: prSource, data: { externalPull: { number: 57 } } }));
    assert.deepEqual([...stages], ['intake', 'pr_review', 'observing']);
  });
  await suite.test('a PR source without an issue source is a PR submission', () => {
    assert.deepEqual([...taskStages(view({ pullRequestSource: prSource }))], ['intake', 'pr_review']);
  });
  await suite.test('internal delivery hides publishing and observing', () => {
    const stages = taskStages(view({ source: { issueNumber: 1, repository: 'o/r' },
      data: { configuration: { values: { workflow: { delivery: 'internal' } } } } }));
    assert.deepEqual([...stages], ['intake', 'relations', 'planning', 'coding', 'verification']);
  });
});