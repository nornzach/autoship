import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { output } from '../apps/server/src/process.js';
import type { Comment, LiveEvent } from '../packages/contracts/src/index.js';

test('scheduler intake, PR verification and saved project acceptance', async context => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'autoship-scheduler-'));
  const container = `autoship-scheduler-${randomUUID()}`;
  const docker = (args: string[]) => output('docker', args, { timeoutMs: 120_000 });
  context.after(async () => { await docker(['rm', '-fv', container]); await rm(home, { recursive: true, force: true }); });
  await docker(['run', '-d', '--name', container, '-p', '127.0.0.1::3306', '-e', 'MYSQL_ROOT_PASSWORD=fixture', 'mysql:8.4', '--innodb-use-native-aio=OFF']);
  const port = (await docker(['port', container, '3306'])).split(':').at(-1);
  await docker(['exec', container, 'sh', '-c', 'until mysql -h127.0.0.1 -uroot -pfixture -e "SELECT 1" >/dev/null 2>&1; do sleep 1; done']);
  process.env.AUTOSHIP_HOME = home;
  process.env.DATABASE_URL = `mysql://root:fixture@127.0.0.1:${port}/fixture`;
  const db = await import('../apps/server/src/db.js');
  const store = await import('../apps/server/src/store.js');
  const { claimRun } = await import('../apps/server/src/worker.js');
  await db.connect();
  const app = Fastify();
  try {
    const project = async (name: string) => (await store.getProject(await store.createProject({ name, repo: `fixture/${name}`, localPath: null, baseBranch: 'main', brief: '' }, {})))!;
    const busy = await project('busy'), ready = await project('ready');
    const busyItem = await store.createManualItem(busy.id, 'waiting', 'test');
    await store.patchRun(await store.createRun(busy, busyItem, { phase: 'work' }), { status: 'running' });
    for (let index = 0; index < 21; index++) await store.createRun(busy, busyItem, { phase: 'verify' });
    const readyRun = await store.createRun(ready, await store.createManualItem(ready.id, 'eligible', 'test'), { phase: 'work' });
    assert.deepEqual(await claimRun(), { id: readyRun, projectId: ready.id });
    assert.equal(await claimRun(), null);

    const approval = await project('approval');
    approval.policy.levels.code = 'ask';
    await store.updateProject(approval.id, { policy: approval.policy });
    const approvalRun = await store.createRun(approval, await store.createManualItem(approval.id, 'needs permission', 'test'), { phase: 'work' });
    await store.addActions(approvalRun, [{ kind: 'code', level: 'ask', payload: {} }]);
    await store.patchRun(approvalRun, { status: 'running' });
    await (await import('../apps/server/src/flow.js')).processRun(approvalRun);
    assert.equal((await store.getRun(approvalRun))?.waiting?.kind, 'approval');
    assert.equal((await store.getRun(approvalRun))?.phase, 'work');
    assert.deepEqual(await store.listSessions(approvalRun), []);

    const { loadKey, seal } = await import('../apps/server/src/secrets.js');
    await loadKey();
    await store.setSetting('github', { mode: 'token', token: seal('test-token') });
    await app.register(cookie);
    (await import('../apps/server/src/api.js')).registerApi(app);
    const login = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { password: randomUUID() } });
    assert.equal(login.statusCode, 200);
    const cookies = { autoship_session: login.cookies[0]!.value };
    const changing = await project('change-source');
    const queued = await store.createRun(changing, await store.createManualItem(changing.id, 'task for the original source', 'test'));
    const changeUrl = `/api/projects/${changing.id}`;
    const localChange = await app.inject({ method: 'PATCH', url: changeUrl, cookies, payload: { localPath: home, paused: true, settings: { confirmEveryRounds: 10 } } });
    assert.equal(localChange.json().repo, null);
    assert.equal(Object.hasOwn(localChange.json().settings, 'confirmEveryRounds'), false);
    await store.refreshSnapshot(queued, changing.id);
    assert.equal((await store.getSnapshot(queued)).project.repo, changing.repo);
    assert.equal((await app.inject({ method: 'PATCH', url: changeUrl, cookies, payload: { repo: 'example/repo', localPath: home } })).statusCode, 400);
    const url = `/api/projects/${ready.id}`;
    let release!: () => void;
    const firstRead = new Promise<void>(resolve => { release = resolve; });
    const reads: string[] = [];
    const githubFetch = context.mock.method(globalThis, 'fetch', async (input: string) => {
      const source = new URL(input);
      assert.equal(source.pathname, '/repos/fixture/ready/issues');
      reads.push(source.searchParams.get('state')!);
      if (reads.length === 1) await firstRead;
      return Response.json([{ id: 1, number: 7, title: 'old open issue', state: 'open', user: { login: 'owner' }, author_association: 'OWNER',
        labels: [], comments: 0, html_url: 'https://github.com/fixture/ready/issues/7', updated_at: '2020-01-02T00:00:00Z' }]);
    });
    const pull = () => app.inject({ method: 'POST', url: `${url}/sync`, cookies });
    const first = pull().then(response => response.json());
    try {
      await context.waitFor(() => assert.deepEqual(reads, ['all']));
      const save = await app.inject({ method: 'PATCH', url, cookies, payload: { settings: { watch: { ...ready.settings.watch, since: 'all' } } } });
      assert.equal(save.statusCode, 200);
    } finally { release(); }
    assert.deepEqual(await first, { checked: 0, created: 0, updated: 0 });
    await context.waitFor(async () => assert.ok(await db.row('SELECT r.id FROM runs r JOIN items i ON i.id = r.item_id WHERE i.project_id = ? AND i.number = 7', [ready.id])));
    assert.deepEqual(reads, ['all', 'open']);
    const result = await pull();
    assert.equal(result.statusCode, 200);
    const [count] = await db.rows('SELECT COUNT(*) AS count FROM runs JOIN items ON items.id = runs.item_id WHERE items.project_id = ? AND number = 7', [ready.id]);
    assert.equal(count?.count, 1);
    assert.deepEqual(result.json(), { checked: 1, created: 0, updated: 0 });
    await store.updateProject(ready.id, { paused: true });
    assert.equal((await pull()).statusCode, 409);

    const { git, branchFor, workspaceDir, runDir } = await import('../apps/server/src/git.js');
    const { prepare, resolveWorkspace } = await import('../apps/server/src/workspace.js');
    const local = path.join(home, 'review-source');
    await mkdir(local);
    await git(local, ['init', '-qb', 'main']);
    await git(local, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'base', '--allow-empty']);
    await git(local, ['update-ref', 'refs/pull/17/head', 'HEAD']);
    const settings = { ...store.defaultSettings(), verifyExecution: 'host' as const, verifyScript: 'exit 43' };
    const reviewed = (await store.getProject(await store.createProject({ name: 'review', repo: null, localPath: local, baseBranch: 'main', brief: '' }, settings)))!;
    const remote = await store.upsertRemoteItem(reviewed.id, { externalId: '17', kind: 'pull_request', number: 17, title: 'Reviewed PR', body: '', state: 'open',
      author: 'fixture', trust: 'owner', thread: [], url: 'https://github.com/fixture/review/pull/17', updatedAt: new Date().toISOString() });
    const accepted = await store.createRun(reviewed, remote.id, { phase: 'verify', decision: { action: 'merge_pr', title: 'Reviewed PR', reason: '',
      worthIt: true, risk: 'low', reply: null, labels: [], duplicateOf: null, plan: null, verify: [], agent: null, question: null, memory: [] } });
    const item = (await store.getItem(remote.id))!;
    const entries = await resolveWorkspace(reviewed, item, null);
    const branch = branchFor(accepted, item);
    await prepare(workspaceDir(accepted), reviewed, entries, branch, { name: 'fixture', email: 'fixture@localhost' });
    await store.patchRun(accepted, { status: 'running', base_sha: entries[0]!.baseSha, branch, round: 1 });
    await store.addActions(accepted, [{ kind: 'merge', level: 'auto', payload: { number: 17, sha: entries[0]!.baseSha } }]);
    await (await import('../apps/server/src/flow.js')).processRun(accepted);
    const rejected = await store.getRun(accepted);
    assert.equal(rejected?.status, 'failed');
    assert.equal(rejected.verify?.passed, false);
    assert.equal(rejected.verify?.commands[0]?.exitCode, 43);
    assert.deepEqual(rejected.verify?.repositories, [{ path: '.', sha: entries[0]!.baseSha }]);
    assert.equal((await store.listActions(accepted))[0]?.status, 'pending');
    assert.deepEqual(await store.listSessions(accepted), []);

    const { processRun } = await import('../apps/server/src/flow.js');
    const headUpdate = { externalId: '17', kind: 'pull_request' as const, number: 17, title: item.title, body: '', state: 'open' as const,
      author: 'fixture', trust: 'owner' as const, thread: [], headSha: 'b'.repeat(40), url: item.url!, updatedAt: new Date().toISOString() };
    assert.equal((await store.upsertRemoteItem(reviewed.id, headUpdate)).updated, true);
    assert.equal((await store.upsertRemoteItem(reviewed.id, headUpdate)).updated, false);
    assert.equal(await store.applyPrFeedback(accepted), true);
    await store.patchRun(accepted, { status: 'running' });
    await processRun(accepted);
    const updated = (await store.getRun(accepted))!;
    assert.deepEqual([updated.status, updated.phase, updated.verify, updated.baseSha], ['queued', 'triage', null, null]);
    assert.equal(await store.applyPrFeedback(accepted), false);
    await store.cancelRun(accepted);

    const fakeAgent = path.join(home, 'agents/pi/node_modules/.bin/pi');
    await mkdir(path.dirname(fakeAgent), { recursive: true });
    const fixtureDecision = { action: 'implement', title: 'Test', plan: 'Write and check value', worth_it: true, risk: 'low',
      acceptance: [{ steps: ['read value'], expected: '2', command: 'test "$(cat value)" = 2' }] };
    await writeFile(fakeAgent, `#!/usr/bin/env node\nconst args=process.argv.slice(2);const value=args.includes('--no-tools')?{reconsider:false,reason:'Acknowledgement only'}:args.at(-1).includes('verdict JSON')?{summary:'Missing input file',blockers:[{requirement:'AC1',evidence:'No input fixture in the plan'}]}:${JSON.stringify(fixtureDecision)};console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:JSON.stringify(value)}]}}));\n`, { mode: 0o755 });
    const configured = { ...reviewed.settings, execution: 'host' as const, flow: [{ id: 'plan', name: 'Plan QA', enabled: true, at: 'after_triage' as const, instruction: 'Review the plan', edit: false, agent: null, model: { providerId: null, model: '' } }] };
    await store.updateProject(reviewed.id, { settings: configured });
    const planRun = await store.createRun((await store.getProject(reviewed.id))!, await store.createManualItem(reviewed.id, 'Stable AC', 'fixture'));
    await store.patchRun(planRun, { status: 'running' });
    await processRun(planRun);
    const unchangedPlan = (await store.getRun(planRun))!;
    assert.deepEqual([unchangedPlan.waiting?.kind, unchangedPlan.round], ['plan_input', 0], unchangedPlan.error ?? '');
    assert.deepEqual((await store.listSessions(planRun)).map(session => session.role), ['triage', 'step', 'triage']);
    const removeHook = await app.inject({ method: 'PATCH', url: `/api/projects/${reviewed.id}`, cookies, payload: { settings: { flow: [] } } });
    assert.equal(removeHook.statusCode, 200, removeHook.body);
    assert.equal((await store.getRun(planRun))?.status, 'queued');
    await store.cancelRun(planRun);

    const delivered = await store.createRun((await store.getProject(reviewed.id))!, await store.createManualItem(reviewed.id, 'Delivered work', 'fixture'));
    await store.addActions(delivered, [{ kind: 'pr', level: 'ask', payload: { repository: 'fixture/ready', version: 'old' } }]);
    const [prAction] = await store.listActions(delivered);
    await store.patchAction(prAction!.id, { status: 'done', result: { number: 9, sha: headUpdate.headSha } });
    await store.patchRun(delivered, { phase: 'done', status: 'done', finished_at: new Date() });
    const owner = (await store.getRun(delivered))!;
    const comment: Comment = { id: '91', trust: 'other', author: 'visitor', at: new Date().toISOString(), body: 'thanks' };
    const ownPr = { ...headUpdate, externalId: '9', number: 9, url: 'https://github.com/fixture/ready/pull/9', thread: [comment] };
    await store.updateProject(ready.id, { policy: { ...ready.policy, codeTrustedOnly: false } });
    assert.equal((await store.upsertRemoteItem(ready.id, ownPr, owner)).updated, false);
    ownPr.thread.push({ ...comment, id: '92', trust: 'owner' });
    assert.equal((await store.upsertRemoteItem(ready.id, ownPr, owner)).updated, true);
    assert.ok(await store.applyPrFeedback(delivered));
    await store.patchRun(delivered, { status: 'running' });
    await processRun(delivered);
    const afterThanks = (await store.getRun(delivered))!;
    assert.deepEqual([afterThanks.status, afterThanks.phase, afterThanks.round], ['done', 'done', owner.round]);
    assert.deepEqual(await store.listActions(delivered), [{ ...prAction, status: 'done', result: { number: 9, sha: headUpdate.headSha } }]);

    const isolated = (await store.getProject(await store.createProject({ name: 'release-boundary', repo: null, localPath: local, baseBranch: 'main', brief: '' },
      { ...settings, image: 'redis:7.4-alpine', verifyScript: 'test "$(cat value)" = good' })))!;
    const incoming = await store.createManualItem(isolated.id, 'Test verified delivery', 'fixture');
    const publish = { summary: 'fixture', commitMessage: 'fix: value', prTitle: 'value', prBody: '', reply: '', verify: [], environment: [], blocked: null, memory: [], releases: [{ path: '.', tag: 'verified/good' }] };
    const legacyDelivery = await store.createRun(isolated, incoming, { phase: 'deliver', decision: { ...rejected.decision!, action: 'implement' } });
    const deliveryRoot = workspaceDir(legacyDelivery);
    const original = await store.getItem(incoming);
    const revision = await resolveWorkspace(isolated, original!, null);
    const branchName = branchFor(legacyDelivery, original!);
    await prepare(deliveryRoot, isolated, revision, branchName, { name: 'fixture', email: 'fixture@localhost' });
    await writeFile(path.join(deliveryRoot, 'value'), 'good\n');
    await store.patchRun(legacyDelivery, { status: 'running', round: 1, branch: branchName, base_sha: revision[0]!.baseSha, result: publish, verify: { passed: true, commands: [], round: 1 } });
    await store.addActions(legacyDelivery, [{ kind: 'pr', level: 'auto', payload: {} }]);
    await processRun(legacyDelivery);
    const recovered = (await store.getRun(legacyDelivery))!;
    assert.equal(recovered.status, 'done', recovered.error ?? '');
    assert.ok(recovered.verify?.inputKey);
    assert.equal(recovered.verify.repositories![0]!.sha, await git(local, ['rev-parse', branchName]));
    assert.equal((await store.listActions(legacyDelivery)).filter(action => action.kind === 'pr').length, 1);

    await writeFile(path.join(local, 'value'), 'unverified\n');
    await git(local, ['add', 'value']);
    await git(local, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'external change']);
    const externalSha = await git(local, ['rev-parse', 'HEAD']);
    const ledger = await store.listActions(legacyDelivery);
    await store.patchAction(ledger.find(action => action.kind === 'merge')!.id, { status: 'done', result: { sha: externalSha, changedHead: true } });
    const releaseAction = ledger.find(action => action.kind === 'release')!;
    await store.patchAction(releaseAction.id, { status: 'pending', level: 'auto' });
    isolated.policy.levels.release = 'auto';
    await store.updateProject(isolated.id, { policy: isolated.policy });
    await store.patchRun(legacyDelivery, { phase: 'deliver', status: 'running', finished_at: null });
    await processRun(legacyDelivery);
    const refused = (await store.getRun(legacyDelivery))!;
    assert.equal(refused.status, 'failed');
    assert.equal(refused.verify?.passed, false);
    assert.equal(refused.verify.execution, 'docker');
    assert.equal(refused.verify.repositories![0]!.sha, externalSha);
    assert.equal((await store.getAction(releaseAction.id))?.status, 'skipped');
    assert.deepEqual(refused.result?.releases, []);
    assert.equal(await git(local, ['tag', '--list']), '');

    const ghProject = (await store.getProject(await store.createProject({ name: 'cancel-merge', repo: 'fixture/cancel-merge', localPath: null, baseBranch: 'main', brief: '' }, settings)))!;
    ghProject.policy.levels.merge = 'auto';
    await store.updateProject(ghProject.id, { policy: ghProject.policy });
    const pr = await store.upsertRemoteItem(ghProject.id, { ...headUpdate, externalId: '55', number: 55, url: 'https://github.com/fixture/cancel-merge/pull/55' });
    const { verificationKey } = await import('../apps/server/src/acceptance.js');
    const { stopRun: stop } = await import('../apps/server/src/flow.js');
    for (const cancelAt of ['checks', 'write']) {
      const id = await store.createRun(ghProject, pr.id, { phase: 'deliver', decision: rejected.decision! });
      await store.patchRun(id, { status: 'running', base_sha: headUpdate.headSha, round: 1 });
      const heads = [{ path: '.', sha: headUpdate.headSha }];
      await store.patchRun(id, { verify: { round: 1, passed: true, repositories: heads, commands: [], inputKey: verificationKey(ghProject, (await store.getRun(id))!, heads)! } });
      await store.addActions(id, [{ kind: 'merge', level: 'auto', payload: { number: 55, sha: headUpdate.headSha } }, { kind: 'release', level: 'auto', requires: 'merge', payload: {} }]);
      let writes = 0;
      const cancel = async () => { stop(id); await store.cancelRun(id); };
      githubFetch.mock.mockImplementation(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(String(input)).pathname;
        if (init?.method === 'PUT' && url.endsWith('/merge')) { writes++; await cancel(); return Response.json({ sha: externalSha, merged: true }); }
        if (url.endsWith('/check-runs')) { if (cancelAt === 'checks') await cancel(); return Response.json({ check_runs: [{ status: 'completed', conclusion: 'success', name: 'ci' }] }); }
        if (url.endsWith('/status')) return Response.json({ statuses: [], state: 'success' });
        assert.ok(url.endsWith('/pulls/55'), url);
        return Response.json({ head: { sha: headUpdate.headSha }, base: { ref: 'main' }, merged: false, state: 'open' });
      });
      await processRun(id);
      assert.equal((await store.getRun(id))?.status, 'cancelled');
      assert.equal(writes, cancelAt === 'checks' ? 0 : 1);
      const actions = await store.listActions(id);
      assert.equal(actions[0]?.status, cancelAt === 'checks' ? 'pending' : 'done');
      assert.equal(actions[1]?.status, 'pending');
    }

    // CI 'none' 宽限：CI 未注册时不得立即合并，先重排；宽限期满后才放行（防 9d80a77 那类回归）
    {
      const id = await store.createRun(ghProject, pr.id, { phase: 'deliver', decision: rejected.decision! });
      await store.patchRun(id, { status: 'running', base_sha: headUpdate.headSha, round: 1 });
      const heads = [{ path: '.', sha: headUpdate.headSha }];
      await store.patchRun(id, { verify: { round: 1, passed: true, repositories: heads, commands: [], inputKey: verificationKey(ghProject, (await store.getRun(id))!, heads)! } });
      await store.addActions(id, [{ kind: 'merge', level: 'auto', payload: { number: 55, sha: headUpdate.headSha } }]);
      let merged = 0;
      githubFetch.mock.mockImplementation(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(String(input)).pathname;
        if (init?.method === 'PUT' && url.endsWith('/merge')) { merged++; return Response.json({ sha: headUpdate.headSha, merged: true }); }
        if (url.endsWith('/check-runs')) return Response.json({ check_runs: [] });
        if (url.endsWith('/status')) return Response.json({ statuses: [], state: 'success' });
        return Response.json({ head: { sha: headUpdate.headSha }, base: { ref: 'main' }, merged: false, state: 'open' });
      });
      await processRun(id);
      assert.equal((await store.getRun(id))?.status, 'queued');
      assert.equal(merged, 0);
      const mergeAction = (await store.listActions(id))[0]!;
      assert.ok(Number(mergeAction.payload.ciNoneSince) > 0);
      await store.patchAction(mergeAction.id, { payload: { ...mergeAction.payload, ciNoneSince: Date.now() - 31_000 } });
      await store.patchRun(id, { status: 'running' });
      await processRun(id);
      assert.equal(merged, 1);
      await store.cancelRun(id);
    }

    const created = await app.inject({ method: 'POST', url: '/api/projects', cookies, payload: { name: 'acceptance', localPath: local, baseBranch: 'main', settings: { execution: 'host' } } });
    assert.equal(created.statusCode, 200, created.body);
    const projectId = created.json().id as string;
    const projectUrl = `/api/projects/${projectId}`;
    const start = () => app.inject({ method: 'POST', url: `${projectUrl}/verify`, cookies });
    assert.equal((await app.inject({ method: 'POST', url: `${projectUrl}/verify` })).statusCode, 401);
    assert.equal((await start()).statusCode, 400);

    const verifyScript = 'test "$(redis-cli -h Ledger_DB exists fixture)" = 0\ntest "$(redis-cli -h Ledger_DB set fixture 42)" = OK\ntest "$(redis-cli -h Ledger_DB get fixture)" = 42';
    const image = `autoship-test-verify:${randomUUID()}`;
    await output('docker', ['build', '-q', '-t', image, '-'], { input: 'FROM redis:7.4-alpine\nENTRYPOINT ["redis-server"]\nCMD []\nHEALTHCHECK --interval=1s CMD ["redis-cli", "ping"]\n', timeoutMs: 120_000 });
    context.after(() => docker(['image', 'rm', image]));
    const saveCheck = (script: string) => app.inject({
      method: 'PATCH', url: projectUrl, cookies,
      payload: { paused: true, settings: { verifyExecution: 'host', image, verifyScript: script,
        workspace: { services: { Ledger_DB: { image, memoryMiB: 64 } } } } },
    });
    const saved = await saveCheck(verifyScript);
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().settings.verifyExecution, 'docker');
    const started = await start();
    assert.equal(started.statusCode, 200, started.body);
    const acceptanceId = started.json().runId as string;
    assert.equal((await saveCheck("sh -c 'exit 43'\ntrue")).statusCode, 200);
    assert.deepEqual(await claimRun(), { id: acceptanceId, projectId });
    await processRun(acceptanceId);
    const detail = (await app.inject({ method: 'GET', url: `/api/runs/${acceptanceId}`, cookies })).json();
    assert.equal(detail.run.status, 'done', detail.run.error);
    assert.equal(detail.run.verify.commands[0].command, verifyScript);
    assert.equal(detail.run.verify.passed, true);
    assert.deepEqual(detail.verification.services, [{ name: 'Ledger_DB', image }]);
    assert.deepEqual(detail.sessions, []);
    assert.deepEqual(detail.actions, []);

    const retry = await app.inject({ method: 'POST', url: `/api/runs/${acceptanceId}/retry`, cookies });
    assert.equal(retry.statusCode, 200, retry.body);
    const failedId = retry.json().runId as string;
    assert.notEqual(failedId, acceptanceId);
    assert.deepEqual(await claimRun(), { id: failedId, projectId });
    await processRun(failedId);
    const failed = await store.getRun(failedId);
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.verify?.commands[0]?.exitCode, 43);
    assert.deepEqual(await store.listActions(failedId), []);
    assert.deepEqual(await store.listSessions(failedId), []);
    assert.equal(await docker(['ps', '-aq', '--filter', `label=autoship.run=${failedId}`]), '');
    assert.equal(await docker(['network', 'ls', '-q', '--filter', `label=autoship.run=${failedId}`]), '');
    const serviceImage = 'redis:7.4-alpine';
    assert.equal(await docker(['image', 'inspect', '--format', '{{json .Config.Healthcheck}}', serviceImage]), 'null');
    const readyCheck = 'until redis-cli -h Ledger_DB ping 2>/dev/null | grep -qx PONG; do sleep 0.1; done';
    const scriptReadiness = await app.inject({ method: 'PATCH', url: projectUrl, cookies, payload: { settings: {
      verifyScript: `${readyCheck}\n${verifyScript}`, workspace: { services: { Ledger_DB: { image: serviceImage, memoryMiB: 64, command: ['sh', '-c', 'sleep 1; exec redis-server'] } } },
    } } });
    assert.equal(scriptReadiness.statusCode, 200, scriptReadiness.body);
    const scriptRun: string = (await start()).json().runId;
    assert.deepEqual(await claimRun(), { id: scriptRun, projectId });
    await processRun(scriptRun);
    assert.equal((await store.getRun(scriptRun))?.verify?.passed, true);
    await (await import('../apps/server/src/docker.js')).cleanupProjectDocker(projectId);

    const itemId = await store.createManualItem(reviewed.id, 'upgrade waiting runs', 'test');
    const decision = { ...rejected.decision!, action: 'implement' as const };
    const legacy = async (phase: 'work' | 'verify' | 'step' | 'deliver' | 'triage', kind: 'question' | 'stuck') => {
      const id = await store.createRun(reviewed, itemId, { phase, decision });
      await store.patchRun(id, { status: 'waiting', round: 10, waiting: { kind, message: 'historic note' },
        ...(phase === 'step' ? { step_queue: { at: kind === 'question' ? 'after_triage' : 'after_verify', ids: ['review'] } } : {}) });
      return id;
    };
    const plan = await legacy('step', 'question');
    const repairs = await Promise.all([legacy('verify', 'stuck'), legacy('step', 'stuck'), legacy('deliver', 'stuck')]);
    const stuck = await legacy('work', 'stuck'), question = await legacy('triage', 'question');
    await db.exec("UPDATE projects SET settings = JSON_SET(settings, '$.confirmEveryRounds', 10) WHERE id = ?", [reviewed.id]);
    await db.pool.end();
    await db.connect();
    assert.equal(Object.hasOwn((await store.getProject(reviewed.id))!.settings, 'confirmEveryRounds'), false);
    assert.equal((await store.getRun(plan))?.phase, 'triage');
    assert.equal((await store.getRun(plan))?.status, 'queued');
    for (const id of repairs) {
      const resumed = (await store.getRun(id))!;
      assert.deepEqual([resumed.status, resumed.phase, resumed.round, resumed.waiting, resumed.stepQueue], ['queued', 'work', 11, null, null]);
    }
    for (const id of [stuck, question, approvalRun]) assert.equal((await store.getRun(id))?.status, 'waiting');

    const marker = 'verification-started';
    const localSettings = { ...settings, verifyScript: `touch ${marker}\nwhile test -f ${marker}; do echo alive; sleep 0.05; done` };
    await store.updateProject(projectId, { settings: localSettings });
    const longRun = async () => {
      const started = await start();
      const id: string = started.json().runId;
      await store.patchRun(id, { status: 'running' });
      const done = processRun(id);
      const file = await context.waitFor(async () => {
        const staging = (await readdir(runDir(id))).find(name => name.startsWith('verify-work-'));
        assert.ok(staging);
        const filename = path.join(runDir(id), staging, 'repo', marker);
        await access(filename);
        return filename;
      }, { timeout: 15_000 });
      return { id, done, file };
    };
    const realSetTimeout = globalThis.setTimeout;
    const realSleep = (ms: number) => new Promise(resolve => realSetTimeout(resolve, ms));
    context.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const slow = await longRun();
      for (let step = 0; step < 6; step++) {
        context.mock.timers.tick(20 * 60_000);
        await realSleep(100);
      }
      await rm(slow.file);
      await slow.done;
      assert.equal((await store.getRun(slow.id))?.verify?.passed, true);
    } finally { context.mock.timers.reset(); }
    const stopped = await longRun();
    const cancel = await app.inject({ method: 'POST', url: `/api/runs/${stopped.id}/cancel`, cookies });
    assert.equal(cancel.statusCode, 200);
    await stopped.done;
    assert.equal((await store.getRun(stopped.id))?.status, 'cancelled');
    assert.equal((await store.getRun(stopped.id))?.verify, null);
    const commands = await db.rows("SELECT data FROM run_events WHERE run_id = ? AND type = 'command' ORDER BY seq", [stopped.id]);
    assert.equal(commands.at(-1)?.data.interrupted, true);
    assert.equal(commands.at(-1)?.data.exitCode, null);

    const failAtTen = await store.createRun(reviewed, itemId, { phase: 'verify', decision });
    const root = workspaceDir(failAtTen), source = (await store.getItem(itemId))!;
    const refs = await resolveWorkspace(reviewed, source, null), workBranch = branchFor(failAtTen, source);
    await prepare(root, reviewed, refs, workBranch, { name: 'fixture', email: 'fixture@localhost' });
    await writeFile(path.join(root, 'change'), 'first attempt\n');
    await store.patchRun(failAtTen, { status: 'running', round: 10, branch: workBranch, base_sha: refs[0]!.baseSha,
      result: { summary: 'first attempt', commitMessage: 'first attempt', prTitle: '', prBody: '', reply: '', environment: [], memory: [], verify: [], blocked: null } });
    const { bus } = await import('../apps/server/src/events.js');
    const { stopRun } = await import('../apps/server/src/flow.js');
    const onRetry = (event: LiveEvent) => {
      if (event.kind === 'event' && event.runId === failAtTen && event.event.data.kind === 'retry') stopRun(failAtTen);
    };
    bus.on('live', onRetry);
    try { await processRun(failAtTen); } finally { bus.off('live', onRetry); }
    const advanced = (await store.getRun(failAtTen))!;
    assert.deepEqual([advanced.phase, advanced.round, advanced.waiting, advanced.verify?.commands[0]?.exitCode], ['work', 11, null, 43]);
    await store.cancelRun(failAtTen);

    // 验证 PR 生成列索引查询、通知失败可重试、收件箱搜索、费用上限熔断与改密
    assert.equal((await store.findRunForPr('fixture/ready', 9))?.id, delivered);
    assert.equal(await store.claimNotification(delivered, 'ch-1', 'k1'), true);
    assert.equal(await store.claimNotification(delivered, 'ch-1', 'k1'), false);
    await store.finishNotification(delivered, 'ch-1', 'k1', 'network error');
    assert.equal(await store.claimNotification(delivered, 'ch-1', 'k1'), true);
    await store.finishNotification(delivered, 'ch-1', 'k1', null);
    assert.equal(await store.claimNotification(delivered, 'ch-1', 'k1'), false);

    const searched = await app.inject({ method: 'GET', url: '/api/inbox?q=Delivered%20work', cookies });
    assert.equal(searched.statusCode, 200);
    assert.ok(searched.json().some((entry: { run: { id: string } }) => entry.run.id === delivered));

    assert.equal((await app.inject({ method: 'PATCH', url: '/api/settings', cookies, payload: { maxRunCostUsd: 0.5 } })).statusCode, 200);
    const budgetRun = await store.createRun(reviewed, await store.createManualItem(reviewed.id, 'Budget cap test', 'fixture'), { phase: 'work', decision });
    await store.patchRun(budgetRun, { status: 'running', usage_stats: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, costUsd: 0.6 } });
    await processRun(budgetRun);
    assert.equal((await store.getRun(budgetRun))?.waiting?.kind, 'budget');
    const override = await app.inject({ method: 'POST', url: `/api/runs/${budgetRun}/retry`, cookies, payload: {} });
    assert.equal(override.statusCode, 200);
    assert.equal((await store.getRun(budgetRun))?.status, 'queued');
    await store.cancelRun(budgetRun);
    await store.setSetting('maxRunCostUsd', null);

    const wrongPw = await app.inject({ method: 'POST', url: '/api/settings/password', cookies, payload: { currentPassword: 'wrong', newPassword: 'new-password-123' } });
    assert.equal(wrongPw.statusCode, 403);
    const jobsRes = await app.inject({ method: 'GET', url: '/api/jobs', cookies });
    assert.equal(jobsRes.statusCode, 200);
    assert.ok(Array.isArray(jobsRes.json()));
    const monRes = await app.inject({ method: 'GET', url: '/api/monitor', cookies });
    assert.equal(monRes.statusCode, 200);
    assert.equal(typeof monRes.json().usage.todayCostUsd, 'number');

    // 登录限流：连续 10 次错密码后第 11 次应 429（修复 until=0 恒重置计数、429 不可达的死代码）
    for (let i = 0; i < 10; i++) {
      assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'definitely-wrong' } })).statusCode, 401);
    }
    assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'definitely-wrong' } })).statusCode, 429);
  } finally { await app.close(); await db.pool.end(); }
});
