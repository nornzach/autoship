import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Octokit } from '@octokit/rest';
import { syncIssues } from '../apps/supervisor/src/issue-sync.js';
import type { Store } from '../packages/store/src/store.js';
import type { DeliveryStore } from '../packages/store/src/delivery-store.js';
import type { GitHubAdapter } from '../packages/delivery/src/github.js';
import type { ExecutionConfig, GitInbox } from '../packages/contracts/src/delivery.js';
import { configurationDefaults } from '../packages/contracts/src/configuration.js';
import type { GitIntakeConfiguration } from '../packages/contracts/src/configuration.js';
import { normalizeSubmission, submissionDigest } from '../packages/core/src/invariants.js';
import { githubContent } from '../packages/core/src/github-source.js';

const createdAt = '2026-01-01T00:00:00Z';
const issue = (number: number, login = 'owner', created_at = '2026-01-01T00:01:00Z', labels: string[] = []) => ({
  number, created_at, user: { login }, title: `Requirement ${number}`, body: 'Fix the observable behavior without changing unrelated code.',
  labels: labels.map(name => ({ name })),
});
type Issue = ReturnType<typeof issue> & { pull_request?: { url: string } };
const issueKey = (projectId: string, value: Issue) => `${projectId}:github-issue-${value.number}-${submissionDigest(normalizeSubmission({
  title: value.title, body: value.body!,
})).slice(0, 20)}`;
const pullRequest = (number: number, head = `head-${number}`, base = 'base', created_at = '2026-01-01T00:01:00Z', login = 'contributor', labels: string[] = []) => ({
  number, title: `Pull request ${number}`, body: 'Change description', created_at, html_url: `https://github.com/owner/repo/pull/${number}`,
  user: { login }, head: { sha: head }, base: { sha: base }, labels: labels.map(name => ({ name })),
});

// SQL is a boundary stub here, not evidence of MySQL persistence. The real
// Octokit paginator runs against a local fetch stub; no GitHub writes or network.
function fixture(projects: { id: string; enabled?: boolean; intake?: GitIntakeConfiguration; issues: Issue[]; pulls?: ReturnType<typeof pullRequest>[] }[], permission: (login: string) => string | number = () => 'none') {
  const submitted: string[] = [], reconciled: string[] = [], queries: URL[] = [], permissions: string[] = [];
  const existing = new Set<string>();
  const inboxes = new Map<string, GitInbox>();
  const store = {
    projects: async () => projects,
    submit: async (projectId: string, _actor: string, key: string, _input: { title: string; body: string }, source?:
      { issueNumber: number; digest: string } | { pullNumber: number; repository: string; digest: string; headSha: string; baseSha: string; url: string }) => {
      submitted.push(`${projectId}:${key}`);
      if (source && 'issueNumber' in source) existing.add(`${projectId}:issue:${source.issueNumber}:${source.digest}`);
      if (source && 'pullNumber' in source) existing.add(`${projectId}:pr:${source.pullNumber}:${source.digest}`);
      return { runId: 'submitted-run' };
    },
  } as unknown as Store;
  const delivery = {
    config: async (projectId: string) => ({ projectId, enabled: projects.find(project => project.id === projectId)?.enabled ?? true, revision: 1, repository: `owner/${projectId}` }),
    profile: async () => null,
    pool: { execute: async (sql: string, values: unknown[]) => {
      if (sql.includes('FROM system_configs')) {
        const project = projects.find(project => project.id === values[0]);
        const row = (scope_type: string, scope_id: string, config_key: string, value_json: unknown) => ({
          scope_type, scope_id, config_key, value_json, schema_version: 1, revision: 1, updated_by: null, updated_at: new Date(createdAt),
        });
        return [[...Object.entries(configurationDefaults).map(([key, value]) => row('system', 'global', key, value)),
          ...(project?.intake ? [row('project', project.id, 'git.intake', project.intake)] : [])]];
      }
      if (sql.includes('FROM projects')) return [[{ id: values[0], createdAt }]];
      if (sql.includes('FROM github_sources')) return [existing.has(`${values[0]}:issue:${values[1]}:${values[2]}`) ? [{ run_id: 'original-gate-denied-run' }] : []];
      if (sql.includes('FROM github_pr_sources')) return [existing.has(`${values[0]}:pr:${values[1]}:${values[2]}`) ? [{ run_id: 'original-pr-run' }] : []];
      if (sql.includes('project_git_inbox')) { inboxes.set(String(values[0]), JSON.parse(String(values[1]))); return [{ affectedRows: 1 }, []]; }
      if (sql.includes('project_sync_health')) return [{ affectedRows: 1 }, []];
      throw new Error('unexpected_test_query');
    } },
  } as unknown as DeliveryStore;
  const api = new Octokit({ request: { fetch: async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const login = /\/collaborators\/([^/]+)\/permission$/.exec(url.pathname)?.[1];
    if (login) {
      permissions.push(login);
      const result = permission(login);
      return new Response(JSON.stringify(typeof result === 'number' ? { message: 'Unavailable' } : { permission: result, user: { login } }), {
        status: typeof result === 'number' ? result : 200, headers: { 'content-type': 'application/json' },
      });
    }
    const projectId = url.pathname.split('/')[3];
    const project = projects.find(project => project.id === projectId)!;
    const page = Number(url.searchParams.get('page') ?? 1), size = Number(url.searchParams.get('per_page'));
    assert.equal(size, 100);
    const isPulls = url.pathname.endsWith('/pulls');
    assert.ok(isPulls || url.pathname.endsWith('/issues'));
    queries.push(url);
    const items = isPulls ? project.pulls ?? [] : project.issues;
    const data = items.slice((page - 1) * size, page * size);
    const next = new URL(url); next.searchParams.set('page', String(page + 1));
    return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json',
      ...(page * size < items.length ? { link: `<${next}>; rel="next"` } : {}),
    } });
  } }, log: { debug() {}, info() {}, warn() {}, error() {} } });
  const github = {
    assertPrivate: async () => undefined,
    target: (config: ExecutionConfig) => ({ owner: 'owner', repo: config.projectId }),
    api,
    releaseClosedScopes: async (config: ExecutionConfig) => { reconciled.push(config.projectId); },
  } as unknown as GitHubAdapter;
  return { store, delivery, github, submitted, reconciled, queries, permissions, existing, inboxes };
}

test('a failed project reconciliation cannot starve other projects of new issues', async t => {
  const old = randomUUID(), current = randomUUID();
  const currentIssues = [issue(18, 'owner', '2025-12-31T23:59:59Z'), issue(19)];
  const f = fixture([{ id: old, issues: [] }, { id: current, intake: { ...configurationDefaults['git.intake'], history: 'since_connection' }, issues: currentIssues }]);
  const errors = t.mock.method(console, 'error', () => undefined);
  f.github.releaseClosedScopes = async config => {
    f.reconciled.push(config.projectId);
    if (config.projectId === old) throw new Error('grant_changed');
  };
  await syncIssues(f.store, f.delivery, async () => f.github);
  assert.deepEqual(f.submitted, currentIssues.map(item => issueKey(current, item)));
  assert.deepEqual(f.reconciled, [old, current]);
  assert.equal(errors.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(errors.mock.calls[0]!.arguments[0] as string), {
    event: 'project_issue_sync_failed', projectId: old, reason: 'grant_changed',
  });
});

test('open issues paginate beyond 100 and do not replay existing source versions', async () => {
  const project = { id: randomUUID(), intake: { labels: ['ready', 'backend'], authors: 'allowlist' as const, allowedAuthors: ['Trusted'], history: 'all' as const },
    issues: [...Array.from({ length: 101 }, (_, i) => issue(i + 1, 'tRuStEd', '2025-12-31T23:59:59Z', ['ready', 'backend'])),
      issue(102, 'outsider', undefined, ['ready', 'backend']), { ...issue(103, 'Trusted'), pull_request: { url: 'https://example.invalid/pr' } }] };
  const f = fixture([project]);
  f.existing.add(`${project.id}:issue:1:${submissionDigest(normalizeSubmission({ title: project.issues[0]!.title, body: project.issues[0]!.body! }))}`);
  await syncIssues(f.store, f.delivery, async () => f.github);
  assert.equal(f.submitted.length, 101);
  assert.ok(f.submitted.includes(issueKey(project.id, project.issues[100]!)));
  assert.ok(!f.submitted.includes(issueKey(project.id, project.issues[0]!)));
  assert.equal(f.queries.filter(url => url.pathname.endsWith('/issues')).length, 2);
  assert.ok(f.queries.filter(url => url.pathname.endsWith('/issues')).every(url => !url.searchParams.has('labels')));
  assert.equal(f.inboxes.get(project.id)?.entries.length, 102);
  await syncIssues(f.store, f.delivery, async () => f.github);
  assert.equal(f.submitted.length, 101);
  assert.deepEqual(f.permissions, []);
});

test('paused dispatch still discovers open items without scheduling work', async () => {
  const id = randomUUID();
  const f = fixture([{ id, enabled: false, intake: { ...configurationDefaults['git.intake'], labels: ['ready'] },
    issues: [issue(1, 'owner', undefined, ['ready']), issue(2), { ...issue(3), body: ' ' }], pulls: [pullRequest(4)] }]);
  await syncIssues(f.store, f.delivery, async () => f.github);
  assert.deepEqual(f.submitted, []);
  assert.deepEqual(f.inboxes.get(id)?.entries.map(entry => [entry.number, entry.reason]),
    [[1, 'paused'], [2, 'paused'], [3, 'paused'], [4, 'paused']]);
});

test('old issues with empty and oversized bodies still enter intake without a permission lookup', async () => {
  const id = randomUUID();
  const issues = [{ ...issue(1, 'external', '2025-01-01T00:00:00Z'), body: '' }, { ...issue(2), body: 'x'.repeat(16001) }];
  const f = fixture([{ id, intake: { ...configurationDefaults['git.intake'], authors: 'collaborators' },
    issues }], () => 403);
  await syncIssues(f.store, f.delivery, async () => f.github);
  assert.deepEqual(f.submitted, issues.map(item => `${id}:github-issue-${item.number}-${submissionDigest(githubContent(item.title, item.body)).slice(0, 20)}`));
  assert.deepEqual(f.permissions, []);
});

test('open PRs paginate and deduplicate by exact head and base revision', async () => {
  const id = randomUUID();
  const pulls = Array.from({ length: 101 }, (_, index) => pullRequest(index + 1));
  const f = fixture([{ id, issues: [], pulls }]);
  await syncIssues(f.store, f.delivery, async () => f.github);
  assert.equal(f.submitted.length, 101);
  assert.ok(f.submitted.every(key => key.startsWith(`${id}:github-pr-`)));
  assert.equal(f.queries.filter(url => url.pathname.endsWith('/pulls')).length, 2);
  await syncIssues(f.store, f.delivery, async () => f.github);
  assert.equal(f.submitted.length, 101);
  pulls[0] = pullRequest(1, 'new-head');
  await syncIssues(f.store, f.delivery, async () => f.github);
  assert.equal(f.submitted.length, 102);
  assert.ok(f.submitted.some(key => key.startsWith(`${id}:github-pr-1-`)));
});

test('PR intake is not filtered by legacy connection, author or label settings', async () => {
  const id = randomUUID(), current = pullRequest(1, 'current', 'base', createdAt, 'contributor', ['ready', 'Backend']),
    old = pullRequest(2, 'old', 'base', '2025-01-01T00:00:00Z', 'contributor', ['ready', 'backend']),
    outsider = pullRequest(3, 'other', 'base', undefined, 'outsider', ['ready', 'backend']),
    missingLabel = pullRequest(4, 'missing-label', 'base', createdAt, 'contributor', ['ready']);
  const f = fixture([{ id, intake: { ...configurationDefaults['git.intake'], labels: ['ready', 'backend'], history: 'since_connection', authors: 'allowlist', allowedAuthors: ['contributor'] },
    issues: [], pulls: [current, old, outsider, missingLabel] }]);
  await syncIssues(f.store, f.delivery, async () => f.github);
  assert.equal(f.submitted.length, 4);
  assert.deepEqual(f.permissions, []);
});
