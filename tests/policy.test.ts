import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Decision, Item } from '../packages/contracts/src/index.js';
import { levelFor } from '../apps/server/src/flow.js';
import { defaultPolicy, defaultSettings } from '../apps/server/src/store.js';

const project = { id: 'p', name: 'p', repo: 'o/r', localPath: null, baseBranch: 'main', brief: '', rules: '', policy: defaultPolicy(), settings: defaultSettings(), paused: false, createdAt: '' };
const item = (trust: Item['trust'], source: Item['source'] = 'github'): Item => ({
  id: 'i', projectId: 'p', source, kind: source === 'manual' ? 'message' : 'issue', number: 1, title: 't', body: '', author: 'a', trust, url: null, state: 'open', thread: [], notes: [], createdAt: '',
});
const decision = (risk: Decision['risk']): Decision => ({
  action: 'implement', title: 't', reason: '', worthIt: true, risk, reply: null, labels: [], duplicateOf: null, plan: null, verify: [], agent: null, question: null, memory: [],
});

test('autonomy levels follow the policy with trust and risk adjustments', () => {
  assert.equal(levelFor('code', project, item('owner'), decision('low'), false), 'auto');
  assert.equal(levelFor('code', project, item('other'), decision('low'), false), 'ask');
  assert.equal(levelFor('pr', project, item('owner'), decision('high'), false), 'ask');
  assert.equal(levelFor('reply', project, item('other'), decision('high'), false), 'auto');
  assert.equal(levelFor('merge', project, item('owner'), decision('low'), false), 'off');
  assert.equal(levelFor('close', project, item('owner', 'manual'), decision('low'), false), 'auto');
  assert.equal(levelFor('pr', project, item('owner'), decision('low'), true), 'off');
});
