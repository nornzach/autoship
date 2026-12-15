import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { fromChat, fromResponses, isTransientUpstreamError, normalizeSseErrorLine, openGateway, registerGateway, toChat, toResponses } from '../apps/server/src/gateway.js';
import type { ResolvedProvider } from '../apps/server/src/agents.js';

test('isolated native sessions have a revocable capability for one model, not a provider credential', async context => {
  const app = Fastify();
  registerGateway(app);
  context.after(() => app.close());
  const session = openGateway({ protocol: 'openai-responses', baseUrl: 'https://provider.invalid/v1', apiKey: 'fixture' } as ResolvedProvider, 'openai-responses', 'selected');
  const url = `${new URL(session.url).pathname}/responses`;
  context.mock.method(globalThis, 'fetch', async (upstream: string, options: RequestInit) => {
    assert.equal(upstream, 'https://provider.invalid/v1/responses');
    assert.equal(JSON.parse(String(options.body)).model, 'selected');
    assert.notEqual(session.token, 'fixture');
    return Response.json({ result: 'ok' });
  });
  const request = () => app.inject({ method: 'POST', url, payload: { model: 'different', input: 'test' } });
  try { assert.deepEqual((await request()).json(), { result: 'ok' }); } finally { session.close(); }
  assert.equal((await request()).statusCode, 401);
});

test('anthropic requests with tools and tool results become chat completions', () => {
  const chat = toChat({
    system: [{ type: 'text', text: 'be brief' }], max_tokens: 100, stream: true, tool_choice: { type: 'any' },
    tools: [{ name: 'Read', description: 'read a file', input_schema: { type: 'object' } }],
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'text', text: 'reading' }, { type: 'tool_use', id: 'u1', name: 'Read', input: { path: 'a' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'u1', content: 'body' }, { type: 'text', text: 'go on' }] },
    ],
  }, 'deepseek-chat');
  assert.deepEqual(chat.messages, [
    { role: 'system', content: 'be brief' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'reading', tool_calls: [{ id: 'u1', type: 'function', function: { name: 'Read', arguments: '{"path":"a"}' } }] },
    { role: 'tool', tool_call_id: 'u1', content: 'body' },
    { role: 'user', content: 'go on' },
  ]);
  assert.equal(chat.model, 'deepseek-chat');
  assert.equal(chat.tool_choice, 'required');
  assert.deepEqual(chat.stream_options, { include_usage: true });
  assert.deepEqual(chat.tools, [{ type: 'function', function: { name: 'Read', description: 'read a file', parameters: { type: 'object' } } }]);
});

test('chat completions with tool calls become anthropic messages', () => {
  const message = fromChat({
    id: 'c1', choices: [{ finish_reason: 'tool_calls', message: { content: 'ok', tool_calls: [{ id: 't', function: { name: 'Bash', arguments: '{"command":"ls"}' } }] } }],
    usage: { prompt_tokens: 7, completion_tokens: 3 },
  }, 'deepseek-chat');
  assert.deepEqual(message.content, [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 't', name: 'Bash', input: { command: 'ls' } }]);
  assert.equal(message.stop_reason, 'tool_use');
  assert.deepEqual(message.usage, { input_tokens: 7, output_tokens: 3 });
});

test('gateway preserves reasoning_content as thinking blocks and allows omitting stream_options', () => {
  const chat = toChat({ max_tokens: 50, stream: true, messages: [{ role: 'user', content: 'hi' }] }, 'r1', { includeUsage: false });
  assert.equal('stream_options' in chat, false);
  const message = fromChat({
    id: 'c2', choices: [{ finish_reason: 'stop', message: { reasoning_content: 'step 1', content: 'done' } }],
    usage: { prompt_tokens: 5, completion_tokens: 2 },
  }, 'r1');
  assert.deepEqual(message.content, [{ type: 'thinking', thinking: 'step 1' }, { type: 'text', text: 'done' }]);
});

test('anthropic requests and responses translate cleanly to and from openai-responses (non-streaming and streaming)', async context => {
  const req = toResponses({
    system: 'be concise', max_tokens: 200, stream: false, tool_choice: { type: 'tool', name: 'Read' },
    tools: [{ name: 'Read', description: 'read file', input_schema: { type: 'object' } }],
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 'c1', name: 'Read', input: { path: 'a.ts' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'hello' }] },
    ],
  }, 'gpt-5');
  assert.equal(req.instructions, 'be concise');
  assert.equal(req.max_output_tokens, 200);
  assert.deepEqual(req.tool_choice, { type: 'function', name: 'Read' });
  assert.equal(req.input.length, 4);
  assert.equal(req.input[2].type, 'function_call');
  assert.equal(req.input[3].type, 'function_call_output');

  const msg = fromResponses({
    id: 'resp_1', status: 'completed',
    output: [
      { type: 'reasoning', summary: [{ text: 'plan' }] },
      { type: 'message', content: [{ type: 'output_text', text: 'working' }] },
      { type: 'function_call', call_id: 'c2', name: 'Bash', arguments: '{"command":"pwd"}' },
    ],
    usage: { input_tokens: 11, output_tokens: 4 },
  }, 'gpt-5');
  assert.deepEqual(msg.content, [
    { type: 'thinking', thinking: 'plan' },
    { type: 'text', text: 'working' },
    { type: 'tool_use', id: 'c2', name: 'Bash', input: { command: 'pwd' } },
  ]);
  assert.equal(msg.stop_reason, 'tool_use');
  assert.deepEqual(msg.usage, { input_tokens: 11, output_tokens: 4 });

  const app = Fastify();
  registerGateway(app);
  context.after(() => app.close());
  const session = openGateway({ protocol: 'openai-responses', baseUrl: 'https://provider.invalid/v1', apiKey: 'secret' } as ResolvedProvider, 'anthropic-messages', 'gpt-5');
  context.after(() => session.close());
  const sse = [
    `data: ${JSON.stringify({ type: 'response.reasoning_summary_text.delta', delta: 'think' })}`,
    `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'hi ' })}`,
    `data: ${JSON.stringify({ type: 'response.output_item.added', item: { id: 'fc_1', type: 'function_call', call_id: 'call_9', name: 'Read' } })}`,
    `data: ${JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"p":1}' })}`,
    `data: ${JSON.stringify({ type: 'response.output_item.done', item: { id: 'fc_1', type: 'function_call' } })}`,
    `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 9, output_tokens: 6 } } })}`,
  ].join('\n\n') + '\n\n';
  context.mock.method(globalThis, 'fetch', async (upstream: string) => {
    assert.equal(upstream, 'https://provider.invalid/v1/responses');
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  });
  const res = await app.inject({ method: 'POST', url: `${new URL(session.url).pathname}/v1/messages`, payload: { stream: true, messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /thinking_delta/);
  assert.match(res.body, /text_delta/);
  assert.match(res.body, /input_json_delta/);
  assert.match(res.body, /"stop_reason":"tool_use"/);
});

test('gateway retries transient upstream failures and normalizes mid-stream HTTP/2 errors for agent retry', async context => {
  const app = Fastify();
  registerGateway(app, { maxAttempts: 3, baseDelayMs: 1 });
  context.after(() => app.close());
  const session = openGateway({ protocol: 'openai-responses', baseUrl: 'https://provider.invalid/v1', apiKey: 'secret' } as ResolvedProvider, 'openai-responses', 'infron/a-6.3');
  context.after(() => session.close());

  let calls = 0;
  context.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls === 1) throw new TypeError('fetch failed');
    if (calls === 2) return new Response('bad gateway', { status: 502 });
    const sse = [
      'event: response.output_text.delta',
      `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'partial' })}`,
      '',
      'event: error',
      `data: ${JSON.stringify({ type: 'error', code: null, message: 'Upstream HTTP/2 stream failed' })}`,
      '',
    ].join('\n');
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  });

  const res = await app.inject({ method: 'POST', url: `${new URL(session.url).pathname}/responses`, payload: { stream: true, input: 'hi' } });
  assert.equal(calls, 3);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /"code":"server_error"/);
  assert.match(res.body, /Upstream HTTP\/2 stream failed/);

  // Permanent errors must pass through untouched so agents fail fast
  const permanent = `data: ${JSON.stringify({ type: 'error', code: 'invalid_request_error', message: 'Invalid model' })}`;
  assert.equal(normalizeSseErrorLine(permanent, 'openai-responses'), permanent);
  assert.equal(isTransientUpstreamError('Error Code null: Upstream HTTP/2 stream failed'), true);
  assert.equal(isTransientUpstreamError('Invalid API key'), false);
});

test('gateway emits a retryable SSE error if the upstream stream drops mid-flight', async context => {
  const app = Fastify();
  registerGateway(app, { maxAttempts: 1, baseDelayMs: 1 });
  context.after(() => app.close());
  const session = openGateway({ protocol: 'openai-responses', baseUrl: 'https://provider.invalid/v1', apiKey: 'secret' } as ResolvedProvider, 'openai-responses', 'infron/a-6.3');
  context.after(() => session.close());

  context.mock.method(globalThis, 'fetch', async () => {
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'hi' })}\n\n`));
          return;
        }
        controller.error(new Error('terminated'));
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  });

  const res = await app.inject({ method: 'POST', url: `${new URL(session.url).pathname}/responses`, payload: { stream: true, input: 'hi' } });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /"code":"server_error"/);
  assert.match(res.body, /terminated/);
});
