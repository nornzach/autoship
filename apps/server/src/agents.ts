import { access, mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { AgentId, Execution, Protocol, Usage } from '../../../packages/contracts/src/index.js';
import { config } from './config.js';
import { output, run } from './process.js';
import type { getProvider } from './store.js';

export type ResolvedProvider = NonNullable<Awaited<ReturnType<typeof getProvider>>>;

export interface LaunchInput {
  prompt: string;
  system: string;
  readOnly: boolean;
  dialogue?: boolean;
  provider: ResolvedProvider | null;
  baseUrl: string | null;
  model: string;
  execution: Execution;
  sessionDir: string;
}

export interface Launch {
  args: string[];
  env: Record<string, string>;
  files: { path: string; content: string }[];
}

export type Parsed =
  | { type: 'delta'; text: string }
  | { type: 'message'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; id: string; ok: boolean; output: string }
  | { type: 'usage'; usage: Usage; total: boolean }
  | { type: 'model'; model: string }
  | { type: 'recovered' }
  | { type: 'error'; message: string };

export interface Adapter {
  id: AgentId;
  name: string;
  bin: string;
  npmPackage: string;
  version: string;
  protocols: Protocol[];
  launch(input: LaunchInput): Launch;
  parser(): (line: string) => Parsed[];
  postInstall?(dir: string, log: (text: string) => void): Promise<void>;
}

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => part && typeof part === 'object' && 'text' in part ? String(part.text) : '').join('');
};

function asObject(value: unknown): Record<string, any> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : null;
}

export function parseJson(text: string | null): Record<string, any> | null {
  if (!text) return null;
  const trimmed = text.trim();
  try {
    const direct = asObject(JSON.parse(trimmed));
    if (direct) return direct;
  } catch { /* fall through */ }
  const fences = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].reverse();
  for (const match of fences) {
    try {
      const parsed = asObject(JSON.parse(match[1]!.trim()));
      if (parsed) return parsed;
    } catch { continue; }
  }
  const candidates: string[] = [];
  let depth = 0, start = -1, inString = false, escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        candidates.push(trimmed.slice(start, i + 1));
        start = -1;
      }
    }
  }
  for (let i = candidates.length - 1; i >= 0; i--) {
    try {
      const parsed = asObject(JSON.parse(candidates[i]!));
      if (parsed) return parsed;
    } catch { continue; }
  }
  return null;
}

const piApi: Record<Protocol, string> = {
  'openai-chat': 'openai-completions',
  'openai-responses': 'openai-responses',
  'anthropic-messages': 'anthropic-messages',
};

const pi: Adapter = {
  id: 'pi',
  name: 'pi',
  bin: 'pi',
  npmPackage: '@mariozechner/pi-coding-agent',
  version: '0.73.1',
  protocols: ['openai-chat', 'openai-responses', 'anthropic-messages'],
  launch({ prompt, system, readOnly, dialogue, provider, baseUrl, model, sessionDir }): Launch {
    const tools = readOnly ? 'read,bash,grep,find,ls' : 'read,bash,edit,write,grep,find,ls';
    const args = ['--print', '--mode', 'json', '--no-session', ...(dialogue
      ? ['--no-tools', '--no-extensions', '--no-skills', '--no-context-files', '--system-prompt', system]
      : ['--tools', tools, '--append-system-prompt', system])];
    const message = dialogue ? [] : [prompt];
    if (!provider) return { args: [...args, ...(model ? ['--model', model] : []), ...message], env: { PI_OFFLINE: '1' }, files: [] };
    const official = /api\.openai\.com$/.test(new URL(baseUrl!).hostname);
    const models = {
      providers: {
        autoship: {
          baseUrl, api: piApi[provider.protocol], apiKey: '!printenv AUTOSHIP_MODEL_KEY',
          ...(provider.protocol === 'openai-chat' && !official ? { compat: { supportsDeveloperRole: false, supportsReasoningEffort: false } } : {}),
          models: [{ id: model }],
        },
      },
    };
    return {
      args: [...args, '--provider', 'autoship', '--model', model, ...message],
      env: { PI_CODING_AGENT_DIR: `${sessionDir}/pi`, PI_OFFLINE: '1', AUTOSHIP_MODEL_KEY: provider.apiKey },
      files: [
        { path: 'pi/models.json', content: JSON.stringify(models, null, 2) },
        { path: 'pi/settings.json', content: JSON.stringify({ retry: { enabled: true, maxRetries: 5, baseDelayMs: 2000 } }, null, 2) },
      ],
    };
  },
  parser() {
    return line => {
      let event: any;
      try { event = JSON.parse(line); } catch { return []; }
      switch (event.type) {
        case 'message_update':
          return event.assistantMessageEvent?.type === 'text_delta' ? [{ type: 'delta', text: String(event.assistantMessageEvent.delta ?? '') }] : [];
        case 'message_end': {
          const message = event.message;
          if (message?.role !== 'assistant') return [];
          const parsed: Parsed[] = [];
          for (const part of message.content ?? []) {
            if (part.type === 'thinking' && part.thinking) parsed.push({ type: 'thinking', text: String(part.thinking) });
          }
          const text = (message.content ?? []).filter((part: any) => part.type === 'text').map((part: any) => part.text).join('').trim();
          if (text) parsed.push({ type: 'message', text });
          const usage = message.usage;
          if (usage) parsed.push({ type: 'usage', total: false, usage: {
            inputTokens: usage.input ?? 0, outputTokens: usage.output ?? 0, cacheReadTokens: usage.cacheRead ?? 0, costUsd: usage.cost?.total ?? 0,
          } });
          if (message.model) parsed.push({ type: 'model', model: String(message.responseModel ?? message.model) });
          if (message.stopReason === 'error') parsed.push({ type: 'error', message: String(message.errorMessage ?? '模型请求失败') });
          return parsed;
        }
        case 'tool_execution_start':
          return [{ type: 'tool', id: String(event.toolCallId), name: String(event.toolName), input: event.args }];
        case 'tool_execution_end':
          return [{ type: 'tool_result', id: String(event.toolCallId), ok: !event.isError, output: textOf(event.result?.content ?? event.result) }];
        case 'auto_retry_start':
          return [{ type: 'message', text: `（模型请求失败，第 ${event.attempt} 次重试：${event.errorMessage}）` }];
        case 'auto_retry_end':
          return event.success ? [{ type: 'recovered' }] : [{ type: 'error', message: String(event.finalError ?? event.errorMessage ?? '模型重试失败') }];
        default:
          return [];
      }
    };
  },
};

const claudeCode: Adapter = {
  id: 'claude-code',
  name: 'Claude Code',
  bin: 'claude',
  npmPackage: '@anthropic-ai/claude-code',
  version: '2.1.329',
  protocols: ['anthropic-messages'],
  launch({ prompt, system, readOnly, dialogue, provider, baseUrl, model, sessionDir }): Launch {
    const args = ['-p', ...(dialogue ? [] : [prompt]), '--output-format', 'stream-json', '--verbose', '--include-partial-messages', ...(model ? ['--model', model] : []),
      ...(dialogue ? ['--tools', '', '--strict-mcp-config', '--setting-sources', '', '--disable-slash-commands', '--no-session-persistence', '--system-prompt', system]
        : ['--dangerously-skip-permissions', '--append-system-prompt', system, ...(readOnly ? ['--disallowedTools', 'Edit,Write,NotebookEdit'] : [])])];
    const env: Record<string, string> = { DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
    if (provider) {
      const official = new URL(baseUrl!).hostname === 'api.anthropic.com';
      Object.assign(env, {
        CLAUDE_CONFIG_DIR: `${sessionDir}/claude`,
        ANTHROPIC_BASE_URL: baseUrl!,
        [official ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_AUTH_TOKEN']: provider.apiKey,
        ANTHROPIC_MODEL: model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        CLAUDE_CODE_SUBAGENT_MODEL: model,
      });
    }
    return { args, env, files: [] };
  },
  parser() {
    return line => {
      let event: any;
      try { event = JSON.parse(line); } catch { return []; }
      if (event.type === 'system' && event.subtype === 'init') return event.model ? [{ type: 'model', model: String(event.model) }] : [];
      if (event.type === 'stream_event') {
        const delta = event.event?.delta;
        return event.event?.type === 'content_block_delta' && delta?.type === 'text_delta' ? [{ type: 'delta', text: String(delta.text ?? '') }] : [];
      }
      if (event.type === 'assistant') {
        const parsed: Parsed[] = [];
        for (const block of event.message?.content ?? []) {
          if (block.type === 'text' && block.text?.trim()) parsed.push({ type: 'message', text: block.text.trim() });
          if (block.type === 'thinking' && block.thinking) parsed.push({ type: 'thinking', text: block.thinking });
          if (block.type === 'tool_use') parsed.push({ type: 'tool', id: String(block.id), name: String(block.name), input: block.input });
        }
        return parsed;
      }
      if (event.type === 'user') {
        return (event.message?.content ?? []).filter((block: any) => block.type === 'tool_result')
          .map((block: any) => ({ type: 'tool_result', id: String(block.tool_use_id), ok: !block.is_error, output: textOf(block.content) }));
      }
      if (event.type === 'result') {
        const usage = event.usage ?? {};
        const parsed: Parsed[] = [{ type: 'usage', total: true, usage: {
          inputTokens: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0), outputTokens: usage.output_tokens ?? 0,
          cacheReadTokens: usage.cache_read_input_tokens ?? 0, costUsd: event.total_cost_usd ?? 0,
        } }];
        if (event.is_error || event.subtype !== 'success') parsed.push({ type: 'error', message: String(event.result || event.subtype || 'Claude Code 执行失败') });
        return parsed;
      }
      return [];
    };
  },
  async postInstall(dir, log) {
    log('\nnode install.cjs\n');
    log(await output('node', [path.join(dir, 'node_modules', this.npmPackage, 'install.cjs')]));
  },
};

export const adapters: Record<AgentId, Adapter> = { pi, 'claude-code': claudeCode };
export const agentIds = Object.keys(adapters) as AgentId[];

export function adapter(id: string) {
  const found = adapters[id as AgentId];
  if (!found) throw new Error(`未知的 agent：${id}`);
  return found;
}

const managedBin = (agent: Adapter) => path.join(config.agentsDir, agent.id, 'node_modules', '.bin', agent.bin);

export async function hostBinary(agent: Adapter): Promise<{ path: string; managed: boolean } | null> {
  try {
    await access(managedBin(agent));
    return { path: managedBin(agent), managed: true };
  } catch {
    try {
      return { path: await output('which', [agent.bin]), managed: false };
    } catch {
      return null;
    }
  }
}

export async function hostVersion(agent: Adapter) {
  const binary = await hostBinary(agent);
  if (!binary) return null;
  const result = await run(binary.path, ['--version'], { timeoutMs: 20_000 }).catch(() => null);
  const text = `${result?.stdout ?? ''}${result?.stderr ?? ''}`;
  return { ...binary, version: text.match(/\d+\.\d+\.\d+/)?.[0] ?? null };
}

export async function installOnHost(agent: Adapter, log: (text: string) => void) {
  const dir = path.join(config.agentsDir, agent.id);
  await mkdir(dir, { recursive: true });
  log(`npm install ${agent.npmPackage}@${agent.version}\n`);
  log(await output('npm', ['install', '--prefix', dir, '--save-exact', `${agent.npmPackage}@${agent.version}`]));
  await agent.postInstall?.(dir, log);
  const version = await hostVersion(agent);
  log(`\n已安装：${version?.path} ${version?.version ?? ''}\n`);
}
