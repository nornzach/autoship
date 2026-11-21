import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentId, Execution, ModelChoice, Session, Usage } from '../../../packages/contracts/src/index.js';
import { adapter, hostBinary } from './agents.js';
import { config } from './config.js';
import type { ResolvedProvider } from './agents.js';
import { containerArgs, containerUrl, removeContainer, restoreOwnership } from './docker.js';
import { flush, publish, record } from './events.js';
import { openGateway } from './gateway.js';
import { runDir } from './git.js';
import { run, tail } from './process.js';
import { addUsage, emptyUsage, finishSession, getProvider, startSession } from './store.js';

export interface SessionRequest {
  runId: string;
  role: Session['role'];
  label?: string;
  agent: AgentId;
  choice: ModelChoice;
  execution: Execution;
  image: string;
  cache: string | null;
  workspace: string;
  prompt: string;
  system: string;
  readOnly: boolean;
  env: Record<string, string>;
  signal: AbortSignal;
  timeoutMs: number;
}

export interface SessionOutcome {
  sessionId: string;
  ok: boolean;
  error: string | null;
  usage: Usage;
  lastMessage: string | null;
}

const agentPrefixes = ['ANTHROPIC_', 'CLAUDE_', 'CLAUDECODE', 'OPENAI_', 'PI_', 'AUTOSHIP_', 'DATABASE_URL'];

function hostEnv(extra: Record<string, string>) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !agentPrefixes.some(prefix => key.startsWith(prefix))));
  return { ...inherited, ...extra };
}

async function resolveModel(agentId: AgentId, choice: ModelChoice, execution: Execution) {
  const agent = adapter(agentId);
  if (!choice.providerId) {
    if (execution === 'docker') throw new Error(`Docker 模式下 ${agent.name} 需要指定模型供应商；只有宿主机模式能用 agent 自带的登录`);
    return { provider: null, baseUrl: null, close: () => undefined };
  }
  const provider = await getProvider(choice.providerId);
  if (!provider) throw new Error('项目选择的模型供应商已被删除，请在项目设置里重新选择');
  if (!choice.model) throw new Error('项目没有选择模型，请在项目设置里选一个模型');
  if (!provider.apiKey) throw new Error(`模型供应商「${provider.name}」没有填写 API Key`);
  const local = (url: string) => execution === 'docker' ? containerUrl(url) : url;
  if (agent.protocols.includes(provider.protocol)) return { provider, baseUrl: local(provider.baseUrl), close: () => undefined };
  const gateway = openGateway(provider, agent.protocols[0]!, choice.model);
  const translated: ResolvedProvider = { ...provider, protocol: agent.protocols[0]!, apiKey: gateway.token };
  return { provider: translated, baseUrl: local(gateway.url), close: gateway.close };
}

export async function runSession(request: SessionRequest): Promise<SessionOutcome> {
  const agent = adapter(request.agent);
  const sessionId = await startSession(request.runId, { role: request.role, agent: request.agent, providerId: request.choice.providerId, model: request.choice.model || null, execution: request.execution });
  const sessionDir = path.join(runDir(request.runId), 'sessions', sessionId);
  await mkdir(sessionDir, { recursive: true });
  let usage = emptyUsage(), error: string | null = null, close = () => undefined as void;
  let lastMessage: string | null = null, actualModel: string | null = null;
  const say = (type: Parameters<typeof record>[1], data: Record<string, unknown>) => record(request.runId, type, data, sessionId);
  try {
    const model = await resolveModel(request.agent, request.choice, request.execution);
    close = model.close;
    const inside = request.execution === 'docker' ? '/autoship/session' : sessionDir;
    const launch = agent.launch({ prompt: request.prompt, system: request.system, readOnly: request.readOnly, provider: model.provider, baseUrl: model.baseUrl,
      model: request.choice.model, execution: request.execution, sessionDir: inside });
    for (const file of launch.files) {
      await mkdir(path.dirname(path.join(sessionDir, file.path)), { recursive: true });
      await writeFile(path.join(sessionDir, file.path), file.content, { mode: 0o600 });
    }
    const env = { ...launch.env, ...request.env };
    await say('session', { state: 'started', role: request.role, ...(request.label ? { label: request.label } : {}), agent: request.agent, model: request.choice.model || '默认', execution: request.execution });
    const parse = agent.parser();
    const transcript = path.join(sessionDir, 'transcript.jsonl');
    let stderr = '', writes = Promise.resolve();
    const onLine = (line: string, stream: 'stdout' | 'stderr') => {
      if (stream === 'stderr') { stderr = tail(`${stderr}${line}\n`, 4000); return; }
      writes = writes.then(() => appendFile(transcript, `${line}\n`));
      for (const event of parse(line)) {
        if (event.type === 'delta') publish({ kind: 'delta', runId: request.runId, sessionId, text: event.text });
        else if (event.type === 'usage') usage = event.total ? event.usage : addUsage(usage, event.usage);
        else if (event.type === 'error') error = event.message;
        else if (event.type === 'model') actualModel ??= event.model;
        else if (event.type === 'tool') void say('tool', { id: event.id, name: event.name, input: event.input });
        else if (event.type === 'tool_result') void say('tool_result', { id: event.id, ok: event.ok, output: tail(event.output, 6000) });
        else {
          if (event.type === 'message') lastMessage = event.text;
          void say(event.type, { text: event.text });
        }
      }
    };
    const name = `autoship-${config.instance}-${sessionId}`;
    const onAbort = () => { if (request.execution === 'docker') void removeContainer(name); };
    request.signal.addEventListener('abort', onAbort, { once: true });
    const result = request.execution === 'docker'
      ? await run('docker', await containerArgs({ name, image: request.image, runId: request.runId, role: request.label ?? request.role, cache: request.cache,
        mounts: [[request.workspace, '/workspace'], [sessionDir, '/autoship/session']], env: Object.keys(env), command: [agent.bin, ...launch.args] }),
      { env: hostEnv(env), signal: request.signal, timeoutMs: request.timeoutMs, onLine })
      : await run(await hostCommand(request.agent), launch.args, { cwd: request.workspace, env: hostEnv(env), signal: request.signal, timeoutMs: request.timeoutMs, onLine });
    request.signal.removeEventListener('abort', onAbort);
    if (request.execution === 'docker') {
      if (result.timedOut) await removeContainer(name);
      await restoreOwnership(request.image, [request.workspace, sessionDir]);
    }
    await writes;
    if (result.aborted) error = '已停止';
    else if (result.timedOut) error = `超过 ${Math.round(request.timeoutMs / 60_000)} 分钟未完成，已终止`;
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

export async function runCommand(input: { command: string; execution: Execution; image: string; cache: string | null; runId: string; workspace: string;
  env: Record<string, string>; signal: AbortSignal; timeoutMs: number; onLine: (line: string) => void }) {
  const started = Date.now();
  const name = `autoship-${config.instance}-${randomUUID().slice(0, 12)}`;
  const onAbort = () => { if (input.execution === 'docker') void removeContainer(name); };
  input.signal.addEventListener('abort', onAbort, { once: true });
  const options = { env: hostEnv(input.env), signal: input.signal, timeoutMs: input.timeoutMs, onLine: (line: string) => input.onLine(line) };
  const result = input.execution === 'docker'
    ? await run('docker', await containerArgs({ name, image: input.image, runId: input.runId, role: 'verify', cache: input.cache,
      mounts: [[input.workspace, '/workspace']], env: Object.keys(input.env), command: ['sh', '-c', input.command] }), options)
    : await run('sh', ['-lc', input.command], { ...options, cwd: input.workspace });
  input.signal.removeEventListener('abort', onAbort);
  if (input.execution === 'docker') {
    if (result.timedOut) await removeContainer(name);
    await restoreOwnership(input.image, [input.workspace]);
  }
  return {
    exitCode: result.timedOut ? null : result.code,
    durationMs: Date.now() - started,
    output: `${result.stdout}${result.stderr ? `\n${result.stderr}` : ''}`,
    timedOut: result.timedOut,
  };
}
