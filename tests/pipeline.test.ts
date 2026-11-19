import test from 'node:test';
import assert from 'node:assert/strict';
import { createPipeline } from '../apps/supervisor/src/pipeline.js';
import type { Store, Claim } from '../packages/store/src/store.js';
import type { DeliveryStore } from '../packages/store/src/delivery-store.js';
import type { GitHubAdapter } from '../packages/delivery/src/github.js';
import type { DeliveryData, ExecutionConfig, ModelRoute } from '../packages/contracts/src/delivery.js';

const claim: Claim = { projectId: 'project', runId: 'run', workItemId: 'work', attemptId: 'attempt', owner: 'worker', generation: 1, stage: 'observing' };
const config: ExecutionConfig = { projectId: 'project', revision: 1, enabled: true, mode: 'live', repository: 'fixture/repo', baseBranch: 'main',
  decisionRoute: 'decision', codingRoute: 'coding', fallbackRoute: null, agentId: 'pi', executorId: 'primary' };
function fixture(failedCheckpoint = 0, sourcePresent = true, ciConfigured = true, autoMerge = ciConfigured) {
  const routes: ModelRoute[] = ['decision', 'coding'].map(role => ({ id: role, name: role, role: role as ModelRoute['role'],
    provider: role === 'decision' ? 'typesafe' : 'openai', model: 'fixture', endpoint: 'https://model.invalid', credentialRef: null,
    revision: 1, probeStatus: 'ready', probeReason: null, probeDigest: null }));
  let data: DeliveryData = { mode: 'live', routes, headSha: 'head', prNumber: 1,
    profile: { version: 1, adapter: 'general', repository: config.repository, baseBranch: 'main', visibility: 'private', language: 'go',
      snapshot: { include: ['**'], exclude: [], maxFiles: 10, maxFileBytes: 4096, maxTotalBytes: 32768 },
      context: { files: ['*.go'], maxBytes: 4096 }, scope: { editable: ['*.go'], maxFiles: 1, maxFileBytes: 4096 },
      sourcePolicy: { kind: 'go-ast', module: 'fixture', allowedImports: ['fmt'] },
      verification: { image: `sha256:${'a'.repeat(64)}`, memory: '256m', cpus: '1', pids: 64, timeoutMs: 10000, tmpfsExec: true,
        regression: [{ name: 'test', argv: ['test', './...'] }], baselineRegression: true,
        acceptance: { kind: 'go-test', mountPath: 'acceptance_test.go', packageDir: '.', testPrefix: 'TestAcceptance', argv: ['test', './...'] } },
      agent: { contextWindow: 8192, maxRequestBytes: 8192, maxOutputTokens: 1024 },
      ci: ciConfigured ? { workflowPath: '.github/workflows/checks.yml', jobs: ['test'] } : null,
      integration: { merge: autoMerge ? 'auto' : 'disabled', method: 'squash' }, notify: { issueComment: true } } };
  const log: string[] = [], saved: DeliveryData[] = [];
  const events: { kind: string; payload: Record<string, unknown> }[] = [];
  let checkpoints = 0;
  let completed: Record<string, unknown> | undefined;
  const store = { run: async () => ({ title: 'fixture', body: 'fixture' }) } as unknown as Store;
  const delivery = {
    view: async () => ({ config, data }),
    checkpoint: async (_claim: Claim, next: DeliveryData) => {
      log.push(`checkpoint:${++checkpoints}`);
      if (checkpoints === failedCheckpoint) return false;
      data = structuredClone(next); saved.push(data); return true;
    },
    recordEvent: async (_claim: Claim, kind: string, payload: Record<string, unknown>) => { log.push(kind); events.push({ kind, payload }); },
    advance: async (_claim: Claim, next: null, result: DeliveryData, evidence: Record<string, unknown>) => {
      assert.equal(next, null);
      log.push('complete'); data = result; completed = evidence; return true;
    },
  } as unknown as DeliveryStore;
  const github = {
    comment: async (_config: ExecutionConfig, input: DeliveryData) => {
      const phase = input.integration?.merged ? 'merged' : 'created'; log.push(`comment:${phase}`);
      if (!sourcePresent) return input;
      return { ...input, integration: { ...input.integration, merged: phase === 'merged', commented: true, commentPhase: phase,
        commentUrl: 'https://github.com/fixture/repo/issues/2#issuecomment-1001' } };
    },
    observe: async (_config: ExecutionConfig, input: DeliveryData) => {
      log.push('observe');
      return { ...input, checks: ciConfigured ? [{ name: 'test', status: 'completed', conclusion: 'success', url: null }] : [] };
    },
    merge: async (_config: ExecutionConfig, input: DeliveryData) => {
      assert.deepEqual(data.checks, input.checks); assert.equal(saved.length, 2);
      log.push('merge'); return { ...input, integration: { ...input.integration, merged: true, mergeSha: 'merged' } };
    },
  } as unknown as GitHubAdapter;
  const process = createPipeline({ store, delivery, github: async () => github });
  return { process, log, saved, events, get data() { return data; }, get completed() { return completed; } };
}

test('observation checkpoints CI and merge receipts before completing with the final notification', async () => {
  const h = fixture();
  const { process, log, saved, events } = h;
  await process(claim, new AbortController().signal);
  assert.deepEqual(log, ['comment:created', 'checkpoint:1', 'delivery.notified', 'observe', 'checkpoint:2', 'merge',
    'checkpoint:3', 'delivery.merged', 'comment:merged', 'delivery.notified', 'complete']);
  assert.equal(saved[1]?.checks?.[0]?.conclusion, 'success');
  assert.equal(saved[2]?.integration?.mergeSha, 'merged');
  assert.equal(h.data.integration?.commentPhase, 'merged');
  assert.deepEqual(events.filter(event => event.kind === 'delivery.notified'), ['created', 'merged'].map(phase => ({
    kind: 'delivery.notified', payload: { prNumber: 1, commentUrl: 'https://github.com/fixture/repo/issues/2#issuecomment-1001', phase },
  })));
});

test('PR review resumes from its confirmed model receipt and writes only with explicit opt-in', async () => {
  const configuration = structuredClone(fixture().data.profile!);
  const result = { summary: 'One finding', findings: [], model: 'fixture', usage: { input_tokens: 20, output_tokens: 3 },
    headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), sourceDigest: 'c'.repeat(64), inputDigest: 'd'.repeat(64) };
  const prUrl = 'https://github.com/fixture/repo/pull/9', reviewUrl = `${prUrl}#pullrequestreview-42`;
  const logs: string[] = [];
  let data: DeliveryData = { routes: [], prReview: result };
  let optIn = false, remoteConfirmed = false;
  const process = createPipeline({ store: { async run() { return {}; } } as unknown as Store, delivery: {
    async view() { return { config, data: { ...data, profile: { ...configuration, adapter: 'pilot', notify: { issueComment: false, pullRequestReview: optIn } } } }; },
    async confirmedPullRequestReview() { return { pullNumber: 9, url: prUrl, result }; },
    async stop(_claim: Claim, reason: string) { logs.push(reason); },
    async advance(_claim: Claim, stage: null, next: DeliveryData, evidence: Record<string, unknown>) {
      assert.equal(stage, null);
      assert.equal(evidence.githubReviewPosted, remoteConfirmed);
      data = next;
      logs.push('complete');
      return true;
    },
  } as unknown as DeliveryStore, github: async () => {
    assert.equal(optIn, true);
    return { async publishPullRequestReview(_config: ExecutionConfig, _claim: Claim, _profileStore: DeliveryStore,
      _profile: unknown, receipt: typeof result) {
      assert.deepEqual(receipt, result);
      logs.push('publish-or-reconcile');
      return remoteConfirmed ? { status: 'confirmed', reviewUrl, reviewId: '42' } : { status: 'unknown' };
    } } as unknown as GitHubAdapter;
  } });
  const reviewClaim: Claim = { ...claim, stage: 'pr_review' };
  await process(reviewClaim, new AbortController().signal);
  assert.deepEqual(logs.splice(0), ['complete']);
  optIn = true;
  await process(reviewClaim, new AbortController().signal);
  assert.deepEqual(logs.splice(0), ['publish-or-reconcile', 'pr_review_write_unknown']);
  remoteConfirmed = true;
  await process({ ...reviewClaim, generation: 2 }, new AbortController().signal);
  assert.deepEqual(logs, ['publish-or-reconcile', 'complete']);
  assert.equal(data.prReview?.githubReviewUrl, reviewUrl);
});

test('observation without a linked issue skips notifications and still observes, merges and completes', async () => {
  const h = fixture(0, false);
  await h.process(claim, new AbortController().signal);
  assert.deepEqual(h.log, ['comment:created', 'checkpoint:1', 'delivery.notification_skipped', 'observe', 'checkpoint:2', 'merge',
    'checkpoint:3', 'delivery.merged', 'comment:merged', 'delivery.notification_skipped', 'complete']);
  assert.equal(h.saved[1]?.checks?.[0]?.conclusion, 'success');
  assert.deepEqual(h.data.integration, { merged: true, mergeSha: 'merged' });
  assert.equal(h.log.includes('delivery.notified'), false);
  assert.deepEqual(h.events.filter(event => event.kind === 'delivery.notification_skipped'), ['created', 'merged'].map(phase => ({
    kind: 'delivery.notification_skipped', payload: { prNumber: 1, reason: 'no_linked_issue', phase },
  })));
});

test('observation without configured CI confirms only PR creation and never merges', async () => {
  const scenario = fixture(0, true, false);
  await scenario.process(claim, new AbortController().signal);
  assert.deepEqual(scenario.log, ['comment:created', 'checkpoint:1', 'delivery.notified', 'observe', 'checkpoint:2', 'complete']);
  assert.equal(scenario.completed?.outcome, 'pr_created_without_ci');
  assert.deepEqual(scenario.completed?.checks, []);
  assert.equal(scenario.data.integration?.merged, false);
});

test('PR-only delivery notifies after persisting successful CI for the published head', async () => {
  const scenario = fixture(0, true, true, false);
  await scenario.process(claim, new AbortController().signal);
  assert.deepEqual(scenario.log, ['observe', 'checkpoint:1', 'comment:created', 'delivery.notified', 'complete']);
  assert.equal(scenario.saved[0]?.headSha, 'head');
  assert.equal(scenario.saved[0]?.checks?.[0]?.conclusion, 'success');
  assert.equal(scenario.completed?.outcome, 'pr_checks_passed');
  assert.equal(scenario.data.integration?.merged, false);

  const stale = fixture(1, true, true, false);
  await assert.rejects(stale.process(claim, new AbortController().signal), /lease_lost/);
  assert.deepEqual(stale.log, ['observe', 'checkpoint:1']);
});

test('lost checkpoint ownership prevents later external actions and completion', async () => {
  for (const failedAt of [1, 2, 3]) {
    const { process, log } = fixture(failedAt);
    await assert.rejects(process(claim, new AbortController().signal), /lease_lost/);
    assert.equal(log.at(-1), `checkpoint:${failedAt}`);
    assert.equal(log.includes('merge'), failedAt === 3);
    assert.equal(log.includes('comment:merged'), false);
    assert.equal(log.includes('complete'), false);
  }
});

function publishFixture(replanAccepted: boolean) {
  const publishingClaim: Claim = { ...claim, stage: 'publishing', generation: 4 };
  const routes: ModelRoute[] = ['decision', 'coding'].map(role => ({ id: role, name: role, role: role as ModelRoute['role'],
    provider: role === 'decision' ? 'typesafe' : 'openai', model: 'fixture', endpoint: 'https://model.invalid', credentialRef: null,
    revision: 1, probeStatus: 'ready', probeReason: null, probeDigest: null }));
  const data: DeliveryData = { mode: 'live', routes, baseSha: 'old-base', artifactDigest: 'artifact',
    profile: { version: 1, adapter: 'general', repository: config.repository, baseBranch: 'main', visibility: 'private', language: 'go',
      snapshot: { include: ['**'], exclude: [], maxFiles: 10, maxFileBytes: 4096, maxTotalBytes: 32768 },
      context: { files: ['*.go'], maxBytes: 4096 }, scope: { editable: ['*.go'], maxFiles: 1, maxFileBytes: 4096 },
      sourcePolicy: { kind: 'go-ast', module: 'fixture', allowedImports: ['fmt'] },
      verification: { image: `sha256:${'a'.repeat(64)}`, memory: '256m', cpus: '1', pids: 64, timeoutMs: 10000, tmpfsExec: true,
        regression: [{ name: 'test', argv: ['test', './...'] }], baselineRegression: true,
        acceptance: { kind: 'go-test', mountPath: 'acceptance_test.go', packageDir: '.', testPrefix: 'TestAcceptance', argv: ['test', './...'] } },
      agent: { contextWindow: 8192, maxRequestBytes: 8192, maxOutputTokens: 1024 },
      ci: null, integration: { merge: 'disabled', method: 'squash' }, notify: { issueComment: false } } };
  const log: string[] = [];
  const store = { run: async () => ({ title: 'fixture', body: 'fixture' }) } as unknown as Store;
  const delivery = {
    view: async () => ({ config, data }),
    replan: async (_claim: Claim, reason: string) => { log.push(`replan:${reason}`); return replanAccepted; },
    stop: async (_claim: Claim, reason: string, _retry: boolean, wait: boolean) => { log.push(`stop:${reason}:${wait}`); },
    advance: async () => { log.push('advance'); return true; },
  } as unknown as DeliveryStore;
  const github = { publish: async () => { log.push('publish'); throw new Error('base_revision_changed_replan_required'); } } as unknown as GitHubAdapter;
  const process = createPipeline({ store, delivery, github: async () => github });
  return { process, log, publishingClaim };
}

test('mainline advance before a PR replans once against the new base', async () => {
  const { process, log, publishingClaim } = publishFixture(true);
  await process(publishingClaim, new AbortController().signal);
  assert.deepEqual(log, ['publish', 'replan:base_revision_changed_replan_required']);
});

test('mainline advance falls back to a manual wait when the replan budget is exhausted', async () => {
  const { process, log, publishingClaim } = publishFixture(false);
  await process(publishingClaim, new AbortController().signal);
  assert.deepEqual(log, ['publish', 'replan:base_revision_changed_replan_required', 'stop:base_revision_changed_replan_required:true']);
});
