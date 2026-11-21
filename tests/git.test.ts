import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { git, restore, snapshot } from '../apps/server/src/git.js';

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
