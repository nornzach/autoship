import { access, appendFile, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { DiffStat, Item, Project } from '../../../packages/contracts/src/index.js';
import { config } from './config.js';
import { githubToken } from './github.js';
import { output, run } from './process.js';
import { getSetting } from './store.js';

const exists = (target: string) => access(target).then(() => true, () => false);
const mirrorLocks = new Map<string, Promise<unknown>>();

function remoteUrl(project: Project) {
  if (project.repo) return `https://github.com/${project.repo}.git`;
  if (project.localPath) return path.resolve(project.localPath);
  throw new Error('项目没有配置仓库地址或本地路径');
}

async function authArgs(project: Project) {
  if (!project.repo) return [];
  const token = await githubToken();
  if (!token) return [];
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return ['-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`];
}

export async function git(cwd: string, args: string[], extra: string[] = [], timeoutMs = 10 * 60_000) {
  // safe.bareRepository=explicit 拒绝隐式 bare 仓库；自有镜像用显式 --git-dir 通过加固
  const bare = !await exists(path.join(cwd, '.git')) && await exists(path.join(cwd, 'HEAD'));
  const location = bare ? ['--git-dir', cwd] : [];
  return output('git', ['-c', 'safe.directory=*', ...location, ...extra, ...args], { cwd: bare ? path.dirname(cwd) : cwd, timeoutMs, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
}

export const mirrorDir = (project: Project) => path.join(config.reposDir, project.id);
export const runDir = (runId: string) => path.join(config.runsDir, runId);
export const workspaceDir = (runId: string) => path.join(runDir(runId), 'repo');

export async function refreshMirror(project: Project): Promise<string> {
  const previous = mirrorLocks.get(project.id) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    const dir = mirrorDir(project);
    const auth = await authArgs(project);
    if (!await exists(dir)) {
      await mkdir(config.reposDir, { recursive: true });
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

export async function prepareWorkspace(project: Project, runId: string, item: Item, pinnedSha: string | null) {
  const dir = workspaceDir(runId);
  const branch = branchFor(runId, item);
  if (await exists(path.join(dir, '.git'))) {
    return { dir, branch, baseSha: pinnedSha ?? await git(dir, ['rev-parse', 'HEAD']) };
  }
  const mirror = await refreshMirror(project);
  await mkdir(runDir(runId), { recursive: true });
  await git(runDir(runId), ['clone', '--no-checkout', mirror, dir]);
  await git(dir, ['remote', 'set-url', 'origin', remoteUrl(project)]);
  let baseSha = pinnedSha ?? await git(mirror, ['rev-parse', `refs/heads/${project.baseBranch}`]);
  if (item.kind === 'pull_request' && item.number && !pinnedSha) {
    await git(dir, ['fetch', 'origin', `+refs/pull/${item.number}/head:refs/remotes/origin/pr-${item.number}`], await authArgs(project));
    baseSha = await git(dir, ['rev-parse', `refs/remotes/origin/pr-${item.number}`]);
  }
  await git(dir, ['checkout', '-q', '-b', branch, baseSha]);
  const author = await getSetting('gitAuthor', { name: 'autoship', email: 'autoship@users.noreply.github.com' });
  await git(dir, ['config', 'user.name', author.name]);
  await git(dir, ['config', 'user.email', author.email]);
  await appendFile(path.join(dir, '.git', 'info', 'exclude'), '\n.autoship/\n');
  await mkdir(path.join(dir, '.autoship'), { recursive: true });
  return { dir, branch, baseSha };
}

export async function discardChanges(dir: string, sha: string) {
  await git(dir, ['reset', '-q', '--hard', sha]);
  await git(dir, ['clean', '-fdq', '-e', '.autoship']);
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
  const staged = await run('git', ['-c', 'safe.directory=*', 'diff', '--cached', '--quiet'], { cwd: dir });
  if (staged.code === 0) {
    await git(dir, ['reset', '-q', '--hard', newBase]);
    return { conflicts: [] as string[] };
  }
  await git(dir, ['commit', '-q', '--no-verify', '-m', 'autoship: work in progress']);
  const rebased = await run('git', ['-c', 'safe.directory=*', 'rebase', '-q', '--onto', newBase, oldBase], { cwd: dir });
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

export async function conflictFiles(dir: string, baseSha: string) {
  await git(dir, ['add', '-A']);
  const found = await git(dir, ['diff', '--cached', '--name-only', '-G', '^(<<<<<<<|>>>>>>>) ', baseSha]);
  return found.split('\n').filter(Boolean);
}

export async function snapshot(dir: string) {
  await git(dir, ['add', '-A']);
  const head = await git(dir, ['rev-parse', 'HEAD']);
  const commit = await git(dir, ['commit-tree', await git(dir, ['write-tree']), '-p', head, '-m', 'autoship snapshot']);
  return { head, commit };
}

export async function restore(dir: string, saved: { head: string; commit: string }) {
  await discardChanges(dir, saved.commit);
  await git(dir, ['reset', '-q', '--soft', saved.head]);
}

export async function diff(dir: string, baseSha: string): Promise<{ stat: DiffStat; patch: string }> {
  await git(dir, ['add', '-A']);
  const numstat = await git(dir, ['diff', '--cached', '--numstat', baseSha]);
  const files = numstat.split('\n').filter(Boolean).map(line => {
    const [added, removed, ...rest] = line.split('\t');
    return { path: rest.join('\t'), added: Number(added) || 0, removed: Number(removed) || 0 };
  });
  const patch = files.length ? await git(dir, ['diff', '--cached', baseSha]) : '';
  return {
    stat: { files, added: files.reduce((sum, file) => sum + file.added, 0), removed: files.reduce((sum, file) => sum + file.removed, 0) },
    patch,
  };
}

export async function commit(dir: string, message: string) {
  await git(dir, ['add', '-A']);
  const staged = await run('git', ['-c', 'safe.directory=*', 'diff', '--cached', '--quiet'], { cwd: dir });
  if (staged.code === 1) await git(dir, ['commit', '-q', '--no-verify', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

export async function push(project: Project, dir: string, ref: string, options: { force?: boolean } = {}) {
  const checkedOut = project.repo ? [] : ['--receive-pack=git -c receive.denyCurrentBranch=updateInstead receive-pack'];
  await git(dir, ['push', ...(options.force ? ['--force'] : []), ...checkedOut, 'origin', `HEAD:refs/heads/${ref}`], await authArgs(project));
}

export async function pushTag(project: Project, dir: string, tag: string, sha: string) {
  const existing = await run('git', ['-c', 'safe.directory=*', 'rev-parse', '-q', '--verify', `refs/tags/${tag}`], { cwd: dir });
  if (existing.code !== 0) await git(dir, ['tag', tag, sha]);
  await git(dir, ['push', 'origin', `refs/tags/${tag}`], await authArgs(project));
}

export async function readText(file: string) {
  return readFile(file, 'utf8').catch(() => null);
}

export async function pruneRunWorkspace(runId: string) {
  await rm(workspaceDir(runId), { recursive: true, force: true }).catch(() => undefined);
}

export async function cleanupProjectFiles(projectId: string, runIds: string[]) {
  await Promise.all([
    rm(path.join(config.reposDir, projectId), { recursive: true, force: true }).catch(() => undefined),
    rm(path.join(config.home, 'environments', projectId), { recursive: true, force: true }).catch(() => undefined),
    ...runIds.map(runId => rm(runDir(runId), { recursive: true, force: true }).catch(() => undefined)),
  ]);
}

export async function archaeology(dir: string): Promise<string> {
  const safe = (args: string[]) => git(dir, args).catch(() => '');
  const [total, dates, authors, recentLog, tags, notable, rootFiles, workflows, rawChanges] = await Promise.all([
    safe(['rev-list', '--count', 'HEAD']),
    safe(['log', '--date=short', '--format=%ad', '--reverse']),
    safe(['shortlog', '-sn', '--no-merges', 'HEAD']),
    safe(['log', '-n', '60', '--no-merges', '--date=short', '--pretty=format:%h %ad %an | %s']),
    safe(['tag', '--sort=-creatordate', '--format=%(refname:short) (%(creatordate:short)) %(contents:subject)']),
    safe(['log', '-n', '20', '--no-merges', '-i', '--grep=revert\\|refactor\\|migrat\\|breaking\\|rewrite\\|deprecat\\|remove\\|drop', '--date=short', '--pretty=format:%h %ad | %s']),
    safe(['ls-tree', '--name-only', 'HEAD']),
    safe(['ls-tree', '--name-only', 'HEAD:.github/workflows']),
    safe(['log', '-n', '300', '--no-merges', '--name-only', '--pretty=format:---COMMIT---']),
  ]);

  const dateLines = dates.split('\n').filter(Boolean);
  const firstDate = dateLines[0] ?? '未知';
  const lastDate = dateLines.at(-1) ?? '未知';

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
