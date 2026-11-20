import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';
import type { ModelRoute } from '../../contracts/src/delivery.js';
import { chat } from './live-models.js';
import type { ModelResponse } from './live-models.js';
import { anthropicToOpenAI, openAIToAnthropic, anthropicSSE } from './anthropic.js';
import { responsesToOpenAI, openAIToResponses, responsesSSE } from './responses.js';
import { DeliveryStore } from '../../store/src/delivery-store.js';
import type { ModelLimits, ModelContext } from '../../store/src/model-budget.js';

export interface ExecutorModelProxy {
  request(routeId: string, routeRevision: number, body: Record<string, unknown>, signal: AbortSignal): Promise<ModelResponse>;
  recordExecution(event: unknown, sessionId: string, routeId: string): Promise<boolean>;
}
export interface ExecutorModelContext {
  purpose: string; limits?: ModelLimits; prompt?: string; proxy: ExecutorModelProxy; claim?: undefined;
}
export type AgentModelContext = ModelContext | ExecutorModelContext;
function isExecutorContext(context: AgentModelContext): context is ExecutorModelContext {
  return 'proxy' in context && typeof context.proxy === 'object' && context.proxy !== null;
}

export async function modelBroker(directory: string, route: ModelRoute, context: AgentModelContext, signal: AbortSignal,
  allowedPath?: (path: string) => boolean, requestModel = chat) {
  let calls = 0, busy = false, telemetryBusy = false;
  let capacityDenied: 'model_budget_exhausted' | 'run_model_call_limit' | 'attempt_model_call_limit' | undefined;
  const shutdown = new AbortController();
  const lifetime = AbortSignal.any([signal, shutdown.signal]);
  const pending = new Set<Promise<void>>();
  const executorContext = isExecutorContext(context) ? context : null;
  const databaseContext = executorContext ? null : context as ModelContext;
  const maxCalls = context.limits?.maxCalls ?? 8, maxRequestBytes = context.limits?.maxRequestBytes ?? 65536;
  const delivery = databaseContext ? new DeliveryStore(databaseContext.pool) : null, sessionId = randomUUID();
  const volume = process.env.AUTOSHIP_BROKER_VOLUME, root = process.env.AUTOSHIP_BROKER_ROOT;
  if (Boolean(volume) !== Boolean(root) || volume && (!/^[A-Za-z0-9][A-Za-z0-9_.-]+$/.test(volume) || !path.isAbsolute(root!))) {
    throw new Error('model_broker_storage_invalid');
  }
  if (root) {
    const stat = await lstat(root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      throw new Error('model_broker_directory_unsafe');
    }
  }
  const brokerDirectory = root ? path.join(root, sessionId) : path.join(directory, 'broker');
  await mkdir(brokerDirectory, { mode: 0o700 });
  const mount = volume
    ? `type=volume,src=${volume},dst=/broker,volume-subpath=${sessionId},readonly`
    : `type=bind,src=${brokerDirectory},dst=/broker,readonly`;
  async function handle(request: http.IncomingMessage, response: http.ServerResponse, requestSignal: AbortSignal) {
    if (request.method === 'POST' && request.url === '/v1/execution-events') {
      if ((!context.claim && !executorContext) || requestSignal.aborted || telemetryBusy) { response.writeHead(409); response.end(); return; }
      telemetryBusy = true;
      try {
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of request) { size += chunk.length; if (size > 2048) throw new Error('event_too_large'); chunks.push(chunk); }
        const event = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const accepted = executorContext
          ? await executorContext.proxy.recordExecution(event, sessionId, route.id)
          : context.claim ? await delivery!.recordExecution(context.claim, event, sessionId, route.id, allowedPath) : false;
        response.writeHead(accepted ? 204 : 409); response.end();
      } catch { response.writeHead(400); response.end(); }
      finally { telemetryBusy = false; }
      return;
    }
    const isOpenAI = request.url === '/v1/chat/completions', isAnthropic = request.url === '/v1/messages', isResponses = request.url === '/v1/responses';
    if (maxCalls !== null && calls >= maxCalls) capacityDenied ??= 'attempt_model_call_limit';
    if (capacityDenied) {
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: capacityDenied } })); return;
    }
    if (request.method !== 'POST' || (!isOpenAI && !isAnthropic && !isResponses) || busy || requestSignal.aborted) {
      response.writeHead(429); response.end('{"error":{"message":"attempt_model_gate_denied"}}'); return;
    }
    busy = true;
    try {
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of request) { size += chunk.length; if (size > maxRequestBytes) throw new Error('request_too_large'); chunks.push(chunk); }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      calls++;
      const openAIBody = isAnthropic ? anthropicToOpenAI(body, route.model) : isResponses ? responsesToOpenAI(body, route.model) : body;
      // The gateway enforces the per-attempt tool allowlist centrally: interactive
      // or out-of-policy client tools are dropped before reaching the model.
      const allowedTools = context.limits?.allowedTools ?? ['read', 'write', 'edit'];
      const toolList = openAIBody.tools as { function?: { name?: string } }[] | undefined;
      if (Array.isArray(toolList)) openAIBody.tools = toolList.filter(t => allowedTools.includes(t.function?.name ?? ''));
      requestSignal.throwIfAborted();
      const result = executorContext
        ? await executorContext.proxy.request(route.id, route.revision, openAIBody, requestSignal)
        : await requestModel(route, openAIBody, databaseContext!, requestSignal);
      requestSignal.throwIfAborted();
      const choice = result.choices?.[0];
      if (!choice || !['stop', 'tool_calls'].includes(choice.finish_reason)) throw new Error('incomplete_model_response');
      if (isResponses) {
        if (body.stream) {
          response.writeHead(200, { 'Content-Type': 'text/event-stream' });
          for (const event of responsesSSE(result)) response.write(event);
          response.end();
        } else { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(openAIToResponses(result))); }
      } else if (isAnthropic) {
        if (body.stream) {
          response.writeHead(200, { 'Content-Type': 'text/event-stream' });
          for (const event of anthropicSSE(result)) response.write(event);
          response.end();
        } else { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(openAIToAnthropic(result))); }
      } else if (body.stream) {
        // Pi consumes standard OpenAI SSE; upstream is bounded non-streaming so
        // the usage receipt commits before the agent gets any effective output.
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const message = choice.message as { content?: string | null; tool_calls?: Record<string, unknown>[] };
        const delta = { role: 'assistant', content: message.content ?? '', ...(message.tool_calls ? {
          tool_calls: message.tool_calls.map((tool, index) => ({ ...tool, index })),
        } : {}) };
        const chunk = { id: result.id, created: result.created, object: 'chat.completion.chunk', model: result.model };
        response.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
        response.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason }], usage: result.usage })}\n\n`);
        response.end('data: [DONE]\n\n');
      } else { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(result)); }
    } catch (error) {
      if (error instanceof Error && (error.message === 'model_budget_exhausted' || error.message === 'run_model_call_limit')) capacityDenied = error.message;
      if (!requestSignal.aborted) console.error('broker_call_error', request.url, error instanceof Error ? error.message : String(error));
      if (!response.destroyed) {
        if (response.headersSent) response.destroy();
        else {
          response.writeHead(capacityDenied ? 400 : 502, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ type: 'error', error: { type: capacityDenied ? 'invalid_request_error' : 'api_error',
            message: capacityDenied ?? 'model_broker_call_failed' } }));
        }
      }
    } finally { busy = false; }
  }
  const server = http.createServer((request, response) => {
    const disconnected = new AbortController();
    const abort = () => disconnected.abort();
    const onClose = () => { if (!response.writableFinished) abort(); };
    request.once('aborted', abort); response.once('close', onClose);
    const operation = handle(request, response, AbortSignal.any([lifetime, disconnected.signal])).finally(() => {
      request.removeListener('aborted', abort); response.removeListener('close', onClose); pending.delete(operation);
    });
    pending.add(operation);
    void operation.catch(() => response.destroy());
  });
  server.requestTimeout = 70000; server.headersTimeout = 10000;
  const socketPath = `${brokerDirectory}/model.sock`;
  const useDirectoryFd = Buffer.byteLength(socketPath) > (process.platform === 'linux' ? 107 : 103);
  if (useDirectoryFd && process.platform !== 'linux') throw new Error('executor_workspace_socket_path_too_long');
  const socketDir = useDirectoryFd ? await open(brokerDirectory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW) : undefined;
  const bindPath = socketDir ? `/proc/self/fd/${socketDir.fd}/model.sock` : socketPath;
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(bindPath, resolve); });
    // Shared virtiofs mounts silently ignore socket chmod; native volumes enforce it.
    await chmod(socketPath, 0o600);
  } catch (error) {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await socketDir?.close();
    if (root) await rm(brokerDirectory, { recursive: true, force: true });
    throw error;
  }
  let closing: Promise<void> | undefined;
  return { mount, throwIfCapacityDenied: () => { if (capacityDenied) throw new Error(capacityDenied); }, close: () => closing ??= (async () => {
    shutdown.abort();
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    // Socket closure does not await the upstream call's budget settlement.
    await Promise.allSettled([...pending]);
    await closed;
    await socketDir?.close();
    if (root) await rm(brokerDirectory, { recursive: true, force: true });
  })(), count: () => calls };
}
