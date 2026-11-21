import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ProjectDraft } from '../../../packages/contracts/src/index.js';
import * as github from './github.js';
import { output } from './process.js';

type Reader = (file: string) => Promise<string | null>;

async function suggest(read: Reader) {
  const guide = await read('AGENTS.md') ?? await read('CLAUDE.md');
  const readme = guide ? null : await read('README.md');
  return { brief: guide ?? (readme ? readme.slice(0, 4000) : '') };
}

export async function detect(input: { repo?: string | null; localPath?: string | null }): Promise<ProjectDraft> {
  if (input.repo) {
    const repo = input.repo.trim().replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '');
    const info = await github.repository(repo);
    const found = await suggest(file => github.readFile(repo, file, info.defaultBranch));
    return { name: repo.split('/')[1]!, repo, localPath: null, baseBranch: info.defaultBranch, ...found };
  }
  if (!input.localPath) throw new Error('填写 GitHub 仓库或本地目录');
  const dir = path.resolve(input.localPath.replace(/^~(?=$|\/)/, process.env.HOME ?? '~'));
  await output('git', ['-C', dir, 'rev-parse', '--git-dir']).catch(() => { throw new Error(`${dir} 不是 git 仓库`); });
  const branch = await output('git', ['-C', dir, 'symbolic-ref', '--short', 'HEAD']).catch(() => 'main');
  const remote = await output('git', ['-C', dir, 'remote', 'get-url', 'origin']).catch(() => '');
  const repo = remote.match(/github\.com[:/]([^/]+\/[^/]+?)(\.git)?$/)?.[1] ?? null;
  const found = await suggest(file => readFile(path.join(dir, file), 'utf8').catch(() => null));
  return { name: path.basename(dir), repo, localPath: dir, baseBranch: branch, ...found };
}
