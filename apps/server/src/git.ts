import { AsyncLocalStorage } from 'node:async_hooks';
import { access, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { DiffStat, Item, Project } from '../../../packages/contracts/src/index.js';
import { config } from './config.js';
import { githubToken } from './github.js';
import { output, run } from './process.js';

const exists = (target: string) => access(target).then(() => true, () => false);
const mirrorLocks = new Map<string, Promise<unknown>>();
export const cancellation = new AsyncLocalStorage<AbortSignal>();

type Source = Pick<Project, 'repo' | 'localPath'>;

export function remoteUrl(project: Source) {
  if (project.repo) return `https://github.com/${project.repo}.git`;
  if (project.localPath) {
    if (!path.isAbsolute(project.localPath) && path.win32.isAbsolute(project.localPath)) throw new Error(`本地目录需要使用运行 autoship 的机器上的路径：${project.localPath}`);
    return path.resolve(project.localPath);
  }
  throw new Error('项目没有配置仓库地址或本地路径');
}

async function authEnv(project: Source): Promise<Record<string, string>> {
  if (!project.repo) return {};
  const token = await githubToken();
  if (!token) return {};
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
}

export async function git(cwd: string, args: string[], extraEnv: Record<string, string> = {}) {
  // safe.bareRepository=explicit 拒绝隐式 bare 仓库；自有镜像用显式 --git-dir 通过加固
  const bare = !await exists(path.join(cwd, '.git')) && await exists(path.join(cwd, 'HEAD'));
  const location = bare ? ['--git-dir', cwd] : [];
  return output('git', ['-c', 'safe.directory=*', '-c', 'core.hooksPath=/dev/null', ...location, ...args], { cwd: bare ? path.dirname(cwd) : cwd, signal: cancellation.getStore(),
    fullStdout: args[0] === 'diff' && args.includes('--binary'), env: { ...process.env, ...extraEnv, GIT_TERMINAL_PROMPT: '0' } });
}

export const mirrorDir = (project: Project) => path.join(config.reposDir, project.id);
export const runDir = (runId: string) => path.join(config.runsDir, runId);
export const workspaceDir = (runId: string) => path.join(runDir(runId), 'repo');

export const isCommitId = (value: unknown): value is string => typeof value === 'string' && /^[a-f\d]{40}$/i.test(value);

export async function sourceHead(source: Source) {
  if (!source.repo && source.localPath) {
    const dir = remoteUrl(source);
    const symbolic = await git(dir, ['symbolic-ref', '--quiet', 'HEAD']).catch(() => '');
    if (symbolic.startsWith('refs/heads/')) return { branch: symbolic.slice('refs/heads/'.length), ref: symbolic };
    const sha = await git(dir, ['rev-parse', '--verify', 'HEAD^{commit}']);
    const branches = (await git(dir, ['for-each-ref', '--format=%(refname:lstrip=2)', `--points-at=${sha}`, 'refs/heads'])).split('\n').filter(Boolean);
    return { branch: branches.length === 1 ? branches[0]! : '', ref: sha };
  }
  const head = await output('git', ['ls-remote', '--symref', '--', remoteUrl(source), 'HEAD'],
    { env: { ...process.env, ...await authEnv(source), GIT_TERMINAL_PROMPT: '0' }, signal: cancellation.getStore(), timeoutMs: 60_000 });
  const symbolic = head.match(/^ref: (refs\/heads\/(.+))\tHEAD$/m);
  if (symbolic) return { branch: symbolic[2]!, ref: symbolic[1]! };
  const sha = head.split('\t')[0];
  if (isCommitId(sha)) return { branch: '', ref: sha };
  throw new Error(`无法读取 ${source.repo} 的 HEAD，请确认仓库已有提交`);
}

export async function refreshMirror(project: Project): Promise<string> {
  const previous = mirrorLocks.get(project.id) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    const dir = mirrorDir(project);
    const auth = await authEnv(project);
    if (!await exists(dir)) {
      await mkdir(path.dirname(dir), { recursive: true });
      await git(config.reposDir, ['clone', '--bare', remoteUrl(project), dir], auth);
    }
    await git(dir, ['fetch', '--prune', remoteUrl(project), '+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*'], auth);
    return dir;
  });
  mirrorLocks.set(project.id, next);
  void next.catch(() => undefined).finally(() => { if (mirrorLocks.get(project.id) === next) mirrorLocks.delete(project.id); });
  return next;
}

export function branchFor(runId: string, item: Item) {
  const prefix = item.kind === 'pull_request' ? 'pr' : item.number ? 'issue' : 'task';
  return `autoship/${prefix}${item.number ? `-${item.number}` : ''}-${runId.slice(0, 8)}`;
}

export async function resolveRevision(project: Project, ref: string, pr?: number | null) {
  const mirror = await refreshMirror(project);
  if (pr) {
    ref = `refs/autoship/pr/${pr}`;
    await git(mirror, ['fetch', remoteUrl(project), `+refs/pull/${pr}/head:${ref}`], await authEnv(project));
  }
  const resolve = () => git(mirror, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
  const sha = await resolve().catch(async error => {
    if (!isCommitId(ref)) throw error;
    await git(mirror, ['fetch', remoteUrl(project), ref], await authEnv(project));
    return resolve();
  });
  await git(mirror, ['update-ref', `refs/autoship/snapshots/${sha}`, sha]);
  return sha;
}

export async function discardChanges(dir: string, sha: string) {
  await git(dir, ['reset', '-q', '--hard', sha]);
  await git(dir, ['clean', '-fdq', '-e', '.autoship']);
}

export async function checkoutPullHead(project: Project, dir: string, number: number) {
  await git(dir, ['fetch', remoteUrl(project), `refs/pull/${number}/head`], await authEnv(project));
  const sha = await git(dir, ['rev-parse', 'FETCH_HEAD']);
  await discardChanges(dir, sha);
  return sha;
}

export async function latestBase(project: Project) {
  const mirror = await refreshMirror(project);
  const found = await run('git', ['-c', 'safe.directory=*', '--git-dir', mirror, 'rev-parse', '-q', '--verify', `refs/heads/${project.baseBranch}`], { cwd: path.dirname(mirror) });
  return found.code === 0 ? found.stdout.trim() : null;
}

export async function moveToBase(project: Project, dir: string, branch: string, oldBase: string, newBase: string) {
  await git(dir, ['fetch', '-q', mirrorDir(project), `+refs/heads/${project.baseBranch}:refs/autoship/base`]);
  await git(dir, ['add', '-A']);
  await git(dir, ['reset', '-q', '--soft', oldBase]);
  const staged = await run('git', ['-c', 'safe.directory=*', '-c', 'core.hooksPath=/dev/null', 'diff', '--cached', '--quiet'], { cwd: dir });
  if (staged.code === 0) {
    await git(dir, ['reset', '-q', '--hard', newBase]);
    return { conflicts: [] as string[] };
  }
  await git(dir, ['commit', '-q', '--no-verify', '-m', 'autoship: work in progress']);
  const rebased = await run('git', ['-c', 'safe.directory=*', '-c', 'core.hooksPath=/dev/null', 'rebase', '-q', '--onto', newBase, oldBase], { cwd: dir, signal: cancellation.getStore() });
  if (rebased.code === 0) {
    await git(dir, ['reset', '-q', '--soft', newBase]);
    return { conflicts: [] as string[] };
  }
  const conflicts = (await git(dir, ['diff', '--name-only', '--diff-filter=U'])).split('\n').filter(Boolean);
  await git(dir, ['rebase', '--quit']);
  await git(dir, ['reset', '-q']);
  await git(dir, ['checkout', '-q', '-B', branch]);
  return { conflicts };
}

const conflictBlock = /^<<<<<<< .+\r?\n[\s\S]*?^=======\r?\n[\s\S]*?^>>>>>>> /m;

export async function conflictFiles(dir: string, baseSha: string) {
  await git(dir, ['add', '-A']);
  const candidates = (await git(dir, ['diff', '--cached', '--name-only', '-G', '^<<<<<<< ', baseSha])).split('\n').filter(Boolean);
  const confirmed: string[] = [];
  for (const file of candidates) {
    const content = await readText(path.join(dir, file));
    if (content && conflictBlock.test(content)) confirmed.push(file);
  }
  return confirmed;
}

export async function diff(dir: string, baseSha: string, prefix = ''): Promise<{ stat: DiffStat; patch: string }> {
  await git(dir, ['add', '-A']);
  const numstat = await git(dir, ['diff', '--cached', '--numstat', baseSha]);
  const files = numstat.split('\n').filter(Boolean).map(line => {
    const [added, removed, ...rest] = line.split('\t');
    return { path: rest.join('\t'), added: Number(added) || 0, removed: Number(removed) || 0 };
  });
  const patch = files.length ? await git(dir, ['diff', '--cached', '--binary', `--src-prefix=a/${prefix}`, `--dst-prefix=b/${prefix}`, baseSha]) : '';
  return {
    stat: { files, added: files.reduce((sum, file) => sum + file.added, 0), removed: files.reduce((sum, file) => sum + file.removed, 0) },
    patch,
  };
}

export async function commit(dir: string, message: string) {
  await git(dir, ['add', '-A']);
  const staged = await run('git', ['-c', 'safe.directory=*', '-c', 'core.hooksPath=/dev/null', 'diff', '--cached', '--quiet'], { cwd: dir });
  if (staged.code === 1) await git(dir, ['commit', '-q', '--no-verify', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

export async function push(project: Project, dir: string, ref: string, options?: { expectedHead?: string | null; sha?: string; beforeWrite?: () => Promise<void> }) {
  const checkedOut = project.repo ? [] : ['--receive-pack=git -c receive.denyCurrentBranch=updateInstead receive-pack'];
  const remote = remoteUrl(project), target = `refs/heads/${ref}`, auth = await authEnv(project);
  const previous = (await git(dir, ['ls-remote', '--refs', remote, target], auth)).split('\t')[0];
  const sha = options?.sha ?? await git(dir, ['rev-parse', 'HEAD']);
  if (previous === sha) return;
  await options?.beforeWrite?.();
  await git(dir, ['push', ...(options?.expectedHead !== undefined ? [`--force-with-lease=${target}:${options.expectedHead ?? ''}`] : []), ...checkedOut, remote, `${sha}:${target}`], auth);
}

export async function pushTag(project: Project, dir: string, tag: string, sha: string, beforeWrite: () => Promise<void>) {
  const ref = `refs/tags/${tag}`, auth = await authEnv(project);
  const read = async () => {
    const refs = (await git(dir, ['ls-remote', remoteUrl(project), ref, `${ref}^{}`], auth)).split('\n').map(line => line.split('\t'));
    return (refs.find(([, name]) => name === `${ref}^{}`) ?? refs.find(([, name]) => name === ref))?.[0];
  };
  let target = await read();
  if (!target) {
    await beforeWrite();
    await git(dir, ['push', remoteUrl(project), `${sha}:${ref}`], auth).catch(async error => { if (await read() !== sha) throw error; });
    target = await read();
  }
  if (target !== sha) throw new Error(`标签 ${tag} 缺失或指向不同的提交，不会覆盖`);
}

export async function readText(file: string) {
  return readFile(file, 'utf8').catch(() => null);
}

export async function pruneRunWorkspace(runId: string) {
  const dir = runDir(runId);
  try {
    const names = await readdir(dir);
    await Promise.all(names.filter(name => name === 'repo' || name.startsWith('verify-work-')).map(name => rm(path.join(dir, name), { recursive: true, force: true, maxRetries: 3 })));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`回收运行 ${runId} 的工作区失败`, error);
  }
}

export async function cleanupProjectFiles(projectId: string, runIds: string[]) {
  await Promise.all([
    rm(path.join(config.reposDir, projectId), { recursive: true, force: true }).catch(() => undefined),
    rm(path.join(config.reposDir, `${projectId}.related`), { recursive: true, force: true }),
    rm(path.join(config.home, 'environments', projectId), { recursive: true, force: true }).catch(() => undefined),
    ...runIds.map(runId => rm(runDir(runId), { recursive: true, force: true }).catch(() => undefined)),
  ]);
}

export async function archaeology(dir: string): Promise<string> {
  const safe = (args: string[]) => git(dir, args).catch(() => '');
  const [total, rootDates, lastDateRaw, authors, recentLog, tags, notable, rootFiles, workflows, rawChanges] = await Promise.all([
    safe(['rev-list', '--count', 'HEAD']),
    safe(['log', '--max-parents=0', '--date=short', '--format=%ad', 'HEAD']),
    safe(['log', '-n', '1', '--date=short', '--format=%ad', 'HEAD']),
    safe(['shortlog', '-sn', '--no-merges', 'HEAD']),
    safe(['log', '-n', '60', '--no-merges', '--date=short', '--pretty=format:%h %ad %an | %s']),
    safe(['tag', '--sort=-creatordate', '--format=%(refname:short) (%(creatordate:short)) %(contents:subject)']),
    safe(['log', '-n', '20', '--no-merges', '-i', '--grep=revert\\|refactor\\|migrat\\|breaking\\|rewrite\\|deprecat\\|remove\\|drop', '--date=short', '--pretty=format:%h %ad | %s']),
    safe(['ls-tree', '--name-only', 'HEAD']),
    safe(['ls-tree', '--name-only', 'HEAD:.github/workflows']),
    safe(['log', '-n', '300', '--no-merges', '--name-only', '--pretty=format:---COMMIT---']),
  ]);

  const firstDate = rootDates.split('\n').filter(Boolean).sort()[0] ?? '未知';
  const lastDate = lastDateRaw.trim() || '未知';

  const fileCounts = new Map<string, number>();
  const dirCounts = new Map<string, number>();
  const pairCounts = new Map<string, number>();
  for (const block of rawChanges.split('---COMMIT---')) {
    const files = [...new Set(block.split('\n').map(line => line.trim()).filter(Boolean))];
    for (const file of files) {
      fileCounts.set(file, (fileCounts.get(file) ?? 0) + 1);
      const parts = file.split('/');
      const area = parts.length >= 2 ? parts.slice(0, Math.min(2, parts.length - 1)).join('/') : '(root)';
      dirCounts.set(area, (dirCounts.get(area) ?? 0) + 1);
    }
    if (files.length >= 2 && files.length <= 8) {
      const sorted = files.sort();
      for (let i = 0; i < sorted.length; i++) {
        for (let j = i + 1; j < sorted.length; j++) {
          const pair = `${sorted[i]} <-> ${sorted[j]}`;
          pairCounts.set(pair, (pairCounts.get(pair) ?? 0) + 1);
        }
      }
    }
  }
  const top = (map: Map<string, number>, limit: number, min = 1) =>
    [...map.entries()].filter(([, count]) => count >= min).sort((a, b) => b[1] - a[1]).slice(0, limit);

  const sections: string[] = [
    `### Git 概览\n- 总提交数：${total || '0'}\n- 时间跨度：${firstDate} ~ ${lastDate}\n- 顶层目录与文件：${rootFiles.split('\n').filter(Boolean).join(', ')}`,
  ];
  if (workflows.trim()) sections.push(`### GitHub Workflows\n${workflows.split('\n').filter(Boolean).map(file => `- .github/workflows/${file}`).join('\n')}`);
  const topAuthors = authors.split('\n').map(line => line.trim()).filter(Boolean).slice(0, 6);
  if (topAuthors.length) sections.push(`### 主要贡献者\n${topAuthors.map(line => `- ${line}`).join('\n')}`);
  const hotDirs = top(dirCounts, 15);
  if (hotDirs.length) sections.push(`### 高频改动目录（最近 300 次提交）\n${hotDirs.map(([area, count]) => `- ${area}（${count} 次）`).join('\n')}`);
  const hotFiles = top(fileCounts, 25);
  if (hotFiles.length) sections.push(`### 高频改动文件（最近 300 次提交）\n${hotFiles.map(([file, count]) => `- ${file}（${count} 次）`).join('\n')}`);
  const coChanged = top(pairCounts, 15, 2);
  if (coChanged.length) sections.push(`### 高频共变文件对（常在同一次提交里一起修改）\n${coChanged.map(([pair, count]) => `- ${pair}（${count} 次）`).join('\n')}`);
  const tagLines = tags.split('\n').map(line => line.trim()).filter(Boolean).slice(0, 15);
  if (tagLines.length) sections.push(`### 最近发布 Tag\n${tagLines.map(line => `- ${line}`).join('\n')}`);
  if (notable.trim()) sections.push(`### 历史重构 / 回滚 / 破坏性变更记录\n${notable.split('\n').filter(Boolean).map(line => `- ${line}`).join('\n')}`);
  if (recentLog.trim()) sections.push(`### 最近 60 条非 Merge 提交\n${recentLog.split('\n').filter(Boolean).map(line => `- ${line}`).join('\n')}`);

  return sections.join('\n\n');
}
