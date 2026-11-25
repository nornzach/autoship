import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Protocol } from '../../../packages/contracts/src/index.js';
import type { ResolvedProvider } from './agents.js';
import { config } from './config.js';

interface Route { provider: ResolvedProvider; model: string; native: boolean }

const routes = new Map<string, Route>();

export function openGateway(provider: ResolvedProvider, client: Protocol, model: string) {
  const native = client === provider.protocol;
  if (!native && (client !== 'anthropic-messages' || provider.protocol !== 'openai-chat')) {
    throw new Error(`暂不支持把 ${client} 转换到 ${provider.protocol}；请为这个 agent 选择 ${client} 或 openai-chat 协议的模型`);
  }
  const token = randomBytes(24).toString('hex');
  routes.set(token, { provider, model, native });
  const prefix = native && client !== 'anthropic-messages' ? '/v1' : '';
  return { token, url: `http://127.0.0.1:${config.port}/gateway/${token}${prefix}`, close: () => { routes.delete(token); } };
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
      send('error', { type: 'error', error: { type: 'api_error', message: error instanceof Error ? error.message : String(error) } });
    }
  } finally {
    if (!out.destroyed) out.end();
  }
}

export function registerGateway(app: FastifyInstance) {
  const relay = async (route: Route, endpoint: string, body: Block, reply: FastifyReply, inboundBeta?: string) => {
    const anthropic = route.provider.protocol === 'anthropic-messages';
    const base = route.provider.baseUrl.replace(/\/+$/, '');
    const abort = new AbortController();
    reply.raw.once('close', () => { if (!reply.raw.writableEnded) abort.abort(); });
    const upstream = await fetch(`${base}${anthropic && !base.endsWith('/v1') ? '/v1' : ''}/${endpoint}`, {
      method: 'POST', redirect: 'error', signal: abort.signal,
      headers: { 'content-type': 'application/json', ...(anthropic ? { 'x-api-key': route.provider.apiKey, 'anthropic-version': '2023-06-01', ...(inboundBeta ? { 'anthropic-beta': inboundBeta } : {}) } : { authorization: `Bearer ${route.provider.apiKey}` }) },
      body: JSON.stringify({ ...body, model: route.model }),
    });
    return reply.code(upstream.status).type(upstream.headers.get('content-type') ?? 'application/json').send(upstream.body ? Readable.fromWeb(upstream.body) : '');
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
    const sendUpstream = (includeUsage: boolean) => fetch(`${route.provider.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${route.provider.apiKey}` },
      body: JSON.stringify(toChat(body, model, { includeUsage })),
      signal: abort.signal,
    });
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
