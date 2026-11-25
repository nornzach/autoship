import { createHash } from 'node:crypto';
import { appendFile, cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { DiffStat, Item, Project, RepositoryRevision, Run } from '../../../packages/contracts/src/index.js';
import * as git from './git.js';

type Baseline = Pick<Run, 'baseSha' | 'repositories'>;
export const primaryPath = (project: Project) => project.settings.workspace?.primary ?? '.';
export const primaryDir = (project: Project, root: string) => path.join(root, primaryPath(project));

export function revisions(project: Project, run: Baseline): RepositoryRevision[] {
  return run.repositories ?? [{ path: primaryPath(project), repo: project.repo, localPath: project.localPath,
    writable: true, baseBranch: project.baseBranch, baseSha: run.baseSha! }];
}

export function repositoryProject(project: Project, entry: RepositoryRevision): Project {
  if (entry.path === primaryPath(project)) return project;
  const key = createHash('sha256').update(entry.repo ?? entry.localPath!).digest('hex');
  return { ...project, repo: entry.repo, localPath: entry.localPath, baseBranch: entry.baseBranch, id: `${project.id}.related/${key}` };
}

type VersionPin = { consumer: string; file: string; key: string };

function pinnedCommit(manifest: unknown, pin: VersionPin) {
  const sha = manifest && typeof manifest === 'object' && Object.hasOwn(manifest, pin.key) ? (manifest as Record<string, unknown>)[pin.key] : undefined;
  if (!git.isCommitId(sha)) throw new Error(`${pin.consumer}/${pin.file} 的字段 ${pin.key} 需要填写完整的 Git 提交 SHA`);
  return sha;
}

export async function resolveWorkspace(project: Project, item: Item, baseSha: string | null) {
  const config = project.settings.workspace;
  const entries = revisions(project, { baseSha }).concat((config?.repositories ?? []).map(entry => ({ path: entry.path,
    repo: entry.repo ?? null, localPath: entry.localPath ?? null, writable: entry.writable, baseBranch: entry.baseBranch ?? '', baseSha: '' })));
  const resolve = async (entry: RepositoryRevision): Promise<string> => {
    if (entry.baseSha) return entry.baseSha;
    const primary = entry === entries[0];
    const pin = !primary && config?.pins.find(pin => pin.dependency === entry.path);
    let ref = config?.repositories.find(repo => repo.path === entry.path)?.ref;
    if (pin) {
      const source = entries.find(repo => repo.path === pin.consumer)!;
      const sha = await resolve(source);
      const raw = await git.git(git.mirrorDir(repositoryProject(project, source)), ['show', `${sha}:${pin.file}`]);
      ref = pinnedCommit(JSON.parse(raw), pin);
    }
    if (!entry.baseBranch && (!ref || entry.writable)) {
      const head = await git.sourceHead(entry);
      entry.baseBranch = head.branch;
      ref ??= head.ref;
    }
    return entry.baseSha = await git.resolveRevision(repositoryProject(project, entry), ref ?? `refs/heads/${entry.baseBranch}`, primary && item.kind === 'pull_request' ? item.number : null);
  };
  for (const entry of entries) await resolve(entry);
  return entries;
}

function children(entry: RepositoryRevision, entries: RepositoryRevision[]) {
  return entries.map(other => path.posix.relative(entry.path, other.path)).filter(relative => relative && relative !== '..' && !relative.startsWith('../'));
}

async function checkPath(root: string, target: string) {
  let current = root;
  for (const part of path.relative(root, target).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = await lstat(current).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
    if (stat?.isSymbolicLink()) throw new Error(`工作区路径不能穿过符号链接：${current}`);
  }
}

export async function checkRepository(root: string, entry: RepositoryRevision) {
  const dir = path.join(root, entry.path);
  await checkPath(root, path.join(dir, '.git'));
  if (!(await lstat(path.join(dir, '.git'))).isDirectory()) throw new Error(`仓库 ${entry.path} 不再是独立检出目录`);
}

export async function checkoutWorkspace(root: string, entries: RepositoryRevision[], branch: string, author: { name: string; email: string },
  source: (entry: RepositoryRevision) => Promise<{ dir: string; sha: string; origin?: string }>) {
  await mkdir(path.dirname(root), { recursive: true });
  for (const entry of [...entries].sort((left, right) => left.path.length - right.path.length)) {
    const dir = path.join(root, entry.path);
    await checkPath(root, path.join(dir, '.git'));
    const existing = await lstat(path.join(dir, '.git')).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
    if (existing?.isDirectory()) continue;
    const from = await source(entry);
    const nested = children(entry, entries);
    if (nested.length && await git.git(from.dir, ['--literal-pathspecs', 'ls-tree', from.sha, '--', ...nested])) throw new Error(`仓库 ${entry.path} 已跟踪关联仓库的目录，不能覆盖检出`);
    const staging = await mkdtemp(path.join(path.dirname(root), 'checkout-'));
    try {
      await git.git(staging, ['clone', '-q', '--no-hardlinks', '--no-checkout', from.dir, '.']);
      await git.git(staging, ['checkout', '-q', '-B', branch, from.sha]);
      if (from.origin) await git.git(staging, ['remote', 'set-url', 'origin', from.origin]);
      await git.git(staging, ['config', 'user.name', author.name]);
      await git.git(staging, ['config', 'user.email', author.email]);
      const excludes = nested.map(child => `/${child.replace(/[ *?\[\]]/g, '\\$&')}/\n`).join('');
      await appendFile(path.join(staging, '.git/info/exclude'), `\n/.autoship/\n${excludes}`);
      await mkdir(path.dirname(dir), { recursive: true });
      await rename(staging, dir);
    } finally { await rm(staging, { recursive: true, force: true }); }
  }
  const taskFiles = path.join(root, '.autoship');
  await checkPath(root, taskFiles);
  if (entries.some(entry => entry.path === '.') && await git.git(root, ['ls-files', '--', '.autoship'])) {
    throw new Error('仓库根目录的 .autoship 由平台保留，请将仓库中的文件移到其他位置');
  }
  await mkdir(taskFiles, { recursive: true });
}

export async function prepare(root: string, project: Project, entries: RepositoryRevision[], branch: string, author: { name: string; email: string }) {
  await checkoutWorkspace(root, entries, branch, author, async entry => {
    const target = repositoryProject(project, entry);
    const dir = git.mirrorDir(target);
    const sha = entry.mergedSha ?? entry.baseSha;
    await git.git(dir, ['cat-file', '-e', `${sha}^{commit}`]).catch(() => git.resolveRevision(target, sha));
    return { dir, sha, origin: git.remoteUrl(target) };
  });
}

export async function workspaceDiff(root: string, entries: RepositoryRevision[]) {
  const stat: DiffStat = { added: 0, removed: 0, files: [] };
  const patches: string[] = [], changed: string[] = [];
  for (const entry of entries) {
    await checkRepository(root, entry);
    const dir = path.join(root, entry.path);
    const prefix = entry.path === '.' ? '' : `${entry.path}/`;
    const change = await git.diff(dir, entry.baseSha, prefix);
    if (entry.mergedSha && (await git.diff(dir, entry.mergedSha)).stat.files.length) throw new Error(`${entry.path} 已经合并，后续改动需要新任务，不能覆盖已交付的提交`);
    const nested = children(entry, entries);
    if (nested.length && await git.git(dir, ['--literal-pathspecs', 'ls-files', '--', ...nested])) throw new Error(`不能把嵌套仓库作为 ${entry.path} 的文件提交`);
    if (!change.stat.files.length) continue;
    if (!entry.writable) throw new Error(`验证依赖 ${entry.path} 有未授权交付的改动。请还原它，或在项目设置里启用该仓库交付后新建运行`);
    stat.files.push(...change.stat.files.map(file => ({ ...file, path: `${prefix}${file.path}` })));
    stat.added += change.stat.added;
    stat.removed += change.stat.removed;
    changed.push(entry.path);
    patches.push(change.patch);
  }
  return { stat, patch: patches.join('\n'), changed };
}

export async function verifyCopy<T>(root: string, entries: RepositoryRevision[], execute: (copy: string) => Promise<T>, onCleanupError: (message: string) => void = console.warn, includeWork = false) {
  const staging = await mkdtemp(path.join(path.dirname(root), 'verify-work-'));
  const copy = path.join(staging, 'repo');
  try {
    await checkoutWorkspace(copy, entries, 'verification', { name: 'autoship', email: 'verify@localhost' }, async entry => {
      const dir = path.join(root, entry.path);
      return { dir, sha: await git.git(dir, ['rev-parse', 'HEAD']) };
    });
    for (const entry of entries) await git.git(path.join(copy, entry.path), ['remote', 'remove', 'origin']);
    if (includeWork) {
      for (const entry of entries) {
        const original = path.join(root, entry.path), dir = path.join(copy, entry.path);
        await git.git(original, [`--git-dir=${path.join(dir, '.git')}`, `--work-tree=${original}`, 'add', '-A']);
        const tree = await git.git(dir, ['write-tree']);
        const snapshot = await git.git(dir, ['commit-tree', tree, '-p', 'HEAD', '-m', 'Session input']);
        await git.git(dir, ['reset', '--hard', snapshot]);
        await git.git(dir, ['reset', '--soft', 'HEAD^']);
      }
      await cp(path.join(root, '.autoship'), path.join(copy, '.autoship'), { recursive: true });
    }
    return await execute(copy);
  } finally {
    const remove = () => rm(staging, { recursive: true, force: true, maxRetries: 3 });
    try {
      await remove().catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EACCES') throw error;
        await delay(250);
        await remove();
      });
    } catch (error) { onCleanupError(`临时验收目录未能清理，将随工作区回收。${error instanceof Error ? error.message : error}`); }
  }
}

export async function pinFile(root: string, pin: VersionPin) {
  const dir = path.join(root, pin.consumer);
  const file = path.join(dir, pin.file);
  if (await realpath(file) !== path.join(await realpath(dir), pin.file)) throw new Error(`不能更新通过符号链接引用的版本文件 ${pin.file}`);
  const text = await readFile(file, 'utf8');
  const manifest = JSON.parse(text);
  const sha = pinnedCommit(manifest, pin);
  return { sha, async update(next: string) {
    if (next === sha) return;
    manifest[pin.key] = next;
    await writeFile(file, JSON.stringify(manifest, null, text.trim().includes('\n') ? 2 : undefined) + '\n');
  } };
}

export function dependencyOrder(project: Project, entries: RepositoryRevision[]) {
  const ordered: RepositoryRevision[] = [];
  const visit = (entry: RepositoryRevision) => {
    if (ordered.includes(entry)) return;
    for (const pin of project.settings.workspace?.pins ?? []) {
      if (pin.consumer === entry.path) visit(entries.find(other => other.path === pin.dependency)!);
    }
    ordered.push(entry);
  };
  entries.forEach(visit);
  return ordered;
}
