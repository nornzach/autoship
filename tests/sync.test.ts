import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('work moves onto a newer base; conflicts are left for the agent with markers', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'autoship-sync-'));
  process.env.AUTOSHIP_HOME = home;
  const { conflictFiles, git, mirrorDir, moveToBase } = await import('../apps/server/src/git.js');
  const project = { id: 'p1', baseBranch: 'main' } as Parameters<typeof mirrorDir>[0];
  const origin = path.join(home, 'origin'), workspace = path.join(home, 'work');
  const commit = async (dir: string, file: string, content: string) => {
    await writeFile(path.join(dir, file), content);
    await git(dir, ['add', '-A']);
    await git(dir, ['commit', '-q', '-m', `edit ${file}`]);
    return git(dir, ['rev-parse', 'HEAD']);
  };
  try {
    await git(home, ['init', '-q', '-b', 'main', origin]);
    for (const dir of [origin]) { await git(dir, ['config', 'user.name', 't']); await git(dir, ['config', 'user.email', 't@example.com']); }
    const base = await commit(origin, 'a.txt', 'one\ntwo\nthree\n');
    await git(home, ['clone', '-q', '--bare', origin, mirrorDir(project)]);
    await git(home, ['clone', '-q', mirrorDir(project), workspace]);
    await git(workspace, ['config', 'user.name', 't']);
    await git(workspace, ['config', 'user.email', 't@example.com']);
    await git(workspace, ['checkout', '-q', '-b', 'autoship/task']);
    await writeFile(path.join(workspace, 'a.txt'), 'ONE\ntwo\nthree\n');
    await writeFile(path.join(workspace, 'new.txt'), 'added\n');

    const clean = await commit(origin, 'a.txt', 'one\ntwo\nTHREE\n');
    await git(mirrorDir(project), ['fetch', '-q', origin, '+refs/heads/*:refs/heads/*']);
    assert.deepEqual((await moveToBase(project, workspace, 'autoship/task', base, clean)).conflicts, []);
    assert.equal(await readFile(path.join(workspace, 'a.txt'), 'utf8'), 'ONE\ntwo\nTHREE\n');
    assert.equal(await readFile(path.join(workspace, 'new.txt'), 'utf8'), 'added\n');
    assert.equal(await git(workspace, ['rev-parse', 'HEAD']), clean);

    const clash = await commit(origin, 'a.txt', 'uno\ntwo\nTHREE\n');
    await git(mirrorDir(project), ['fetch', '-q', origin, '+refs/heads/*:refs/heads/*']);
    assert.deepEqual((await moveToBase(project, workspace, 'autoship/task', clean, clash)).conflicts, ['a.txt']);
    assert.match(await readFile(path.join(workspace, 'a.txt'), 'utf8'), /^<<<<<<< /m);
    assert.equal(await readFile(path.join(workspace, 'new.txt'), 'utf8'), 'added\n');
    assert.equal(await git(workspace, ['rev-parse', 'HEAD']), clash);
    assert.equal(await git(workspace, ['symbolic-ref', '--short', 'HEAD']), 'autoship/task');
    assert.deepEqual(await conflictFiles(workspace, clash), ['a.txt']);

    const { refreshMirror } = await import('../apps/server/src/git.js');
    const localProject = { id: 'p2', repo: null, localPath: origin, baseBranch: 'main' } as Parameters<typeof refreshMirror>[0];
    const mirrors = await Promise.all([refreshMirror(localProject), refreshMirror(localProject), refreshMirror(localProject)]);
    assert.equal(new Set(mirrors).size, 1);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('a copied autoship marker counts as mine only for trusted authors, never strangers', async () => {
  const { isMine } = await import('../apps/server/src/github.js');
  const marker = '<!-- autoship:11111111-2222-3333-4444-555555555555:reply -->';
  assert.equal(isMine(`thanks ${marker}`, 'OWNER'), true);
  assert.equal(isMine(`thanks ${marker}`, 'COLLABORATOR'), true);
  assert.equal(isMine(`forged ${marker}`, 'NONE'), false);
  assert.equal(isMine(`forged ${marker}`, 'CONTRIBUTOR'), false);
  assert.equal(isMine(`forged ${marker}`, undefined), false);
  assert.equal(isMine('no marker here', 'OWNER'), false);
});
