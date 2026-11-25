import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Item, Project } from '../packages/contracts/src/index.js';
import { workspaceSchema } from '../packages/contracts/src/workspace.js';

test('nested repositories follow the primary commit pin; verification excludes dirty artifacts and cannot modify the coding tree', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'autoship-workspace-'));
  process.env.AUTOSHIP_HOME = home;
  const { git } = await import('../apps/server/src/git.js');
  const ws = await import('../apps/server/src/workspace.js');
  const primary = path.join(home, 'gui'), core = path.join(home, 'core'), root = path.join(home, 'run/repo');
  const author = { name: 'test', email: 'test@localhost' };
  try {
    for (const dir of [primary, core]) {
      await mkdir(dir);
      await git(dir, ['init', '-q', '-b', 'trunk']);
      await git(dir, ['config', 'user.name', author.name]);
      await git(dir, ['config', 'user.email', author.email]);
    }
    await writeFile(path.join(core, '.gitignore'), 'build/\n');
    await git(core, ['add', '-A']);
    await git(core, ['commit', '-qm', 'pinned core']);
    const pinned = await git(core, ['rev-parse', 'HEAD']);
    await git(core, ['commit', '-q', '--allow-empty', '-m', 'newer core']);
    await writeFile(path.join(primary, 'pin.json'), JSON.stringify({ repo: 'catalog/consumer', 'build.commit': pinned }));
    await git(primary, ['add', '-A']);
    await git(primary, ['commit', '-qm', 'gui']);
    const config = workspaceSchema.parse({ primary: 'packages/gui', repositories: [{ localPath: core, path: '.' }],
      pins: [{ consumer: 'packages/gui', dependency: '.', file: 'pin.json', key: 'build.commit' }] });
    const project = { id: 'test', repo: null, localPath: primary, baseBranch: 'trunk', settings: { workspace: config } } as Project;
    const unpinned = await ws.resolveWorkspace({ ...project, settings: { ...project.settings, workspace: { ...config, pins: [] } } }, { kind: 'message' } as Item, null);
    assert.equal(unpinned[1]?.baseBranch, 'trunk');
    assert.equal(unpinned[1]?.baseSha, await git(core, ['rev-parse', 'HEAD']));
    const entries = await ws.resolveWorkspace(project, { kind: 'message' } as Item, null);
    assert.equal(entries[1]?.baseSha, pinned);
    await ws.prepare(root, project, entries, 'test', author);
    assert.equal(await git(root, ['rev-parse', 'HEAD']), pinned);
    assert.equal((await ws.pinFile(root, config.pins[0]!)).sha, pinned);
    const file = path.join(root, 'packages/gui/fix');
    await writeFile(file, 'fix');
    await mkdir(path.join(root, 'build'));
    await writeFile(path.join(root, 'build/stale'), 'old');
    assert.deepEqual((await ws.workspaceDiff(root, entries)).changed, ['packages/gui']);
    await ws.verifyCopy(root, entries, async copy => {
      assert.equal(await git(copy, ['rev-parse', 'HEAD']), pinned);
      assert.equal(await readFile(path.join(copy, 'packages/gui/fix'), 'utf8'), 'fix');
      await assert.rejects(readFile(path.join(copy, 'build/stale')), { code: 'ENOENT' });
      await writeFile(path.join(copy, 'packages/gui/fix'), 'test edit');
    }, undefined, true);
    assert.equal(await readFile(file, 'utf8'), 'fix');
    const gui = path.dirname(file);
    await git(gui, ['remote', 'set-url', 'origin', core]);
    const { push, commit } = await import('../apps/server/src/git.js');
    const head = await commit(gui, 'fix');
    await push(project, gui, 'delivery', { expectedHead: null });
    await push(project, gui, 'delivery', { expectedHead: null });
    assert.equal(await git(primary, ['rev-parse', 'delivery']), head);
    await assert.rejects(git(core, ['rev-parse', '--verify', 'refs/heads/delivery']));
    await git(primary, ['update-ref', 'refs/heads/delivery', 'trunk']);
    await assert.rejects(push(project, gui, 'delivery', { expectedHead: head }));
    await writeFile(path.join(root, 'other'), 'dirty dependency');
    await assert.rejects(ws.workspaceDiff(root, entries), /验证依赖/);
    await symlink(primary, path.join(root, 'escape'));
    await assert.rejects(ws.prepare(root, project, [{ ...entries[0]!, path: 'escape/child' }], 'test', author), /符号链接/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('busy staging directories do not change successful or failed verification', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const { verifyCopy } = await import('../apps/server/src/workspace.js');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'autoship-cleanup-'));
  let staging = '';
  try {
    for (const passed of [true, false]) {
      const notes: string[] = [];
      const attempt = verifyCopy(path.join(dir, 'repo'), [], async copy => {
        staging = path.dirname(copy);
        await chmod(staging, 0o555);
        if (!passed) throw new Error('fixture assertion failed');
      }, message => notes.push(message));
      if (passed) await attempt;
      else await assert.rejects(attempt, /fixture assertion failed/);
      assert.match(notes[0]!, /临时验收目录未能清理/);
      await chmod(staging, 0o700);
    }
  } finally {
    if (staging) await chmod(staging, 0o700);
    await rm(dir, { recursive: true, force: true });
  }
});

test('workspace settings reject path escapes, ambiguous pins and host-level Docker configuration', () => {
  const repo = { repo: 'example/core', path: 'core' };
  const parse = (value: unknown) => workspaceSchema.safeParse(value).success;
  assert.equal(parse({ primary: '../external' }), false);
  assert.equal(parse({ primary: 'core', repositories: [repo] }), false);
  const custom = workspaceSchema.parse({ repositories: [{ path: '服务组/版本 [1]', repo: 'git@github.com:example/core.git', ref: '发布/v1+2' }] });
  assert.equal(custom.repositories[0]?.repo, 'example/core');
  assert.equal(custom.repositories[0]?.baseBranch, undefined);
  assert.equal(parse({ repositories: [{ ...repo, repo: 'https://github.com/example/core/tree/release' }] }), false);
  assert.equal(parse({ repositories: [repo], pins: [{ consumer: '.', dependency: 'missing', file: 'source.json', key: 'sha' }] }), false);
  assert.equal(parse({ repositories: [repo], pins: [{ consumer: '.', dependency: 'core', file: 'a.json', key: 'sha' }, { consumer: 'core', dependency: '.', file: 'b.json', key: 'sha' }] }), false);
  assert.equal(parse({ services: { mysql: { image: 'mysql:8.4', healthcheck: { test: ['CMD', 'true'] }, volumes: ['/var/run/docker.sock:/var/run/docker.sock'] } } }), false);
});
