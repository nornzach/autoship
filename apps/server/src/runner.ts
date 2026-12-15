import { randomUUID } from 'node:crypto';
import { appendFile, lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentId, Execution, ModelChoice, Session, Usage } from '../../../packages/contracts/src/index.js';
import { workbenchImage } from '../../../packages/contracts/src/index.js';
import { adapter, hostBinary } from './agents.js';
import { config } from './config.js';
import type { ResolvedProvider } from './agents.js';
import { containerArgs, containerUrl, removeContainer, restoreOwnership } from './docker.js';
import type { ContainerMount, TestNetwork } from './docker.js';
import { flush, publish, record } from './events.js';
import { isGatewayListening, isTransientUpstreamError, openGateway } from './gateway.js';
import { runDir } from './git.js';
import { run, tail } from './process.js';
import { addUsage, emptyUsage, finishSession, getProvider, startSession } from './store.js';

export interface SessionRequest {
  isolated?: boolean;
  stack?: TestNetwork;
  runId: string;
  role: Session['role'];
  label?: string;
  agent: AgentId;
  choice: ModelChoice;
  execution: Execution;
  image: string;
  cache: string | null;
  workspace: string;
  repositoryPaths: string[];
  prompt: string;
  system: string;
  readOnly: boolean;
  signal: AbortSignal;
  onEvent?: (event: { type: 'tool' | 'tool_result' | 'error'; id?: string; name?: string; input?: unknown; ok?: boolean; output?: string; message?: string }) => void;
}

export interface SessionOutcome {
  sessionId: string;
  ok: boolean;
  error: string | null;
  usage: Usage;
  lastMessage: string | null;
}

const agentPrefixes = ['ANTHROPIC_', 'CLAUDE_', 'CLAUDECODE', 'OPENAI_', 'PI_', 'AUTOSHIP_', 'DATABASE_URL', 'GH_', 'GITHUB_', 'GIT_'];

function hostEnv(extra: Record<string, string>) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !agentPrefixes.some(prefix => key.startsWith(prefix))));
  return { ...inherited, ...extra };
}

async function resolveModel(agentId: AgentId, choice: ModelChoice, execution: Execution, isolated?: boolean) {
  const agent = adapter(agentId);
  if (!choice.providerId) {
    if (execution === 'docker') throw new Error(`Docker 模式下 ${agent.name} 需要指定模型供应商；只有宿主机模式能用 agent 自带的登录`);
    return { provider: null, baseUrl: null, close: () => undefined };
  }
  const provider = await getProvider(choice.providerId);
  if (!provider) throw new Error('项目选择的模型供应商已被删除，请在项目设置里重新选择');
  if (!choice.model) throw new Error('项目没有选择模型，请在项目设置里选一个模型');
  if (!provider.apiKey) throw new Error(`模型供应商「${provider.name}」没有填写 API Key`);
  const native = agent.protocols.includes(provider.protocol);
  if (native && !isolated && (execution !== 'docker' || !isGatewayListening())) {
    return { provider, baseUrl: execution === 'docker' ? containerUrl(provider.baseUrl) : provider.baseUrl, close: () => undefined };
  }
  const protocol = native ? provider.protocol : agent.protocols[0]!;
  const gateway = openGateway(provider, protocol, choice.model);
  const translated: ResolvedProvider = { ...provider, protocol, apiKey: gateway.token };
  return { provider: translated, baseUrl: execution === 'docker' ? (gateway.dockerUrl ?? containerUrl(gateway.url)) : gateway.url, close: gateway.close };
}

type AgentRequest = Pick<SessionRequest, 'agent' | 'choice' | 'execution' | 'system' | 'prompt' | 'isolated'> & { role?: string };

async function prepareAgent(request: AgentRequest, agentDir: string, readOnly: boolean, dialogue = false) {
  const model = await resolveModel(request.agent, request.choice, request.execution, request.isolated);
  try {
    const launch = adapter(request.agent).launch({ ...request, readOnly, dialogue, model: request.choice.model, provider: model.provider,
      baseUrl: model.baseUrl, sessionDir: request.execution === 'docker' ? '/autoship/session' : agentDir });
    for (const file of launch.files) {
      const filename = path.join(agentDir, file.path);
      await mkdir(path.dirname(filename), { recursive: true });
      await writeFile(filename, file.content, { mode: 0o600 });
    }
    return { ...launch, close: model.close };
  } catch (error) { model.close(); throw error; }
}

const dialogueIdleMs = 10 * 60_000;
const sessionIdleMs = 30 * 60_000;
const commandIdleMs = 30 * 60_000;
const dialogueRetryDelaysMs = [3000, 6000];

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function runDialogueOnce(request: AgentRequest, signal: AbortSignal, onUsage?: (usage: Usage) => void) {
  const tmpRoot = path.join(config.home, 'tmp');
  await mkdir(tmpRoot, { recursive: true });
  const directory = await mkdtemp(path.join(tmpRoot, 'dialogue-'));
  try {
    const agent = adapter(request.agent);
    const launch = await prepareAgent(request, directory, true, true);
    const parse = agent.parser();
    let message: string | null = null, error: string | null = null, timedOut = false, usage = emptyUsage();
    const options = { signal, idleTimeoutMs: dialogueIdleMs, input: request.prompt, onLine: (line: string, stream: string) => {
      if (stream !== 'stdout') return;
      for (const event of parse(line)) {
        if (event.type === 'message') message = event.text;
        if (event.type === 'usage') usage = event.total ? event.usage : addUsage(usage, event.usage);
        if (event.type === 'error') error = event.message;
        if (event.type === 'recovered') error = null;
      }
    } };
    const id = randomUUID(), name = `autoship-${config.instance}-${id}`;
    try {
      signal.throwIfAborted();
      const result = request.execution === 'docker'
        ? await run('docker', await containerArgs({ name, runId: id, role: request.role ?? 'environment', image: workbenchImage, cache: null, dialogue: true,
          env: Object.keys(launch.env), mounts: [[directory, '/autoship/session']], command: [agent.bin, ...launch.args] }), { ...options, env: { ...process.env, ...launch.env } })
        : await run(await hostCommand(request.agent), launch.args, { ...options, cwd: directory, env: hostEnv(launch.env) });
      timedOut = result.timedOut;
      if (usage.inputTokens || usage.outputTokens || usage.costUsd) onUsage?.(usage);
      if (result.aborted) throw new Error('环境对话已中止，可以重新发送');
      if (result.timedOut) throw new Error(`${agent.name} 连续 ${Math.round(dialogueIdleMs / 60_000)} 分钟无输出，已中止，可以重试`);
      if (error || result.code !== 0) throw new Error(error || result.stderr.trim().split('\n').slice(-4).join('\n') || `${agent.name} 未完成环境对话`);
      return message;
    } finally {
      launch.close();
      if ((signal.aborted || timedOut) && request.execution === 'docker') await removeContainer(name);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function runDialogue(request: AgentRequest, signal: AbortSignal, onUsage?: (usage: Usage) => void) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await runDialogueOnce(request, signal, onUsage);
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      const delay = dialogueRetryDelaysMs[attempt];
      if (signal.aborted || delay === undefined || !isTransientUpstreamError(message)) throw caught;
      await sleepAbortable(delay, signal);
    }
  }
}

async function dockerTask(input: { name: string; image: string; runId: string; role: string; cache: string | null; stack?: TestNetwork;
  workspace: string; repositoryPaths: string[]; mounts?: ContainerMount[]; command: [string, ...string[]]; protectTaskFiles?: boolean }, options: NonNullable<Parameters<typeof run>[2]>) {
  const root = await realpath(input.workspace);
  const protectedPaths = [...input.repositoryPaths.map(repo => path.join(repo, '.git')), ...(input.protectTaskFiles ? ['.autoship'] : [])];
  const metadata = await Promise.all(['', ...protectedPaths].map(async relative => {
    const source = path.join(input.workspace, relative);
    const stat = await lstat(source);
    if (!stat.isDirectory() || await realpath(source) !== path.join(root, relative)) throw new Error('工作区的 Git 元数据不再是平台创建的目录');
    return { relative, source, dev: stat.dev, ino: stat.ino };
  }));
  const mounts: ContainerMount[] = [[input.workspace, '/workspace']];
  for (const { relative, source } of metadata.slice(1)) mounts.push([source, path.posix.join('/workspace', relative), true]);
  mounts.push(...(input.mounts ?? []));
  const args = await containerArgs({ ...input, mounts, env: Object.keys(options.env ?? {}) });
  const onAbort = () => { void removeContainer(input.name); };
  options.signal?.throwIfAborted();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const result = await run('docker', args, { ...options, env: { ...process.env, ...options.env } });
    if (result.aborted || result.timedOut) await removeContainer(input.name);
    for (const { relative, source, dev, ino } of metadata) {
      const stat = await lstat(source).catch(() => null);
      if (stat?.isDirectory() && stat.dev === dev && stat.ino === ino && await realpath(source) === path.join(root, relative)) continue;
      await rm(input.workspace, { recursive: true, force: true });
      throw new Error('容器替换了 Git 元数据或工作区；已丢弃该工作区，不会交付');
    }
    await restoreOwnership(workbenchImage, [input.workspace], input.image);
    return result;
  } finally { options.signal?.removeEventListener('abort', onAbort); }
}

export async function runSession(request: SessionRequest): Promise<SessionOutcome> {
  const agent = adapter(request.agent);
  const sessionId = await startSession(request.runId, { role: request.role, agent: request.agent, providerId: request.choice.providerId, model: request.choice.model || null, execution: request.execution });
  const sessionDir = path.join(runDir(request.runId), 'sessions', sessionId);
  const agentDir = path.join(sessionDir, 'agent');
  await mkdir(agentDir, { recursive: true });
  let usage = emptyUsage(), error: string | null = null, close = () => undefined as void;
  let lastMessage: string | null = null, actualModel: string | null = null;
  const say = (type: Parameters<typeof record>[1], data: Record<string, unknown>) => record(request.runId, type, data, sessionId);
  try {
    const launch = await prepareAgent(request, agentDir, request.readOnly);
    close = launch.close;
    await say('session', { state: 'started', role: request.role, ...(request.label ? { label: request.label } : {}), agent: request.agent, model: request.choice.model || '默认', execution: request.execution });
    const parse = agent.parser();
    const transcript = path.join(sessionDir, 'transcript.jsonl');
    let stderr = '', writes = Promise.resolve();
    const onLine = (line: string, stream: 'stdout' | 'stderr') => {
      if (stream === 'stderr') { stderr = tail(`${stderr}${line}\n`, 4000); return; }
      const events = parse(line);
      if (events.some(event => event.type !== 'delta')) writes = writes.then(() => appendFile(transcript, `${line}\n`));
      for (const event of events) {
        if (event.type === 'delta') publish({ kind: 'delta', runId: request.runId, sessionId, text: event.text });
        else if (event.type === 'usage') usage = event.total ? event.usage : addUsage(usage, event.usage);
        else if (event.type === 'error') { error = event.message; request.onEvent?.({ type: 'error', message: event.message }); }
        else if (event.type === 'recovered') error = null;
        else if (event.type === 'model') actualModel ??= event.model;
        else if (event.type === 'tool') { void say('tool', { id: event.id, name: event.name, input: event.input }); request.onEvent?.({ type: 'tool', id: event.id, name: event.name, input: event.input }); }
        else if (event.type === 'tool_result') { const out = tail(event.output, 6000); void say('tool_result', { id: event.id, ok: event.ok, output: out }); request.onEvent?.({ type: 'tool_result', id: event.id, ok: event.ok, output: out }); }
        else {
          if (event.type === 'message') lastMessage = event.text;
          void say(event.type, { text: event.text });
        }
      }
    };
    const name = `autoship-${config.instance}-${sessionId}`;
    const options = { signal: request.signal, idleTimeoutMs: sessionIdleMs, onLine };
    const mounts: ContainerMount[] = [[agentDir, '/autoship/session']];
    if (request.execution === 'docker' && request.role === 'work') {
      const resultFile = path.join(request.workspace, '.autoship', 'result.json');
      await writeFile(resultFile, '', { flag: 'wx' });
      mounts.push([resultFile, '/workspace/.autoship/result.json']);
    }
    const result = request.execution === 'docker'
      ? await dockerTask({ ...request, name, role: request.label ?? request.role, mounts, protectTaskFiles: true, command: [agent.bin, ...launch.args] }, { ...options, env: launch.env })
      : await run(await hostCommand(request.agent), launch.args, { ...options, cwd: request.workspace, env: hostEnv(launch.env) });
    await writes;
    if (result.aborted) error = '已停止';
    else if (result.timedOut) error = `${agent.name} 连续 ${Math.round(sessionIdleMs / 60_000)} 分钟无任何输出，判定卡死并已终止`;
    else if (result.code === null && !error) error = `${agent.name} 进程被意外终止`;
    else if (result.code !== 0 && !error) error = stderr.trim().split('\n').slice(-8).join('\n') || `${agent.name} 退出码 ${result.code}`;
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  } finally {
    close();
  }
  await flush(request.runId);
  const status = request.signal.aborted ? 'interrupted' : error ? 'failed' : 'done';
  await finishSession(sessionId, status, usage, error, actualModel);
  await say('session', { state: status, usage, ...(actualModel ? { model: actualModel } : {}), ...(error ? { error } : {}) });
  return { sessionId, ok: !error, error, usage, lastMessage };
}

async function hostCommand(agentId: AgentId) {
  const agent = adapter(agentId);
  const binary = await hostBinary(agent);
  if (!binary) throw new Error(`宿主机上没有安装 ${agent.name}：到「设置 → Agents」点安装，或改用 Docker 模式`);
  return binary.path;
}

export async function runCommand(input: { command: string; execution: Execution; image: string; cache: string | null; runId: string; workspace: string; repositoryPaths: string[]; stack?: TestNetwork;
  env: Record<string, string>; signal: AbortSignal }) {
  const name = `autoship-${config.instance}-${randomUUID().slice(0, 12)}`;
  const options = { signal: input.signal, idleTimeoutMs: commandIdleMs };
  const result = input.execution === 'docker'
    ? await dockerTask({ ...input, name, role: 'verify', command: ['sh', '-ec', input.command] }, { ...options, env: input.env })
    : await run('sh', ['-elc', input.command], { ...options, cwd: input.workspace, env: hostEnv(input.env) });
  const notice = result.timedOut ? `\n[autoship] 命令连续 ${Math.round(commandIdleMs / 60_000)} 分钟无任何输出，判定卡死并已终止` : '';
  return {
    exitCode: result.timedOut ? null : result.code,
    output: `${result.stdout}${result.stderr ? `\n${result.stderr}` : ''}${notice}`,
  };
}
