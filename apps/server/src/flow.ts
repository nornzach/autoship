import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  Action, ActionKind, AgentId, Autonomy, Decision, Execution, FlowStep, Item, ModelChoice, Phase, Project, Run, StepPoint, StepResult, VerifyResult, WorkResult,
} from '../../../packages/contracts/src/index.js';
import { decisionActions } from '../../../packages/contracts/src/index.js';
import { adapters } from './agents.js';
import { writeBundle } from './bundle.js';
import { cacheVolume, projectImage } from './docker.js';
import { eventsAfter, record, touched } from './events.js';
import * as git from './git.js';
import * as github from './github.js';
import type { CheckFailure } from './github.js';
import { notifyRun } from './notify.js';
import { tail } from './process.js';
import {
  analyzePrompt, analyzeSystem, consolidatePrompt, consolidateSystem, reflectPrompt, reflectSystem, reviewProfilePrompt, reviewProfileSystem,
  stepPrompt, stepSystem, taskMarkdown, triagePrompt, triageSystem, workPrompt, workSystem,
} from './prompts.js';
import type { TaskContext } from './prompts.js';
import { runCommand, runSession } from './runner.js';
import type { SessionRequest } from './runner.js';
import {
  addActions, addMemory, addUsage, appendProjectEnvironment, codingElsewhere, getItem, getProject, getRun, getSnapshot, lastEvolutionAnchor,
  lastPassedVerify, listActions, listMemories, patchAction, patchRun, patchRunningRun, recentDecisions, refreshSnapshot, replaceLearnedMemories,
  requiredKind, setItemState, shouldAutoConsolidate, triggerSystemRun, updateProject,
} from './store.js';
import type { RunSnapshot } from './store.js';

const minutes = (count: number) => count * 60_000;
const controllers = new Map<string, AbortController>();
const runningPromises = new Map<string, Promise<void>>();

export const activeRuns = () => [...controllers.keys()];
export function stopRun(runId: string) {
  controllers.get(runId)?.abort();
}

export async function waitRunStop(runId: string, timeoutMs = 5000) {
  const promise = runningPromises.get(runId);
  if (!promise) return;
  await Promise.race([promise, new Promise(resolve => setTimeout(resolve, timeoutMs))]);
}

export async function waitAllRuns(timeoutMs = 8000) {
  if (!runningPromises.size) return;
  await Promise.race([Promise.allSettled([...runningPromises.values()]), new Promise(resolve => setTimeout(resolve, timeoutMs))]);
}

class CiFailureError extends Error {
  constructor(public failures: CheckFailure[]) {
    super(failures.length ? `CI 检查未通过：${failures.map(item => item.name).join('、')}` : 'CI 检查未通过');
  }
}

interface Context {
  run: Run;
  project: Project;
  pinned: string[];
  memories: string[];
  item: Item;
  signal: AbortSignal;
}

type Step = 'next' | 'stop';

export function processRun(runId: string): Promise<void> {
  if (controllers.has(runId)) return runningPromises.get(runId) ?? Promise.resolve();
  const controller = new AbortController();
  controllers.set(runId, controller);
  const task = (async () => {
    try {
      for (;;) {
        const run = await getRun(runId);
        if (!run || run.status !== 'running' || controller.signal.aborted) return;
        const snapshot: RunSnapshot = await getSnapshot(runId);
        const item = await getItem(run.itemId);
        if (!item) throw new Error('条目已被删除');
        if (['work', 'verify', 'step'].includes(run.phase) && await codingElsewhere(run.projectId, run.id)) {
          await patchRunningRun(runId, { status: 'queued', lease_owner: null, lease_until: null });
          await record(runId, 'note', { kind: 'queued', message: '同项目有任务在编码，排队等它结束' });
          touched(runId, run.projectId);
          return;
        }
        const context: Context = { run, project: snapshot.project, pinned: snapshot.pinned, memories: snapshot.memories, item, signal: controller.signal };
        const step = await phases[run.phase](context);
        touched(runId, run.projectId);
        if (step === 'stop') return;
      }
    } catch (error) {
      const run = await getRun(runId);
      if (!run || controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      if (await patchRunningRun(runId, { status: 'failed', error: message, lease_owner: null, lease_until: null })) {
        await record(runId, 'error', { message });
        touched(runId, run.projectId);
        void notifyRun(runId);
      }
    } finally {
      controllers.delete(runId);
      runningPromises.delete(runId);
    }
  })();
  runningPromises.set(runId, task);
  return task;
}

const phases: Record<Phase, (context: Context) => Promise<Step>> = { analyze, review: reviewProfile, triage, work, verify, step: steps, deliver, done: finish };

async function enter(context: Context, phase: Phase) {
  if (context.run.phase !== phase) await patchRun(context.run.id, { phase });
  await record(context.run.id, 'phase', { phase, round: context.run.round });
}

async function wait(context: Context, kind: NonNullable<Run['waiting']>['kind'], message: string): Promise<Step> {
  if (!await patchRunningRun(context.run.id, { status: 'waiting', waiting: { kind, message }, lease_owner: null, lease_until: null })) return 'stop';
  await record(context.run.id, 'note', { kind: 'waiting', waiting: kind, message });
  void notifyRun(context.run.id);
  return 'stop';
}

async function env(project: Project): Promise<Record<string, string>> {
  const token = project.repo ? await github.githubToken() : null;
  return token ? { GH_TOKEN: token, GITHUB_TOKEN: token } : {};
}

async function sandbox(context: Context, execution: Execution, extraSetup = '') {
  const settings = context.project.settings;
  if (execution !== 'docker') return { image: settings.image, cache: null };
  let log = '', started = 0, label = '';
  const finish = (exitCode: number) => record(context.run.id, 'command', { command: label, purpose: 'environment', exitCode, durationMs: Date.now() - started, tail: log });
  const result = await projectImage(context.project, {
    start: image => { label = `构建项目环境 ${image}`; started = Date.now(); void record(context.run.id, 'command', { command: label, state: 'running', purpose: 'environment' }); },
    line: text => { log = tail(`${log}${text}\n`, 6000); },
  }, extraSetup).catch(async (error: Error) => { if (started) await finish(1); throw error; });
  if (result.built) await finish(0);
  return { image: result.image, cache: cacheVolume(context.project) };
}

async function workspace(context: Context) {
  const prepared = await git.prepareWorkspace(context.project, context.run.id, context.item, context.run.baseSha);
  if (context.run.baseSha !== prepared.baseSha || context.run.branch !== prepared.branch) {
    await patchRun(context.run.id, { base_sha: prepared.baseSha, branch: prepared.branch });
    context.run = { ...context.run, baseSha: prepared.baseSha, branch: prepared.branch };
  }
  return prepared.dir;
}

async function writeTask(context: Context, dir: string, stage: TaskContext['stage'], extra: Pick<TaskContext, 'actions' | 'feedback' | 'lastVerify'> = {}) {
  const history = await recentDecisions(context.project.id, context.item.id);
  const markdown = taskMarkdown({ project: context.project, pinned: context.pinned, memories: context.memories, item: context.item, history, stage, run: context.run, ...extra });
  await mkdir(path.join(dir, '.autoship'), { recursive: true });
  await writeFile(path.join(dir, '.autoship', 'task.md'), markdown);
  const kept = path.join(git.runDir(context.run.id), 'instructions');
  await mkdir(kept, { recursive: true });
  await writeFile(path.join(kept, `${stage}${stage === 'work' ? `-${context.run.round}` : ''}.md`), markdown);
}

async function askForJson<T>(context: Context, session: Omit<SessionRequest, 'prompt'>, prompt: string, parse: (raw: Record<string, any>) => T | null,
  afterEach: () => Promise<void>) {
  for (const attempt of [prompt, `${prompt} Your previous answer was not a valid JSON object: reply with only the JSON object, using exactly the documented fields.`]) {
    const outcome = await runSession({ ...session, prompt: attempt });
    await addRunUsage(context, outcome.usage);
    await afterEach();
    if (context.signal.aborted) return { aborted: true as const };
    if (!outcome.ok) throw new Error(outcome.error ?? '会话失败');
    const raw = parseJson(outcome.lastMessage);
    const parsed = raw && parse(raw);
    if (parsed) return { aborted: false as const, value: parsed, sessionId: outcome.sessionId };
  }
  return { aborted: false as const, value: null, sessionId: null };
}

async function addRunUsage(context: Context, usage: Run['usage']) {
  const total = addUsage(context.run.usage, usage);
  context.run = { ...context.run, usage: total };
  await patchRun(context.run.id, { usage_stats: total });
}

function parseJson(text: string | null): Record<string, any> | null {
  if (!text) return null;
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
}

const strings = (value: unknown) => Array.isArray(value) ? value.map(String).map(entry => entry.trim()).filter(Boolean) : [];
const nullableText = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : null;

function toDecision(raw: Record<string, any>, item: Item): Decision | null {
  const action = decisionActions.find(candidate => candidate === raw.action);
  if (!action || action === 'merge_pr' && item.kind !== 'pull_request') return null;
  return {
    action,
    title: nullableText(raw.title) ?? item.title,
    reason: nullableText(raw.reason) ?? '',
    worthIt: raw.worth_it !== false,
    risk: ['low', 'medium', 'high'].includes(raw.risk) ? raw.risk : 'medium',
    reply: nullableText(raw.reply),
    labels: strings(raw.labels),
    duplicateOf: Number.isInteger(raw.duplicate_of) ? raw.duplicate_of : null,
    plan: nullableText(raw.plan),
    verify: action === 'implement' ? strings(raw.verify) : [],
    agent: (Object.keys(adapters) as AgentId[]).find(id => id === raw.agent) ?? null,
    question: nullableText(raw.question),
    memory: strings(raw.memory),
  };
}

export function levelFor(kind: ActionKind, project: Project, item: Item, decision: Decision | null, replay: boolean): Autonomy {
  if (replay) return 'off';
  if (item.source === 'manual' && ['reply', 'label', 'close'].includes(kind)) return 'auto';
  let level = project.policy.levels[kind];
  if (level === 'auto' && decision?.risk === 'high' && !['reply', 'label'].includes(kind)) level = 'ask';
  if (kind === 'code' && level === 'auto' && project.policy.codeTrustedOnly && item.trust === 'other') level = 'ask';
  if (kind === 'reply' && level === 'auto' && project.policy.askBeforeReplyingStrangers && item.trust === 'other') level = 'ask';
  return level;
}

async function plan(context: Context, decision: Decision, kinds: { kind: ActionKind; requires?: ActionKind; payload?: Record<string, unknown> }[]) {
  await addActions(context.run.id, kinds.map(entry => ({
    kind: entry.kind, requires: entry.requires, payload: entry.payload ?? {},
    level: levelFor(entry.kind, context.project, context.item, decision, Boolean(context.run.replayOf)),
  })));
}

async function triage(context: Context): Promise<Step> {
  await enter(context, 'triage');
  if (!context.run.replayOf) {
    await refreshSnapshot(context.run.id, context.project.id);
    const fresh = await getSnapshot(context.run.id);
    if (fresh) { context.project = fresh.project; context.pinned = fresh.pinned; context.memories = fresh.memories; }
  }
  const dir = await workspace(context);
  await writeTask(context, dir, 'triage', { lastVerify: await lastPassedVerify(context.project.id) });
  const { triage: config } = context.project.settings;
  const outcome = await askForJson(context, {
    runId: context.run.id, role: 'triage', readOnly: true, agent: config.agent, choice: config.model, execution: context.project.settings.execution,
    ...await sandbox(context, context.project.settings.execution), workspace: dir, system: triageSystem(context.project, context.item), env: await env(context.project),
    signal: context.signal, timeoutMs: minutes(30),
  }, triagePrompt, raw => toDecision(raw, context.item), () => git.discardChanges(dir, context.run.baseSha!))
    .catch((error: Error) => { throw new Error(`判断会话失败：${error.message}`); });
  if (outcome.aborted) return 'stop';
  const decision = outcome.value;
  if (!decision) throw new Error('agent 没有给出有效的判断结果');
  await patchRun(context.run.id, { decision });
  await record(context.run.id, 'note', { kind: 'decision', decision });
  for (const memory of decision.memory) await addMemory(context.project.id, memory, context.run.id);
  context.run = { ...context.run, decision };
  if (decision.action === 'ask_owner') return wait(context, 'question', decision.question ?? decision.reason);
  if (decision.action === 'implement' && context.item.kind === 'pull_request') {
    return wait(context, 'question', '这是一个外部 PR。自动修改别人的 PR 还不支持：你可以直接回复让我合并、评审回复或关闭。');
  }
  return after(context, 'after_triage');
}

async function planDecision(context: Context) {
  const decision = context.run.decision!;
  const reply = decision.reply ? [{ kind: 'reply' as const, payload: { text: decision.reply } }] : [];
  const labels = decision.labels.length ? [{ kind: 'label' as const, payload: { labels: decision.labels } }] : [];
  switch (decision.action) {
    case 'implement':
      return plan(context, decision, [{ kind: 'code', payload: { plan: decision.plan } }]);
    case 'reply':
    case 'label':
      return plan(context, decision, [...labels, ...reply]);
    case 'close':
      return plan(context, decision, [...labels, ...reply, { kind: 'close', payload: { reason: 'not_planned' } }]);
    case 'duplicate':
      return plan(context, decision, [{ kind: 'label', payload: { labels: [...new Set([...decision.labels, 'duplicate'])] } }, ...reply,
        { kind: 'close', payload: { reason: 'not_planned' } }]);
    case 'merge_pr':
      return plan(context, decision, [...labels, ...reply, { kind: 'merge', payload: { number: context.item.number } }]);
  }
}

async function planDelivery(context: Context) {
  const issue = context.item.source === 'github' && context.item.kind === 'issue';
  await plan(context, context.run.decision!, [
    { kind: 'pr' },
    { kind: 'reply', payload: { text: context.run.result?.reply ?? '' } },
    { kind: 'merge', requires: 'pr' },
    { kind: 'release', requires: 'merge' },
    ...(issue ? [{ kind: 'close' as const, requires: 'merge' as const, payload: { reason: 'completed' } }] : []),
  ]);
}

function stepsAt(context: Context, at: StepPoint) {
  if (context.run.replayOf) return [];
  return context.project.settings.flow.filter(step => step.enabled && step.at === at && !(at === 'after_verify'
    && context.run.steps.some(result => result.stepId === step.id && result.round === context.run.round && result.verdict === 'pass')));
}

async function after(context: Context, at: StepPoint): Promise<Step> {
  const pending = stepsAt(context, at);
  if (pending.length) {
    await patchRun(context.run.id, { phase: 'step', step_queue: { at, ids: pending.map(step => step.id) } });
    return 'next';
  }
  return proceed(context, at);
}

async function proceed(context: Context, at: StepPoint): Promise<Step> {
  if (at === 'after_triage') await planDecision(context);
  if (at === 'after_verify' && !(await listActions(context.run.id)).some(action => action.kind === 'pr')) await planDelivery(context);
  await patchRun(context.run.id, { phase: at === 'after_deliver' ? 'done' : 'deliver', step_queue: null });
  return 'next';
}

function toStepResult(raw: Record<string, any>) {
  if (raw.verdict !== 'pass' && raw.verdict !== 'fail') return null;
  return { verdict: raw.verdict as StepResult['verdict'], summary: nullableText(raw.summary) ?? '', issues: strings(raw.issues), memory: strings(raw.memory) };
}

async function steps(context: Context): Promise<Step> {
  const queue = context.run.stepQueue;
  if (!queue) throw new Error('节点队列丢失，请重试');
  for (;;) {
    const [id, ...rest] = queue.ids;
    if (!id) return proceed(context, queue.at);
    const step = context.project.settings.flow.find(entry => entry.id === id && entry.enabled);
    if (!step) {
      queue.ids = rest;
      await patchRun(context.run.id, { step_queue: queue });
      continue;
    }
    const result = await runStep(context, step);
    if (!result) return 'stop';
    const all = [...context.run.steps, result];
    context.run = { ...context.run, steps: all };
    await patchRun(context.run.id, { steps: all });
    await record(context.run.id, 'note', { kind: 'step', ...result });
    if (result.verdict === 'fail' && step.at === 'after_verify') {
      if (context.run.round > 0 && context.run.round % 10 === 0) {
        return wait(context, 'stuck', `已经连续尝试 ${context.run.round} 轮，「${step.name}」仍未通过（${result.summary}）。请确认是否继续。`);
      }
      await record(context.run.id, 'note', { kind: 'retry', message: `「${step.name}」没通过，把问题交给编码 agent 再改一轮` });
      await patchRun(context.run.id, { phase: 'work', round: context.run.round + 1, step_queue: null });
      return 'next';
    }
    if (result.verdict === 'fail') {
      const issues = result.issues.map(issue => `- ${issue}`).join('\n');
      return wait(context, 'step_failed', `「${step.name}」没通过：${result.summary}${issues ? `\n\n${issues}` : ''}`);
    }
    queue.ids = rest;
    await patchRun(context.run.id, { step_queue: queue });
    if (result.edited) {
      await record(context.run.id, 'note', { kind: 'retry', message: `「${step.name}」改了代码，重新验证` });
      await patchRun(context.run.id, { phase: 'verify', step_queue: null });
      return 'next';
    }
  }
}

async function runStep(context: Context, step: FlowStep): Promise<StepResult | null> {
  await record(context.run.id, 'phase', { phase: 'step', step: step.name, at: step.at, round: context.run.round });
  const dir = await workspace(context);
  await writeTask(context, dir, step.at, step.at === 'after_deliver' ? { actions: await listActions(context.run.id) } : {});
  const editable = step.edit && step.at === 'after_verify';
  const saved = await git.snapshot(dir);
  const settings = context.project.settings;
  const agent = step.agent ?? settings.triage.agent;
  const outcome = await askForJson(context, {
    runId: context.run.id, role: 'step', label: step.name, readOnly: !editable, agent, choice: step.agent ? step.model : settings.triage.model,
    execution: settings.execution, ...await sandbox(context, settings.execution), workspace: dir, system: stepSystem(context.project, step, editable, context.run.baseSha),
    env: await env(context.project), signal: context.signal, timeoutMs: minutes(45),
  }, stepPrompt, toStepResult, async () => { if (!editable) await git.restore(dir, saved); })
    .catch((error: Error) => { throw new Error(`「${step.name}」会话失败：${error.message}`); });
  if (outcome.aborted) return null;
  if (!outcome.value) throw new Error(`「${step.name}」没有给出有效的结论`);
  for (const memory of outcome.value.memory) await addMemory(context.project.id, memory, context.run.id);
  let edited = false;
  if (editable) {
    const patchFile = path.join(git.runDir(context.run.id), 'diff.patch');
    const before = await git.readText(patchFile);
    const { stat, patch } = await git.diff(dir, context.run.baseSha!);
    if (patch !== before) {
      edited = true;
      await writeFile(patchFile, patch);
      await patchRun(context.run.id, { diff: stat });
      context.run = { ...context.run, diff: stat };
      await record(context.run.id, 'note', { kind: 'diff', diff: stat, summary: `「${step.name}」修改了代码` });
    }
  }
  return {
    stepId: step.id, name: step.name, at: step.at, round: context.run.round, verdict: outcome.value.verdict, summary: outcome.value.summary,
    issues: outcome.value.issues, edited, sessionId: outcome.sessionId!, finishedAt: new Date().toISOString(),
  };
}

function codingChoice(context: Context): { agent: AgentId; choice: ModelChoice } {
  const { run, project } = context;
  if (run.agent && run.model !== null) return { agent: run.agent, choice: { providerId: run.providerId, model: run.model } };
  const coding = project.settings.coding;
  const suggested = run.decision?.agent && coding.agents[run.decision.agent]?.enabled ? run.decision.agent : null;
  const agent = suggested ?? coding.default;
  return { agent, choice: coding.agents[agent]?.model ?? { providerId: null, model: '' } };
}

async function syncBase(context: Context): Promise<'same' | 'moved' | 'conflict'> {
  if (context.run.replayOf || !context.run.baseSha || context.run.decision?.action !== 'implement') return 'same';
  const latest = await git.latestBase(context.project);
  if (!latest || latest === context.run.baseSha) return 'same';
  const dir = git.workspaceDir(context.run.id);
  const { conflicts } = await git.moveToBase(context.project, dir, context.run.branch!, context.run.baseSha, latest);
  const { stat, patch } = await git.diff(dir, latest);
  await writeFile(path.join(git.runDir(context.run.id), 'diff.patch'), patch);
  await patchRun(context.run.id, { base_sha: latest, diff: stat });
  context.run = { ...context.run, baseSha: latest, diff: stat };
  await record(context.run.id, 'note', { kind: 'sync', conflicts, message: conflicts.length
    ? `${context.project.baseBranch} 有新提交（${latest.slice(0, 7)}），合并时 ${conflicts.length} 个文件冲突：${conflicts.join('、')}`
    : `${context.project.baseBranch} 有新提交（${latest.slice(0, 7)}），已合入这次的改动` });
  return conflicts.length ? 'conflict' : 'moved';
}

function formatEnvironmentAdditions(current: string, additions: WorkResult['environment'], runId: string) {
  const fresh = additions.filter(entry => entry.command && !current.includes(entry.command));
  if (!fresh.length) return { fresh: [] as WorkResult['environment'], block: '' };
  const block = fresh.map(entry => `# ${entry.reason || '编码 agent 添加'}（运行 ${runId.slice(0, 8)}）\n${entry.command}`).join('\n\n');
  return { fresh, block };
}

async function commitEnvironment(context: Context, additions: WorkResult['environment']) {
  if (!additions.length) return;
  const saved = await appendProjectEnvironment(context.project.id, additions, context.run.id);
  if (!saved) return;
  await refreshSnapshot(context.run.id, context.project.id);
  context.project = { ...context.project, settings: { ...context.project.settings, environment: saved.environment } };
  await record(context.run.id, 'note', { kind: 'environment', message: `已将通过验证的环境依赖写入项目配置（${saved.fresh.length} 条）：${saved.fresh.map(entry => entry.command).join('；')}` });
}

function feedback(run: Run) {
  const failed = run.steps.filter(step => step.round < run.round && step.verdict === 'fail');
  const verifyRound = run.verify && !run.verify.passed && run.verify.round < run.round ? run.verify.round : 0;
  const previous = Math.max(verifyRound, ...failed.map(step => step.round));
  if (previous < 1) return null;
  const failedSteps = failed.filter(step => step.round === previous)
    .map(step => `「${step.name}」没通过：${step.summary}\n\n${step.issues.map(issue => `- ${issue}`).join('\n')}`);
  const verifyFailure = run.verify && verifyRound === previous
    ? run.verify.commands.filter(command => command.exitCode !== 0).map(command => `验证 \`${command.command}\` 退出码 ${command.exitCode ?? '超时'}：\n\n\`\`\`\n${command.tail}\n\`\`\``)
    : [];
  const problems = [...verifyFailure, ...failedSteps];
  return problems.length ? `第 ${previous} 轮的改动还在工作区里，下面是它的问题：\n\n${problems.join('\n\n')}` : null;
}

async function work(context: Context): Promise<Step> {
  const round = Math.max(context.run.round, 1);
  context.run = { ...context.run, round };
  await patchRun(context.run.id, { round, waiting: null });
  await enter(context, 'work');
  const dir = await workspace(context);
  const settings = context.project.settings;
  await syncBase(context);
  const conflicts = context.run.baseSha ? await git.conflictFiles(dir, context.run.baseSha) : [];
  const problems = [conflicts.length ? `合并 ${context.project.baseBranch} 的最新代码时，这些文件有冲突，冲突标记还在文件里，先解决冲突：\n\n${conflicts.map(file => `- ${file}`).join('\n')}` : '',
    feedback(context.run) ?? ''].filter(Boolean).join('\n\n') || null;
  await writeTask(context, dir, 'work', { feedback: problems });
  const resultFile = path.join(dir, '.autoship', 'result.json');
  await rm(resultFile, { force: true });
  const { agent, choice } = codingChoice(context);
  if (context.run.agent !== agent || context.run.model !== choice.model) {
    await patchRun(context.run.id, { agent, provider_id: choice.providerId, model: choice.model });
  }
  const outcome = await runSession({
    runId: context.run.id, role: 'work', readOnly: false, agent, choice, execution: settings.execution, ...await sandbox(context, settings.execution), workspace: dir,
    system: workSystem(context.project), prompt: workPrompt, env: await env(context.project), signal: context.signal, timeoutMs: minutes(90),
  });
  await addRunUsage(context, outcome.usage);
  if (context.signal.aborted) return 'stop';
  if (!outcome.ok) throw new Error(`编码会话失败：${outcome.error}`);
  const raw = parseJson(await git.readText(resultFile)) ?? {};
  const title = context.run.decision?.title ?? context.item.title;
  const result: WorkResult = {
    summary: nullableText(raw.summary) ?? title,
    commitMessage: nullableText(raw.commit_message) ?? title,
    prTitle: nullableText(raw.pr_title) ?? title,
    prBody: nullableText(raw.pr_body) ?? nullableText(raw.summary) ?? '',
    reply: nullableText(raw.reply) ?? nullableText(raw.summary) ?? '',
    verify: strings(raw.verify),
    environment: Array.isArray(raw.environment) ? raw.environment.map((entry: any) => ({
      command: String(typeof entry === 'string' ? entry : entry?.command ?? '').trim(), reason: String(entry?.reason ?? '').trim(),
    })).filter((entry: { command: string }) => entry.command) : [],
    blocked: nullableText(raw.blocked),
    memory: strings(raw.memory),
  };
  const patchFile = path.join(git.runDir(context.run.id), 'diff.patch');
  const previousPatch = await git.readText(patchFile);
  const { stat, patch } = await git.diff(dir, context.run.baseSha!);
  await writeFile(patchFile, patch);
  await patchRun(context.run.id, { result, diff: stat });
  context.run = { ...context.run, result, diff: stat };
  await record(context.run.id, 'note', { kind: 'diff', diff: stat, summary: result.summary });
  if (result.blocked) return wait(context, 'blocked', result.blocked);
  if (!stat.files.length) return wait(context, 'no_changes', result.summary === title ? 'agent 结束了，但没有改动任何文件。' : `agent 没有改动任何文件：${result.summary}`);
  if (problems && patch === previousPatch) {
    return wait(context, 'stuck', `第 ${round} 轮 agent 没有做出新的改动，上一轮的问题还在。${result.summary === title ? '' : `\n\nagent 的说法：${result.summary}`}`);
  }
  await patchRun(context.run.id, { phase: 'verify' });
  return 'next';
}

function verifyCommands(run: Run) {
  const planned = run.decision?.verify ?? [];
  if (run.replayOf) return planned;
  return run.result?.verify.length ? run.result.verify : planned;
}

async function verify(context: Context): Promise<Step> {
  await enter(context, 'verify');
  const dir = git.workspaceDir(context.run.id);
  const synced = await syncBase(context);
  if (synced === 'conflict' || context.run.baseSha && (await git.conflictFiles(dir, context.run.baseSha)).length) {
    await patchRun(context.run.id, { phase: 'work', round: context.run.round + 1 });
    return 'next';
  }
  const settings = context.project.settings;
  const commands = verifyCommands(context.run);
  const result: VerifyResult = { round: context.run.round, passed: true, commands: [] };
  if (!commands.length) await record(context.run.id, 'note', { kind: 'verify_skipped', message: 'agent 判断这次改动不需要命令验证' });
  const logs = path.join(git.runDir(context.run.id), 'verify');
  await mkdir(logs, { recursive: true });
  const additions = !context.run.replayOf && (settings.verifyExecution === 'docker' || settings.execution === 'docker')
    ? context.run.result?.environment ?? [] : [];
  const candidate = formatEnvironmentAdditions(settings.environment.trim(), additions, context.run.id);
  let box: { image: string; cache: string | null } | null = null;
  if (commands.length) {
    try {
      box = await sandbox(context, settings.verifyExecution, candidate.block);
    } catch (error) {
      if (candidate.fresh.length) {
        const message = error instanceof Error ? error.message : String(error);
        result.passed = false;
        result.commands.push({ command: `环境构建：${candidate.fresh.map(entry => entry.command).join(' && ')}`, exitCode: 1, durationMs: 0, tail: tail(message, 6000) });
        await patchRun(context.run.id, { verify: result });
        context.run = { ...context.run, verify: result };
        await record(context.run.id, 'note', { kind: 'retry', message: `新增环境依赖构建失败（未写入项目配置），交给编码 agent 修正（第 ${context.run.round + 1} 轮）` });
        await patchRun(context.run.id, { phase: 'work', round: context.run.round + 1 });
        return 'next';
      }
      throw error;
    }
  }
  for (const [index, command] of commands.entries()) {
    await record(context.run.id, 'command', { command, state: 'running', purpose: 'verify' });
    const outcome = await runCommand({ command, execution: settings.verifyExecution, ...box!, runId: context.run.id, workspace: dir, env: await env(context.project),
      signal: context.signal, timeoutMs: minutes(30), onLine: () => undefined });
    if (context.signal.aborted) return 'stop';
    await writeFile(path.join(logs, `round-${context.run.round}-${index + 1}.log`), outcome.output);
    const entry = { command, exitCode: outcome.exitCode, durationMs: outcome.durationMs, tail: tail(outcome.output, 6000) };
    result.commands.push(entry);
    await record(context.run.id, 'command', { ...entry, purpose: 'verify' });
    if (outcome.exitCode !== 0) { result.passed = false; break; }
  }
  await patchRun(context.run.id, { verify: result });
  context.run = { ...context.run, verify: result };
  if (!result.passed) {
    if (context.run.round > 0 && context.run.round % 10 === 0) {
      return wait(context, 'stuck', `已经连续尝试 ${context.run.round} 轮，独立验证仍未通过。可以查看失败日志后决定是否继续。`);
    }
    await record(context.run.id, 'note', { kind: 'retry', message: `验证没通过，把失败日志交给 agent 再改一轮（第 ${context.run.round + 1} 轮）` });
    await patchRun(context.run.id, { phase: 'work', round: context.run.round + 1 });
    return 'next';
  }
  if (candidate.fresh.length) await commitEnvironment(context, candidate.fresh);
  return after(context, 'after_verify');
}

function describe(action: Action, context: Context) {
  const target = context.item.number ? `#${context.item.number}` : '';
  switch (action.kind) {
    case 'code': return `开始编码：${context.run.decision?.title ?? context.item.title}`;
    case 'reply': return `回复 ${target}`.trim();
    case 'label': return `给 ${target} 打标签：${(action.payload.labels as string[]).join(', ')}`;
    case 'close': return `关闭 ${target}`;
    case 'pr': return context.project.repo ? `推送分支 ${context.run.branch} 并开 PR` : `推送分支 ${context.run.branch} 到本地仓库`;
    case 'merge': return context.project.repo ? `合并 PR ${action.payload.number ? `#${action.payload.number}` : ''}`.trim() : `合并到 ${context.project.baseBranch}`;
    case 'release': return '发布版本';
  }
}

async function deliver(context: Context): Promise<Step> {
  await enter(context, 'deliver');
  const actions = await listActions(context.run.id);
  for (const action of actions) {
    if (context.signal.aborted) return 'stop';
    const live = await getRun(context.run.id);
    if (!live || live.status !== 'running') return 'stop';
    if (!['pending', 'approved'].includes(action.status)) continue;
    const requires = await requiredKind(action.id);
    if (requires && !actions.some(other => other.kind === requires && other.status === 'done')) {
      await patchAction(action.id, { status: 'skipped' });
      action.status = 'skipped';
      continue;
    }
    if (action.status === 'pending' && action.level === 'off') {
      await patchAction(action.id, { status: 'skipped' });
      action.status = 'skipped';
      await record(context.run.id, 'action', { kind: action.kind, status: 'skipped', summary: describe(action, context) });
      continue;
    }
    if (action.status === 'pending' && action.level === 'ask') {
      await patchAction(action.id, { status: 'proposed' });
      await record(context.run.id, 'action', { kind: action.kind, status: 'proposed', summary: describe(action, context) });
      return wait(context, 'approval', describe(action, context));
    }
    if ((action.kind === 'pr' || action.kind === 'merge' && !action.payload.number) && context.run.decision?.action === 'implement') {
      const synced = await syncBase(context);
      if (context.signal.aborted) return 'stop';
      if (synced !== 'same') {
        const pr = actions.find(other => other.kind === 'pr');
        if (pr?.status === 'done') await patchAction(pr.id, { status: 'approved' });
        await patchRunningRun(context.run.id, synced === 'conflict' ? { phase: 'work', round: context.run.round + 1 } : { phase: 'verify' });
        return 'next';
      }
    }
    if (context.signal.aborted) return 'stop';
    try {
      const result = await execute(context, action, actions);
      await patchAction(action.id, { status: 'done', result });
      action.status = 'done';
      action.result = result;
      await record(context.run.id, 'action', { kind: action.kind, status: 'done', summary: describe(action, context), result });
      if (context.signal.aborted) return 'stop';
    } catch (error) {
      if (context.signal.aborted) return 'stop';
      if (error instanceof CiFailureError && action.kind === 'merge' && !action.payload.number && context.run.decision?.action === 'implement') {
        const verify: VerifyResult = {
          round: context.run.round, passed: false,
          commands: (error.failures.length ? error.failures : [{ name: 'GitHub CI', conclusion: 'failure', summary: error.message, url: null }]).map(item => ({
            command: `CI: ${item.name}`, exitCode: 1, durationMs: 0,
            tail: [item.conclusion, item.summary, item.url].filter(Boolean).join('\n'),
          })),
        };
        const pr = actions.find(other => other.kind === 'pr');
        if (pr?.status === 'done') await patchAction(pr.id, { status: 'approved' });
        if (context.run.round > 0 && context.run.round % 10 === 0) {
          await patchRunningRun(context.run.id, { verify });
          return wait(context, 'stuck', `已经连续尝试 ${context.run.round} 轮，${error.message}。请确认是否继续。`);
        }
        await patchRunningRun(context.run.id, { verify, phase: 'work', round: context.run.round + 1 });
        await record(context.run.id, 'note', { kind: 'retry', message: `${error.message}，把失败结果交给编码 agent 修复（第 ${context.run.round + 1} 轮）` });
        return 'next';
      }
      const message = error instanceof Error ? error.message : String(error);
      await patchAction(action.id, { status: 'failed', error: message });
      await record(context.run.id, 'action', { kind: action.kind, status: 'failed', summary: describe(action, context), error: message });
      throw new Error(`${describe(action, context)}失败：${message}`);
    }
    if (action.kind === 'code') {
      await patchRunningRun(context.run.id, { phase: 'work' });
      return 'next';
    }
  }
  const delivered = actions.some(action => action.kind !== 'code' && action.status === 'done');
  return delivered ? after(context, 'after_deliver') : proceed(context, 'after_deliver');
}

async function execute(context: Context, action: Action, actions: Action[]): Promise<Record<string, unknown>> {
  const { project, item, run } = context;
  const remote = item.source === 'github' && item.number !== null && project.repo;
  const dir = git.workspaceDir(run.id);
  const prResult = actions.find(other => other.kind === 'pr' && other.status === 'done')?.result;
  switch (action.kind) {
    case 'code':
      return {};
    case 'reply': {
      const links = prResult?.url ? `PR：${prResult.url}` : '';
      const text = [String(action.payload.text ?? '').trim(), links].filter(Boolean).join('\n\n');
      if (!text) return { skipped: true };
      if (!remote) return { text };
      return { text, ...await github.comment(project.repo!, item.number!, text, github.marker(run.id, 'reply')) };
    }
    case 'label':
      if (remote) await github.addLabels(project.repo!, item.number!, action.payload.labels as string[]);
      return { labels: action.payload.labels };
    case 'close':
      if (remote) await github.closeIssue(project.repo!, item.number!, action.payload.reason === 'completed' ? 'completed' : 'not_planned');
      await setItemState(item.id, 'closed');
      return {};
    case 'pr': {
      const result = run.result!;
      const head = await git.commit(dir, result.commitMessage);
      await patchRun(run.id, { head_sha: head });
      await git.push(project, dir, run.branch!, { force: true });
      if (!project.repo) return { branch: run.branch, sha: head };
      const refs = item.source === 'github' && item.number ? `\n\nRefs #${item.number}` : '';
      const opened = await github.openPullRequest(project.repo, { branch: run.branch!, base: project.baseBranch, title: result.prTitle,
        body: `${result.prBody}${refs}\n\n${github.marker(run.id, 'pr')}` });
      if (run.round > 1 && actions.some(other => other.kind === 'reply' && other.status === 'done')) {
        const updateNote = `已根据最新反馈更新 PR（第 ${run.round} 轮，提交 \`${head.slice(0, 7)}\`）：\n\n${result.summary}`;
        await github.comment(project.repo, opened.number, updateNote, github.marker(run.id, `pr-update-r${run.round}`)).catch(() => undefined);
      }
      return { ...opened, sha: head };
    }
    case 'merge': {
      if (!project.repo) {
        await git.push(project, dir, project.baseBranch);
        return { sha: run.headSha };
      }
      const number = Number(action.payload.number ?? prResult?.number);
      const pull = await github.pullRequest(project.repo, number);
      if (pull.merged) return { number, sha: pull.mergeSha };
      await waitForChecks(context, project.repo, pull.headSha);
      return { number, ...await github.mergePullRequest(project.repo, number, project.settings.mergeMethod, pull.headSha) };
    }
    case 'release': {
      const sha = String(actions.find(other => other.kind === 'merge' && other.status === 'done')?.result?.sha ?? run.headSha);
      const tag = `${project.settings.tagPrefix}${prResult?.number ? `pr-${prResult.number}` : sha.slice(0, 7)}`;
      if (!project.repo) {
        await git.pushTag(project, dir, tag, sha);
        return { tag };
      }
      return { tag, ...await github.createRelease(project.repo, tag, sha, run.result?.summary ?? '') };
    }
  }
}

async function sleepAbortable(ms: number, signal: AbortSignal) {
  if (signal.aborted) throw new Error('已停止');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(new Error('已停止')); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitForChecks(context: Context, repo: string, sha: string) {
  const deadline = Date.now() + minutes(45);
  const noneGraceMs = 30_000;
  let announced = false;
  let firstNoneAt: number | null = null;
  for (;;) {
    if (context.signal.aborted) throw new Error('已停止');
    const check = await github.checkState(repo, sha);
    if (check.state === 'success') return;
    if (check.state === 'none') {
      firstNoneAt ??= Date.now();
      if (Date.now() - firstNoneAt >= noneGraceMs) return;
      await sleepAbortable(10_000, context.signal);
      continue;
    }
    firstNoneAt = null;
    if (check.state === 'failure') throw new CiFailureError(check.failures);
    if (!announced) { await record(context.run.id, 'note', { kind: 'ci', message: '等待 CI 检查完成' }); announced = true; }
    if (Date.now() > deadline) throw new Error('等待 CI 超过 45 分钟');
    await sleepAbortable(15_000, context.signal);
  }
}

interface ProfileMemory { content: string; evidence: string }
interface ProfileDraft { brief: string; rules: string; memories: ProfileMemory[]; changes: string[]; summary: string }

function toProfile(raw: Record<string, any>): ProfileDraft | null {
  const brief = nullableText(raw.brief);
  const rules = typeof raw.rules === 'string' ? raw.rules.trim() : '';
  if (!brief && !rules) return null;
  const memories: ProfileMemory[] = Array.isArray(raw.memories)
    ? raw.memories.map((entry: any) => typeof entry === 'string'
      ? { content: entry.trim(), evidence: '' }
      : { content: String(entry?.content ?? '').trim(), evidence: String(entry?.evidence ?? '').trim() })
      .filter(entry => entry.content)
    : [];
  return {
    brief: brief ?? '',
    rules,
    memories,
    changes: strings(raw.changes),
    summary: nullableText(raw.summary) ?? '已完成项目深度分析。',
  };
}

function profileMarkdown(profile: ProfileDraft) {
  const mem = profile.memories.map(entry => `- ${entry.content}${entry.evidence ? `（依据：${entry.evidence}）` : ''}`).join('\n');
  return [
    `# 项目画像草案\n`,
    `## 摘要\n\n${profile.summary}\n`,
    `## 项目说明（brief）\n\n${profile.brief || '（空）'}\n`,
    `## 项目规则（rules）\n\n${profile.rules || '（空）'}\n`,
    `## 专有记忆（memories）\n\n${mem || '（无）'}\n`,
  ].join('\n');
}

function formatProfileMemory(entry: ProfileMemory) {
  return entry.evidence && !entry.content.includes(entry.evidence) ? `${entry.content}（依据：${entry.evidence}）` : entry.content;
}

function emptyWorkResult(summary: string): WorkResult {
  return { summary, commitMessage: '', prTitle: '', prBody: '', reply: '', verify: [], environment: [], blocked: null, memory: [] };
}

async function analyze(context: Context): Promise<Step> {
  if (context.item.kind === 'consolidate') return consolidate(context);
  await enter(context, 'analyze');
  const dir = await workspace(context);
  await record(context.run.id, 'note', { kind: 'info', message: '正在采集 Git 提交历史与 GitHub 维护记录…' });
  const [gitReport, ghReport, existingMemories] = await Promise.all([
    git.archaeology(dir),
    context.project.repo ? github.archaeology(context.project.repo).catch(() => '') : Promise.resolve(''),
    listMemories(context.project.id),
  ]);
  const existingPinned = existingMemories.filter(m => m.pinned).map(m => `- ${m.content}`).join('\n');
  const existingLearned = existingMemories.filter(m => !m.pinned).map(m => `- ${m.content}`).join('\n');
  const doc = [
    `# 项目深度摸底线索：${context.project.name}\n`,
    `- 仓库：${context.project.repo ?? context.project.localPath}`,
    `- 基础分支：${context.project.baseBranch}\n`,
    context.project.brief.trim() ? `## 现有项目说明（如已有维护者手写意图请保留并完善）\n\n${context.project.brief.trim()}\n` : '',
    context.project.rules.trim() ? `## 现有项目规则\n\n${context.project.rules.trim()}\n` : '',
    existingPinned ? `## 维护者已置顶的前置记忆（权威事实）\n\n${existingPinned}\n` : '',
    existingLearned ? `## 已有学到的记忆\n\n${existingLearned}\n` : '',
    gitReport ? `## Git 演化历史\n\n${gitReport}\n` : '',
    ghReport ? `## GitHub 维护记录\n\n${ghReport}\n` : '',
  ].filter(Boolean).join('\n');

  await mkdir(path.join(dir, '.autoship'), { recursive: true });
  await writeFile(path.join(dir, '.autoship', 'archaeology.md'), doc);
  const kept = path.join(git.runDir(context.run.id), 'instructions');
  await mkdir(kept, { recursive: true });
  await writeFile(path.join(kept, 'analyze.md'), doc);

  const { triage: cfg } = context.project.settings;
  await patchRun(context.run.id, { agent: cfg.agent, provider_id: cfg.model.providerId, model: cfg.model.model || null });
  const outcome = await askForJson(context, {
    runId: context.run.id, role: 'analyze', label: '深度分析', readOnly: true, agent: cfg.agent, choice: cfg.model,
    execution: context.project.settings.execution, ...await sandbox(context, context.project.settings.execution),
    workspace: dir, system: analyzeSystem(context.project), env: await env(context.project),
    signal: context.signal, timeoutMs: minutes(30),
  }, analyzePrompt, toProfile, () => git.discardChanges(dir, context.run.baseSha!))
    .catch((error: Error) => { throw new Error(`项目深度分析失败：${error.message}`); });
  if (outcome.aborted) return 'stop';
  const draft = outcome.value;
  if (!draft) throw new Error('agent 没有给出有效的项目分析结果');
  await writeFile(path.join(git.runDir(context.run.id), 'draft-profile.json'), JSON.stringify(draft, null, 2));
  await record(context.run.id, 'note', { kind: 'info', message: `第 1 轮深度分析完成：提炼出 ${draft.memories.length} 条记忆，进入第 2 轮交叉核查。${draft.summary}` });
  await patchRunningRun(context.run.id, { phase: 'review' });
  return 'next';
}

async function reviewProfile(context: Context): Promise<Step> {
  await enter(context, 'review');
  const dir = await workspace(context);
  const draftRaw = await git.readText(path.join(git.runDir(context.run.id), 'draft-profile.json'));
  const draftParsed = parseJson(draftRaw);
  const draft = draftParsed ? toProfile(draftParsed) : null;
  if (!draft) {
    await patchRunningRun(context.run.id, { phase: 'analyze' });
    return 'next';
  }
  const archBackup = await git.readText(path.join(git.runDir(context.run.id), 'instructions', 'analyze.md'));
  await mkdir(path.join(dir, '.autoship'), { recursive: true });
  if (archBackup) await writeFile(path.join(dir, '.autoship', 'archaeology.md'), archBackup);
  const draftMd = profileMarkdown(draft);
  await writeFile(path.join(dir, '.autoship', 'draft-profile.md'), draftMd);
  await writeFile(path.join(git.runDir(context.run.id), 'instructions', 'review.md'), draftMd);

  const { triage: cfg } = context.project.settings;
  let finalProfile = draft;
  const outcome = await askForJson(context, {
    runId: context.run.id, role: 'review', label: '交叉审查', readOnly: true, agent: cfg.agent, choice: cfg.model,
    execution: context.project.settings.execution, ...await sandbox(context, context.project.settings.execution),
    workspace: dir, system: reviewProfileSystem(context.project), env: await env(context.project),
    signal: context.signal, timeoutMs: minutes(30),
  }, reviewProfilePrompt, toProfile, () => git.discardChanges(dir, context.run.baseSha!))
    .catch((error: Error) => {
      void record(context.run.id, 'note', { kind: 'info', message: `交叉审查会话异常（${error.message}），采用第 1 轮分析结果` });
      return { aborted: false as const, value: null, sessionId: null };
    });
  if (outcome.aborted) return 'stop';
  if (outcome.value) finalProfile = outcome.value;

  await updateProject(context.project.id, {
    ...(finalProfile.brief ? { brief: finalProfile.brief } : {}),
    ...(finalProfile.rules ? { rules: finalProfile.rules } : {}),
  });
  await replaceLearnedMemories(context.project.id, finalProfile.memories.map(formatProfileMemory), context.run.id);
  const summaryLines = [
    finalProfile.summary,
    `已自动写入项目说明、项目规则与 ${finalProfile.memories.length} 条项目记忆（均可直接编辑与审查）。`,
    ...(finalProfile.changes.length ? [`交叉审查修正：${finalProfile.changes.join('；')}`] : []),
  ].join('\n\n');
  await patchRunningRun(context.run.id, { result: emptyWorkResult(summaryLines), phase: 'done' });
  await record(context.run.id, 'note', { kind: 'info', message: `项目画像已自动落地：更新项目说明与规则，写入 ${finalProfile.memories.length} 条记忆。${finalProfile.changes.length ? `（审查修正 ${finalProfile.changes.length} 处）` : ''}` });
  return 'next';
}

async function consolidate(context: Context): Promise<Step> {
  await enter(context, 'analyze');
  const dir = await workspace(context);
  const [all, anchor] = await Promise.all([listMemories(context.project.id), lastEvolutionAnchor(context.project.id)]);
  const pinned = all.filter(m => m.pinned);
  const learned = all.filter(m => !m.pinned);
  const commitRange = anchor?.baseSha ? `${anchor.baseSha}..HEAD` : null;
  const recentCommits = (commitRange ? await git.git(dir, ['log', '-n', '40', '--no-merges', '--date=short', '--pretty=format:%h %ad %an | %s', commitRange]).catch(() => '') : '')
    || await git.git(dir, ['log', '-n', '25', '--no-merges', '--date=short', '--pretty=format:%h %ad %an | %s']).catch(() => '');
  if (!learned.length && !recentCommits.trim()) {
    await patchRunningRun(context.run.id, { result: emptyWorkResult('暂无需要演进的记忆或新提交。'), phase: 'done' });
    return 'next';
  }
  const doc = [
    `# 项目认知演进与记忆整理：${context.project.name}\n`,
    context.project.brief.trim() ? `## 当前项目说明（brief）\n\n${context.project.brief.trim()}\n` : '',
    context.project.rules.trim() ? `## 当前项目规则（rules）\n\n${context.project.rules.trim()}\n` : '',
    pinned.length ? `## 前置记忆（由维护者置顶，不可删除，用于去重参考）\n\n${pinned.map(m => `- ${m.content}`).join('\n')}\n` : '',
    learned.length ? `## 当前学到的记忆（共 ${learned.length} 条）\n\n${learned.map((m, i) => `${i + 1}. ${m.content}`).join('\n')}\n` : '',
    recentCommits.trim() ? `## ${commitRange ? `自上次演进（${anchor!.baseSha!.slice(0, 7)}）以来的新提交` : '近期提交'}\n\n${recentCommits.split('\n').filter(Boolean).map(line => `- ${line}`).join('\n')}\n` : '',
  ].filter(Boolean).join('\n');
  await mkdir(path.join(dir, '.autoship'), { recursive: true });
  await writeFile(path.join(dir, '.autoship', 'consolidate.md'), doc);
  await mkdir(path.join(git.runDir(context.run.id), 'instructions'), { recursive: true });
  await writeFile(path.join(git.runDir(context.run.id), 'instructions', 'analyze.md'), doc);
  const { triage: cfg } = context.project.settings;
  await patchRun(context.run.id, { agent: cfg.agent, provider_id: cfg.model.providerId, model: cfg.model.model || null });
  const outcome = await askForJson(context, {
    runId: context.run.id, role: 'review', label: '认知演进', readOnly: true, agent: cfg.agent, choice: cfg.model,
    execution: context.project.settings.execution, ...await sandbox(context, context.project.settings.execution),
    workspace: dir, system: consolidateSystem(context.project), env: await env(context.project),
    signal: context.signal, timeoutMs: minutes(20),
  }, consolidatePrompt, raw => Array.isArray(raw.memories) ? {
    memories: strings(raw.memories),
    brief: nullableText(raw.brief),
    rules: nullableText(raw.rules),
    changes: strings(raw.changes),
    removed: strings(raw.removed),
    summary: nullableText(raw.summary) ?? '',
  } : null, () => git.discardChanges(dir, context.run.baseSha!))
    .catch((error: Error) => { throw new Error(`记忆整理失败：${error.message}`); });
  if (outcome.aborted) return 'stop';
  if (!outcome.value) throw new Error('agent 没有给出有效的记忆整理结果');
  await replaceLearnedMemories(context.project.id, outcome.value.memories, context.run.id);
  const projectPatch: Partial<Pick<Project, 'brief' | 'rules'>> = {};
  if (outcome.value.brief && outcome.value.brief !== context.project.brief.trim()) projectPatch.brief = outcome.value.brief;
  if (outcome.value.rules && outcome.value.rules !== context.project.rules.trim()) projectPatch.rules = outcome.value.rules;
  if (Object.keys(projectPatch).length) await updateProject(context.project.id, projectPatch);
  const evolvedParts = [
    `记忆 ${learned.length} 条 → ${outcome.value.memories.length} 条`,
    ...(projectPatch.brief ? ['同步更新项目说明'] : []),
    ...(projectPatch.rules ? ['晋升/更新项目规则'] : []),
  ];
  const msg = [
    `认知演进完成（${evolvedParts.join('，')}）。${outcome.value.summary}`,
    ...(outcome.value.changes.length ? [`演进项：\n${outcome.value.changes.map(c => `- ${c}`).join('\n')}`] : []),
    ...(outcome.value.removed.length ? [`已合并/淘汰：\n${outcome.value.removed.map(r => `- ${r}`).join('\n')}`] : []),
  ].join('\n\n');
  await patchRunningRun(context.run.id, { result: emptyWorkResult(msg), phase: 'done' });
  await record(context.run.id, 'note', { kind: 'info', message: `认知演进完成（${evolvedParts.join('，')}）。${outcome.value.summary}` });
  return 'next';
}

async function maybeReflect(context: Context) {
  if (context.run.replayOf || context.item.source === 'system') return;
  const actions = await listActions(context.run.id);
  const editedReplies = actions.filter(a => a.kind === 'reply' && typeof a.payload.originalText === 'string' && a.payload.originalText !== a.payload.text);
  const rejected = actions.filter(a => a.status === 'rejected');
  const failedSteps = context.run.steps.filter(s => s.verdict === 'fail');
  const hasCorrection = context.item.notes.length > 0 || rejected.length > 0 || editedReplies.length > 0 || context.run.round >= 2 || failedSteps.length > 0;
  if (!hasCorrection) return;
  const dir = git.workspaceDir(context.run.id);
  const hasRepo = await git.readText(path.join(dir, '.git', 'HEAD')).then(Boolean);
  if (!hasRepo) return;
  const events = await eventsAfter(context.run.id, 0);
  const failedCommands = events
    .filter(e => e.type === 'command' && e.data.exitCode !== undefined && e.data.exitCode !== 0)
    .map(e => `- \`${String(e.data.command)}\`（退出码 ${e.data.exitCode ?? '超时'}）：\n\`\`\`\n${tail(String(e.data.tail ?? ''), 1500)}\n\`\`\``);
  const rejectedText = rejected.map(a => {
    const detail = typeof a.payload.text === 'string' ? a.payload.text : typeof a.payload.plan === 'string' ? a.payload.plan : JSON.stringify(a.payload);
    return `- 拒绝了「${a.kind}」：${detail.slice(0, 800)}`;
  }).join('\n');
  const editedText = editedReplies.map(a => `原草稿：\n${String(a.payload.originalText)}\n\n维护者修改后发出：\n${String(a.payload.text)}`).join('\n\n---\n\n');
  const changedFiles = context.run.diff?.files.map(f => `- ${f.path} (+${f.added} -${f.removed})`).join('\n') ?? '';
  const doc = [
    `# 运行反思：${context.run.decision?.title ?? context.item.title}\n`,
    context.run.decision ? `## 初始判断\n\n- 动作：${context.run.decision.action}\n- 理由：${context.run.decision.reason}${context.run.decision.plan ? `\n- 计划：${context.run.decision.plan}` : ''}\n` : '',
    editedText ? `## 维护者改写了回复草稿（重点学习沟通语气与边界）\n\n${editedText}\n` : '',
    rejectedText ? `## 维护者拒绝的动作与原方案\n\n${rejectedText}\n` : '',
    context.item.notes.length ? `## 维护者补充 / 纠偏 / PR 评审意见\n\n${context.item.notes.map(n => `- ${n.at}：${n.body}`).join('\n')}\n` : '',
    failedCommands.length ? `## 过程中失败过的验证/环境命令（重点总结踩坑原因）\n\n${failedCommands.slice(-4).join('\n\n')}\n` : '',
    failedSteps.length ? `## 未通过的审查节点\n\n${failedSteps.map(s => `- ${s.name}（第 ${s.round} 轮）：${s.summary}\n${s.issues.map(i => `  - ${i}`).join('\n')}`).join('\n')}\n` : '',
    context.run.result?.summary ? `## 最终改动与解决方式（共 ${context.run.round} 轮）\n\n${context.run.result.summary}${changedFiles ? `\n\n改动文件：\n${changedFiles}` : ''}\n` : '',
    context.pinned.length ? `## 已有前置记忆\n\n${context.pinned.map(m => `- ${m}`).join('\n')}\n` : '',
    context.memories.length ? `## 已有学到的记忆\n\n${context.memories.map(m => `- ${m}`).join('\n')}\n` : '',
  ].filter(Boolean).join('\n');
  await mkdir(path.join(dir, '.autoship'), { recursive: true });
  await writeFile(path.join(dir, '.autoship', 'reflect.md'), doc);
  const { triage: cfg } = context.project.settings;
  const saved = await git.snapshot(dir);
  const outcome = await askForJson(context, {
    runId: context.run.id, role: 'reflect', label: '反思沉淀', readOnly: true, agent: cfg.agent, choice: cfg.model,
    execution: context.project.settings.execution, ...await sandbox(context, context.project.settings.execution),
    workspace: dir, system: reflectSystem(context.project), env: await env(context.project),
    signal: context.signal, timeoutMs: minutes(10),
  }, reflectPrompt, raw => Array.isArray(raw.memories) ? strings(raw.memories) : null, () => git.restore(dir, saved)).catch(() => null);
  if (!outcome || outcome.aborted || !outcome.value?.length) return;
  for (const memory of outcome.value.slice(0, 3)) await addMemory(context.project.id, memory, context.run.id, false);
  await record(context.run.id, 'note', { kind: 'info', message: `从本次纠偏与返工中沉淀了 ${Math.min(3, outcome.value.length)} 条项目记忆` });
}

async function finish(context: Context): Promise<Step> {
  for (const memory of context.run.result?.memory ?? []) await addMemory(context.project.id, memory, context.run.id);
  await maybeReflect(context).catch(() => undefined);
  if ((context.item.source === 'manual' || context.item.source === 'system') && !context.run.replayOf) await setItemState(context.item.id, 'closed');
  if (!await patchRunningRun(context.run.id, { status: 'done', waiting: null, error: null, finished_at: new Date(), lease_owner: null, lease_until: null })) return 'stop';
  await record(context.run.id, 'phase', { phase: 'done' });
  void notifyRun(context.run.id);
  await writeBundle(context.run.id).catch(error => record(context.run.id, 'note', { kind: 'bundle', message: `导出记录失败：${error.message}` }));
  if (context.item.kind !== 'consolidate' && !context.run.replayOf && await shouldAutoConsolidate(context.project.id).catch(() => false)) {
    const project = await getProject(context.project.id);
    if (project && !project.paused) {
      const triggered = await triggerSystemRun(project, 'consolidate', '自动整理项目记忆', '学到的记忆已积累较多，由 agent 核对代码库去重与清理过时记忆。');
      if (!triggered.reused) touched(triggered.runId, project.id);
    }
  }
  return 'stop';
}
