import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { fromChat, openGateway, registerGateway, toChat } from '../apps/server/src/gateway.js';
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
