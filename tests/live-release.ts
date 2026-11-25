import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { output } from '../apps/server/src/process.js';
import type { Protocol } from '../packages/contracts/src/index.js';

test('a real Docker agent uses project instructions for release intent and never tags ordinary merges', async context => {
  const model = process.env.AUTOSHIP_TEST_MODEL, provider = process.env.AUTOSHIP_TEST_PROVIDER;
  assert.ok(model && provider, 'Supply a test model and provider');
  delete process.env.AUTOSHIP_TEST_PROVIDER;
  const home = await mkdtemp(path.join(os.tmpdir(), 'autoship-release-'));
  const container = `autoship-test-${randomUUID()}`;
  const docker = (args: string[]) => output('docker', args, { timeoutMs: 120_000 });
  await docker(['run', '-d', '--name', container, '-p', '127.0.0.1::3306', '-e', 'MYSQL_ROOT_PASSWORD=fixture', 'mysql:8.4']);
  context.after(async () => { await docker(['rm', '-fv', container]); await rm(home, { recursive: true, force: true }); });
  await docker(['exec', container, 'sh', '-c', 'until mysql -h127.0.0.1 -uroot -pfixture -e "SELECT 1" >/dev/null 2>&1; do sleep 1; done']);
  const port = (await docker(['port', container, '3306'])).split(':').at(-1);
  process.env.AUTOSHIP_HOME = home;
  process.env.DATABASE_URL = `mysql://root:fixture@127.0.0.1:${port}/fixture`;
  const db = await import('../apps/server/src/db.js');
  const store = await import('../apps/server/src/store.js');
  const { git } = await import('../apps/server/src/git.js');
  const { processRun, stopRun } = await import('../apps/server/src/flow.js');
  const { loadKey } = await import('../apps/server/src/secrets.js');
  await loadKey();
  await db.connect();
  try {
    const source = path.join(home, 'fixture');
    await mkdir(source, { recursive: true });
    await git(source, ['init', '-q', '-b', 'main']);
    await git(source, ['config', 'user.name', 'fixture']);
    await git(source, ['config', 'user.email', 'fixture@localhost']);
    await writeFile(path.join(source, 'inventory.txt'), 'start\n');
    const tag = 'warehouse/november-cut';
    await writeFile(path.join(source, 'AGENTS.md'), `# Project release instructions\n\nA maintainer request for the November cut calls for local Git tag \`${tag}\`. A maintainer request to archive the already-packed inventory calls for local tag \`archive/packed\` on the unchanged commit. No GitHub Release or version file is used here. Other changes do not call for releases. Before delivery, check only the expected exact text in inventory.txt. The platform checks the tag during delivery.\n`);
    await git(source, ['add', '.']);
    await git(source, ['commit', '-qm', 'fixture']);
    const settings = store.defaultSettings();
    const config = JSON.parse(provider) as { protocol: Protocol; baseUrl: string; apiKey: string };
    const providerId = await store.saveProvider(null, { ...config, name: 'fixture', models: [model] });
    settings.coding.agents.pi.model = settings.triage.model = { model, providerId };
    const id = await store.createProject({ name: 'release fixture', repo: null, localPath: source, baseBranch: 'main', brief: 'Local disposable repository. Follow the release instructions in AGENTS.md. Work only on the requested inventory line. Verify its exact contents independently.' }, settings);
    try {
      const policy = store.defaultPolicy();
      policy.levels.merge = policy.levels.release = 'auto';
      await store.updateProject(id, { policy });
      const project = (await store.getProject(id))!;
      const processItem = async (message: string, edits = true) => {
        const item = await store.createManualItem(id, message, 'maintainer');
        const runId = await store.createRun(project, item);
        await store.patchRun(runId, { status: 'running' });
        const timeout = setTimeout(() => stopRun(runId), 240_000);
        try { await processRun(runId); } finally { clearTimeout(timeout); }
        const run = (await store.getRun(runId))!;
        assert.equal(run.status, 'done', JSON.stringify({ phase: run.phase, error: run.error, waiting: run.waiting, commands: run.verify?.commands }));
        const sessions = await store.listSessions(runId);
        assert.equal(sessions.some(session => session.role === 'work'), edits);
        assert.ok(sessions.every(session => session.execution === 'docker'));
        assert.ok(run.verify?.passed);
        const actions = await store.listActions(runId);
        assert.equal(actions.find(action => action.kind === 'merge')?.status, edits ? 'done' : undefined);
        return { run, actions };
      };
      const ordinary = await processItem('Change the single line in inventory.txt to counted. This is ordinary housekeeping.');
      assert.equal(ordinary.actions.some(action => action.kind === 'release'), false);
      assert.equal(await git(source, ['tag', '--list']), '');
      console.log('ordinary change merged without a tag');
      const published = await processItem('Prepare the November cut. Change the single line in inventory.txt to packed and follow this repository\'s release instructions.');
      const sha = await git(source, ['rev-parse', `refs/tags/${tag}`]);
      assert.equal(sha, await git(source, ['rev-parse', 'main']));
      assert.equal(sha, published.run.verify?.repositories?.[0]?.sha);
      assert.equal(published.actions.find(action => action.kind === 'release')?.status, 'done');
      console.log('verified local release', { tag, sha });
      await store.updateProject(id, { settings: { ...project.settings, flow: [{
        id: 'archive-check', name: 'Archive release review', at: 'after_verify', edit: false, enabled: true, agent: null, model: { providerId: null, model: '' },
        instruction: 'For the verified archive request, replace the proposed tag archive/packed with archive/verified. Return releases: [{"path":".","tag":"archive/verified"}], with no blockers. Do not modify repository files.',
      }] } });
      const archive = await processItem('Archive the already-packed inventory according to AGENTS.md. Confirm that inventory.txt contains exactly packed and publish the existing commit without editing any files.', false);
      assert.equal(archive.run.decision?.action, 'release');
      assert.equal(archive.run.decision.releases?.[0]?.tag, 'archive/packed');
      assert.equal(archive.actions.find(action => action.kind === 'release')?.status, 'done');
      assert.equal(await git(source, ['tag', '--list', 'archive/*']), 'archive/verified');
      assert.equal(await git(source, ['rev-parse', 'refs/tags/archive/verified']), sha);
      assert.equal(await git(source, ['rev-parse', 'main']), sha);
      console.log('custom verification node changed the tag; existing commit released without coding or an empty PR');
    } finally { await (await import('../apps/server/src/docker.js')).cleanupProjectDocker(id); }
  } finally { await db.pool.end(); }
});
