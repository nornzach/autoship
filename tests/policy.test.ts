import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Decision, Item } from '../packages/contracts/src/index.js';
import { levelFor } from '../apps/server/src/flow.js';
import { executionProject } from '../apps/server/src/acceptance.js';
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
  assert.equal(levelFor('pr', { ...project, policy: { ...project.policy, askOnHighRisk: false } }, item('owner'), decision('high'), false), 'auto');
  assert.equal(levelFor('reply', project, item('other'), decision('high'), false), 'auto');
  assert.equal(levelFor('merge', project, item('owner'), decision('low'), false), 'off');
  assert.equal(levelFor('close', project, item('owner', 'manual'), decision('low'), false), 'auto');
  assert.equal(levelFor('pr', project, item('owner'), decision('low'), true), 'off');
});

test('trusted-only policy applies to incoming PR merges and release-only proposals', () => {
  const policy = { ...project.policy, levels: { ...project.policy.levels, merge: 'auto' as const, release: 'auto' as const } };
  const pull = { ...item('other'), kind: 'pull_request' as const };
  assert.equal(levelFor('merge', { ...project, policy }, pull, decision('low'), false), 'ask');
  assert.equal(levelFor('merge', { ...project, policy }, { ...pull, trust: 'owner' }, decision('low'), false), 'auto');
  const publish = { ...decision('low'), action: 'release' as const };
  assert.equal(levelFor('release', { ...project, policy }, item('other'), publish, false), 'ask');
  assert.equal(levelFor('release', { ...project, policy }, item('owner'), publish, false), 'auto');
});

test('untrusted inputs use Docker for both agent sessions and verification regardless of merge approval', () => {
  const host = { ...project, settings: { ...project.settings, execution: 'host' as const, verifyExecution: 'host' as const } };
  const external = { ...item('other'), kind: 'pull_request' as const };
  const settings = executionProject(host, external).settings;
  assert.deepEqual([settings.execution, settings.verifyExecution], ['docker', 'docker']);
  assert.equal(executionProject(host, item('owner')).settings.execution, 'host');
  assert.equal(executionProject(host, { ...item('owner'), notes: [{ id: 'discussion', body: 'test', trust: 'other', at: '', author: 'user' }] }).settings.verifyExecution, 'docker');
});
