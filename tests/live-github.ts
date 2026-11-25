import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { Octokit } from '@octokit/rest';
import { output } from '../apps/server/src/process.js';
import type { Protocol } from '../packages/contracts/src/index.js';

test('a real issue goes through Docker agents and pinned dual-repo verification to a sandbox PR', async context => {
  const target = process.env.AUTOSHIP_TEST_GITHUB;
  const dependency = process.env.AUTOSHIP_TEST_DEPENDENCY;
  const provider = process.env.AUTOSHIP_TEST_PROVIDER;
  assert.ok(target && dependency && provider && process.env.AUTOSHIP_TEST_MODEL, 'Supply disposable GitHub repositories, model and test provider');
  delete process.env.AUTOSHIP_TEST_PROVIDER;
  const gh = new Octokit({ auth: await output('gh', ['auth', 'token']) });
  const [owner, repo] = target.split('/') as [string, string];
  const info = (await gh.repos.get({ owner, repo })).data;
  assert.ok(info.private && info.permissions?.admin && /sandbox/i.test(info.description ?? ''), 'Only a private, explicitly designated sandbox copy may be used');
  const nonce = randomUUID(), label = `autoship-test-${nonce.slice(0, 8)}`;
  const home = await mkdtemp(path.join(os.tmpdir(), 'autoship-github-'));
  const container = `autoship-test-${nonce}`;
  const docker = (args: string[]) => output('docker', args, { timeoutMs: 120_000 });
  await docker(['run', '-d', '--name', container, '-p', '127.0.0.1::3306', '-e', 'MYSQL_ROOT_PASSWORD=fixture', 'mysql:8.4']);
  context.after(async () => { await docker(['rm', '-fv', container]); await rm(home, { recursive: true, force: true }); });
  const port = (await docker(['port', container, '3306'])).split(':').at(-1);
  await docker(['exec', container, 'sh', '-c', 'until mysql -h127.0.0.1 -uroot -pfixture -e "SELECT 1" >/dev/null 2>&1; do sleep 1; done']);
  process.env.AUTOSHIP_HOME = home;
  process.env.DATABASE_URL = `mysql://root:fixture@127.0.0.1:${port}/fixture`;
  const db = await import('../apps/server/src/db.js');
  const store = await import('../apps/server/src/store.js');
  const { registerApi } = await import('../apps/server/src/api.js');
  const { syncProject, claimRun } = await import('../apps/server/src/worker.js');
  const { processRun, stopRun } = await import('../apps/server/src/flow.js');
  await (await import('../apps/server/src/secrets.js')).loadKey();
  await db.connect();
  const app = Fastify();
  await app.register(cookie);
  registerApi(app);
  context.after(async () => { await app.close(); await db.pool.end(); });
  const login = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { password: randomUUID() } });
  const cookies = { autoship_session: login.cookies[0]!.value };
  const choice = { providerId: await store.saveProvider(null, { name: 'test', models: [process.env.AUTOSHIP_TEST_MODEL], ...JSON.parse(provider) as { protocol: Protocol; baseUrl: string; apiKey: string } }), model: process.env.AUTOSHIP_TEST_MODEL };
  const existingIssue = Number(process.env.AUTOSHIP_TEST_ISSUE);
  const primary = 'packages/gui';
  const check = process.env.AUTOSHIP_TEST_CHECK ? (await readFile(process.env.AUTOSHIP_TEST_CHECK, 'utf8')).trim()
    : `node -e 'const fs=require("node:fs"),assert=require("node:assert/strict"),git=require("node:child_process").execFileSync;assert.equal(fs.readFileSync("${primary}/docs/autoship-smoke.txt","utf8").trim(),"${label}");assert.equal(JSON.parse(fs.readFileSync("${primary}/sidecar-source.json")).commit,git("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim())'`;
  assert.ok(!existingIssue || process.env.AUTOSHIP_TEST_CHECK, 'An existing sandbox issue needs its own acceptance script');
  const created = await app.inject({ method: 'POST', url: '/api/projects', cookies, payload: { name: 'test', repo: target, baseBranch: info.default_branch,
    brief: 'Private integration-test copy. Only implement the specific sandbox issue in the GUI repo. The independent script is the acceptance contract. No product release.', settings: { image: process.env.AUTOSHIP_TEST_IMAGE, triage: { agent: 'pi', model: choice },
      coding: { default: 'pi', agents: { pi: { enabled: true, model: choice } } }, verifyScript: check, watch: { issues: true, pulls: false, since: 'all', labels: [label] },
      workspace: { primary, repositories: [{ path: '.', repo: dependency }], pins: [{ consumer: primary, dependency: '.', file: 'sidecar-source.json', key: 'commit' }] } } } });
  assert.equal(created.statusCode, 200, created.body);
  const { id: projectId } = created.json();
  context.after(() => import('../apps/server/src/docker.js').then(module => module.cleanupProjectDocker(projectId)));
  await gh.issues.createLabel({ owner, repo, name: label, color: 'cccccc' });
  context.after(() => gh.issues.deleteLabel({ owner, repo, name: label }).then(() => undefined));
  const { data: issue } = existingIssue ? await gh.issues.get({ owner, repo, issue_number: existingIssue }) : await gh.issues.create({ owner, repo, title: `[Sandbox] Verify paired checkouts ${label}`, labels: [label],
    body: `Create docs/autoship-smoke.txt in the GUI repository with exactly one line: ${label}. Do not modify the pinned dependency or other files. Acceptance: the marker matches exactly, and the checked-out core HEAD matches the commit in sidecar-source.json. The project-configured Node check asserts both; no dependency installation or GUI build is required for this marker-only change.` });
  if (existingIssue) {
    assert.equal(issue.state, 'open');
    await gh.issues.addLabels({ owner, repo, issue_number: existingIssue, labels: [label] });
  } else context.after(() => gh.issues.update({ owner, repo, issue_number: issue.number, state: 'closed' }).then(() => undefined));
  const task = await context.waitFor(async () => {
    await syncProject(projectId, true);
    const found = await db.row<{ id: string }>(`SELECT r.id FROM runs r JOIN items i ON i.id=r.item_id WHERE i.project_id=? AND i.number=?`, [projectId, issue.number]);
    assert.ok(found);
    return found;
  }, { timeout: 60_000, interval: 2_000 });
  console.log('sandbox issue', issue.html_url);
  const runId = task.id as string;
  for (let claimed = await claimRun(); claimed; claimed = await claimRun()) {
    const timeout = setTimeout(() => stopRun(claimed.id), Number(process.env.AUTOSHIP_TEST_TIMEOUT_MS ?? 540_000));
    try { await processRun(claimed.id); } finally { clearTimeout(timeout); }
    const observed = (await store.getRun(claimed.id))!;
    assert.equal(observed.status, 'done', JSON.stringify({ phase: observed.phase, error: observed.error, waiting: observed.waiting }));
  }
  const detail = (await app.inject({ method: 'GET', url: `/api/runs/${runId}`, cookies })).json();
  assert.ok(detail.sessions.some((session: { role: string }) => session.role === 'work'));
  assert.ok(detail.sessions.every((session: { execution: string }) => session.execution === 'docker'));
  assert.equal(detail.run.verify?.passed, true);
  assert.equal(detail.run.verify.repositories.length, 2);
  const pr = detail.actions.find((action: { kind: string; status: string }) => action.kind === 'pr' && action.status === 'done');
  assert.ok(pr);
  const pull = (await gh.pulls.get({ owner, repo, pull_number: pr.result.number })).data;
  assert.equal(pull.head.sha, detail.run.verify.repositories.find((entry: { path: string }) => entry.path === primary).sha);
  assert.equal(pull.merged, false);
  console.log('verified sandbox PR', pull.html_url, detail.run.verify.repositories);
});
