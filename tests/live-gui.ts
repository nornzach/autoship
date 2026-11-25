import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Item, Project } from '../packages/contracts/src/index.js';
import { workspaceSchema } from '../packages/contracts/src/workspace.js';

test('the GUI launches Electron with the sidecar built from its pinned OMP checkout', async context => {
  const core = process.env.AUTOSHIP_CORE_CHECKOUT;
  assert.ok(core, 'Set AUTOSHIP_CORE_CHECKOUT to the OMP checkout');
  const home = await mkdtemp(path.join(os.tmpdir(), 'autoship-gui-'));
  process.env.AUTOSHIP_HOME = home;
  const ws = await import('../apps/server/src/workspace.js');
  const { cacheVolume } = await import('../apps/server/src/docker.js');
  const { workspaceDir } = await import('../apps/server/src/git.js');
  const { run } = await import('../apps/server/src/process.js');
  const { runCommand } = await import('../apps/server/src/runner.js');
  const root = workspaceDir('gui-e2e');
  const workspace = workspaceSchema.parse({ primary: 'packages/gui', repositories: [{ path: '.', localPath: path.resolve(core) }],
    pins: [{ consumer: 'packages/gui', dependency: '.', file: 'sidecar-source.json', key: 'commit' }] });
  const gui = path.resolve(process.env.AUTOSHIP_GUI_CHECKOUT ?? path.join(core, 'packages/gui'));
  const project = { id: 'gui', repo: null, localPath: gui, baseBranch: '', settings: { workspace } } as Project;
  const image = process.env.AUTOSHIP_GUI_IMAGE;
  const sharedCache = process.env.AUTOSHIP_GUI_CACHE;
  const cache = sharedCache || cacheVolume(project);
  try {
    const repos = await ws.resolveWorkspace(project, { kind: 'message' } as Item, null);
    console.log('GUI / OMP:', repos.map(repo => repo.baseSha).join(' / '));
    await ws.prepare(root, project, repos, 'smoke', { name: 'test', email: 'test@localhost' });
    await ws.verifyCopy(root, repos, async copy => {
      const steps = ['bun install', `cd packages/gui && node -e "require('electron/install.js')"`,
        'cd packages/gui && bun run build:omp', 'cd packages/gui && bun scripts/smoke-sidecar.mjs resources/omp',
        'cd packages/gui && bun run build', `cd packages/gui && ${image ? 'xvfb-run -a ' : ''}bun run test:e2e e2e/move-workspace.e2e.ts e2e/real-core.e2e.ts`];
      for (const command of steps) {
        if (image) {
          const result = await runCommand({ execution: 'docker', runId: 'gui-e2e', image, command, workspace: copy, repositoryPaths: repos.map(repo => repo.path), cache,
            signal: context.signal, env: { CI: '1' } });
          assert.equal(result.exitCode, 0, `${command}\n${result.output.slice(-10_000)}`);
        } else {
          const result = await run('sh', ['-c', command], { cwd: copy, signal: context.signal, env: { ...process.env, CI: '1' } });
          assert.equal(result.code, 0, `${command}\n${result.stdout.slice(-10_000)}\n${result.stderr.slice(-3000)}`);
        }
        console.log('PASS', command);
      }
    });
  } finally {
    if (image && !sharedCache) await run('docker', ['volume', 'rm', '-f', cache], { timeoutMs: 30_000 });
    await rm(home, { recursive: true, force: true });
  }
});
