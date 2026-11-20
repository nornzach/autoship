import type { ModelProtocol, ModelRoute } from '../../contracts/src/delivery.js';
import type { ModelResponse } from './live-models.js';

// Outbound half of the protocol bridge. The broker and the budget gate speak
// OpenAI chat internally (see anthropic.ts / responses.ts for the inbound half);
// this file turns that bounded request into the route's real upstream dialect
// and normalises the answer back, so usage receipts stay protocol independent.
type Obj = Record<string, unknown>;
const text = (value: unknown) => typeof value === 'string' ? value : '';
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
const tokenCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const parseArguments = (raw: unknown): unknown => {
  try { return JSON.parse(typeof raw === 'string' && raw ? raw : '{}'); } catch { return {}; }
};

export interface UpstreamCall { url: string; headers: Record<string, string>; body: Obj }

export function protocolOf(route: Pick<ModelRoute, 'protocol'>): ModelProtocol { return route.protocol ?? 'openai_chat'; }

function join(endpoint: string, path: string): string { return `${endpoint.replace(/\/+$/, '')}${path}`; }

export function toAnthropicRequest(body: Obj, model: string): Obj {
  const system: string[] = [];
  const messages: { role: 'user' | 'assistant'; content: Obj[] }[] = [];
  const push = (role: 'user' | 'assistant', blocks: Obj[]) => {
    if (!blocks.length) return;
    const last = messages.at(-1);
    if (last?.role === role) last.content.push(...blocks); else messages.push({ role, content: blocks });
  };
  for (const raw of (Array.isArray(body.messages) ? body.messages : []) as Obj[]) {
    if (raw.role === 'system') { if (text(raw.content)) system.push(text(raw.content)); continue; }
    if (raw.role === 'tool') {
      push('user', [{ type: 'tool_result', tool_use_id: text(raw.tool_call_id), content: text(raw.content) }]);
    } else if (raw.role === 'assistant') {
      const blocks: Obj[] = text(raw.content) ? [{ type: 'text', text: text(raw.content) }] : [];
      for (const call of (Array.isArray(raw.tool_calls) ? raw.tool_calls : []) as Obj[]) {
        const fn = (call.function ?? {}) as Obj;
        blocks.push({ type: 'tool_use', id: text(call.id), name: text(fn.name), input: parseArguments(fn.arguments) });
      }
      push('assistant', blocks);
    } else push('user', [{ type: 'text', text: text(raw.content) }]);
  }
  const tools = (Array.isArray(body.tools) ? body.tools : []) as Obj[];
  return {
    model, max_tokens: count(body.max_tokens) || 4096, messages,
    ...(system.length ? { system: system.join('\n\n') } : {}),
    ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
    ...(tools.length ? { tools: tools.map(tool => {
      const fn = (tool.function ?? {}) as Obj;
      return { name: text(fn.name), description: text(fn.description), input_schema: fn.parameters ?? { type: 'object' } };
    }) } : {}),
  };
}

export function fromAnthropicResponse(result: Obj): ModelResponse {
  const blocks = (Array.isArray(result.content) ? result.content : []) as Obj[];
  const content = blocks.filter(block => block.type === 'text').map(block => text(block.text)).join('');
  const toolCalls = blocks.filter(block => block.type === 'tool_use').map(block => ({
    id: text(block.id), type: 'function', function: { name: text(block.name), arguments: JSON.stringify(block.input ?? {}) },
  }));
  const usage = (result.usage ?? {}) as Obj;
  const input = tokenCount(usage.input_tokens), output = tokenCount(usage.output_tokens);
  const cacheCreation = usage.cache_creation_input_tokens === undefined ? 0 : tokenCount(usage.cache_creation_input_tokens);
  const cacheRead = usage.cache_read_input_tokens === undefined ? 0 : tokenCount(usage.cache_read_input_tokens);
  const stop = result.stop_reason;
  const finish = stop === 'tool_use' ? 'tool_calls' : stop === 'max_tokens' ? 'length' : stop === 'end_turn' || stop === 'stop_sequence' ? 'stop' : text(stop) || 'unknown';
  return {
    id: text(result.id), model: text(result.model),
    choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', content: content || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) } }],
    // Cache reads/writes are billed differently; counting them as input keeps the estimate conservative.
    usage: { ...(input !== undefined && cacheCreation !== undefined && cacheRead !== undefined
      ? { input_tokens: input + cacheCreation + cacheRead } : {}), ...(output !== undefined ? { output_tokens: output } : {}) },
  };
}

export function toResponsesRequest(body: Obj, model: string): Obj {
  const instructions: string[] = [];
  const input: Obj[] = [];
  for (const raw of (Array.isArray(body.messages) ? body.messages : []) as Obj[]) {
    if (raw.role === 'system') { if (text(raw.content)) instructions.push(text(raw.content)); continue; }
    if (raw.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: text(raw.tool_call_id), output: text(raw.content) });
    } else if (raw.role === 'assistant') {
      if (text(raw.content)) input.push({ role: 'assistant', content: text(raw.content) });
      for (const call of (Array.isArray(raw.tool_calls) ? raw.tool_calls : []) as Obj[]) {
        const fn = (call.function ?? {}) as Obj;
        input.push({ type: 'function_call', call_id: text(call.id), name: text(fn.name), arguments: text(fn.arguments) || '{}' });
      }
    } else input.push({ role: 'user', content: text(raw.content) });
  }
  const tools = (Array.isArray(body.tools) ? body.tools : []) as Obj[];
  return {
    model, input, store: false,
    ...(instructions.length ? { instructions: instructions.join('\n\n') } : {}),
    ...(count(body.max_tokens) ? { max_output_tokens: count(body.max_tokens) } : {}),
    ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
    ...((body.response_format as Obj | undefined)?.type === 'json_object' ? { text: { format: { type: 'json_object' } } } : {}),
    ...(tools.length ? { tools: tools.map(tool => {
      const fn = (tool.function ?? {}) as Obj;
      return { type: 'function', name: text(fn.name), description: text(fn.description), parameters: fn.parameters ?? { type: 'object' } };
    }) } : {}),
  };
}

export function fromResponsesResponse(result: Obj): ModelResponse {
  const output = (Array.isArray(result.output) ? result.output : []) as Obj[];
  const content = output.filter(item => item.type === 'message').flatMap(item => (Array.isArray(item.content) ? item.content : []) as Obj[])
    .filter(part => part.type === 'output_text').map(part => text(part.text)).join('');
  const toolCalls = output.filter(item => item.type === 'function_call').map(item => ({
    id: text(item.call_id) || text(item.id), type: 'function', function: { name: text(item.name), arguments: text(item.arguments) || '{}' },
  }));
  const usage = (result.usage ?? {}) as Obj;
  const input = tokenCount(usage.input_tokens), outputTokens = tokenCount(usage.output_tokens);
  const finish = result.status === 'incomplete' ? 'length' : result.status === 'completed' ? (toolCalls.length ? 'tool_calls' : 'stop') : 'unknown';
  return {
    id: text(result.id), model: text(result.model),
    choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', content: content || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) } }],
    usage: { ...(input !== undefined ? { input_tokens: input } : {}), ...(outputTokens !== undefined ? { output_tokens: outputTokens } : {}) },
  };
}

// `payload` is the already validated OpenAI-shaped request with the route's model.
export function upstreamCall(route: ModelRoute, payload: Obj, key: string): UpstreamCall {
  const model = text(payload.model);
  switch (protocolOf(route)) {
    case 'anthropic_messages': {
      // Compatible gateways usually publish a base URL that already ends in /v1.
      const path = /\/v1\/?$/.test(route.endpoint) ? '/messages' : '/v1/messages';
      return { url: join(route.endpoint, path), body: toAnthropicRequest(payload, model),
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' } };
    }
    case 'openai_responses':
      return { url: join(route.endpoint, '/responses'), body: toResponsesRequest(payload, model),
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' } };
    default: {
      // api.openai.com rejects max_tokens on current models; other compatible gateways still expect it.
      const hosted = new URL(route.endpoint).origin === 'https://api.openai.com' && 'max_tokens' in payload;
      const { max_tokens, ...rest } = payload;
      return { url: join(route.endpoint, '/chat/completions'), body: hosted ? { ...rest, max_completion_tokens: max_tokens } : payload,
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' } };
    }
  }
}

export function normalizeUpstream(route: ModelRoute, result: Obj): ModelResponse {
  switch (protocolOf(route)) {
    case 'anthropic_messages': return fromAnthropicResponse(result);
    case 'openai_responses': return fromResponsesResponse(result);
    default: return result as unknown as ModelResponse;
  }
}
