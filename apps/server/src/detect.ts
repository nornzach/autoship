import path from 'node:path';
import type { ProjectDraft } from '../../../packages/contracts/src/index.js';
import { githubRepository } from '../../../packages/contracts/src/workspace.js';
import * as github from './github.js';
import { git, sourceHead } from './git.js';
import { output } from './process.js';

type Reader = (file: string) => Promise<string | null>;
type TreeEntry = { name: string; sha: string; directory: boolean; size: number };

export async function environmentContext(project: ProjectDraft, signal: AbortSignal) {
  let root: string, readTree: (sha: string) => Promise<TreeEntry[]>, readBlob: (sha: string) => Promise<string>;
  if (project.repo) {
    const gh = await github.client(), params = { ...github.split(project.repo), request: { signal } };
    root = (await gh.repos.getBranch({ ...params, branch: project.baseBranch })).data.commit.commit.tree.sha;
    readTree = async sha => {
      const { data } = await gh.git.getTree({ ...params, tree_sha: sha });
      if (data.truncated) throw new Error('GitHub 返回的目录清单不完整，可使用本地检出读取完整目录');
      return data.tree.flatMap(entry => entry.path && entry.sha && (entry.type === 'tree' || entry.mode?.startsWith('100'))
        ? [{ name: entry.path, sha: entry.sha, directory: entry.type === 'tree', size: entry.size ?? 0 }] : []);
    };
    readBlob = async sha => {
      const { data } = await gh.git.getBlob({ ...params, file_sha: sha });
      return Buffer.from(data.content, 'base64').toString('utf8');
    };
  } else {
    if (!project.localPath) return null;
    const gitDir = await git(project.localPath, ['rev-parse', '--absolute-git-dir']);
    const read = (args: string[]) => output('git', ['--git-dir', gitDir, ...args], { signal, timeoutMs: 15_000, fullStdout: true });
    root = (await read(['rev-parse', '--verify', '--end-of-options', `refs/heads/${project.baseBranch}^{tree}`])).trim();
    readTree = async sha => (await read(['ls-tree', '-lz', sha])).split('\0').flatMap(line => {
      const tab = line.indexOf('\t');
      if (tab < 0) return [];
      const [mode, type, id, size] = line.slice(0, tab).split(/\s+/);
      return type === 'tree' || mode!.startsWith('100') ? [{ name: line.slice(tab + 1), sha: id!, directory: type === 'tree', size: Number(size) }] : [];
    });
    readBlob = sha => read(['cat-file', 'blob', sha]);
  }
  const trees = new Map<string, Promise<TreeEntry[]>>();
  const children = (sha: string) => {
    if (!trees.has(sha)) trees.set(sha, readTree(sha));
    return trees.get(sha)!;
  };
  const inspect = async (file: string, offset = 0) => {
    let entry: TreeEntry = { name: '.', sha: root, directory: true, size: 0 };
    for (const part of file.split('/').filter(part => part && part !== '.')) {
      const next = entry.directory && (await children(entry.sha)).find(child => child.name === part);
      if (!next) return { error: '此基础分支没有这个文件或目录' };
      entry = next;
    }
    if (entry.directory) {
      const list = await children(entry.sha), page = list.slice(offset, offset + 200);
      return { entries: page.map(child => child.name + (child.directory ? '/' : '')), ...(offset + page.length < list.length ? { nextOffset: offset + page.length } : {}) };
    }
    if (entry.size > 512 * 1024) return { error: '文件超过 512 KiB，请参考更小的构建或测试入口文件' };
    const text = await readBlob(entry.sha);
    if (text.includes('\0')) return { error: '这是二进制文件' };
    const content = text.slice(offset, offset + 5000);
    return { content, ...(offset + content.length < text.length ? { nextOffset: offset + content.length } : {}) };
  };
  return { root: await inspect('.'), inspect };
}

async function suggest(read: Reader, readme: () => Promise<string | null>) {
  const guide = await read('AGENTS.md') ?? await read('CLAUDE.md');
  return { brief: guide ?? (await readme())?.slice(0, 4000) ?? '' };
}

export async function detect(input: { repo?: string | null; localPath?: string | null }): Promise<ProjectDraft> {
  if (input.repo) {
    const repo = githubRepository.parse(input.repo);
    const info = await github.repository(repo);
    const found = await suggest(file => github.readFile(repo, file, info.defaultBranch), () => github.readFile(repo, null, info.defaultBranch));
    return { name: repo.split('/')[1]!, repo, localPath: null, baseBranch: info.defaultBranch, ...found };
  }
  if (!input.localPath) throw new Error('填写 GitHub 仓库或本地目录');
  const selected = path.resolve(input.localPath.replace(/^~(?=$|\/)/, process.env.HOME ?? '~'));
  const bare = await git(selected, ['rev-parse', '--is-bare-repository']).catch(() => { throw new Error(`${selected} 不是 git 仓库`); });
  const dir = bare === 'true' ? selected : await git(selected, ['rev-parse', '--show-toplevel']);
  const { branch } = await sourceHead({ localPath: dir, repo: null });
  const read = (file: string) => git(dir, ['show', `HEAD:${file}`]).catch(() => null);
  const found = await suggest(read, async () => {
    const files = (await git(dir, ['ls-tree', '-z', '--name-only', 'HEAD']).catch(() => '')).split('\0');
    const file = files.find(name => /^readme\.md$/i.test(name)) ?? files.find(name => /^readme(?:\.|$)/i.test(name));
    return file ? read(file) : null;
  });
  return { name: path.basename(dir), repo: null, localPath: dir, baseBranch: branch, ...found };
}
