import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Octokit } from '@octokit/rest';
import { reconcileRelease, type ReleaseCheckpoint } from '../apps/server/src/release.js';
import { releaseProposalSchema, releaseProposalsSchema, type ReleaseProposal } from '../packages/contracts/src/release.js';

const sha = 'a'.repeat(40), tag = 'stable/2026-11';
const repo = 'test/release', url = 'https://example.invalid/releases/2026-11';
const release = { assets: ['app-2026-11.zip', 'updates.yml'] };
const check = { workflow: 'build.yml', event: 'release', retries: 1, startWithinSeconds: 180 };

test('a release proposal accepts a repository path and arbitrary Git tag, but not a remote override or duplicate tag action', () => {
  const proposal = { path: 'frontend/gui', tag };
  assert.equal(releaseProposalSchema.safeParse(proposal).success, true);
  assert.equal(releaseProposalSchema.safeParse({ ...proposal, repo: 'other/repository' }).success, false);
  assert.equal(releaseProposalSchema.safeParse({ ...proposal, tag: '../invalid' }).success, false);
  assert.equal(releaseProposalsSchema.safeParse([proposal, proposal]).success, false);
});

function githubFixture(proposal: ReleaseProposal = { path: '.', tag, github: { release, workflows: [check] } }) {
  const workflow = proposal.github?.workflows?.[0];
  const timestamp = new Date().toISOString();
  const state = { ref: null as string | null, published: false, draft: false, run: true, attempt: 1, result: '', size: 0,
    publishedAt: timestamp, writes: [] as string[], loseCreateResponse: false, loseDispatchResponse: false };
  let saved: ReleaseCheckpoint | null = null;
  const gh = new Octokit({ baseUrl: 'http://fixture.invalid', request: { fetch: async (resource: string, init: RequestInit) => {
    const route = new URL(resource), method = init.method ?? 'GET';
    const endpoint = decodeURIComponent(route.pathname).replace(`/repos/${repo}`, '');
    if (method !== 'GET') state.writes.push(endpoint);
    const notFound = () => Response.json({ message: 'Not found' }, { status: 404 });
    const page = (body: unknown) => Object.defineProperty(Response.json(body), 'url', { value: resource });
    const remoteRelease = () => Response.json({ id: 91, tag_name: proposal.tag, html_url: url, draft: state.draft, published_at: state.publishedAt });
    if (endpoint === `/git/ref/tags/${proposal.tag}`) return state.ref ? Response.json({ object: { sha: state.ref, type: 'commit' } }) : notFound();
    if (endpoint === '/git/refs' && method === 'POST') { state.ref = JSON.parse(String(init.body)).sha; return Response.json({}, { status: 201 }); }
    if (endpoint === `/releases/tags/${proposal.tag}`) return state.published ? remoteRelease() : notFound();
    if (endpoint === '/releases' && method === 'POST') {
      state.published = true;
      if (state.loseCreateResponse) throw new Error('connection reset after publish');
      return remoteRelease();
    }
    if (endpoint === '/releases/91/assets') return page([{ name: release.assets[0], state: 'uploaded', size: 5 }, { name: release.assets[1], state: 'uploaded', size: state.size }]);
    if (workflow?.dispatch && endpoint === `/actions/workflows/${workflow.workflow}/dispatches` && method === 'POST') {
      assert.deepEqual(JSON.parse(String(init.body)), { ref: proposal.tag, inputs: workflow.dispatch.inputs, return_run_details: true });
      state.run = true;
      if (state.loseDispatchResponse) throw new Error('lost dispatch response');
      return Response.json({ workflow_run_id: 123, html_url: url });
    }
    if (endpoint === `/actions/workflows/${workflow?.workflow}/runs` && workflow) {
      assert.equal(route.searchParams.get('event'), workflow.event);
      assert.equal(route.searchParams.get('head_sha'), sha);
      const run = { id: 123, head_sha: sha, head_branch: workflow.ref ?? proposal.tag, head_repository: { full_name: repo }, event: workflow.event,
        created_at: timestamp, status: state.result ? 'completed' : 'in_progress', conclusion: state.result || null, run_attempt: state.attempt, html_url: url,
        display_title: workflow.dispatch?.runName };
      const green = { ...run, status: 'completed', conclusion: 'success' };
      const workflow_runs = [{ ...green, id: 124, head_branch: 'wrong-ref' }, { ...green, id: 125, event: 'other_event' },
        { ...green, id: 126, head_repository: { full_name: 'another/release' } }, { ...green, id: 127, head_sha: 'b'.repeat(40) },
        ...(workflow.dispatch ? [{ ...green, id: 128, display_title: 'same-tag-different-inputs' }] : []),
        ...(state.run ? [run] : [])];
      return page({ total_count: workflow_runs.length, workflow_runs });
    }
    if (endpoint === '/actions/runs/123/rerun-failed-jobs' && method === 'POST') return Response.json({}, { status: 201 });
    throw new Error(`Unexpected ${method} ${endpoint}`);
  } } });
  return { state, poll: (before = async () => {}) => reconcileRelease(gh, repo, proposal, sha, saved, before, async next => { saved = structuredClone(next); }) };
}

test('recovers a published Release after a lost response, retries only its failed jobs, and requires nonempty attachments', async () => {
  const { state, poll } = githubFixture();
  state.loseCreateResponse = true;
  assert.match((await poll()).pending ?? '', /还缺 1 个附件/);
  assert.deepEqual(state.writes, ['/git/refs', '/releases']);
  state.result = 'failure';
  assert.match((await poll()).pending ?? '', /重试/);
  await poll();
  assert.deepEqual(state.writes, ['/git/refs', '/releases', '/actions/runs/123/rerun-failed-jobs']);
  state.attempt++; state.result = 'success';
  await assert.rejects(poll(), /缺少附件：updates.yml/);
  state.size = 15;
  const done = await poll();
  assert.equal(done.pending, null);
  assert.deepEqual(done.state.assets, release.assets);
  state.ref = 'b'.repeat(40);
  await assert.rejects(poll(), /不同的提交/);
  assert.equal(state.writes.length, 3);
});

test('an unrelated green workflow or an unpublished release cannot be taken as delivery evidence', async () => {
  const { state, poll } = githubFixture();
  state.run = false; state.size = 10;
  assert.match((await poll()).pending ?? '', /等待 build.yml 的 release/);
  state.publishedAt = new Date(0).toISOString();
  await assert.rejects(poll(), /未在约定时间启动/);
  state.run = true; state.result = 'cancelled';
  await assert.rejects(poll(), /已取消/);
  state.draft = true;
  await assert.rejects(poll(), /草稿/);
  assert.deepEqual(state.writes, ['/git/refs', '/releases']);
});

test('observes the proposed push event and branch without creating a GitHub Release or imposing retries', async () => {
  const { state, poll } = githubFixture({ path: '.', tag, github: { workflows: [{ workflow: 72, event: 'push', ref: 'trunk' }] } });
  state.result = 'failure';
  await assert.rejects(poll(), /未成功完成/);
  state.result = 'success';
  assert.equal((await poll()).pending, null);
  assert.deepEqual(state.writes, ['/git/refs']);
});

test('lets the project publish its own Release and records the successful run only after all requested assets arrive', async () => {
  const { state, poll } = githubFixture({ path: '.', tag, github: { release: { create: false, assets: release.assets }, workflows: [{ workflow: 'build.yml', event: 'push', runId: 123 }] } });
  assert.match((await poll()).pending ?? '', /运行中/);
  state.result = 'success';
  await assert.rejects(poll(), /未找到已发布的 Release/);
  state.published = true;
  await assert.rejects(poll(), /缺少附件/);
  state.size = 23;
  const done = await poll();
  assert.equal(done.pending, null);
  assert.deepEqual(done.state.workflows, [{ workflow: 'build.yml', id: 123, attempt: 1, url }]);
  assert.deepEqual(state.writes, ['/git/refs']);
});

test('checks the current autonomy policy before remote writes, including a requested retry', async () => {
  const { state, poll } = githubFixture();
  const stop = async () => { throw new Error('policy changed'); };
  await assert.rejects(poll(stop), /policy changed/);
  assert.deepEqual(state.writes, []);
  await poll();
  state.result = 'failure';
  await assert.rejects(poll(stop), /policy changed/);
  await poll();
  assert.deepEqual(state.writes, ['/git/refs', '/releases', '/actions/runs/123/rerun-failed-jobs']);
});

test('dispatches only once at the verified tag, even with another successful run at that tag', async () => {
  const workflow = { workflow: 'ship.yml', event: 'workflow_dispatch', dispatch: { inputs: { channel: 'preview' } } };
  const { state, poll } = githubFixture({ path: '.', tag, github: { workflows: [workflow] } });
  state.run = false;
  assert.ok((await poll()).pending);
  assert.ok((await poll()).pending);
  state.result = 'success';
  assert.equal((await poll()).state.workflows?.[0]?.id, 123);
  assert.deepEqual(state.writes, ['/git/refs', '/actions/workflows/ship.yml/dispatches']);
});

test('a lost dispatch response is reconciled by the project run name, not by dispatching again', async () => {
  const workflow = { workflow: 'ship.yml', event: 'workflow_dispatch', dispatch: { inputs: { build: 'November' }, runName: 'release-November' } };
  const { state, poll } = githubFixture({ path: '.', tag, github: { workflows: [workflow] } });
  state.run = false; state.loseDispatchResponse = true;
  await assert.rejects(poll(), /lost dispatch response/);
  state.result = 'success';
  assert.equal((await poll()).state.workflows?.[0]?.id, 123);
  assert.deepEqual(state.writes, ['/git/refs', '/actions/workflows/ship.yml/dispatches']);
});
