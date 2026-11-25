import type { Octokit } from '@octokit/rest';
import type { ReleaseProposal } from '../../../packages/contracts/src/release.js';
import { fingerprint } from './acceptance.js';
import { split } from './github.js';

export type ReleaseCheckpoint = {
  sha: string;
  tag: string;
  targetKey: string;
  startedAt: number;
  tagged?: boolean;
  releaseId?: number;
  url?: string;
  message?: string;
  reruns?: Record<number, { count: number; attempt: number; at: number }>;
  dispatches?: Record<number, number | null>;
  assets?: string[];
  workflows?: { workflow: string | number; id: number; attempt: number; url: string }[];
};

function hasStatus(error: unknown, status: number) {
  return typeof error === 'object' && error !== null && 'status' in error && error.status === status;
}

async function lookup<T>(read: () => Promise<T>) {
  try { return await read(); }
  catch (error) { if (hasStatus(error, 404)) return null; throw error; }
}

async function createOnce(write: () => Promise<unknown>, read: () => Promise<unknown>, beforeWrite: () => Promise<void>) {
  await beforeWrite();
  try { await write(); }
  catch (error) { if (!await read()) throw error; }
}

export async function reconcileRelease(gh: Octokit, repo: string, proposal: ReleaseProposal, sha: string, previous: ReleaseCheckpoint | null,
  beforeWrite: () => Promise<void>, save: (checkpoint: ReleaseCheckpoint) => Promise<void>) {
  const params = split(repo), { tag, github } = proposal;
  const targetKey = fingerprint([repo, sha, proposal]);
  if (previous && previous.targetKey !== targetKey) throw new Error('发布目标或提案已改变，不会覆盖已有版本');
  const state: ReleaseCheckpoint = previous ? { ...previous } : { sha, tag, targetKey, startedAt: Date.now() };
  if (!previous) await save(state);
  const commit = () => lookup(async () => {
    const { data } = await gh.git.getRef({ ...params, ref: `tags/${tag}` });
    return data.object.type === 'commit' ? data.object.sha : (await gh.repos.getCommit({ ...params, ref: `refs/tags/${tag}` })).data.sha;
  });
  let target = await commit();
  if (!target && !state.tagged) {
    await createOnce(() => gh.git.createRef({ ...params, ref: `refs/tags/${tag}`, sha }), commit, beforeWrite);
    target = await commit();
  }
  if (target !== sha) throw new Error(`标签 ${tag} 已删除或指向不同的提交，不会覆盖`);
  if (!state.tagged) { state.tagged = true; await save(state); }

  async function readPublication() {
    if (!github?.release) return null;
    const byTag = () => lookup(() => gh.repos.getReleaseByTag({ ...params, tag }).then(response => response.data));
    let release = await byTag();
    if (!release && !state.releaseId && github.release.create !== false) {
      const body = github.release.notes;
      await createOnce(() => gh.repos.createRelease({ ...params, tag_name: tag, target_commitish: sha, body }), byTag, beforeWrite);
      release = await byTag();
    }
    if (!release) {
      if (state.releaseId || github.release.create !== false) throw new Error(`Release ${tag} 已删除或未创建，请到 GitHub 核对后重试`);
      return null;
    }
    if (release.tag_name !== tag || state.releaseId && state.releaseId !== release.id) throw new Error(`Release ${tag} 已被替换，不会覆盖`);
    if (release.draft || !release.published_at) {
      if (state.releaseId || github.release.create !== false) throw new Error(`Release ${tag} 仍是草稿，请核对发布状态`);
      return null;
    }
    if (!state.releaseId) { state.releaseId = release.id; state.url = release.html_url; await save(state); }
    return release.published_at;
  }
  let publishedAt = await readPublication();
  const builds = [];
  for (const [index, check] of (github?.workflows ?? []).entries()) {
    const { workflow, event } = check;
    const ref = check.ref ?? tag;
    const since = event === 'release' ? publishedAt : null;
    const runs = await gh.paginate(gh.actions.listWorkflowRuns, { ...params, workflow_id: workflow, event, head_sha: sha,
      ...(since ? { created: `>=${since}` } : {}), per_page: 100 }).catch(error => {
      if (hasStatus(error, 404)) throw new Error(`找不到发布提案中的工作流 ${workflow}，请检查工作流和凭据权限`);
      throw error;
    });
    const matching = runs.filter(candidate => candidate.event === event && candidate.head_sha === sha && candidate.head_branch === ref
      && candidate.head_repository?.full_name.toLowerCase() === repo.toLowerCase() && (!check.runId || candidate.id === check.runId) && (!since || Date.parse(candidate.created_at) >= Date.parse(since)))
      .sort((left, right) => right.id - left.id);
    let run = matching.at(0);
    if (check.dispatch) {
      const sent = state.dispatches?.[index];
      const named = check.dispatch.runName ? matching.filter(candidate => candidate.display_title === check.dispatch!.runName) : [];
      if (!sent && named.length > 1) throw new Error(`${workflow} 有多个同名运行，使用核实过的 runId 提议核对，不会重复触发`);
      run = sent ? matching.find(candidate => candidate.id === sent) : named[0];
      if (sent === undefined) {
        state.dispatches ??= {};
        state.dispatches[index] = run?.id ?? null;
        await save(state);
        if (!run) {
          try { await beforeWrite(); } catch (error) { delete state.dispatches[index]; await save(state); throw error; }
          try {
            const response = await gh.actions.createWorkflowDispatch({ ...params, workflow_id: workflow, ref: tag,
              inputs: check.dispatch.inputs, return_run_details: true });
            const data: unknown = response.data;
            if (data && typeof data === 'object' && 'workflow_run_id' in data && typeof data.workflow_run_id === 'number' && Number.isSafeInteger(data.workflow_run_id)) {
              state.dispatches[index] = data.workflow_run_id;
              await save(state);
            }
          } catch (error) {
            if ([401, 403, 404, 422].some(status => hasStatus(error, status))) { delete state.dispatches[index]; await save(state); }
            throw error;
          }
        }
      } else if (sent === null && run) {
        state.dispatches![index] = run.id;
        await save(state);
      } else if (sent === null && !check.dispatch.runName) {
        throw new Error(`${workflow} 的触发结果不确定。请在 Actions 核对已有运行，再用其 runId 提议验收，不会重复触发`);
      }
    }
    builds.push({ check, ref, run, since: since ? Date.parse(since) : state.startedAt });
  }
  const pending: string[] = [];
  const problems: string[] = [];
  for (const { check, ref, run, since } of builds) {
    const { workflow, event, retries = 0, startWithinSeconds } = check;
    const waiting = (from: number) => !startWithinSeconds || Date.now() - from < startWithinSeconds * 1000;
    if (!run) {
      if (waiting(since)) pending.push(`等待 ${workflow} 的 ${event} 运行（${ref}）`);
      else problems.push(`${workflow} 未在约定时间启动。请检查 ${event} 触发器、引用 ${ref} 和 Actions 凭据`);
      continue;
    }
    if (run.status !== 'completed') {
      pending.push(`${workflow} ${run.status === 'in_progress' ? '运行中' : '等待执行'}`);
      continue;
    }
    if (run.conclusion === 'success') continue;
    const prior = state.reruns?.[run.id];
    const attempt = run.run_attempt ?? 1;
    if (prior?.attempt === attempt && waiting(prior.at)) {
      pending.push(`等待 ${workflow} 重试启动`);
    } else if (prior?.attempt !== attempt && (prior?.count ?? 0) < retries && ['failure', 'timed_out'].includes(run.conclusion ?? '')) {
      await beforeWrite();
      state.reruns = { ...state.reruns, [run.id]: { count: (prior?.count ?? 0) + 1, attempt, at: Date.now() } };
      await save(state);
      await gh.actions.reRunWorkflowFailedJobs({ ...params, run_id: run.id });
      pending.push(`已请求重试 ${workflow}`);
    } else {
      problems.push(`${workflow} ${run.conclusion === 'cancelled' ? '已取消' : '未成功完成'}。查看 ${run.html_url}，修复后重试发布`);
    }
  }
  if (problems.length) throw new Error(problems.join('；'));
  if (github?.release?.create === false && !publishedAt && builds.length && !pending.length) publishedAt = await readPublication();
  const expected = [...new Set(github?.release?.assets ?? [])];
  const assets = state.releaseId && expected.length
    ? await gh.paginate(gh.repos.listReleaseAssets, { ...params, release_id: state.releaseId, per_page: 100 }) : [];
  const uploaded = new Set(assets.filter(asset => asset.state === 'uploaded' && asset.size > 0).map(asset => asset.name));
  const absent = expected.filter(name => !uploaded.has(name));
  if (!builds.length && github?.release && !publishedAt) pending.push('等待项目发布 GitHub Release');
  else if (!builds.length && absent.length) pending.push('等待上传指定附件');
  if (pending.length) {
    const message = `${tag}：${pending.join('；')}${absent.length ? `；还缺 ${absent.length} 个附件` : ''}`;
    if (state.message !== message) { state.message = message; await save(state); }
    return { pending: message, state };
  }
  if (github?.release && !publishedAt) throw new Error(`工作流已完成但未找到已发布的 Release ${tag}。请核对工作流的发布结果后重试`);
  if (absent.length) throw new Error(`Release ${tag} 缺少附件：${absent.join('、')}。补齐后重试发布`);
  delete state.message;
  if (github?.release) state.assets = expected;
  if (builds.length) state.workflows = builds.map(({ check, run }) => ({ workflow: check.workflow, id: run!.id, attempt: run!.run_attempt ?? 1, url: run!.html_url }));
  return { pending: null, state };
}
