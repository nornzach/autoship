import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { archaeology, checkoutPullHead, conflictFiles, git } from '../apps/server/src/git.js';
import { verifyCopy } from '../apps/server/src/workspace.js';

test('a changed pull request is reviewed from its fetched head', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'autoship-pull-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'test']);
    await git(dir, ['config', 'user.email', 'test@example.com']);
    await git(dir, ['commit', '-q', '--allow-empty', '-m', 'reviewed']);
    const workspace = path.join(dir, 'review');
    await git(dir, ['clone', '-q', dir, workspace]);
    await writeFile(path.join(dir, 'change.txt'), 'new PR head');
    await git(dir, ['add', 'change.txt']);
    await git(dir, ['commit', '-q', '-m', 'updated']);
    await git(dir, ['update-ref', 'refs/pull/3/head', 'HEAD']);
    const expected = await git(dir, ['rev-parse', 'HEAD']);
    assert.equal(await checkoutPullHead({ repo: null, localPath: dir } as Parameters<typeof checkoutPullHead>[0], workspace, 3), expected);
    assert.equal(await readFile(path.join(workspace, 'change.txt'), 'utf8'), 'new PR head');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a read-only step cannot destroy the coding agent\'s uncommitted work', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'autoship-git-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'test']);
    await git(dir, ['config', 'user.email', 'test@example.com']);
    await writeFile(path.join(dir, 'a.txt'), 'base\n');
    await git(dir, ['add', '-A']);
    await git(dir, ['commit', '-q', '-m', 'base']);
    const head = await git(dir, ['rev-parse', 'HEAD']);

    await writeFile(path.join(dir, 'a.txt'), 'work\n');
    await writeFile(path.join(dir, 'new.txt'), 'added by work\n');
    await git(dir, ['add', 'new.txt']);
    await mkdir(path.join(dir, '.autoship'));
    const status = await git(dir, ['status', '--porcelain']);
    await assert.rejects(verifyCopy(dir, [{ path: '.', baseSha: head, localPath: dir, repo: null, baseBranch: 'main', writable: true }], async copy => {
      assert.equal(await readFile(path.join(copy, 'a.txt'), 'utf8'), 'work\n');
      await writeFile(path.join(copy, 'a.txt'), 'review scribbled here\n');
      await rm(path.join(copy, 'new.txt'));
      await writeFile(path.join(copy, 'stray.txt'), 'left by review\n');
      await git(copy, ['config', 'user.name', 'interrupted']);
      throw new Error('interrupted');
    }, undefined, true), /interrupted/);

    assert.equal(await readFile(path.join(dir, 'a.txt'), 'utf8'), 'work\n');
    assert.equal(await readFile(path.join(dir, 'new.txt'), 'utf8'), 'added by work\n');
    await assert.rejects(readFile(path.join(dir, 'stray.txt')));
    assert.equal(await git(dir, ['rev-parse', 'HEAD']), head);
    assert.equal(await git(dir, ['status', '--porcelain']), status);
    assert.equal(await git(dir, ['config', 'user.name']), 'test');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('archaeology extracts hotspots, co-changed files, tags and recent commits from git history', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'autoship-arch-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'Zach']);
    await git(dir, ['config', 'user.email', 'zach@example.com']);
    const commit = async (files: Record<string, string>, msg: string) => {
      for (const [name, content] of Object.entries(files)) {
        const full = path.join(dir, name);
        const { mkdir } = await import('node:fs/promises');
        await mkdir(path.dirname(full), { recursive: true });
        await writeFile(full, content);
      }
      await git(dir, ['add', '-A']);
      await git(dir, ['commit', '-q', '-m', msg]);
    };
    await commit({ 'src/core.ts': 'v1\n', 'src/config.ts': 'c1\n' }, 'init core and config');
    await commit({ 'src/core.ts': 'v2\n', 'src/config.ts': 'c2\n' }, 'refactor: simplify config loading');
    await git(dir, ['tag', '-a', 'v0.1.0', '-m', 'first release']);
    const report = await archaeology(dir);
    assert.match(report, /总提交数：2/);
    assert.match(report, /src\/core\.ts/);
    assert.match(report, /src\/config\.ts <-> src\/core\.ts/);
    assert.match(report, /v0\.1\.0/);
    assert.match(report, /refactor: simplify config loading/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('conflictFiles flags real three-part merge conflicts without tripping on lone marker text', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'autoship-conflict-'));
  try {
    await git(dir, ['init', '-q']);
    await git(dir, ['config', 'user.name', 'test']);
    await git(dir, ['config', 'user.email', 'test@example.com']);
    await writeFile(path.join(dir, 'doc.md'), 'init\n');
    await git(dir, ['add', '-A']);
    await git(dir, ['commit', '-q', '-m', 'base']);
    const base = await git(dir, ['rev-parse', 'HEAD']);

    await writeFile(path.join(dir, 'doc.md'), 'Example mention:\n<<<<<<< HEAD is a marker\n');
    await writeFile(path.join(dir, 'real.ts'), '<<<<<<< HEAD\nconst a = 1;\n=======\nconst a = 2;\n>>>>>>> main\n');
    assert.deepEqual(await conflictFiles(dir, base), ['real.ts']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
