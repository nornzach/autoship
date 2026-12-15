import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {
  AgentId, AgentStatus, ChannelKind, FlowStep, Job, LiveEvent, ModelChoice, Policy, Project, ProjectDraft, ProjectSettings, Protocol, RunDetail, Settings,
} from '../../../packages/contracts/src/index.js';
import { channelKinds, notifyEvents, protocols, stepPoints, workbenchImage } from '../../../packages/contracts/src/index.js';
import { githubRepository, imageReference, workspaceSchema } from '../../../packages/contracts/src/workspace.js';
import { environmentChatSchema } from '../../../packages/contracts/src/environment.js';
import { executionProject, regressionChecks } from './acceptance.js';
import { adapter, adapters, agentIds, hostVersion, installOnHost } from './agents.js';
import { authenticated, checkPassword, closeSession, initialized, openSession, revokeOtherSessions, setPassword } from './auth.js';
import { composeBrief } from './brief.js';
import { writeBundle } from './bundle.js';
import { exec, rows } from './db.js';
import { detect } from './detect.js';
import { draftEnvironment } from './environment.js';
import { buildWorkbench, cleanupProjectDocker, imageExists } from './docker.js';
import { bus, eventsAfter, record, touched } from './events.js';
import { stopRun, waitRunStop } from './flow.js';
import { cleanupProjectFiles, runDir } from './git.js';
import * as github from './github.js';
import { monitor } from './monitor.js';
import { defaultPublicUrl, sendTest } from './notify.js';
import { seal } from './secrets.js';
import {
  addMemory, addNote, cancelRun, createManualItem, createSystemItem, defaultSettings, createProject, createRun, deleteChannel, deleteMemory, deleteProject, deleteProvider, getAction,
  getChannel, getItem, getProject, latestOnboardingRun, listChannels, saveChannel,
  getProvider, getRun, getSetting, getSnapshot, listActions, listInbox, listMemories, listProjects, listProviders, listSessions, patchRun, patchRunningRun,
  refreshSnapshot, resolveAction, retryFailedActions, sameProjectSource, saveProvider, setSetting, triggerSystemRun, updateMemory, updateProject, verifiedCombos,
} from './store.js';
import type { ChannelInput, ProviderInput } from './store.js';
import { syncProject } from './worker.js';

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const fail = (status: number, message: string): never => { throw new HttpError(status, message); };
const need = <T>(value: T | null | undefined, message = '不存在'): T => value ?? fail(404, message);
const text = (value: unknown, name: string, max = 100_000) => {
  if (typeof value !== 'string' || !value.trim()) fail(400, `${name}不能为空`);
  if ((value as string).length > max) fail(400, `${name}太长`);
  return (value as string).trim();
};

const jobs = new Map<string, Job>();
function startJob(key: string, title: string, work: (log: (text: string) => void) => Promise<void>) {
  for (const existing of jobs.values()) {
    if (existing.key === key && existing.status === 'running') return existing;
  }
  const job: Job = { id: randomUUID(), key, title, status: 'running', log: '', startedAt: new Date().toISOString(), finishedAt: null };
  jobs.set(job.id, job);
  const log = (chunk: string) => { job.log = (job.log + chunk).slice(-200_000); };
  const cleanup = () => { job.finishedAt = new Date().toISOString(); setTimeout(() => jobs.delete(job.id), 10 * 60_000).unref(); };
  work(log).then(() => { job.status = 'done'; cleanup(); }, error => { job.status = 'failed'; log(`\n${error instanceof Error ? error.message : error}\n`); cleanup(); });
  return job;
}

function validModel(choice: unknown): ModelChoice {
  const value = choice as ModelChoice;
  return { providerId: typeof value?.providerId === 'string' && value.providerId ? value.providerId : null, model: typeof value?.model === 'string' ? value.model.trim() : '' };
}

function projectSource(body: Partial<ProjectDraft>, previous?: Project) {
  let repo = body.repo?.trim() || null;
  let localPath = body.localPath?.trim() || null;
  if (body.repo === undefined && !localPath) repo = previous?.repo ?? null;
  if (body.localPath === undefined && !repo) localPath = previous?.localPath ?? null;
  if (Boolean(repo) === Boolean(localPath)) fail(400, '请选择一个项目来源：GitHub 仓库或本地目录');
  if (repo) {
    const parsed = githubRepository.safeParse(repo);
    if (!parsed.success) return fail(400, parsed.error.issues[0]!.message);
    repo = parsed.data;
  }
  return { repo, localPath };
}

function validFlow(input: unknown[]): FlowStep[] {
  const ids = new Set<string>();
  return input.map((entry, index) => {
    const raw = entry as Partial<FlowStep>;
    const name = text(raw?.name, `第 ${index + 1} 个节点的名称`, 60);
    const at = stepPoints.find(point => point === raw?.at) ?? fail(400, `节点「${name}」的位置不正确`);
    const id = typeof raw.id === 'string' && raw.id ? raw.id : randomUUID();
    if (ids.has(id)) fail(400, `节点「${name}」和另一节点共用了 ID，请为它分配独立 ID`);
    ids.add(id);
    return {
      id,
      name, at, instruction: text(raw.instruction, `节点「${name}」的要求`, 20_000),
      edit: (at === 'after_work' || at === 'after_verify') && Boolean(raw.edit), enabled: raw.enabled !== false,
      agent: agentIds.find(id => id === raw.agent) ?? null, model: validModel(raw.model),
    };
  });
}

function validSettings(input: unknown, current: ProjectSettings): ProjectSettings {
  const value = input as Partial<ProjectSettings>;
  const image = typeof value.image === 'string' ? imageReference.safeParse(value.image.trim() || workbenchImage) : null;
  if (image && !image.success) fail(400, image.error.issues[0]!.message);
  const parsed = value.workspace == null ? null : workspaceSchema.safeParse(value.workspace);
  if (parsed && !parsed.success) fail(400, `工作区配置不正确：${parsed.error.issues.map(issue => `${issue.path.join('.')} ${issue.message}`).join('；')}`);
  const workspace = value.workspace === undefined ? current.workspace : parsed?.data ?? null;
  const verifyExecution = Object.keys(workspace?.services ?? {}).length ? 'docker'
    : value.verifyExecution === 'docker' || value.verifyExecution === 'host' ? value.verifyExecution : current.verifyExecution;
  const agents = { ...current.coding.agents };
  for (const id of agentIds) {
    const entry = value.coding?.agents?.[id];
    if (entry) agents[id] = { enabled: Boolean(entry.enabled), model: validModel(entry.model) };
  }
  const coding = { default: agentIds.includes(value.coding?.default as AgentId) ? value.coding!.default : current.coding.default, agents };
  if (!coding.agents[coding.default]?.enabled) coding.agents[coding.default] = { ...coding.agents[coding.default]!, enabled: true };
  return {
    ...current,
    ...(value.workspace !== undefined ? { workspace } : {}),
    ...(value.execution === 'docker' || value.execution === 'host' ? { execution: value.execution } : {}),
    verifyExecution,
    ...(image?.success ? { image: image.data } : {}),
    coding,
    ...(value.triage ? { triage: { agent: agentIds.includes(value.triage.agent) ? value.triage.agent : current.triage.agent, model: validModel(value.triage.model) } } : {}),
    ...(Array.isArray(value.flow) ? { flow: validFlow(value.flow) } : {}),
    ...(typeof value.environment === 'string' ? { environment: value.environment.length > 20_000 ? fail(400, '环境初始化脚本太长') : value.environment.trim() } : {}),
    ...(typeof value.verifyScript === 'string' ? { verifyScript: value.verifyScript.length > 20_000 ? fail(400, '独立验收脚本太长') : value.verifyScript.trim() } : {}),
    ...(typeof value.language === 'string' && value.language.trim() ? { language: value.language.trim() } : {}),
    ...(value.watch ? { watch: { issues: Boolean(value.watch.issues), pulls: Boolean(value.watch.pulls),
      labels: (value.watch.labels ?? []).map(String).map(label => label.trim()).filter(Boolean), since: value.watch.since === 'all' ? 'all' : 'connected' } } : {}),
    ...(['squash', 'merge', 'rebase'].includes(value.mergeMethod as string) ? { mergeMethod: value.mergeMethod! } : {}),
  };
}

function validPolicy(input: unknown, current: Policy): Policy {
  const value = input as Partial<Policy>;
  const levels = { ...current.levels };
  for (const kind of Object.keys(levels) as (keyof Policy['levels'])[]) {
    const level = value.levels?.[kind];
    if (level === 'auto' || level === 'ask' || level === 'off') levels[kind] = level;
  }
  return {
    levels,
    codeTrustedOnly: typeof value.codeTrustedOnly === 'boolean' ? value.codeTrustedOnly : current.codeTrustedOnly,
    askOnHighRisk: typeof value.askOnHighRisk === 'boolean' ? value.askOnHighRisk : current.askOnHighRisk,
    askBeforeReplyingStrangers: typeof value.askBeforeReplyingStrangers === 'boolean' ? value.askBeforeReplyingStrangers : current.askBeforeReplyingStrangers,
  };
}

function validChannel(body: any, existing: { kind: ChannelKind; secrets: string[] } | null): ChannelInput {
  const kind = existing?.kind ?? (Object.keys(channelKinds) as ChannelKind[]).find(candidate => candidate === body?.kind) ?? fail(400, '不支持这种通知渠道');
  const config: Record<string, string> = {};
  for (const field of channelKinds[kind].fields) {
    const value = typeof body?.config?.[field.key] === 'string' ? body.config[field.key].trim() : '';
    if (!value && !field.optional && !(field.secret && existing?.secrets.includes(field.key))) fail(400, `填写${field.label}`);
    if (value && field.type === 'url' && !/^https?:\/\/[^\s]+$/.test(value)) fail(400, `${field.label}不是合法地址`);
    config[field.key] = value;
  }
  return {
    kind, name: text(body?.name, '名称', 100), config, enabled: body?.enabled !== false,
    events: Array.isArray(body?.events) ? notifyEvents.map(event => event.id).filter(id => body.events.includes(id)) : notifyEvents.filter(event => event.initial).map(event => event.id),
  };
}

function validProvider(body: any): ProviderInput {
  const protocol = protocols.find(candidate => candidate === body?.protocol) ?? fail(400, '协议不正确');
  const baseUrl = text(body?.baseUrl, 'Base URL', 500);
  let parsed: URL;
  try { parsed = new URL(baseUrl); } catch { fail(400, 'Base URL 不是合法地址'); }
  if (parsed!.protocol !== 'http:' && parsed!.protocol !== 'https:') fail(400, 'Base URL 要以 http:// 或 https:// 开头');
  return {
    name: text(body?.name, '名称', 100), protocol: protocol as Protocol, baseUrl,
    models: Array.isArray(body?.models) ? body.models.map(String) : [], ...(typeof body?.apiKey === 'string' && body.apiKey.trim() ? { apiKey: body.apiKey.trim() } : {}),
  };
}

async function probe(provider: NonNullable<Awaited<ReturnType<typeof getProvider>>>, model: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  let url: string, body: unknown;
  if (provider.protocol === 'anthropic-messages') {
    Object.assign(headers, { 'x-api-key': provider.apiKey, authorization: `Bearer ${provider.apiKey}`, 'anthropic-version': '2023-06-01' });
    url = `${provider.baseUrl}/v1/messages`;
    body = { model, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with OK.' }] };
  } else if (provider.protocol === 'openai-responses') {
    headers.authorization = `Bearer ${provider.apiKey}`;
    url = `${provider.baseUrl}/responses`;
    body = { model, max_output_tokens: 16, input: 'Reply with OK.' };
  } else {
    headers.authorization = `Bearer ${provider.apiKey}`;
    url = `${provider.baseUrl}/chat/completions`;
    body = { model, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with OK.' }] };
  }
  const started = Date.now();
  const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
  const payload = await response.text();
  if (!response.ok) return { ok: false, message: `HTTP ${response.status}：${payload.slice(0, 400)}` };
  return { ok: true, message: `${Date.now() - started} ms · ${payload.slice(0, 160)}` };
}

async function remoteModels(provider: { protocol: Protocol; baseUrl: string; apiKey: string }) {
  const baseUrl = provider.baseUrl.trim().replace(/\/+$/, '');
  const anthropic = provider.protocol === 'anthropic-messages';
  const response = await fetch(anthropic ? `${baseUrl}/v1/models` : `${baseUrl}/models`, {
    headers: anthropic ? { 'x-api-key': provider.apiKey, authorization: `Bearer ${provider.apiKey}`, 'anthropic-version': '2023-06-01' } : { authorization: `Bearer ${provider.apiKey}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) fail(502, `获取模型列表失败：HTTP ${response.status}`);
  const payload = await response.json() as { data?: { id: string }[]; models?: { name?: string; id?: string }[] };
  return (payload.data ?? payload.models ?? []).map(model => String((model as any).id ?? (model as any).name)).filter(Boolean).sort();
}

async function canAutoOnboard(project: Project) {
  const { execution, triage, image } = project.settings;
  if (execution === 'docker') {
    if (!triage.model.providerId || !triage.model.model) return false;
    return imageExists(image);
  }
  return Boolean(await hostVersion(adapter(triage.agent)));
}

async function agentStatuses(): Promise<AgentStatus[]> {
  const [built, combos] = await Promise.all([imageExists(workbenchImage), verifiedCombos()]);
  return Promise.all(agentIds.map(async id => {
    const agent = adapters[id];
    const host = await hostVersion(agent);
    return {
      id, name: agent.name, protocols: agent.protocols,
      host: { installed: Boolean(host), version: host?.version ?? null, path: host?.path ?? null, managed: host?.managed ?? false },
      image: { name: workbenchImage, built },
      verified: combos.filter(combo => combo.agent === id).map(combo => ({ providerId: combo.provider_id, model: combo.model ?? '', execution: combo.execution as 'docker' | 'host' })),
    };
  }));
}

async function settings(): Promise<Settings> {
  const setting = await getSetting<github.GithubSetting>('github', { mode: 'gh' });
  const login = await github.login().catch(() => null);
  return {
    github: { mode: setting.mode, hasToken: Boolean(setting.token), login },
    maxConcurrentRuns: await getSetting('maxConcurrentRuns', 3),
    maxRunCostUsd: await getSetting<number | null>('maxRunCostUsd', null),
    maxDailyCostUsd: await getSetting<number | null>('maxDailyCostUsd', null),
    gitAuthor: await getSetting('gitAuthor', { name: 'autoship', email: 'autoship@users.noreply.github.com' }),
    publicUrl: await getSetting('publicUrl', ''),
    defaultPublicUrl: defaultPublicUrl(),
  };
}

async function runDetail(id: string): Promise<RunDetail> {
  const run = need(await getRun(id), '运行不存在');
  const [item, actions, sessions, snapshot, replays] = await Promise.all([getItem(run.itemId), listActions(id), listSessions(id), getSnapshot(id),
    rows('SELECT id, agent, model, status, verify, round, usage_stats, diff, created_at, updated_at, finished_at FROM runs WHERE replay_of = ? ORDER BY created_at', [id])]);
  const found = need(item, '条目不存在');
  const settings = snapshot.project.settings;
  return {
    run, item: found, actions, sessions, flow: settings.flow, brief: composeBrief(run, found, actions),
    verification: { execution: run.verify?.execution ?? executionProject(snapshot.project, found).settings.verifyExecution, image: settings.image, services: Object.entries(settings.workspace?.services ?? {}).map(([name, spec]) => ({ name, image: spec.image })) },
    replays: replays.map(replay => {
      const start = new Date(replay.created_at).getTime();
      const end = new Date(replay.finished_at ?? replay.updated_at).getTime();
      return {
        id: replay.id, agent: replay.agent, model: replay.model, status: replay.status, passed: replay.verify ? Boolean(replay.verify.passed) : null,
        round: Number(replay.round ?? 0), usage: replay.usage_stats, diff: replay.diff ?? null, elapsedMs: Math.max(0, end - start),
      };
    }),
  };
}

async function startAcceptance(project: Project) {
  if (!project.settings.verifyScript.trim()) fail(400, '请在项目设置填写并保存独立验收脚本');
  const itemId = await createSystemItem(project.id, 'acceptance', '项目验收试跑', '仅对项目基础分支与锁定依赖执行已保存的验收脚本，不调用 agent，不交付。');
  const runId = await createRun(project, itemId, { phase: 'verify' });
  touched(runId, project.id);
  return { runId };
}

function stream(request: FastifyRequest<{ Querystring: { runId?: string } }>, reply: FastifyReply) {
  const runId = request.query?.runId?.trim() || null;
  reply.hijack();
  reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  reply.raw.write(': connected\n\n');
  const send = (event: LiveEvent) => {
    if (runId) {
      if (event.runId !== runId) return;
    } else if (event.kind === 'delta' || event.kind === 'event' && !['action', 'phase', 'session', 'note', 'error'].includes(event.event.type)) {
      return;
    }
    if (!reply.raw.destroyed) reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  const ping = setInterval(() => { if (!reply.raw.destroyed) reply.raw.write(': ping\n\n'); }, 20_000);
  bus.on('live', send);
  request.raw.on('close', () => { clearInterval(ping); bus.off('live', send); });
}

export function registerApi(app: FastifyInstance) {
  app.setErrorHandler((error: Error & { statusCode?: number; code?: string }, _request, reply) => {
    const status = error instanceof HttpError ? error.status : error.statusCode ?? 500;
    if (status >= 500) {
      console.error(error);
      const message = error instanceof HttpError ? error.message
        : error.code?.startsWith('ER_') || error.code === 'ECONNREFUSED' ? '数据库暂时不可用，请检查 MySQL 连接后重试'
        : '服务处理请求时出错，请稍后重试';
      return reply.code(status).send({ error: message });
    }
    reply.code(status).send({ error: error.message });
  });

  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/') || request.url.startsWith('/api/auth/')) return;
    if (!await authenticated(request)) return reply.code(401).send({ error: '请先登录' });
  });

  app.get('/api/auth/state', async request => ({ initialized: await initialized(), authenticated: await authenticated(request) }));
  app.post('/api/auth/setup', async (request, reply) => {
    if (await initialized()) fail(409, '已经设置过密码');
    const password = text((request.body as any)?.password, '密码', 200);
    if (password.length < 8) fail(400, '密码至少 8 位');
    await setPassword(password);
    await openSession(request, reply);
    return { ok: true };
  });
  const loginFailures = new Map<string, { count: number; strikes: number; until: number; updatedAt: number }>();
  const globalLoginFailures: number[] = [];
  let globalLoginLockUntil = 0;
  const maxIpAttempts = Math.max(3, Number(process.env.AUTOSHIP_LOGIN_MAX_ATTEMPTS ?? 10) || 10);
  const maxGlobalAttempts = Math.max(maxIpAttempts, Number(process.env.AUTOSHIP_LOGIN_GLOBAL_MAX ?? 25) || 25);
  const globalWindowMs = 10 * 60_000;
  const lockoutDurationsMs = [5 * 60_000, 15 * 60_000, 60 * 60_000];

  app.post('/api/auth/login', async (request, reply) => {
    const now = Date.now();
    if (globalLoginLockUntil > now) {
      const waitSec = Math.max(1, Math.ceil((globalLoginLockUntil - now) / 1000));
      reply.header('retry-after', String(waitSec));
      fail(429, `系统检测到高频登录异常，已临时保护锁定，请 ${Math.ceil(waitSec / 60)} 分钟后再试`);
    }
    const ip = request.ip;
    const state = loginFailures.get(ip);
    if (state && state.until > now) {
      const waitSec = Math.max(1, Math.ceil((state.until - now) / 1000));
      reply.header('retry-after', String(waitSec));
      fail(429, `密码错误次数过多，请 ${Math.ceil(waitSec / 60)} 分钟后再试`);
    }
    if (!await checkPassword(String((request.body as any)?.password ?? ''))) {
      // 防止海量源 IP 撑爆内存
      if (loginFailures.size >= 10_000) {
        for (const [k, v] of loginFailures) {
          if (v.until <= now && now - v.updatedAt > 60 * 60_000) loginFailures.delete(k);
        }
      }
      const expired = Boolean(state && state.until !== 0 && state.until <= now);
      const count = (expired ? 0 : state?.count ?? 0) + 1;
      const prevStrikes = state?.strikes ?? 0;
      let strikes = prevStrikes;
      let until = 0;
      if (count >= maxIpAttempts) {
        strikes = prevStrikes + 1;
        const duration = lockoutDurationsMs[Math.min(strikes - 1, lockoutDurationsMs.length - 1)]!;
        until = now + duration;
      }
      loginFailures.set(ip, { count, strikes, until, updatedAt: now });

      // 全局分布式爆破熔断（防跨 IP 僵尸网络撞库单口令）
      while (globalLoginFailures.length > 0 && now - globalLoginFailures[0]! > globalWindowMs) {
        globalLoginFailures.shift();
      }
      globalLoginFailures.push(now);
      if (globalLoginFailures.length >= maxGlobalAttempts) {
        globalLoginLockUntil = now + 15 * 60_000;
        globalLoginFailures.length = 0;
      }
      fail(401, '密码不对');
    }
    loginFailures.delete(ip);
    globalLoginFailures.length = 0;
    await openSession(request, reply);
    return { ok: true };
  });
  app.post('/api/auth/logout', async (request, reply) => {
    await closeSession(request, reply);
    return { ok: true };
  });

  app.get('/api/stream', stream);
  app.get('/api/monitor', async () => monitor());
  app.get<{ Querystring: { projectId?: string; q?: string; limit?: string } }>('/api/inbox', async request => listInbox({
    ...(request.query.projectId ? { projectId: request.query.projectId } : {}),
    ...(request.query.q ? { q: request.query.q } : {}),
    ...(request.query.limit ? { limit: Number(request.query.limit) } : {}),
  }));

  app.get('/api/projects', async () => listProjects());
  app.post('/api/projects/detect', async request => {
    const body = request.body as { repo?: string; localPath?: string };
    return detect(projectSource(body ?? {}));
  });
  app.post('/api/projects/environment-draft', async (request, reply) => {
    const parsed = environmentChatSchema.safeParse(request.body);
    if (!parsed.success) return fail(400, parsed.error.issues.map(issue => `${issue.path.join('.')} ${issue.message}`).join('；'));
    const disconnect = new AbortController();
    const abort = () => disconnect.abort();
    reply.raw.once('close', abort);
    try { return await draftEnvironment(parsed.data, disconnect.signal); }
    finally { reply.raw.off('close', abort); }
  });
  app.post('/api/projects', async request => {
    const body = request.body as ProjectDraft & { settings?: Partial<ProjectSettings> };
    const name = text(body?.name, '项目名称', 100);
    const source = projectSource(body);
    const base = validSettings(body.settings ?? {}, defaultSettings());
    const id = await createProject({
      name, ...source, baseBranch: text(body.baseBranch, '基础分支', 200),
      brief: typeof body.brief === 'string' ? body.brief : '',
    }, base).catch((error: Error) => { if (error.message.includes('Duplicate')) fail(409, '项目名称已存在'); throw error; });
    const created = (await getProject(id))!;
    let onboardingRunId: string | null = null;
    if (await canAutoOnboard(created)) {
      const onboard = await triggerSystemRun(created, 'onboarding', '项目历史深度分析与初始化', '自动分析仓库 Git 历史、维护记录、代码架构与习惯，生成项目说明、规则与专有记忆。');
      touched(onboard.runId, created.id);
      onboardingRunId = onboard.runId;
    }
    if (created.repo) void syncProject(created.id).catch(error => request.log.warn({ err: error }, '创建后拉取 GitHub 失败'));
    return { ...created, onboardingRunId };
  });
  app.get<{ Params: { id: string } }>('/api/projects/:id', async request => need(await getProject(request.params.id), '项目不存在'));
  app.post<{ Params: { id: string } }>('/api/projects/:id/verify', async request =>
    startAcceptance(need(await getProject(request.params.id), '项目不存在')));
  app.get<{ Params: { id: string } }>('/api/projects/:id/onboarding', async request => {
    need(await getProject(request.params.id), '项目不存在');
    return latestOnboardingRun(request.params.id);
  });
  app.post<{ Params: { id: string } }>('/api/projects/:id/onboard', async request => {
    const project = need(await getProject(request.params.id), '项目不存在');
    const triggered = await triggerSystemRun(project, 'onboarding', '重新深度分析项目历史与规范', '重新分析仓库近期提交、维护记录与代码结构，更新项目说明、规则与专有记忆。');
    touched(triggered.runId, project.id);
    return triggered;
  });
  app.post<{ Params: { id: string } }>('/api/projects/:id/memories/consolidate', async request => {
    const project = need(await getProject(request.params.id), '项目不存在');
    const triggered = await triggerSystemRun(project, 'consolidate', '整理与校验项目记忆', '由 agent 对照当前代码库合并重复记忆、清理过时记忆。');
    touched(triggered.runId, project.id);
    return triggered;
  });
  app.patch<{ Params: { id: string } }>('/api/projects/:id', async request => {
    const project = need(await getProject(request.params.id), '项目不存在');
    const body = request.body as Partial<Project>;
    const source = body.repo !== undefined || body.localPath !== undefined ? projectSource(body, project) : undefined;
    const settings = body.settings ? validSettings(body.settings, project.settings) : undefined;
    const previous = project.settings.watch;
    const watch = settings?.watch;
    const expanded = watch && (watch.since === 'all' && previous.since !== 'all' || watch.issues && !previous.issues || watch.pulls && !previous.pulls || previous.labels.length > 0 && (!watch.labels.length || watch.labels.some(label => !previous.labels.includes(label))));
    await updateProject(project.id, {
      ...(typeof body.name === 'string' ? { name: text(body.name, '项目名称', 100) } : {}),
      ...source,
      ...(typeof body.baseBranch === 'string' ? { baseBranch: text(body.baseBranch, '基础分支', 200) } : {}),
      ...(typeof body.brief === 'string' ? { brief: body.brief } : {}),
      ...(typeof body.rules === 'string' ? { rules: body.rules } : {}),
      ...(body.policy ? { policy: validPolicy(body.policy, project.policy) } : {}),
      ...(settings ? { settings } : {}),
      ...(typeof body.paused === 'boolean' ? { paused: body.paused } : {}),
    }, { resetCursor: source !== undefined && source.repo !== project.repo || expanded });
    const updated = need(await getProject(project.id), '项目不存在');
    if (body.policy && JSON.stringify(updated.policy) !== JSON.stringify(project.policy)) {
      await exec(`UPDATE runs SET status='queued', waiting=NULL WHERE project_id=? AND status='waiting' AND waiting->>'$.kind'='approval'`, [project.id]);
    }
    const flowChanged = settings && JSON.stringify(settings.flow) !== JSON.stringify(project.settings.flow);
    if (flowChanged || settings && JSON.stringify(settings.triage) !== JSON.stringify(project.settings.triage)) {
      await exec(`UPDATE runs SET status='queued', phase='triage', step_queue=NULL, waiting=NULL WHERE project_id=? AND status='waiting' AND waiting->>'$.kind'='plan_input'`, [project.id]);
    }
    if (flowChanged) {
      await exec(`UPDATE runs SET status='queued', waiting=NULL WHERE project_id=? AND status='waiting' AND phase='step' AND waiting->>'$.kind'='step_failed'`, [project.id]);
    }
    if (updated.repo && !updated.paused && (updated.repo !== project.repo || project.paused || JSON.stringify(updated.settings.watch) !== JSON.stringify(previous))) {
      void syncProject(project.id).catch(error => request.log.warn({ err: error }, '保存后拉取 GitHub 失败'));
    }
    return updated;
  });
  app.delete<{ Params: { id: string } }>('/api/projects/:id', async request => {
    const active = await rows(`SELECT id FROM runs WHERE project_id = ? AND status = 'running'`, [request.params.id]);
    for (const run of active) stopRun(run.id);
    const runIds = await deleteProject(request.params.id);
    void cleanupProjectFiles(request.params.id, runIds);
    void cleanupProjectDocker(request.params.id);
    return { ok: true };
  });
  app.post<{ Params: { id: string } }>('/api/projects/:id/sync', async request => {
    const project = need(await getProject(request.params.id), '项目不存在');
    if (project.paused) fail(409, '项目已暂停，恢复后会自动拉取');
    if (!project.repo) fail(400, '请先在项目设置中填写 GitHub 仓库');
    return syncProject(project.id, true);
  });
  app.get<{ Params: { id: string } }>('/api/projects/:id/memories', async request => listMemories(request.params.id));
  app.post<{ Params: { id: string } }>('/api/projects/:id/memories', async request => {
    const body = request.body as { content?: string; pinned?: boolean };
    await addMemory(request.params.id, text(body?.content, '记忆', 8000), null, body?.pinned !== false);
    return listMemories(request.params.id);
  });
  app.patch<{ Params: { id: string; memoryId: string } }>('/api/projects/:id/memories/:memoryId', async request => {
    const body = request.body as { content?: string; pinned?: boolean };
    await updateMemory(request.params.id, request.params.memoryId, {
      ...(body?.content !== undefined ? { content: text(body.content, '记忆', 8000) } : {}),
      ...(typeof body?.pinned === 'boolean' ? { pinned: body.pinned } : {}),
    });
    return listMemories(request.params.id);
  });
  app.delete<{ Params: { id: string; memoryId: string } }>('/api/projects/:id/memories/:memoryId', async request => {
    await deleteMemory(request.params.id, request.params.memoryId);
    return listMemories(request.params.id);
  });

  app.get<{ Params: { id: string } }>('/api/projects/:id/channels', async request => listChannels(request.params.id));
  app.post<{ Params: { id: string } }>('/api/projects/:id/channels', async request => {
    need(await getProject(request.params.id), '项目不存在');
    await saveChannel(request.params.id, null, validChannel(request.body, null));
    return listChannels(request.params.id);
  });
  app.patch<{ Params: { id: string; channelId: string } }>('/api/projects/:id/channels/:channelId', async request => {
    const channel = need(await getChannel(request.params.id, request.params.channelId), '通知渠道不存在');
    await saveChannel(request.params.id, channel.id, validChannel(request.body, channel));
    return listChannels(request.params.id);
  });
  app.delete<{ Params: { id: string; channelId: string } }>('/api/projects/:id/channels/:channelId', async request => {
    await deleteChannel(request.params.id, request.params.channelId);
    return listChannels(request.params.id);
  });
  app.post<{ Params: { id: string; channelId: string } }>('/api/projects/:id/channels/:channelId/test', async request => {
    const project = need(await getProject(request.params.id), '项目不存在');
    const channel = need(await getChannel(project.id, request.params.channelId), '通知渠道不存在');
    return sendTest(project, channel).then(() => ({ ok: true, message: '已发送，去群里看看' }), (error: Error) => ({ ok: false, message: error.message }));
  });

  app.post('/api/items', async request => {
    const body = request.body as { projectId?: string; text?: string };
    const project = need(await getProject(String(body?.projectId)), '项目不存在');
    const itemId = await createManualItem(project.id, text(body.text, '内容'), 'maintainer');
    const runId = await createRun(project, itemId);
    touched(runId, project.id);
    return { runId };
  });

  app.get<{ Params: { id: string } }>('/api/runs/:id', async request => runDetail(request.params.id));
  app.get<{ Params: { id: string }; Querystring: { after?: string } }>('/api/runs/:id/events', async request =>
    eventsAfter(request.params.id, Number(request.query.after ?? 0)));
  app.get<{ Params: { id: string } }>('/api/runs/:id/diff', async (request, reply) => {
    const run = need(await getRun(request.params.id), '运行不存在');
    const patch = await readFile(path.join(runDir(run.id), 'diff.patch'), 'utf8').catch(() => '');
    return reply.type('text/plain; charset=utf-8').send(patch);
  });
  app.get<{ Params: { id: string } }>('/api/runs/:id/bundle', async (request, reply) => {
    need(await getRun(request.params.id), '运行不存在');
    const archive = await writeBundle(request.params.id);
    return reply.header('content-disposition', `attachment; filename="autoship-${request.params.id.slice(0, 8)}.tar.gz"`)
      .type('application/gzip').send(createReadStream(archive));
  });
  app.post<{ Params: { id: string } }>('/api/runs/:id/cancel', async request => {
    const run = need(await getRun(request.params.id), '运行不存在');
    if (['done', 'cancelled'].includes(run.status)) return runDetail(run.id);
    stopRun(run.id);
    const cancelled = await cancelRun(run.id);
    if (!cancelled) return runDetail(run.id);
    await record(run.id, 'note', { kind: 'cancelled', message: '已停止' });
    touched(run.id, cancelled.projectId);
    return runDetail(run.id);
  });
  app.post<{ Params: { id: string } }>('/api/runs/:id/note', async request => {
    const run = need(await getRun(request.params.id), '运行不存在');
    if (!['running', 'queued'].includes(run.status)) fail(409, '只有进行中的运行可以插话');
    const body = request.body as { message?: string; interrupt?: boolean };
    const message = text(body?.message, '补充说明', 20_000);
    await addNote(run.itemId, message);
    if (body?.interrupt && run.status === 'running') {
      stopRun(run.id);
      await waitRunStop(run.id, 5000);
      if (await patchRunningRun(run.id, { status: 'queued', lease_owner: null, lease_until: null })) {
        await record(run.id, 'note', { kind: 'retry', message: `维护者插话并重跑当前阶段：${message}` });
      } else {
        await record(run.id, 'note', { kind: 'info', message: `维护者补充：${message}` });
      }
    } else {
      await record(run.id, 'note', { kind: 'info', message: `维护者补充（下一轮生效）：${message}` });
    }
    touched(run.id, run.projectId);
    return runDetail(run.id);
  });
  app.post<{ Params: { id: string } }>('/api/runs/:id/retry', async request => {
    const run = need(await getRun(request.params.id), '运行不存在');
    const item = need(await getItem(run.itemId), '条目不存在');
    if (item.kind === 'acceptance') {
      if (run.status === 'running' || run.status === 'queued') fail(409, '请先等待或停止当前验收');
      return startAcceptance(need(await getProject(run.projectId), '项目不存在'));
    }
    const message = typeof (request.body as any)?.message === 'string' ? (request.body as any).message.trim() : '';
    if (message) await addNote(run.itemId, message);
    if (['done', 'cancelled'].includes(run.status)) {
      const project = need(await getProject(run.projectId), '项目不存在');
      const original = (await getSnapshot(run.id)).project;
      const runId = await createRun(sameProjectSource(project, original) ? project : original, run.itemId,
        { phase: ['onboarding', 'consolidate'].includes(item.kind) ? 'analyze' : 'triage' });
      touched(runId, run.projectId);
      return { runId };
    }
    await refreshSnapshot(run.id, run.projectId);
    const body = request.body as { phase?: 'verify'; skip?: boolean } | undefined;
    const waiting = run.status === 'waiting' ? run.waiting?.kind : null;
    const queue = run.stepQueue;
    let note = message ? `维护者：${message}` : '重新开始当前阶段';
    if (run.status === 'failed') {
      await retryFailedActions(run.id);
      await patchRun(run.id, { status: 'queued', error: null });
    } else if (waiting === 'stuck' && body?.phase === 'verify') {
      await patchRun(run.id, { status: 'queued', phase: 'verify', waiting: null });
      note = message ? note : '重新验证';
    } else if (waiting === 'stuck' || waiting === 'blocked' || waiting === 'no_changes') {
      await patchRun(run.id, { status: 'queued', phase: 'work', waiting: null, step_queue: null, round: run.round + 1 });
    } else if (waiting === 'question' || waiting === 'plan_input' && !body?.skip) {
      await patchRun(run.id, { status: 'queued', phase: 'triage', waiting: null, step_queue: null });
    } else if ((waiting === 'step_failed' || waiting === 'plan_input') && queue && body?.skip) {
      await patchRun(run.id, { status: 'queued', phase: 'step', waiting: null, step_queue: { ...queue, completed: [...(queue.completed ?? []), ...queue.ids.slice(0, 1)], ids: queue.ids.slice(1) } });
      note = message ? note : `跳过「${run.steps.at(-1)?.name ?? '节点'}」，继续`;
    } else if (waiting === 'step_failed' && queue) {
      await patchRun(run.id, { status: 'queued', phase: 'step', waiting: null });
    } else if (waiting === 'budget') {
      await patchRun(run.id, { status: 'queued', waiting: null });
      await record(run.id, 'note', { kind: 'budget_override', message: message ? `维护者放行费用上限并继续：${message}` : '维护者放行本次费用上限，继续运行' });
      touched(run.id, run.projectId);
      return { runId: run.id };
    } else {
      fail(409, '当前状态不能重试');
    }
    await record(run.id, 'note', { kind: 'retry', message: note });
    touched(run.id, run.projectId);
    return { runId: run.id };
  });
  app.post<{ Params: { id: string } }>('/api/runs/:id/replay', async request => {
    const run = need(await getRun(request.params.id), '运行不存在');
    if (!run.decision || !run.baseSha) fail(409, '这次运行还没有判断结果，不能重放');
    const body = request.body as { agent?: AgentId; providerId?: string | null; model?: string };
    adapter(String(body?.agent));
    const project = need(await getProject(run.projectId), '项目不存在');
    const decision = { ...run.decision!, verify: regressionChecks(run) };
    const runId = await createRun(project, run.itemId, { replayOf: run, decision, agent: body.agent!, providerId: body.providerId || null, model: body.model?.trim() ?? '' });
    touched(runId, run.projectId);
    return { runId };
  });

  app.post<{ Params: { id: string } }>('/api/actions/:id/approve', async request => {
    const action = need(await getAction(request.params.id), '动作不存在');
    if (action.status !== 'proposed') fail(409, '这个动作不在等待确认');
    const replyText = (request.body as any)?.text;
    const original = typeof action.payload.text === 'string' ? action.payload.text : null;
    const edited = typeof replyText === 'string' && original !== null && replyText.trim() !== original.trim();
    const payload = typeof replyText === 'string'
      ? { ...action.payload, ...(edited ? { originalText: original } : {}), text: replyText }
      : action.payload;
    const resolved = await resolveAction(action.id, 'approved', payload, (request.body as { version?: string } | null)?.version);
    const projectId = resolved?.projectId ?? fail(409, '动作状态或目标版本已更新，请刷新后确认');
    await record(action.runId, 'action', { kind: action.kind, status: 'approved', summary: '维护者已批准' });
    touched(action.runId, projectId);
    return runDetail(action.runId);
  });
  app.post<{ Params: { id: string } }>('/api/actions/:id/reject', async request => {
    const action = need(await getAction(request.params.id), '动作不存在');
    if (action.status !== 'proposed') fail(409, '这个动作不在等待确认');
    const resolved = await resolveAction(action.id, 'rejected', action.payload, (request.body as { version?: string } | null)?.version);
    const projectId = resolved?.projectId ?? fail(409, '这次运行已经不在等待确认');
    await record(action.runId, 'action', { kind: action.kind, status: 'rejected', summary: '维护者已拒绝' });
    touched(action.runId, projectId);
    return runDetail(action.runId);
  });

  app.get('/api/providers', async () => listProviders());
  app.post('/api/providers/preview-models', async request => {
    const body = request.body as { id?: string | null; protocol?: string; baseUrl?: string; apiKey?: string };
    const protocol = protocols.find(candidate => candidate === body?.protocol) ?? fail(400, '协议不正确');
    const baseUrl = text(body?.baseUrl, 'Base URL', 500);
    let parsed: URL;
    try { parsed = new URL(baseUrl); } catch { fail(400, 'Base URL 不是合法地址'); }
    if (parsed!.protocol !== 'http:' && parsed!.protocol !== 'https:') fail(400, 'Base URL 要以 http:// 或 https:// 开头');
    let apiKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';
    if (!apiKey && body?.id) apiKey = (await getProvider(body.id))?.apiKey ?? '';
    if (!apiKey) fail(400, '请先填写 API Key');
    return remoteModels({ protocol: protocol as Protocol, baseUrl, apiKey });
  });
  app.post('/api/providers', async request => {
    const id = await saveProvider(null, validProvider(request.body));
    return (await listProviders()).find(provider => provider.id === id);
  });
  app.patch<{ Params: { id: string } }>('/api/providers/:id', async request => {
    need(await getProvider(request.params.id), '供应商不存在');
    await saveProvider(request.params.id, validProvider(request.body));
    return (await listProviders()).find(provider => provider.id === request.params.id);
  });
  app.delete<{ Params: { id: string } }>('/api/providers/:id', async request => {
    await deleteProvider(request.params.id);
    return { ok: true };
  });
  app.post<{ Params: { id: string } }>('/api/providers/:id/test', async request => {
    const provider = need(await getProvider(request.params.id), '供应商不存在');
    const model = String((request.body as any)?.model ?? provider.models[0] ?? '');
    if (!model) fail(400, '先添加一个模型');
    return probe(provider, model).catch(error => ({ ok: false, message: error instanceof Error ? error.message : String(error) }));
  });
  app.get<{ Params: { id: string } }>('/api/providers/:id/remote-models', async request => remoteModels(need(await getProvider(request.params.id), '供应商不存在')));

  app.get('/api/agents', async () => agentStatuses());
  app.post<{ Params: { id: string } }>('/api/agents/:id/install', async request => {
    const agent = adapter(request.params.id);
    return startJob(`install:${agent.id}`, `在宿主机安装 ${agent.name}`, log => installOnHost(agent, log));
  });
  app.post('/api/agents/image', async () => startJob('image:workbench', '构建 Docker 工作镜像', buildWorkbench));
  app.get('/api/jobs', async () => [...jobs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)));
  app.get<{ Params: { id: string } }>('/api/jobs/:id', async request => need(jobs.get(request.params.id), '任务不存在'));

  app.get('/api/settings', async () => settings());
  app.patch('/api/settings', async request => {
    const body = request.body as { github?: { mode?: string; token?: string }; maxConcurrentRuns?: number; maxRunCostUsd?: number | null; maxDailyCostUsd?: number | null; gitAuthor?: { name?: string; email?: string }; publicUrl?: string };
    if (body?.github) {
      const current = await getSetting<github.GithubSetting>('github', { mode: 'gh' });
      const mode = ['gh', 'token', 'none'].includes(String(body.github.mode)) ? body.github.mode as github.GithubSetting['mode'] : current.mode;
      await setSetting('github', { mode, ...(body.github.token?.trim() ? { token: seal(body.github.token.trim()) } : current.token ? { token: current.token } : {}) });
      github.forgetGithubToken();
    }
    if (Number.isInteger(body?.maxConcurrentRuns)) await setSetting('maxConcurrentRuns', Math.min(Math.max(body.maxConcurrentRuns!, 1), 20));
    if (body?.maxRunCostUsd !== undefined) {
      const cap = body.maxRunCostUsd === null ? null : Number(body.maxRunCostUsd);
      if (cap !== null && (!Number.isFinite(cap) || cap <= 0)) fail(400, '单次费用上限需大于 0，或留空表示不限制');
      await setSetting('maxRunCostUsd', cap);
    }
    if (body?.maxDailyCostUsd !== undefined) {
      const cap = body.maxDailyCostUsd === null ? null : Number(body.maxDailyCostUsd);
      if (cap !== null && (!Number.isFinite(cap) || cap <= 0)) fail(400, '每日费用上限需大于 0，或留空表示不限制');
      await setSetting('maxDailyCostUsd', cap);
    }
    if (body?.gitAuthor?.name?.trim() && body.gitAuthor.email?.trim()) await setSetting('gitAuthor', { name: body.gitAuthor.name.trim(), email: body.gitAuthor.email.trim() });
    if (typeof body?.publicUrl === 'string') {
      const url = body.publicUrl.trim().replace(/\/+$/, '');
      if (url && !/^https?:\/\/[^\s]+$/.test(url)) fail(400, '访问地址要以 http:// 或 https:// 开头');
      await setSetting('publicUrl', url);
    }
    return settings();
  });
  app.post('/api/settings/password', async request => {
    const body = request.body as { currentPassword?: string; newPassword?: string };
    if (!await checkPassword(String(body?.currentPassword ?? ''))) fail(403, '当前密码不对');
    const next = text(body?.newPassword, '新密码', 200);
    if (next.length < 8) fail(400, '新密码至少 8 位');
    await setPassword(next);
    await revokeOtherSessions(request);
    return { ok: true };
  });
}

