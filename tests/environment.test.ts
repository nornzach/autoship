import assert from 'node:assert/strict';
import { test } from 'node:test';
import { environmentDraftSchema } from '../packages/contracts/src/environment.js';
import { applyEnvironmentReply } from '../apps/server/src/environment.js';
import { adapters } from '../apps/server/src/agents.js';

const original = environmentDraftSchema.parse({ image: 'registry.example:5000/dev/node:24', environment: 'make tools', verifyScript: 'sh check.sh', workspace: {
  primary: 'app', repositories: [{ path: '.', repo: 'example/library' }], pins: [{ consumer: 'app', dependency: '.', file: 'versions.json', key: 'sha' }],
  services: { storage: { image: 'postgres:17-alpine', environment: { POSTGRES_DB: 'ledger' }, healthcheck: { test: ['CMD', 'pg_isready'] } } },
} });
const reply = (patch: unknown[]) => JSON.stringify({ message: '配置建议', patch });

test('a follow-up edits one property of the current draft and a question leaves all fields intact', () => {
  const { draft } = applyEnvironmentReply(original, reply([{ op: 'replace', path: '/workspace/services/storage/memoryMiB', value: 320 }]));
  assert.deepEqual(draft, { ...original, workspace: { ...original.workspace, services: { storage: { ...original.workspace.services.storage, memoryMiB: 320 } } } });
  assert.equal(original.workspace.services.storage!.memoryMiB, 512);
  assert.deepEqual(applyEnvironmentReply(draft, reply([])).draft, draft);
});

test('invalid multi-operation proposals are atomic and cannot touch execution or bypass service and pin validation', () => {
  const first = { op: 'replace', path: '/verifyScript', value: 'sh other.sh' };
  for (const [path, value] of [['/execution', 'host'], ['/workspace', {}], ['/workspace/services/storage/ports', ['5432:5432']],
    ['/workspace/pins/0/dependency', 'missing'], ['/image', 'base\nFROM different'], ['/workspace/services/constructor/extra', 1]]) {
    assert.throws(() => applyEnvironmentReply(original, reply([first, { op: 'add', path, value }])));
    assert.equal(original.verifyScript, 'sh check.sh');
  }
});

test('both dialogue adapters accept input on stdin with executable tools disabled', () => {
  const config = { prompt: 'private draft', system: 'draft settings', readOnly: true, dialogue: true, provider: null, baseUrl: null, model: '', execution: 'host' as const, sessionDir: '/scratch' };
  const pi = adapters.pi.launch(config), claude = adapters['claude-code'].launch(config);
  assert.ok(pi.args.includes('--no-tools') && pi.args.includes('--no-extensions'));
  assert.equal(claude.args[claude.args.indexOf('--tools') + 1], '');
  assert.ok(claude.args.includes('--strict-mcp-config'));
  for (const entry of [pi, claude]) assert.ok(!entry.args.includes(config.prompt));
});

test('automatic repository suggestions fill gaps; only explicit dialogue can remove or change existing requirements', () => {
  const patch = reply([{ op: 'remove', path: '/workspace/services/storage' }]);
  assert.throws(() => applyEnvironmentReply(original, patch, true), /不能改动现有/);
  assert.deepEqual(applyEnvironmentReply(original, patch).draft.workspace.services, {});
  const append = reply([{ op: 'add', path: '/workspace/repositories/-', value: { path: 'contracts', repo: 'example/contracts' } }]);
  assert.equal(applyEnvironmentReply(original, append, true).draft.workspace.repositories.length, 2);
});
