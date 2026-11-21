import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { archaeology, git, restore, snapshot } from '../apps/server/src/git.js';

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
    const saved = await snapshot(dir);

    await writeFile(path.join(dir, 'a.txt'), 'review scribbled here\n');
    await rm(path.join(dir, 'new.txt'));
    await writeFile(path.join(dir, 'stray.txt'), 'left by review\n');
    await restore(dir, saved);

    assert.equal(await readFile(path.join(dir, 'a.txt'), 'utf8'), 'work\n');
    assert.equal(await readFile(path.join(dir, 'new.txt'), 'utf8'), 'added by work\n');
    await assert.rejects(readFile(path.join(dir, 'stray.txt')));
    assert.equal(await git(dir, ['rev-parse', 'HEAD']), head);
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
