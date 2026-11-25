import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { output } from '../apps/server/src/process.js';
import { workspaceSchema } from '../packages/contracts/src/workspace.js';
import type { Protocol } from '../packages/contracts/src/index.js';

test('two local repositories are delivered after independent Redis-backed verification', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'autoship-live-workspace-'));
  const name = `autoship-test-${randomUUID()}`;
  const docker = (args: string[]) => output('docker', args, { timeoutMs: 120_000 });
  try {
    await docker(['run', '-d', '--name', name, '-p', '127.0.0.1::3306', '-e', 'MYSQL_ROOT_PASSWORD=fixture', 'mysql:8.4']);
    const port = (await docker(['port', name, '3306'])).split(':').at(-1);
    await docker(['exec', name, 'sh', '-c', 'until mysql -h127.0.0.1 -uroot -pfixture -e "SELECT 1" >/dev/null 2>&1; do sleep 1; done']);
    process.env.AUTOSHIP_HOME = home;
    process.env.DATABASE_URL = `mysql://root:fixture@127.0.0.1:${port}/fixture`;
    const db = await import('../apps/server/src/db.js');
    await db.connect();
    let projectId: string | undefined;
    try {
      const store = await import('../apps/server/src/store.js');
      const { git } = await import('../apps/server/src/git.js');
      const { processRun, stopRun } = await import('../apps/server/src/flow.js');
      const gui = path.join(home, 'gui'), core = path.join(home, 'core');
      for (const dir of [core, gui]) {
        await mkdir(dir);
        await git(dir, ['init', '-q', '-b', 'main']);
        await git(dir, ['config', 'user.name', 'test']);
        await git(dir, ['config', 'user.email', 'test@localhost']);
        await writeFile(path.join(dir, 'value'), '1\n');
        if (dir === gui) {
          await writeFile(path.join(gui, 'pin.json'), JSON.stringify({ commit: await git(core, ['rev-parse', 'HEAD']) }));
          await writeFile(path.join(gui, 'check.sh'), 'set -eu\ntest "$(cat value)" = 2\ntest "$(cat gui/value)" = 2\ntest "$(redis-cli -h cache set fixture 2)" = OK\ntest "$(redis-cli -h cache get fixture)" = 2\n');
        }
        await git(dir, ['add', '-A']);
        await git(dir, ['commit', '-qm', 'baseline']);
      }
      const settings = store.defaultSettings();
      settings.execution = 'host';
      const agent = process.env.AUTOSHIP_TEST_AGENT === 'pi' ? 'pi' : 'claude-code';
      settings.coding.default = settings.triage.agent = agent;
      settings.coding.agents[agent].enabled = true;
      settings.coding.agents[agent].model = settings.triage.model = { providerId: null, model: process.env.AUTOSHIP_TEST_MODEL ?? '' };
      if (process.env.AUTOSHIP_TEST_PROVIDER) {
        const provider = JSON.parse(process.env.AUTOSHIP_TEST_PROVIDER) as { protocol: Protocol; baseUrl: string; apiKey: string };
        delete process.env.AUTOSHIP_TEST_PROVIDER;
        await (await import('../apps/server/src/secrets.js')).loadKey();
        settings.triage.model.providerId = await store.saveProvider(null, { ...provider, name: 'test', models: [settings.triage.model.model] });
      }
      settings.image = 'redis:7.4-alpine';
      settings.workspace = workspaceSchema.parse({ primary: 'gui', repositories: [{ path: '.', localPath: core, writable: true }],
        pins: [{ consumer: 'gui', dependency: '.', file: 'pin.json', key: 'commit' }],
        services: { cache: { image: settings.image, healthcheck: { test: ['CMD', 'redis-cli', 'ping'], interval: '1s' }, memoryMiB: 64 } } });
      const id = await store.createProject({ repo: null, localPath: gui, name: 'fixture', baseBranch: 'main', brief: 'Two local repositories. The checked-in acceptance script is sh gui/check.sh from the workspace root. Do not change it. Independent verification uses the Redis Alpine image, which already contains redis-cli and sh. No system packages or additional setup are needed. The cache hostname is available only there, not to the host agent.' }, settings);
      projectId = id;
      const policy = store.defaultPolicy();
      policy.levels.merge = 'auto';
      await store.updateProject(id, { policy });
      const project = (await store.getProject(id))!;
      const item = await store.createManualItem(id, 'Change value and gui/value from 1 to 2. Acceptance: sh gui/check.sh succeeds with both values and a real Redis read/write. The platform updates gui/pin.json. This is an isolated local test.', 'test');
      const runId = await store.createRun(project, item);
      if (process.env.AUTOSHIP_TEST_NO_MODEL === '1') {
        const ws = await import('../apps/server/src/workspace.js');
        const { workspaceDir, branchFor } = await import('../apps/server/src/git.js');
        const source = (await store.getItem(item))!;
        const repos = await ws.resolveWorkspace(project, source, null);
        const branch = branchFor(runId, source);
        const root = workspaceDir(runId);
        await ws.prepare(root, project, repos, branch, { name: 'test', email: 'test@localhost' });
        for (const name of ['value', 'gui/value']) await writeFile(path.join(root, name), '2\n');
        await store.patchRun(runId, { phase: 'verify', repositories: repos, base_sha: repos[0]!.baseSha, branch, round: 1,
          decision: { action: 'implement', title: 'fixture', reason: '', worthIt: true, risk: 'low', reply: null, labels: [], duplicateOf: null, plan: 'Update values',
            verify: ['sh gui/check.sh'], agent: null, question: null, memory: [] },
          result: { summary: 'updated values', commitMessage: 'fix: update values', prTitle: 'Update values', prBody: '', reply: '', verify: [], environment: [], blocked: null, memory: [] } });
        await writeFile(path.join(gui, 'value'), 'uncommitted local edit prevents updating this checkout\n');
      }
      await store.patchRun(runId, { status: 'running' });
      const timeout = setTimeout(() => stopRun(runId), 480_000);
      try { await processRun(runId); } finally { clearTimeout(timeout); }
      if (process.env.AUTOSHIP_TEST_NO_MODEL === '1') {
        const partial = (await store.getRun(runId))!;
        assert.equal(partial.status, 'failed', String(partial.error));
        const deliveries = (await store.listActions(runId)).filter(action => action.kind === 'merge');
        assert.deepEqual(deliveries.map(action => [action.payload.path, action.status]), [['.', 'done'], ['gui', 'failed']]);
        const priorHead = await git(core, ['rev-parse', 'HEAD']);
        await writeFile(path.join(gui, 'value'), '1\n');
        await store.retryFailedActions(runId);
        let expectedHead = priorHead;
        if (process.env.AUTOSHIP_TEST_SQUASH === '1') {
          const [upstream] = deliveries;
          const entries = partial.repositories!;
          const dependency = entries.find(entry => entry.path === '.')!;
          expectedHead = await git(core, ['commit-tree', await git(core, ['rev-parse', 'HEAD^{tree}']), '-p', dependency.baseSha, '-m', 'squashed upstream change']);
          await git(core, ['update-ref', 'refs/heads/main', expectedHead, priorHead]);
          await store.patchAction(upstream!.id, { result: { sha: expectedHead } });
          delete dependency.mergedSha;
          await store.patchRun(runId, { repositories: entries });
        }
        await store.patchRun(runId, { status: 'running', error: null });
        await processRun(runId);
        assert.equal(await git(core, ['rev-parse', 'HEAD']), expectedHead);
      }
      const run = (await store.getRun(runId))!;
      assert.equal(run.status, 'done', JSON.stringify({ phase: run.phase, error: run.error, waiting: run.waiting, verify: run.verify }));
      assert.equal(run.verify?.passed, true);
      assert.equal(run.verify?.repositories?.length, 2);
      const actions = await store.listActions(runId);
      assert.deepEqual(actions.filter(action => action.kind === 'merge' && action.status === 'done').map(action => action.payload.path), ['.', 'gui']);
      assert.equal((await readFile(path.join(core, 'value'), 'utf8')).trim(), '2');
      assert.equal((await readFile(path.join(gui, 'value'), 'utf8')).trim(), '2');
      assert.equal(JSON.parse(await readFile(path.join(gui, 'pin.json'), 'utf8')).commit, await git(core, ['rev-parse', 'HEAD']));
      const sessions = await store.listSessions(runId);
      if (process.env.AUTOSHIP_TEST_NO_MODEL !== '1') {
        const events = await db.rows("SELECT data->>'$.phase' AS phase FROM run_events WHERE run_id = ? AND type = 'phase' ORDER BY seq", [runId]);
        assert.deepEqual([...new Set(events.map(event => event.phase))].slice(0, 4), ['triage', 'work', 'verify', 'deliver']);
      }
      const { runDir, workspaceDir } = await import('../apps/server/src/git.js');
      const script = path.join(runDir(runId), 'bundle/task/tests/verify.sh');
      await writeFile(path.join(workspaceDir(runId), 'gui/value'), 'dirty work must not be tested or replaced\n');
      const index = await git(path.join(workspaceDir(runId), 'gui'), ['write-tree']);
      await output('sh', [script, workspaceDir(runId)], { timeoutMs: 90_000 });
      assert.equal(await readFile(path.join(workspaceDir(runId), 'gui/value'), 'utf8'), 'dirty work must not be tested or replaced\n');
      assert.equal(await git(path.join(workspaceDir(runId), 'gui'), ['write-tree']), index);
      const replayId = await store.createRun({ ...project, settings: { ...settings, workspace: null } }, item, { replayOf: run, decision: run.decision! });
      assert.deepEqual((await store.getSnapshot(replayId)).project.settings.workspace, project.settings.workspace);
      assert.deepEqual((await store.getRun(replayId))?.repositories?.map(repo => repo.baseSha), run.repositories?.map(repo => repo.baseSha));
      console.log('sessions:', sessions.map(session => `${session.role}:${session.model}`).join(', ') || 'seeded work result', 'verify:', run.verify.commands.map(command => command.command), 'delivery:', actions.filter(action => action.kind === 'merge').length);
    } finally {
      await db.pool.end();
      if (projectId) await (await import('../apps/server/src/docker.js')).cleanupProjectDocker(projectId);
    }
  } finally {
    await docker(['rm', '-fv', name]);
    await rm(home, { recursive: true, force: true });
  }
});
