import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Protocol } from '../../../packages/contracts/src/index.js';
import type { ResolvedProvider } from './agents.js';
import { config } from './config.js';

interface Route { provider: ResolvedProvider; model: string; native: boolean }

const routes = new Map<string, Route>();
let dockerBase: string | null = null;
let listening = false;

export function setGatewayListening(ready: boolean) {
  listening = ready;
}

export function isGatewayListening() {
  return listening;
}

export function setDockerGatewayBase(base: string | null) {
  dockerBase = base ? base.replace(/\/+$/, '') : null;
}

export function openGateway(provider: ResolvedProvider, client: Protocol, model: string) {
  const native = client === provider.protocol;
  const supported = native || client === 'anthropic-messages' && (provider.protocol === 'openai-chat' || provider.protocol === 'openai-responses');
  if (!supported) {
    throw new Error(`暂不支持把 ${client} 转换到 ${provider.protocol}；请为这个 agent 选择 ${client}、openai-chat 或 openai-responses 协议的模型`);
  }
  const token = randomBytes(24).toString('hex');
  routes.set(token, { provider, model, native });
  const prefix = native && client !== 'anthropic-messages' ? '/v1' : '';
  const suffix = `/gateway/${token}${prefix}`;
  return {
    token,
    url: `http://127.0.0.1:${config.port}${suffix}`,
    dockerUrl: dockerBase ? `${dockerBase}${suffix}` : null,
    close: () => { routes.delete(token); },
  };
}

type Block = Record<string, any>;

const text = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(part => part?.type === 'text' ? String(part.text ?? '') : '').join('') : '';

export function toChat(body: Block, model: string, options: { includeUsage?: boolean } = {}): Block {
  const messages: Block[] = [];
  const system = text(body.system);
  if (system) messages.push({ role: 'system', content: system });
  for (const message of body.messages ?? []) {
    if (typeof message.content === 'string') { messages.push({ role: message.role, content: message.content }); continue; }
    const blocks: Block[] = message.content ?? [];
    if (message.role === 'assistant') {
      const content = blocks.filter(block => block.type === 'text').map(block => block.text).join('');
      const toolCalls = blocks.filter(block => block.type === 'tool_use').map(block => ({
        id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
      }));
      messages.push({ role: 'assistant', content: content || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
      continue;
    }
    for (const block of blocks.filter(block => block.type === 'tool_result')) {
      messages.push({ role: 'tool', tool_call_id: block.tool_use_id, content: text(block.content) || (block.is_error ? 'error' : '') });
    }
    const parts = blocks.filter(block => block.type === 'text' || block.type === 'image').map(block => block.type === 'text'
      ? { type: 'text', text: block.text }
      : { type: 'image_url', image_url: { url: block.source?.type === 'base64' ? `data:${block.source.media_type};base64,${block.source.data}` : block.source?.url } });
    if (parts.length) messages.push({ role: 'user', content: parts.every(part => part.type === 'text') ? parts.map(part => part.text).join('\n') : parts });
  }
  const tools = (body.tools ?? []).filter((tool: Block) => tool.input_schema).map((tool: Block) => ({
    type: 'function', function: { name: tool.name, description: tool.description ?? '', parameters: tool.input_schema },
  }));
  const choice = body.tool_choice?.type;
  const includeUsage = options.includeUsage !== false;
  return {
    model, messages, max_tokens: body.max_tokens, stream: Boolean(body.stream),
    ...(body.stream && includeUsage ? { stream_options: { include_usage: true } } : {}),
    ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
    ...(body.stop_sequences ? { stop: body.stop_sequences } : {}),
    ...(tools.length ? { tools } : {}),
    ...(tools.length && choice ? { tool_choice: choice === 'any' ? 'required' : choice === 'tool' ? { type: 'function', function: { name: body.tool_choice.name } } : choice === 'none' ? 'none' : 'auto' } : {}),
  };
}

const stopReason = (reason: string | null | undefined) =>
  reason === 'length' ? 'max_tokens' : reason === 'tool_calls' || reason === 'function_call' ? 'tool_use' : 'end_turn';

export function fromChat(result: Block, model: string): Block {
  const message = result.choices?.[0]?.message ?? {};
  const content: Block[] = [];
  const reasoning = message.reasoning_content ?? message.reasoning;
  if (typeof reasoning === 'string' && reasoning) content.push({ type: 'thinking', thinking: reasoning });
  if (message.content) content.push({ type: 'text', text: message.content });
  for (const call of message.tool_calls ?? []) {
    let input = {};
    try { input = JSON.parse(call.function?.arguments || '{}'); } catch { input = {}; }
    content.push({ type: 'tool_use', id: call.id, name: call.function?.name, input });
  }
  return {
    id: result.id ?? `msg_${randomBytes(8).toString('hex')}`, type: 'message', role: 'assistant', model, content,
    stop_reason: stopReason(result.choices?.[0]?.finish_reason), stop_sequence: null,
    usage: { input_tokens: result.usage?.prompt_tokens ?? 0, output_tokens: result.usage?.completion_tokens ?? 0 },
  };
}

async function streamChat(upstream: Response, reply: FastifyReply, model: string) {
  reply.hijack();
  const out = reply.raw;
  out.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const send = (event: string, data: Block) => { if (!out.destroyed) out.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  send('message_start', { type: 'message_start', message: { id: `msg_${randomBytes(8).toString('hex')}`, type: 'message', role: 'assistant', model,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
  let index = -1, open: 'thinking' | 'text' | 'tool' | null = null, finish: string | null = null;
  const tools = new Map<number, number>();
  const usage = { input_tokens: 0, output_tokens: 0 };
  const close = () => { if (open) send('content_block_stop', { type: 'content_block_stop', index }); open = null; };
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
      if (out.destroyed) break;
      buffer += decoder.decode(chunk, { stream: true });
      let split;
      while ((split = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, split).trim();
        buffer = buffer.slice(split + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        let parsed: Block;
        try { parsed = JSON.parse(data); } catch { continue; }
        if (parsed.usage) { usage.input_tokens = parsed.usage.prompt_tokens ?? 0; usage.output_tokens = parsed.usage.completion_tokens ?? 0; }
        const choice = parsed.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta ?? {};
        const reasoning = delta.reasoning_content ?? delta.reasoning;
        if (typeof reasoning === 'string' && reasoning) {
          if (open !== 'thinking') { close(); index++; open = 'thinking'; send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } }); }
          send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: reasoning } });
        }
        if (delta.content) {
          if (open !== 'text') { close(); index++; open = 'text'; send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }); }
          send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: delta.content } });
        }
        for (const call of delta.tool_calls ?? []) {
          const position = call.index ?? 0;
          if (!tools.has(position)) {
            close(); index++; open = 'tool'; tools.set(position, index);
            send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: call.id ?? `call_${randomBytes(6).toString('hex')}`, name: call.function?.name ?? '', input: {} } });
          }
          if (call.function?.arguments) {
            send('content_block_delta', { type: 'content_block_delta', index: tools.get(position), delta: { type: 'input_json_delta', partial_json: call.function.arguments } });
          }
        }
        if (choice.finish_reason) finish = choice.finish_reason;
      }
    }
    close();
    send('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason(finish), stop_sequence: null }, usage });
    send('message_stop', { type: 'message_stop' });
  } catch (error) {
    if (!out.destroyed && (error as Error)?.name !== 'AbortError') {
      const message = error instanceof Error ? error.message : String(error);
      send('error', { type: 'error', error: { type: 'api_error', message: `502 server_error: ${message}` } });
    }
  } finally {
    if (!out.destroyed) out.end();
  }
}

export function toResponses(body: Block, model: string): Block {
  const input: Block[] = [];
  for (const message of body.messages ?? []) {
    if (typeof message.content === 'string') {
      input.push({ role: message.role, content: [{ type: message.role === 'assistant' ? 'output_text' : 'input_text', text: message.content }] });
      continue;
    }
    const blocks: Block[] = message.content ?? [];
    if (message.role === 'assistant') {
      const textParts = blocks.filter(block => block.type === 'text' && block.text).map(block => ({ type: 'output_text', text: String(block.text) }));
      if (textParts.length) input.push({ role: 'assistant', content: textParts });
      for (const block of blocks.filter(block => block.type === 'tool_use')) {
        input.push({ type: 'function_call', call_id: block.id, name: block.name, arguments: JSON.stringify(block.input ?? {}) });
      }
      continue;
    }
    for (const block of blocks.filter(block => block.type === 'tool_result')) {
      input.push({ type: 'function_call_output', call_id: block.tool_use_id, output: text(block.content) || (block.is_error ? 'error' : '') });
    }
    const parts = blocks.filter(block => block.type === 'text' || block.type === 'image').map(block => block.type === 'text'
      ? { type: 'input_text', text: String(block.text ?? '') }
      : { type: 'input_image', image_url: block.source?.type === 'base64' ? `data:${block.source.media_type};base64,${block.source.data}` : block.source?.url });
    if (parts.length) input.push({ role: 'user', content: parts });
  }
  const tools = (body.tools ?? []).filter((tool: Block) => tool.input_schema).map((tool: Block) => ({
    type: 'function', name: tool.name, description: tool.description ?? '', parameters: tool.input_schema,
  }));
  const choice = body.tool_choice?.type;
  const instructions = text(body.system);
  return {
    model, input, stream: Boolean(body.stream),
    ...(instructions ? { instructions } : {}),
    ...(body.max_tokens ? { max_output_tokens: body.max_tokens } : {}),
    ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
    ...(tools.length ? { tools } : {}),
    ...(tools.length && choice ? { tool_choice: choice === 'any' ? 'required' : choice === 'tool' ? { type: 'function', name: body.tool_choice.name } : choice === 'none' ? 'none' : 'auto' } : {}),
  };
}

export function fromResponses(result: Block, model: string): Block {
  const content: Block[] = [];
  for (const item of result.output ?? []) {
    if (item.type === 'reasoning') {
      const summary = (item.summary ?? []).map((part: Block) => String(part?.text ?? '')).filter(Boolean).join('\n');
      if (summary) content.push({ type: 'thinking', thinking: summary });
    } else if (item.type === 'message') {
      const joined = (item.content ?? []).filter((part: Block) => part?.type === 'output_text' || part?.type === 'text')
        .map((part: Block) => String(part.text ?? '')).join('');
      if (joined) content.push({ type: 'text', text: joined });
    } else if (item.type === 'function_call') {
      let input = {};
      try { input = JSON.parse(item.arguments || '{}'); } catch { input = {}; }
      content.push({ type: 'tool_use', id: item.call_id ?? item.id ?? `call_${randomBytes(6).toString('hex')}`, name: item.name, input });
    }
  }
  const hasTools = content.some(block => block.type === 'tool_use');
  const stop = hasTools ? 'tool_use' : result.status === 'incomplete' && result.incomplete_details?.reason === 'max_output_tokens' ? 'max_tokens' : 'end_turn';
  return {
    id: result.id ?? `msg_${randomBytes(8).toString('hex')}`, type: 'message', role: 'assistant', model, content,
    stop_reason: stop, stop_sequence: null,
    usage: { input_tokens: result.usage?.input_tokens ?? 0, output_tokens: result.usage?.output_tokens ?? 0 },
  };
}

async function streamResponses(upstream: Response, reply: FastifyReply, model: string) {
  reply.hijack();
  const out = reply.raw;
  out.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const send = (event: string, data: Block) => { if (!out.destroyed) out.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  send('message_start', { type: 'message_start', message: { id: `msg_${randomBytes(8).toString('hex')}`, type: 'message', role: 'assistant', model,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
  let index = -1, open: 'thinking' | 'text' | 'tool' | null = null, hasTool = false, incompleteMax = false;
  const toolIndex = new Map<string, number>();
  const usage = { input_tokens: 0, output_tokens: 0 };
  const close = () => { if (open) send('content_block_stop', { type: 'content_block_stop', index }); open = null; };
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
      if (out.destroyed) break;
      buffer += decoder.decode(chunk, { stream: true });
      let split;
      while ((split = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, split).trim();
        buffer = buffer.slice(split + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let parsed: Block;
        try { parsed = JSON.parse(data); } catch { continue; }
        const type = String(parsed.type ?? '');
        if ((type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') && parsed.delta) {
          if (open !== 'thinking') { close(); index++; open = 'thinking'; send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } }); }
          send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: String(parsed.delta) } });
        } else if (type === 'response.output_text.delta' && parsed.delta) {
          if (open !== 'text') { close(); index++; open = 'text'; send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }); }
          send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: String(parsed.delta) } });
        } else if (type === 'response.output_item.added' && parsed.item?.type === 'function_call') {
          close(); index++; open = 'tool'; hasTool = true;
          const itemId = String(parsed.item.id ?? parsed.item.call_id ?? index);
          toolIndex.set(itemId, index);
          send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: parsed.item.call_id ?? parsed.item.id ?? `call_${randomBytes(6).toString('hex')}`, name: parsed.item.name ?? '', input: {} } });
        } else if (type === 'response.function_call_arguments.delta' && parsed.delta) {
          const target = toolIndex.get(String(parsed.item_id ?? '')) ?? index;
          if (target >= 0) send('content_block_delta', { type: 'content_block_delta', index: target, delta: { type: 'input_json_delta', partial_json: String(parsed.delta) } });
        } else if (type === 'response.output_item.done' && parsed.item?.type === 'function_call') {
          if (open === 'tool') close();
        } else if (type === 'response.completed' || type === 'response.incomplete') {
          const resp = parsed.response ?? {};
          if (resp.usage) { usage.input_tokens = resp.usage.input_tokens ?? 0; usage.output_tokens = resp.usage.output_tokens ?? 0; }
          if (resp.status === 'incomplete' && resp.incomplete_details?.reason === 'max_output_tokens') incompleteMax = true;
        } else if (type === 'response.failed' || type === 'error') {
          const message = String(parsed.response?.error?.message ?? parsed.error?.message ?? parsed.message ?? '上游响应失败');
          const detail = isTransientUpstreamError(message) && !clientRetryablePattern.test(message) ? `502 server_error: ${message}` : message;
          send('error', { type: 'error', error: { type: 'api_error', message: detail } });
          return;
        }
      }
    }
    close();
    const stop = hasTool ? 'tool_use' : incompleteMax ? 'max_tokens' : 'end_turn';
    send('message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage });
    send('message_stop', { type: 'message_stop' });
  } catch (error) {
    if (!out.destroyed && (error as Error)?.name !== 'AbortError') {
      const message = error instanceof Error ? error.message : String(error);
      send('error', { type: 'error', error: { type: 'api_error', message: `502 server_error: ${message}` } });
    }
  } finally {
    if (!out.destroyed) out.end();
  }
}

const retryableStatuses = new Set([408, 429, 500, 502, 503, 504, 520, 521, 522, 524, 529]);
const transientErrorPattern = /upstream|http\/?2|stream\s*(failed|closed|reset|interrupted|ended|error)|econnreset|econnrefused|etimedout|epipe|enotfound|eai_again|socket hang up|other side closed|terminated|fetch failed|network.?error|connection.?(error|refused|lost|reset|closed)|timed?\s*out|timeout|reset before headers|overloaded|rate.?limit|too many requests|service.?unavailable|bad gateway|gateway timeout|internal.?error|server.?error|temporarily unavailable|premature close|unexpected eof|ended without|\b(429|500|502|503|504|520|521|522|524|529)\b/i;
const clientRetryablePattern = /overloaded|rate.?limit|too many requests|service.?unavailable|server.?error|internal.?error|connection.?error|\b(429|500|502|503|504)\b/i;

export function isTransientUpstreamError(message: string | null | undefined): boolean {
  return Boolean(message && transientErrorPattern.test(message));
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function retryDelayMs(attempt: number, retryAfterHeader: string | null, baseMs: number) {
  const seconds = retryAfterHeader ? Number(retryAfterHeader) : NaN;
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 15_000);
  return Math.min(baseMs * 2 ** attempt, 10_000);
}

export async function fetchWithRetry(url: string, init: RequestInit, signal: AbortSignal, options: { maxAttempts?: number; baseDelayMs?: number } = {}): Promise<Response> {
  const maxAttempts = options.maxAttempts ?? 4;
  const baseDelayMs = options.baseDelayMs ?? 1000;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const response = await fetch(url, { ...init, signal });
      if (!retryableStatuses.has(response.status) || attempt === maxAttempts - 1) return response;
      const delay = retryDelayMs(attempt, response.headers.get('retry-after'), baseDelayMs);
      await response.body?.cancel().catch(() => undefined);
      await waitAbortable(delay, signal);
    } catch (error) {
      if (signal.aborted || (error as Error)?.name === 'AbortError') throw error;
      lastError = error;
      if (attempt === maxAttempts - 1) break;
      await waitAbortable(retryDelayMs(attempt, null, baseDelayMs), signal);
    }
  }
  const message = lastError instanceof Error ? lastError.message : String(lastError ?? 'upstream request failed');
  return new Response(JSON.stringify({ type: 'error', error: { type: 'server_error', code: '502', message: `502 server_error: ${message}` } }), {
    status: 502, headers: { 'content-type': 'application/json' },
  });
}

export function normalizeSseErrorLine(line: string, protocol: Protocol): string {
  if (!line.startsWith('data:')) return line;
  const payload = line.slice(5).trim();
  if (!payload || payload === '[DONE]') return line;
  let parsed: Block;
  try { parsed = JSON.parse(payload); } catch { return line; }
  const type = String(parsed.type ?? '');
  if (type === 'error' && protocol === 'openai-responses') {
    const msg = String(parsed.message ?? parsed.error?.message ?? '');
    if (isTransientUpstreamError(msg) && !clientRetryablePattern.test(`${parsed.code ?? ''} ${msg}`)) {
      parsed.code = 'server_error';
      if (parsed.error && typeof parsed.error === 'object' && !parsed.error.code) parsed.error.code = 'server_error';
      return `data: ${JSON.stringify(parsed)}`;
    }
    return line;
  }
  if (type === 'response.failed' && parsed.response?.error) {
    const err = parsed.response.error;
    const msg = String(err.message ?? '');
    if (isTransientUpstreamError(msg) && !clientRetryablePattern.test(`${err.code ?? ''} ${msg}`)) {
      err.code = 'server_error';
      return `data: ${JSON.stringify(parsed)}`;
    }
    return line;
  }
  if (parsed.error && typeof parsed.error === 'object') {
    const msg = String(parsed.error.message ?? '');
    if (isTransientUpstreamError(msg) && !clientRetryablePattern.test(`${parsed.error.code ?? ''} ${parsed.error.type ?? ''} ${msg}`)) {
      if (protocol === 'anthropic-messages') parsed.error.message = `502 server_error: ${msg}`;
      else parsed.error.code = 'server_error';
      return `data: ${JSON.stringify(parsed)}`;
    }
  }
  return line;
}

function streamBreakEvent(protocol: Protocol, message: string): string {
  const detail = `502 server_error: ${message}`;
  if (protocol === 'openai-responses') return `event: error\ndata: ${JSON.stringify({ type: 'error', code: 'server_error', message: detail })}\n\n`;
  if (protocol === 'anthropic-messages') return `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: detail } })}\n\n`;
  return `data: ${JSON.stringify({ error: { code: 'server_error', type: 'server_error', message: detail } })}\n\n`;
}

async function relaySse(upstream: Response, reply: FastifyReply, protocol: Protocol) {
  reply.hijack();
  const out = reply.raw;
  out.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
      if (out.destroyed) break;
      buffer += decoder.decode(chunk, { stream: true });
      let split;
      while ((split = buffer.indexOf('\n')) >= 0) {
        const rawLine = buffer.slice(0, split);
        buffer = buffer.slice(split + 1);
        const endsCr = rawLine.endsWith('\r');
        const clean = endsCr ? rawLine.slice(0, -1) : rawLine;
        const normalized = normalizeSseErrorLine(clean, protocol);
        if (!out.destroyed) out.write(`${normalized}${endsCr ? '\r' : ''}\n`);
      }
    }
    const tail = buffer + decoder.decode();
    if (tail && !out.destroyed) out.write(normalizeSseErrorLine(tail, protocol));
  } catch (error) {
    if (!out.destroyed && (error as Error)?.name !== 'AbortError') {
      const msg = error instanceof Error ? error.message : String(error);
      out.write(streamBreakEvent(protocol, msg));
    }
  } finally {
    if (!out.destroyed) out.end();
  }
}

export function registerGateway(app: FastifyInstance, retryOptions: { maxAttempts?: number; baseDelayMs?: number } = {}) {
  const relay = async (route: Route, endpoint: string, body: Block, reply: FastifyReply, inboundBeta?: string) => {
    const anthropic = route.provider.protocol === 'anthropic-messages';
    const base = route.provider.baseUrl.replace(/\/+$/, '');
    const abort = new AbortController();
    reply.raw.once('close', () => { if (!reply.raw.writableEnded) abort.abort(); });
    const upstream = await fetchWithRetry(`${base}${anthropic && !base.endsWith('/v1') ? '/v1' : ''}/${endpoint}`, {
      method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', ...(anthropic ? { 'x-api-key': route.provider.apiKey, 'anthropic-version': '2023-06-01', ...(inboundBeta ? { 'anthropic-beta': inboundBeta } : {}) } : { authorization: `Bearer ${route.provider.apiKey}` }) },
      body: JSON.stringify({ ...body, model: route.model }),
    }, abort.signal, retryOptions);
    const contentType = upstream.headers.get('content-type') ?? 'application/json';
    if (upstream.ok && upstream.body && contentType.includes('text/event-stream')) {
      return relaySse(upstream, reply, route.provider.protocol);
    }
    return reply.code(upstream.status).type(contentType).send(upstream.body ? Readable.fromWeb(upstream.body) : '');
  };
  for (const [protocol, endpoint] of [['openai-chat', 'chat/completions'], ['openai-responses', 'responses']] as const) {
    app.post<{ Params: { token: string } }>(`/gateway/:token/v1/${endpoint}`, async (request, reply) => {
      const route = routes.get(request.params.token);
      if (!route?.native || route.provider.protocol !== protocol) return reply.code(401).send({ error: 'unknown session' });
      return relay(route, endpoint, request.body as Block, reply);
    });
  }
  app.post<{ Params: { token: string } }>('/gateway/:token/v1/messages/count_tokens', async (request, reply) => {
    if (!routes.has(request.params.token)) return reply.code(401).send({ error: 'unknown session' });
    return { input_tokens: Math.ceil(JSON.stringify(request.body ?? {}).length / 4) };
  });
  app.post<{ Params: { token: string } }>('/gateway/:token/v1/messages', async (request, reply) => {
    const route = routes.get(request.params.token);
    if (!route) return reply.code(401).send({ type: 'error', error: { type: 'authentication_error', message: 'unknown session' } });
    const body = request.body as Block;
    if (route.native) return route.provider.protocol === 'anthropic-messages' ? relay(route, 'messages', body, reply, request.headers['anthropic-beta'] as string) : reply.code(401).send({ error: 'unknown session' });
    const model = route.model;
    const abort = new AbortController();
    reply.raw.once('close', () => { if (!reply.raw.writableEnded) abort.abort(); });
    if (route.provider.protocol === 'openai-responses') {
      const upstream = await fetchWithRetry(`${route.provider.baseUrl.replace(/\/+$/, '')}/responses`, {
        method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${route.provider.apiKey}` },
        body: JSON.stringify(toResponses(body, model)),
      }, abort.signal, retryOptions);
      if (!upstream.ok) {
        const detail = await upstream.text();
        return reply.code(upstream.status).send({ type: 'error', error: { type: 'api_error', message: detail.slice(0, 2000) } });
      }
      if (body.stream) return streamResponses(upstream, reply, model);
      return fromResponses(await upstream.json() as Block, model);
    }
    const sendUpstream = (includeUsage: boolean) => fetchWithRetry(`${route.provider.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${route.provider.apiKey}` },
      body: JSON.stringify(toChat(body, model, { includeUsage })),
    }, abort.signal, retryOptions);
    let upstream = await sendUpstream(true);
    if (upstream.status === 400 && body.stream) {
      const detail = await upstream.text();
      if (/stream_options|include_usage|unknown|extra|unrecognized/i.test(detail)) {
        upstream = await sendUpstream(false);
      } else {
        return reply.code(400).send({ type: 'error', error: { type: 'invalid_request_error', message: detail.slice(0, 2000) } });
      }
    }
    if (!upstream.ok) {
      const detail = await upstream.text();
      return reply.code(upstream.status).send({ type: 'error', error: { type: 'api_error', message: detail.slice(0, 2000) } });
    }
    if (body.stream) return streamChat(upstream, reply, model);
    return fromChat(await upstream.json() as Block, model);
  });
}
