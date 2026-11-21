import { Octokit } from '@octokit/rest';
import type { Comment, Trust } from '../../../packages/contracts/src/index.js';
import { output } from './process.js';
import { unseal } from './secrets.js';
import { getSetting } from './store.js';
import type { RemoteItem } from './store.js';

export interface GithubSetting { mode: 'gh' | 'token' | 'none'; token?: string }

let cached: { token: string; at: number } | null = null;

export async function githubToken(): Promise<string | null> {
  const setting = await getSetting<GithubSetting>('github', { mode: 'gh' });
  if (setting.mode === 'token') return setting.token ? unseal(setting.token) : null;
  if (setting.mode === 'none') return null;
  if (cached && Date.now() - cached.at < 5 * 60_000) return cached.token;
  try {
    const token = await output('gh', ['auth', 'token']);
    cached = { token, at: Date.now() };
    return token;
  } catch {
    return null;
  }
}

export function forgetGithubToken() {
  cached = null;
}

export async function client() {
  const token = await githubToken();
  if (!token) throw new Error('没有可用的 GitHub 凭据：到「设置 → GitHub」填写 Token，或在本机执行 gh auth login');
  return new Octokit({ auth: token, userAgent: 'autoship' });
}

export function split(repo: string) {
  const [owner, name] = repo.split('/');
  if (!owner || !name) throw new Error(`仓库格式应为 owner/name：${repo}`);
  return { owner, repo: name };
}

export const marker = (runId: string, kind: string) => `<!-- autoship:${runId}:${kind} -->`;
const markerPattern = /<!-- autoship:[0-9a-f-]+:[a-z]+ -->/;

function trustOf(association: string | undefined): Trust {
  if (association === 'OWNER') return 'owner';
  if (association === 'MEMBER' || association === 'COLLABORATOR') return 'collaborator';
  return 'other';
}

export async function login() {
  const gh = await client();
  return (await gh.users.getAuthenticated()).data.login;
}

export async function repository(repo: string) {
  const gh = await client();
  const { data } = await gh.repos.get(split(repo));
  return { defaultBranch: data.default_branch, private: data.private, cloneUrl: data.clone_url };
}

export async function readFile(repo: string, path: string, ref?: string) {
  const gh = await client();
  try {
    const { data } = await gh.repos.getContent({ ...split(repo), path, ...(ref ? { ref } : {}) });
    return 'content' in data && typeof data.content === 'string' ? Buffer.from(data.content, 'base64').toString('utf8') : null;
  } catch {
    return null;
  }
}

export async function updatedItems(repo: string, since: string, watch: { issues: boolean; pulls: boolean; labels: string[] }): Promise<RemoteItem[]> {
  const gh = await client();
  const { data } = await gh.issues.listForRepo({ ...split(repo), state: 'all', since, sort: 'updated', direction: 'asc', per_page: 50 });
  const result: RemoteItem[] = [];
  for (const issue of data) {
    const kind = issue.pull_request ? 'pull_request' : 'issue';
    if (kind === 'issue' && !watch.issues || kind === 'pull_request' && !watch.pulls) continue;
    const labels = issue.labels.map(label => typeof label === 'string' ? label : label.name ?? '');
    if (watch.labels.length && !labels.some(label => watch.labels.includes(label))) continue;
    const comments = issue.comments
      ? (await gh.issues.listComments({ ...split(repo), issue_number: issue.number, per_page: 100 })).data : [];
    const thread: Comment[] = comments.map(comment => ({
      id: String(comment.id), author: comment.user?.login ?? 'ghost', trust: trustOf(comment.author_association),
      body: comment.body ?? '', at: comment.created_at, ...(markerPattern.test(comment.body ?? '') ? { mine: true } : {}),
    }));
    result.push({
      externalId: String(issue.id), kind, number: issue.number, title: issue.title, body: issue.body ?? '',
      author: issue.user?.login ?? 'ghost', trust: trustOf(issue.author_association), url: issue.html_url,
      state: issue.state === 'closed' ? 'closed' : 'open', thread, updatedAt: issue.updated_at,
    });
  }
  return result;
}

export async function hasMarker(repo: string, number: number, mark: string) {
  const gh = await client();
  const comments = await gh.paginate(gh.issues.listComments, { ...split(repo), issue_number: number, per_page: 100 });
  return comments.find(comment => comment.body?.includes(mark)) ?? null;
}

export async function comment(repo: string, number: number, body: string, mark: string) {
  const existing = await hasMarker(repo, number, mark);
  if (existing) return { url: existing.html_url };
  const gh = await client();
  const { data } = await gh.issues.createComment({ ...split(repo), issue_number: number, body: `${body}\n\n${mark}` });
  return { url: data.html_url };
}

export async function addLabels(repo: string, number: number, labels: string[]) {
  const gh = await client();
  await gh.issues.addLabels({ ...split(repo), issue_number: number, labels });
}

export async function closeIssue(repo: string, number: number, reason: 'completed' | 'not_planned') {
  const gh = await client();
  await gh.issues.update({ ...split(repo), issue_number: number, state: 'closed', state_reason: reason });
}

export async function openPullRequest(repo: string, input: { branch: string; base: string; title: string; body: string }) {
  const gh = await client();
  const { owner } = split(repo);
  const existing = await gh.pulls.list({ ...split(repo), head: `${owner}:${input.branch}`, state: 'open' });
  if (existing.data[0]) return { number: existing.data[0].number, url: existing.data[0].html_url };
  const { data } = await gh.pulls.create({ ...split(repo), head: input.branch, base: input.base, title: input.title, body: input.body });
  return { number: data.number, url: data.html_url };
}

export async function pullRequest(repo: string, number: number) {
  const gh = await client();
  const { data } = await gh.pulls.get({ ...split(repo), pull_number: number });
  return { headSha: data.head.sha, headRef: data.head.ref, merged: data.merged, mergeSha: data.merge_commit_sha, state: data.state, url: data.html_url };
}

export async function checkState(repo: string, sha: string): Promise<'none' | 'pending' | 'success' | 'failure'> {
  const gh = await client();
  const [runs, status] = await Promise.all([
    gh.checks.listForRef({ ...split(repo), ref: sha, per_page: 100 }),
    gh.repos.getCombinedStatusForRef({ ...split(repo), ref: sha }),
  ]);
  const checks = runs.data.check_runs;
  if (!checks.length && !status.data.statuses.length) return 'none';
  if (checks.some(check => check.status !== 'completed') || status.data.state === 'pending' && status.data.statuses.length) return 'pending';
  const bad = ['failure', 'cancelled', 'timed_out', 'action_required'];
  if (checks.some(check => bad.includes(check.conclusion ?? '')) || status.data.state === 'failure') return 'failure';
  return 'success';
}

export async function mergePullRequest(repo: string, number: number, method: 'squash' | 'merge' | 'rebase', sha: string) {
  const current = await pullRequest(repo, number);
  if (current.merged) return { sha: current.mergeSha };
  const gh = await client();
  const { data } = await gh.pulls.merge({ ...split(repo), pull_number: number, merge_method: method, sha });
  return { sha: data.sha };
}

export async function createRelease(repo: string, tag: string, target: string, body: string) {
  const gh = await client();
  try {
    const existing = await gh.repos.getReleaseByTag({ ...split(repo), tag });
    return { url: existing.data.html_url };
  } catch {
    const { data } = await gh.repos.createRelease({ ...split(repo), tag_name: tag, target_commitish: target, name: tag, body, generate_release_notes: true });
    return { url: data.html_url };
  }
}
