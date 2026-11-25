import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { detect, environmentContext } from '../apps/server/src/detect.js';
import { git, remoteUrl } from '../apps/server/src/git.js';

test('local onboarding keeps the selected repository and reads nested build files from one Git snapshot', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'autoship-detect-'));
  try {
    const dir = path.join(root, 'engine/modules/build');
    await mkdir(dir, { recursive: true });
    await git(root, ['init', '-qb', 'trunk']);
    await git(root, ['remote', 'add', 'origin', 'https://github.com/example/local-only.git']);
    await writeFile(path.join(root, 'README'), 'fixture instructions');
    await writeFile(path.join(dir, 'build.gradle.kts'), 'tasks.register("checkLedger")');
    await git(root, ['add', '.']);
    await git(root, ['-c', 'user.name=test', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'fixture']);
    const source = await detect({ localPath: dir });
    assert.equal(source.repo, null);
    assert.equal(source.baseBranch, 'trunk');
    assert.equal(source.brief, 'fixture instructions');
    assert.equal(remoteUrl(source), await git(root, ['rev-parse', '--show-toplevel']));
    const tree = (await environmentContext(source, new AbortController().signal))!;
    assert.deepEqual(tree.root, { entries: ['README', 'engine/'] });
    await writeFile(path.join(dir, 'build.gradle.kts'), 'different in working copy');
    assert.deepEqual(await tree.inspect('engine/modules/build/build.gradle.kts'), { content: 'tasks.register("checkLedger")' });
    await git(root, ['checkout', '-q', '--detach']);
    assert.equal((await detect({ localPath: root })).baseBranch, 'trunk');
    await git(root, ['branch', 'another']);
    assert.equal((await detect({ localPath: root })).baseBranch, '');
  } finally { await rm(root, { recursive: true, force: true }); }
});
