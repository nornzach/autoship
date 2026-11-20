import test from 'node:test';
import assert from 'node:assert/strict';
import type { Octokit } from '@octokit/rest';
import type { ClosedPullRequest, DeliveryData, ExecutionConfig } from '../packages/contracts/src/delivery.js';
import type { RepositoryProfile } from '../packages/contracts/src/profile.js';
import type { Claim } from '../packages/store/src/store.js';
import { GitHubAdapter } from '../packages/delivery/src/github.js';
import type { GitHubDeliveryStore } from '../packages/delivery/src/github.js';
import { digest } from '../packages/delivery/src/models.js';
import { normalizeSubmission, submissionDigest } from '../packages/core/src/invariants.js';
import { pullRequestDigest } from '../packages/core/src/github-source.js';

const config: ExecutionConfig = { projectId: 'project', revision: 1, enabled: true, mode: 'mock', repository: 'owner/repo',
  baseBranch: 'main', decisionRoute: 'decision', codingRoute: 'coding', fallbackRoute: null, agentId: 'patch-agent', executorId: 'primary' };
const claim: Claim = { projectId: config.projectId, runId: 'run', workItemId: 'work', generation: 1, attemptId: 'attempt', owner: 'worker', stage: 'observing' };
const profile: RepositoryProfile = {
  version: 1, adapter: 'general', repository: config.repository, baseBranch: 'main', visibility: 'private', language: 'go',
  snapshot: { include: ['**'], exclude: [], maxFiles: 10, maxFileBytes: 1000, maxTotalBytes: 10000 }, context: { files: [], maxBytes: 1000 },
  scope: { editable: ['calc.go'], maxFiles: 1, maxFileBytes: 1000 }, sourcePolicy: { kind: 'go-ast', module: 'example', allowedImports: ['fmt'] },
  verification: { image: `sha256:${'a'.repeat(64)}`, memory: '128m', cpus: '1', pids: 64, timeoutMs: 10000, tmpfsExec: false,
    regression: [{ name: 'test', argv: ['go', 'test', './...'] }], baselineRegression: true,
    acceptance: { kind: 'go-test', mountPath: 'acceptance_test.go', packageDir: '.', testPrefix: 'Test', argv: ['go', 'test'] } },
  agent: { contextWindow: 4096, maxRequestBytes: 4096, maxOutputTokens: 256 },
  ci: { workflowPath: '.github/workflows/checks.yml', jobs: ['regression'] },
  integration: { merge: 'auto', method: 'squash' }, notify: { issueComment: true },
};
const actor = { id: 42, login: 'owner' };
const prUrl = 'https://github.com/owner/repo/pull/7';
const commentUrl = 'https://github.com/owner/repo/issues/1#issuecomment-1001';
const edits = [{ path: 'calc.go', content: 'package calc\n' }];
function fixtureData(): DeliveryData {
  return { mode: 'mock', profile, profileDigest: digest(profile), baseSha: 'base', baseTree: 'tree', edits, artifactDigest: digest(edits),
    verification: { passed: true, baselineFailed: true, digest: digest(edits), image: 'fixture', runs: 1, policy: 'go_test_events_v1' },
    acceptance: { path: 'acceptance_test.go', content: 'test', digest: digest('test'), authorRoute: 'coding', authorModel: 'mock', packageDir: '.', tests: ['TestAcceptance'] },
    headSha: 'head', prNumber: 7, prUrl,
    checks: [{ name: 'regression', status: 'completed', conclusion: 'success', url: 'https://github.com/owner/repo/actions/runs/50/job/1' }] };
}
// These are the existing v1 grant formats, deliberately independent of adapter
// implementation: recovery must not rewrite journal digests during this fix.
function publishGrant(data: DeliveryData, target = config) {
  return digest({ config: target, profileDigest: data.profileDigest ?? null, baseSha: data.baseSha, artifactDigest: data.artifactDigest,
    acceptanceDigest: data.acceptance?.digest ?? null, verification: data.verification,
    ...(target.mode === 'live' ? { decisions: [data.decision, data.planDecision, data.reviewDecision], harness: data.harness } : {}),
    action: `create_private_${target.mode}_pr`, branch: 'autoship/run', policyVersion: 2 });
}
function mergeGrant(data: DeliveryData) {
  return digest({ action: 'merge_verified_pr', runId: claim.runId, prNumber: data.prNumber, headSha: data.headSha,
    baseSha: data.baseSha, profileDigest: data.profileDigest, checks: data.checks, method: 'squash', policyVersion: 1 });
}
function commentGrant(data: DeliveryData) {
  return digest({ action: 'issue_status_comment', runId: claim.runId, prNumber: data.prNumber, headSha: data.headSha,
    profileDigest: data.profileDigest ?? null, checks: data.checks, merged: data.integration?.merged ?? false, policyVersion: 1 });
}
function earlyBody(data: DeliveryData) {
  return `autoship-run:run\n\nAutoship status: PR created and independently verified; awaiting CI checks.\n\n- PR: ${prUrl}\n- Head: head\n- Artifact: ${data.artifactDigest}\n- Acceptance: ${data.acceptance?.digest}\n- Run: run\n\nThis is an automated delivery receipt, not a human review.`;
}
type Journal = { grant_digest: string; status: string; ref: string | null };
function harness(sourcePresent = true) {
  const data = fixtureData(); data.grantDigest = publishGrant(data);
  const log: string[] = [];
  const action = { run_id: claim.runId, project_id: claim.projectId, grant_digest: data.grantDigest, head_sha: 'head',
    branch: 'autoship/run', status: 'confirmed', pr_number: 7 as number | null, pr_url: prUrl as string | null };
  const state = {
    data, action: action as typeof action | null, base: 'base', issue: { number: 1, title: 'Fix calculator', body: 'Incorrect result', state: 'open' },
    pr: { number: 7, html_url: prUrl, state: 'open', merged: false, merge_commit_sha: null as string | null,
      merged_by: actor as typeof actor | null, user: actor, title: 'Fix calculator',
      body: `- Run: run\n- Grant: ${data.grantDigest}`,
      head: { sha: 'head', ref: 'autoship/run', repo: { full_name: config.repository } },
      base: { sha: 'base', ref: 'main', repo: { full_name: config.repository } } },
    prs: [] as unknown[], comments: [] as { id: number; html_url: string; body: string; user: typeof actor }[],
    checks: [{ id: 1, name: 'regression', status: 'completed', conclusion: 'success', html_url: data.checks![0]!.url,
      head_sha: 'head', app: { slug: 'github-actions' } }],
    followups: new Map<string, Journal>(), revoked: [] as ClosedPullRequest[],
    beforeSource: undefined as (() => void) | undefined,
  };
  state.prs = [state.pr];
  const sourceDigest = submissionDigest(normalizeSubmission(state.issue));
  const pool = { async execute(query: string) {
    assert.match(query, /^SELECT /, 'adapter must never mutate database tables directly');
    if (query.includes('FROM github_sources')) return [sourcePresent ? [{ issue_number: 1, source_digest: sourceDigest }] : []];
    if (query.includes('FROM followup_actions')) return [[...state.followups].map(([kind, row]) => ({ kind, ...row }))];
    if (query.includes('FROM external_actions')) return [state.action ? [{ ...state.action, config, data: state.data }] : []];
    throw new Error(`unexpected SQL: ${query}`);
  } };
  const fence = (kind: string, grant: string, ref?: string) => {
    log.push(`fence:${kind}`);
    const prior = state.followups.get(kind);
    assert.ok(!prior || prior.grant_digest === grant, 'a grant is immutable');
    if (!prior) state.followups.set(kind, { grant_digest: grant, status: 'prepared', ref: ref ?? null });
  };
  // This fake tests adapter ordering and decisions only, not MySQL fencing.
  const store = {
    pool,
    async action(_claim: Claim, grant: string, branch: string, head?: string) {
      log.push('fence:publish');
      assert.equal(grant, publishGrant(data)); assert.equal(branch, 'autoship/run');
      if (state.action) { assert.equal(state.action.grant_digest, grant); if (head) assert.equal(state.action.head_sha, head); }
      else state.action = { ...action, pr_number: null, pr_url: null, status: 'prepared' };
    },
    async confirmAction(_claim: Claim, number: number, url: string) {
      log.push('confirm:publish'); assert.ok(state.action); state.action.pr_number = number; state.action.pr_url = url;
    },
    async registerPullSource(_claim: Claim, source: { repository: string; pullNumber: number; sourceDigest: string; headSha: string; baseSha: string; prUrl: string }) {
      assert.equal(source.pullNumber, 7); assert.equal(source.headSha, 'head'); assert.equal(source.baseSha, 'base');
      assert.equal(source.prUrl, prUrl); assert.match(source.sourceDigest, /^[a-f0-9]{64}$/);
    },
    async followupAction(_claim: Claim, kind: string, grant: string, ref?: string) { fence(kind, grant, ref); },
    async confirmFollowup(_claim: Claim, kind: string, ref: string) {
      log.push(`confirm:${kind}`); const journal = state.followups.get(kind); assert.ok(journal, 'confirmation needs a prior journal');
      journal.ref = ref; journal.status = 'confirmed';
    },
    async revokeClosedPullRequest(observation: ClosedPullRequest) { log.push('revoke'); state.revoked.push(observation); return true; },
  } as unknown as GitHubDeliveryStore & { revokeClosedPullRequest(observation: ClosedPullRequest): Promise<boolean> };
  const page = <T>(items: T[], p: { page?: number; per_page?: number }) => {
    const size = p.per_page ?? 100; return items.slice(((p.page ?? 1) - 1) * size, (p.page ?? 1) * size);
  };
  const api = {
    users: { async getAuthenticated() { log.push('actor'); return { data: actor }; } },
    repos: { async get() { log.push('repo'); return { data: { private: true, default_branch: 'main', archived: false, full_name: config.repository } }; } },
    git: {
      async getRef(p: { ref: string }) { log.push(`ref:${p.ref}`); return { data: { object: { sha: p.ref === 'heads/main' ? state.base : 'head' } } }; },
      async createTree() { log.push('write:tree'); return { data: { sha: 'tree' } }; },
      async createCommit() { log.push('write:commit'); return { data: { sha: 'head' } }; },
      async createRef() { log.push('write:branch'); return {}; },
    },
    pulls: {
      async get() { log.push('pr'); return { data: state.pr }; },
      async list(p: { page?: number; per_page?: number; base?: string }) { log.push(`prs:${p.page ?? 1}`); return { data: page(state.prs, p) }; },
      async create() { log.push('write:pr'); return { data: state.pr }; },
      async merge() { log.push('write:merge'); state.pr.merged = true; state.pr.state = 'closed'; state.pr.merge_commit_sha = 'merged'; return { data: { merged: true, sha: 'merged' } }; },
    },
    issues: {
      async get() { log.push('issue'); state.beforeSource?.(); return { data: state.issue }; },
      async listComments(p: { page?: number; per_page?: number }) { log.push(`comments:${p.page ?? 1}`); return { data: page(state.comments, p) }; },
      async createComment(p: { body: string }) { log.push('write:comment'); const comment = { id: 1001, html_url: commentUrl, body: p.body, user: actor }; state.comments.push(comment); return { data: comment }; },
      async updateComment(p: { comment_id: number; body: string }) { log.push('write:update'); const comment = state.comments.find(item => item.id === p.comment_id)!; comment.body = p.body; return { data: comment }; },
    },
    checks: { async listForRef(p: { page?: number; per_page?: number }) { log.push(`checks:${p.page ?? 1}`); return { data: { check_runs: page(state.checks, p) } }; } },
    actions: { async getWorkflowRun() { log.push('workflow'); return { data: { event: 'pull_request', head_sha: 'head', path: profile.ci!.workflowPath, pull_requests: [{ number: 7 }] } }; } },
    async paginate(method: (p: object) => Promise<{ data: unknown }>, params: object) {
      const all: unknown[] = [];
      for (let n = 1; ; n++) {
        const response = await method({ ...params, page: n });
        const batch = Array.isArray(response.data) ? response.data : (response.data as { check_runs: unknown[] }).check_runs;
        all.push(...batch); if (batch.length < 100) return all;
      }
    },
  };
  const adapter = new GitHubAdapter(api as unknown as Octokit);
  // Avoid process-wide allowlist mutation while still checking the bound target.
  adapter.target = candidate => { assert.equal(candidate.repository, config.repository); return { owner: 'owner', repo: 'repo' }; };
  return { adapter, store, state, log, signal: new AbortController().signal };
}
function merged(h: ReturnType<typeof harness>) {
  h.state.pr.merged = true; h.state.pr.state = 'closed'; h.state.pr.merge_commit_sha = 'merged';
  h.state.issue.state = 'closed'; h.state.base = 'merged';
  h.state.followups.set('merge', { grant_digest: mergeGrant(h.state.data), status: 'unknown', ref: null });
}

test('legacy verification can reconcile an existing PR but cannot authorize new publication', async () => {
  for (const existing of [true, false]) {
    const h = harness();
    delete h.state.data.verification!.policy; delete h.state.data.acceptance!.tests;
    h.state.data.grantDigest = publishGrant(h.state.data);
    h.state.action!.grant_digest = h.state.data.grantDigest;
    h.state.pr.body = `- Run: run\n- Grant: ${h.state.data.grantDigest}`;
    if (existing) {
      assert.equal((await h.adapter.publish(config, h.state.data, claim, h.store, h.signal)).prNumber, 7);
    } else {
      h.state.action!.pr_number = null; h.state.action!.pr_url = null; h.state.prs = [];
      delete h.state.data.prNumber; delete h.state.data.prUrl;
      await assert.rejects(h.adapter.publish(config, h.state.data, claim, h.store, h.signal), /verification_contract_changed/);
    }
    assert.ok(!h.log.some(entry => entry.startsWith('write:') || entry.startsWith('fence:')));
  }
});

test('live repository without CI confirms the bound PR without claiming CI or allowing merge', async () => {
  const h = harness(), target: ExecutionConfig = { ...config, mode: 'live' };
  const data = { ...h.state.data, mode: 'live' as const,
    profile: { ...profile, ci: null, integration: { ...profile.integration, merge: 'disabled' as const } } };
  data.profileDigest = digest(data.profile);
  data.grantDigest = publishGrant(data, target);
  h.state.action!.grant_digest = data.grantDigest;
  const observed = await h.adapter.observe(target, data, h.signal, claim, h.store);
  assert.deepEqual(observed.checks, []);
  assert.deepEqual(h.log, ['pr', 'actor']);
  h.state.pr.head.sha = 'different-head';
  await assert.rejects(h.adapter.observe(target, data, h.signal, claim, h.store), /pr_identity_changed/);
  assert.equal(h.log.some(entry => entry.startsWith('write:') || entry.startsWith('checks:')), false);
});

test('publish reconciles a journaled PR before changed base or issue freshness gates', async () => {
  for (const lostResponse of [false, true]) {
    const h = harness(); h.state.base = 'later-base'; h.state.issue.title = 'Edited after PR creation';
    const input = { ...h.state.data };
    if (lostResponse) {
      h.state.action!.status = 'unknown'; h.state.action!.pr_number = null; h.state.action!.pr_url = null;
      delete input.prNumber; delete input.prUrl; delete input.headSha; delete input.grantDigest;
    }
    const result = await h.adapter.publish(config, input, claim, h.store, h.signal);
    assert.equal(result.prNumber, 7); assert.equal(result.grantDigest, publishGrant(h.state.data));
    assert.ok(!h.log.includes('issue')); assert.ok(!h.log.some(entry => entry.startsWith('write:')));
  }
});

test('publish does not adopt an unjournaled PR and discovers conflicts beyond page one', async () => {
  const h = harness(); h.state.action = null;
  await assert.rejects(h.adapter.publish(config, h.state.data, claim, h.store, h.signal), /journal/);
  assert.ok(!h.log.some(entry => entry.startsWith('write:') || entry.startsWith('fence:')));
  const paged = harness(); paged.state.action!.pr_number = null; paged.state.action!.pr_url = null;
  paged.state.prs = Array.from({ length: 100 }, (_, i) => ({ ...paged.state.pr, number: 100 + i, head: { ...paged.state.pr.head, ref: `other-${i}` } }));
  paged.state.pr.base.ref = 'release'; paged.state.prs.push(paged.state.pr);
  await assert.rejects(paged.adapter.publish(config, paged.state.data, claim, paged.store, paged.signal), /pr_identity_changed/);
  assert.ok(paged.log.includes('prs:2')); assert.ok(!paged.log.some(entry => entry.startsWith('write:')));
});

test('a journaled branch without a PR does not bypass freshness before a new PR write', async () => {
  for (const change of [
    (h: ReturnType<typeof harness>) => { h.state.base = 'later-base'; },
    (h: ReturnType<typeof harness>) => { h.state.issue.body = 'Changed request'; },
  ]) {
    const h = harness(); h.state.action!.pr_number = null; h.state.action!.pr_url = null; h.state.prs = []; change(h);
    await assert.rejects(h.adapter.publish(config, h.state.data, claim, h.store, h.signal), /revision_changed/);
    assert.ok(!h.log.some(entry => entry.startsWith('write:')));
  }
});

test('observe recovers a merged journaled action, including a lost in-memory CI result', async () => {
  const h = harness(); merged(h); const input = { ...h.state.data }; delete input.checks;
  const result = await h.adapter.observe(config, input, h.signal, claim, h.store);
  assert.equal(result.integration?.merged, true); assert.equal(result.integration?.mergeSha, 'merged');
  assert.equal(h.state.followups.get('merge')?.status, 'confirmed');
  assert.ok(!h.log.includes('issue')); assert.ok(!h.log.some(entry => entry.startsWith('write:')));
});

test('a merged PR requires the original merge grant, exact identity and authenticated merger', async () => {
  for (const change of [
    (h: ReturnType<typeof harness>) => h.state.followups.clear(),
    (h: ReturnType<typeof harness>) => { h.state.followups.get('merge')!.grant_digest = 'unrelated'; },
    (h: ReturnType<typeof harness>) => { h.state.pr.head.sha = 'other'; },
    (h: ReturnType<typeof harness>) => { h.state.pr.base.ref = 'release'; },
    (h: ReturnType<typeof harness>) => { h.state.pr.head.repo.full_name = 'attacker/repo'; },
    (h: ReturnType<typeof harness>) => { h.state.pr.base.repo.full_name = 'owner/other'; },
    (h: ReturnType<typeof harness>) => { h.state.pr.merged_by = { id: 99, login: actor.login }; },
    (h: ReturnType<typeof harness>) => { h.state.pr.merge_commit_sha = null; },
  ]) {
    const h = harness(); merged(h); change(h);
    await assert.rejects(h.adapter.observe(config, h.state.data, h.signal, claim, h.store));
    assert.ok(!h.log.includes('confirm:merge')); assert.ok(!h.log.some(entry => entry.startsWith('write:')));
  }
});

test('new merge refuses retargeted PRs and a source edit immediately before the write', async () => {
  for (const change of [
    (h: ReturnType<typeof harness>) => { h.state.pr.base.ref = 'release'; },
    (h: ReturnType<typeof harness>) => { h.state.pr.base.repo.full_name = 'owner/other'; },
    (h: ReturnType<typeof harness>) => { h.state.pr.head.repo.full_name = 'fork/repo'; },
    (h: ReturnType<typeof harness>) => { h.state.beforeSource = () => { h.state.issue.body = 'Changed request'; }; },
  ]) {
    const h = harness(); change(h);
    await assert.rejects(h.adapter.merge(config, h.state.data, claim, h.store, h.signal));
    assert.ok(!h.log.includes('write:merge'));
  }
  const h = harness();
  await h.adapter.merge(config, h.state.data, claim, h.store, h.signal);
  const write = h.log.indexOf('write:merge');
  assert.ok(h.log.indexOf('issue') < write && h.log.indexOf('issue') >= 0);
  assert.equal(h.log[write - 1], 'fence:merge');
});

test('CI pagination finds the required authenticated workflow after unrelated checks', async () => {
  const h = harness(); const required = h.state.checks[0]!;
  h.state.checks = [...Array.from({ length: 100 }, (_, i) => ({ ...required, id: i + 2, name: `unrelated-${i}` })), required];
  const result = await h.adapter.observe(config, h.state.data, AbortSignal.timeout(250), claim, h.store);
  assert.equal(result.checks?.length, 101); assert.ok(h.log.includes('checks:2'));
});

for (const phase of ['created', 'merged'] as const) {
  test(`comment without a linked issue returns unchanged ${phase} data without APIs or journals`, async () => {
    const h = harness(false);
    if (phase === 'merged') h.state.data.integration = { merged: true, mergeSha: 'merged', method: 'squash' };
    else delete h.state.data.checks;
    const before = structuredClone(h.state.data);
    const result = await h.adapter.comment(config, h.state.data, claim, h.store, h.signal);
    assert.strictEqual(result, h.state.data);
    assert.deepEqual(result, before);
    assert.deepEqual(h.log, []);
    assert.equal(h.state.followups.size, 0);
  });
}

test('comment with a linked issue still requires both PR number and head SHA', async () => {
  for (const field of ['prNumber', 'headSha'] as const) {
    const h = harness(true); delete h.state.data[field];
    await assert.rejects(h.adapter.comment(config, h.state.data, claim, h.store, h.signal), /pr_evidence_missing/);
    assert.deepEqual(h.log, []);
    assert.equal(h.state.followups.size, 0);
  }
});

test('comment reconciliation paginates and ignores marker spoofing by a different author', async () => {
  const h = harness(); delete h.state.data.checks;
  const body = earlyBody(h.state.data);
  h.state.followups.set('pr_comment', { grant_digest: commentGrant(h.state.data), status: 'unknown', ref: null });
  h.state.comments = Array.from({ length: 100 }, (_, i) => ({ id: i, html_url: `${commentUrl}-${i}`, body, user: { id: 999, login: actor.login } }));
  h.state.comments.push({ id: 1001, html_url: commentUrl, body, user: actor });
  const result = await h.adapter.comment(config, h.state.data, claim, h.store, h.signal);
  assert.equal(result.integration?.commentUrl, commentUrl); assert.ok(h.log.includes('comments:2'));
  assert.ok(!h.log.some(entry => entry.startsWith('write:')));
});

test('a marker alone never confirms a receipt without its prior journal', async () => {
  const h = harness(); delete h.state.data.checks;
  h.state.comments = [{ id: 1001, html_url: commentUrl, body: earlyBody(h.state.data), user: actor }];
  await assert.rejects(h.adapter.comment(config, h.state.data, claim, h.store, h.signal), /journal/);
  assert.ok(!h.log.includes('confirm:pr_comment')); assert.ok(!h.log.some(entry => entry.startsWith('write:')));
});

test('final merged receipt updates once under a separate immutable grant, then reconciles', async () => {
  const h = harness(); const early = { ...h.state.data }; delete early.checks;
  const originalGrant = commentGrant(early);
  h.state.followups.set('pr_comment', { grant_digest: originalGrant, status: 'confirmed', ref: commentUrl });
  h.state.comments.push({ id: 1001, html_url: commentUrl, body: earlyBody(early), user: actor });
  merged(h);
  const result = await h.adapter.comment(config, h.state.data, claim, h.store, h.signal);
  assert.equal(result.integration?.merged, true); assert.match(h.state.comments[0]!.body, /merged as merged/);
  assert.doesNotMatch(h.state.comments[0]!.body, /awaiting|released|delivered version/);
  assert.equal(h.state.followups.get('pr_comment')?.grant_digest, originalGrant);
  assert.equal(h.state.followups.get('pr_comment_final')?.status, 'confirmed');
  const finalGrant = h.state.followups.get('pr_comment_final')!.grant_digest;
  await h.adapter.comment(config, result, claim, h.store, h.signal);
  assert.equal(h.log.filter(entry => entry === 'write:update').length, 1);
  assert.equal(h.log.filter(entry => entry === 'write:comment').length, 0);
  assert.equal(h.state.followups.get('pr_comment_final')?.grant_digest, finalGrant);
});

test('a lost final-comment response reconciles the authenticated update without another write', async () => {
  const h = harness(); const early = { ...h.state.data }; delete early.checks;
  h.state.followups.set('pr_comment', { grant_digest: commentGrant(early), status: 'confirmed', ref: commentUrl });
  h.state.comments.push({ id: 1001, html_url: commentUrl, body: earlyBody(early), user: actor });
  merged(h);
  const confirm = h.store.confirmFollowup.bind(h.store);
  h.store.confirmFollowup = async (current, kind, ref) => {
    if (kind === 'pr_comment_final') throw new Error('lease_lost');
    await confirm(current, kind, ref);
  };
  await assert.rejects(h.adapter.comment(config, h.state.data, claim, h.store, h.signal), /lease_lost/);
  assert.match(h.state.comments[0]!.body, /merged as merged/);
  h.store.confirmFollowup = confirm;
  await h.adapter.comment(config, h.state.data, claim, h.store, h.signal);
  assert.equal(h.log.filter(entry => entry === 'write:update').length, 1);
  assert.equal(h.state.followups.get('pr_comment_final')?.status, 'confirmed');
});

test('changed issue blocks a new receipt and an unknown missing receipt is not blindly retried', async () => {
  const h = harness(); h.state.issue.title = 'Changed request';
  await assert.rejects(h.adapter.comment(config, h.state.data, claim, h.store, h.signal), /source_revision_changed/);
  assert.ok(!h.log.includes('write:comment'));
  const unknown = harness();
  unknown.state.followups.set('pr_comment', { grant_digest: commentGrant(unknown.state.data), status: 'unknown', ref: null });
  await assert.rejects(unknown.adapter.comment(config, unknown.state.data, claim, unknown.store, unknown.signal), /comment_outcome_unknown/);
  assert.ok(!unknown.log.includes('write:comment'));
});

test('final receipt refuses a changed issue and a lost authorization fence', async () => {
  for (const revoked of [false, true]) {
    const h = harness(); const early = { ...h.state.data }; delete early.checks;
    h.state.followups.set('pr_comment', { grant_digest: commentGrant(early), status: 'confirmed', ref: commentUrl });
    h.state.comments.push({ id: 1001, html_url: commentUrl, body: earlyBody(early), user: actor });
    merged(h);
    if (revoked) h.store.followupAction = async () => { throw new Error('lease_lost'); };
    else h.state.issue.body = 'Different requirement';
    await assert.rejects(h.adapter.comment(config, h.state.data, claim, h.store, h.signal), revoked ? /lease_lost/ : /source_revision_changed/);
    assert.ok(!h.log.some(entry => entry.startsWith('write:')));
    assert.equal(h.state.comments[0]?.body, earlyBody(early));
  }
});

test('closed scope observations delegate revocation instead of deleting scope rows', async () => {
  const h = harness(); h.state.pr.state = 'closed';
  await h.adapter.releaseClosedScopes({ ...config, repository: 'owner/next-repository' }, h.store);
  assert.equal(h.state.revoked.length, 1);
  assert.equal(h.state.revoked[0]?.repository, config.repository);
  assert.equal(h.state.revoked[0]?.runId, claim.runId);
  assert.equal(h.state.revoked[0]?.grantDigest, h.state.data.grantDigest);
  const wrong = harness(); wrong.state.pr.state = 'closed'; wrong.state.pr.base.ref = 'release';
  await assert.rejects(wrong.adapter.releaseClosedScopes(config, wrong.store), /pr_identity_changed/);
  assert.equal(wrong.state.revoked.length, 0);
});

test('PR review input is complete, revision-bound, bounded, and read-only', async () => {
  const headSha = 'a'.repeat(40), baseSha = 'b'.repeat(40), url = 'https://github.com/owner/repo/pull/19';
  const pr = { number: 19, html_url: url, state: 'open', title: 'Fix edge case', body: 'Explain the behavior',
    head: { sha: headSha }, base: { sha: baseSha, ref: 'main', repo: { full_name: config.repository } } };
  const sourceDigest = pullRequestDigest({ title: pr.title, body: pr.body, headSha, baseSha });
  const files = [{ filename: 'src/app.ts', patch: '@@ -1 +1 @@\n-old\n+new' }];
  const checks = [{ name: 'tests', status: 'completed', conclusion: 'success', head_sha: headSha }];
  const writes: string[] = [];
  const paginate = Object.assign(async (method: (params: object) => Promise<{ data: unknown }>, params: object) => {
    const response = await method(params);
    const result = response.data as { check_runs?: unknown[] } | unknown[];
    return Array.isArray(result) ? result : result.check_runs ?? [];
  }, { async *iterator(method: (params: object) => Promise<{ data: unknown }>, params: object) {
    const response = await method(params);
    yield response as never;
  } });
  const pool = { async execute(query: string) {
    assert.match(query, /^SELECT /);
    if (query.includes('FROM github_pr_sources')) return [[{ pull_number: 19, repository: config.repository,
      source_digest: sourceDigest, head_sha: headSha, base_sha: baseSha, pr_url: url }]];
    throw new Error('unexpected SQL');
  } };
  const api = {
    repos: { async get() { return { data: { private: true, default_branch: 'main', archived: false, full_name: config.repository } }; } },
    pulls: {
      async get() { return { data: pr }; },
      async listFiles() { return { data: files }; },
      async create() { writes.push('create'); throw new Error('unexpected_write'); },
      async merge() { writes.push('merge'); throw new Error('unexpected_write'); },
    },
    checks: { async listForRef() { return { data: { check_runs: checks } }; } },
    paginate,
  };
  const adapter = new GitHubAdapter(api as unknown as Octokit);
  adapter.target = candidate => { assert.equal(candidate.repository, config.repository); return { owner: 'owner', repo: 'repo' }; };
  const source = await adapter.pullRequestReviewInput(config, { ...claim, stage: 'pr_review' }, { pool } as unknown as GitHubDeliveryStore);
  assert.deepEqual(source.files, [{ path: 'src/app.ts', patch: files[0]!.patch }]);
  assert.deepEqual(source.checks, [{ name: 'tests', status: 'completed', conclusion: 'success' }]);
  assert.equal(source.sourceDigest, sourceDigest);
  await adapter.assertPullRequestReviewFresh(config, 19, headSha, baseSha, sourceDigest);
  pr.title = 'Edited while keeping the same code SHA';
  await assert.rejects(adapter.assertPullRequestReviewFresh(config, 19, headSha, baseSha, sourceDigest), /pr_review_revision_changed/);
  assert.deepEqual(writes, []);
});

test('PR review adapter fails closed when files are missing patches or exceed the bounded diff', async () => {
  const headSha = 'a'.repeat(40), baseSha = 'b'.repeat(40), title = 'Review', body = 'Description';
  const sourceDigest = pullRequestDigest({ title, body, headSha, baseSha });
  const pr = { number: 20, html_url: 'https://github.com/owner/repo/pull/20', state: 'open', title, body,
    head: { sha: headSha }, base: { sha: baseSha, ref: 'main', repo: { full_name: config.repository } } };
  const pool = { async execute() { return [[{ pull_number: 20, repository: config.repository, source_digest: sourceDigest,
    head_sha: headSha, base_sha: baseSha, pr_url: pr.html_url }]]; } };
  let listed: { filename: string; patch?: string }[] = [{ filename: 'src/app.ts' }];
  const api = { repos: { async get() { return { data: { private: true, default_branch: 'main', archived: false, full_name: config.repository } }; } },
    pulls: { async get() { return { data: pr }; }, async listFiles() { return { data: listed }; } },
    paginate: { async *iterator(method: (params: object) => Promise<{ data: unknown }>, params: object) { yield await method(params) as never; } } };
  const adapter = new GitHubAdapter(api as unknown as Octokit);
  adapter.target = () => ({ owner: 'owner', repo: 'repo' });
  const store = { pool } as unknown as GitHubDeliveryStore, reviewClaim = { ...claim, stage: 'pr_review' as const };
  await assert.rejects(adapter.pullRequestReviewInput(config, reviewClaim, store), /pr_review_diff_unavailable/);
  listed = [{ filename: 'src/app.ts', patch: 'x'.repeat(12001) }];
  await assert.rejects(adapter.pullRequestReviewInput(config, reviewClaim, store), /pr_review_diff_too_large/);
});

test('a PR preview must combine the reviewed head with current main even when GitHub reports an old PR base', async () => {
  const headSha = 'a'.repeat(40), baseSha = 'b'.repeat(40), mainSha = 'c'.repeat(40);
  const previewSha = 'd'.repeat(40), previewTree = 'e'.repeat(40);
  const title = 'Correct edge case', body = 'Restore the existing contract.';
  const url = 'https://github.com/owner/repo/pull/19';
  const pr = { number: 19, html_url: url, state: 'open', title, body, draft: false, mergeable: true, merge_commit_sha: previewSha,
    user: actor, head: { sha: headSha, ref: 'topic', repo: { full_name: config.repository } },
    base: { sha: baseSha, ref: config.baseBranch, repo: { full_name: config.repository } } };
  const preview = { sha: previewSha, tree: { sha: previewTree }, parents: [{ sha: mainSha }, { sha: headSha }] };
  const api = { pulls: { async get() { return { data: pr }; } }, git: {
    async getRef() { return { data: { object: { sha: mainSha } } }; },
    async getCommit() { return { data: preview }; },
  } };
  const adapter = new GitHubAdapter(api as unknown as Octokit);
  adapter.target = () => ({ owner: 'owner', repo: 'repo' });
  const source = { pullNumber: 19, url, sourceDigest: pullRequestDigest({ title, body, headSha, baseSha }),
    pullRequest: { title, body, headSha, baseSha, baseBranch: config.baseBranch }, files: [], checks: [] };
  const candidate = await adapter.externalPullCandidate(config, source);
  assert.equal(candidate.baseSha, mainSha);
  assert.equal(candidate.reviewBaseSha, baseSha);
  assert.equal(candidate.previewTree, previewTree);
  preview.parents[0] = { sha: baseSha };
  assert.equal((await adapter.externalPullCandidate(config, source)).previewBaseSha, baseSha);
  preview.parents[1] = { sha: baseSha };
  await assert.rejects(adapter.externalPullCandidate(config, source), /pr_merge_preview_pending/);
});

test('published PR review is opt-in, COMMENT-only, SHA-bound, and reconciles unknown writes without duplication', async () => {
  const reviewProfile: RepositoryProfile = { ...profile, notify: { ...profile.notify, pullRequestReview: true } };
  const review: NonNullable<DeliveryData['prReview']> = { summary: 'Potential edge case.',
    findings: [{ path: 'calc.go', line: 12, severity: 'medium', issue: 'Untrusted _markdown_\nsecond line', recommendation: 'Check the value.' }],
    model: 'review-model', usage: { input_tokens: 20, output_tokens: 12 }, headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40),
    sourceDigest: '', inputDigest: 'c'.repeat(64) };
  const pull = { number: 19, title: 'Fix edge behavior', body: 'Review this change', html_url: 'https://github.com/owner/repo/pull/19',
    state: 'open', head: { sha: review.headSha }, base: { sha: review.baseSha, ref: 'main', repo: { full_name: config.repository } } };
  review.sourceDigest = pullRequestDigest({ title: pull.title, body: pull.body, headSha: review.headSha, baseSha: review.baseSha });
  const actionState: { status: 'prepared' | 'unknown' | 'confirmed'; reviewId?: string; reviewUrl?: string } = { status: 'prepared' };
  const posted: { id: number; html_url: string; user: typeof actor; commit_id: string; state: string; body: string }[] = [];
  const calls: string[] = [];
  const store = {
    pool: { async execute(query: string) {
      if (query.includes('FROM github_pr_sources')) return [[{ pull_number: 19, repository: config.repository,
        source_digest: review.sourceDigest, head_sha: review.headSha, base_sha: review.baseSha, pr_url: pull.html_url }]];
      if (query.includes('FROM github_pr_reviews')) {
        const { inputDigest, ...reordered } = review;
        return [[{ status: 'confirmed', review_json: { inputDigest, ...reordered } }]];
      }
      throw new Error(`unexpected_sql:${query}`);
    } },
    async beginPullRequestReviewAction() {
      if (actionState.status === 'confirmed') return { ...actionState };
      return actionState.status === 'unknown' ? { status: 'unknown', actorId: String(actor.id) } : { status: 'started' };
    },
    async markPullRequestReviewActionUnknown(_claim: Claim, input: { actorId: string }) {
      assert.equal(input.actorId, String(actor.id)); assert.equal(actionState.status, 'prepared'); actionState.status = 'unknown';
    },
    async confirmPullRequestReviewAction(_claim: Claim, input: { reviewId: string; reviewUrl: string }) {
      assert.equal(actionState.status, 'unknown'); actionState.status = 'confirmed'; actionState.reviewId = input.reviewId; actionState.reviewUrl = input.reviewUrl; return true;
    },
  } as unknown as GitHubDeliveryStore;
  const api = {
    users: { async getAuthenticated() { return { data: actor }; } },
    repos: { async get() { return { data: { archived: false, full_name: config.repository, private: true } }; } },
    pulls: {
      async get() { calls.push('read-pr'); return { data: pull }; },
      async listReviews() { calls.push('list-reviews'); return { data: visible }; },
      async createReview(input: { commit_id: string; event: string; body: string }) {
        calls.push('create-review'); assert.equal(input.commit_id, review.headSha); assert.equal(input.event, 'COMMENT');
        posted.push({ id: 987, html_url: 'https://github.com/owner/repo/pull/19#pullrequestreview-987', user: actor,
          commit_id: input.commit_id, state: 'COMMENTED', body: input.body });
        throw new Error('response_lost_after_remote_write');
      },
    },
    paginate: async (method: (params: object) => Promise<{ data: unknown }>, params: object) => (await method(params)).data,
  };
  const adapter = new GitHubAdapter(api as unknown as Octokit);
  adapter.target = () => ({ owner: 'owner', repo: 'repo' });
  const reviewClaim = { ...claim, stage: 'pr_review' as const };
  let visible: typeof posted = posted;
  const publishReview = (candidate = reviewProfile) => adapter.publishPullRequestReview({ ...config, mode: 'live' }, reviewClaim,
    store, candidate, review, new AbortController().signal);
  await assert.rejects(publishReview({ ...reviewProfile, notify: { ...reviewProfile.notify, pullRequestReview: false } }),
    /pr_review_write_not_enabled/);
  assert.deepEqual(calls, []);
  pull.head.sha = 'd'.repeat(40);
  await assert.rejects(publishReview(), /pr_review_revision_changed/);
  assert.deepEqual(calls.splice(0), ['read-pr']);
  pull.head.sha = review.headSha;

  assert.deepEqual(await publishReview(), { status: 'unknown' });
  assert.equal(actionState.status, 'unknown');
  assert.deepEqual(calls.splice(0), ['read-pr', 'create-review']);
  pull.head.sha = 'f'.repeat(40);
  pull.state = 'closed';
  const original = posted[0]!;
  visible = [{ ...original, user: { ...actor, id: 123 } }, { ...original, commit_id: pull.head.sha },
    { ...original, body: `${original.body}\nedited` }, { ...original, html_url: 'https://example.test/bad-receipt' }];
  assert.deepEqual(await publishReview(), { status: 'unknown' });
  visible = [original, original];
  assert.deepEqual(await publishReview(), { status: 'unknown' });
  visible = [original];
  assert.deepEqual(await publishReview(), { status: 'confirmed', reviewId: '987', reviewUrl: original.html_url });
  assert.deepEqual(await publishReview(), { status: 'confirmed', reviewId: '987', reviewUrl: original.html_url });
  assert.deepEqual(calls, ['list-reviews', 'list-reviews', 'list-reviews']);
  assert.ok(original.body.includes('\\_markdown\\_ second line'));
  assert.equal(actionState.status, 'confirmed');
});
