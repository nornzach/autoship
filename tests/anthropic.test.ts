import test from 'node:test';
import assert from 'node:assert/strict';
import { anthropicToOpenAI, openAIToAnthropic, anthropicSSE } from '../packages/delivery/src/anthropic.js';
import type { ModelResponse } from '../packages/delivery/src/live-models.js';

test('anthropic request translates to openai chat including tool round-trip', () => {
  const body = {
    model: 'ignored', max_tokens: 512, system: 'be terse', stream: true,
    messages: [
      { role: 'user', content: 'fix it' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'edit', input: { path: 'main.go' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
    ],
    tools: [{ name: 'edit', description: 'edit file', input_schema: { type: 'object' } }],
  };
  const out = anthropicToOpenAI(body, 'deepseek-flash') as Record<string, any>;
  assert.equal(out.model, 'deepseek-flash');
  assert.equal(out.stream, true);
  assert.deepEqual(out.messages[0], { role: 'system', content: 'be terse' });
  assert.equal(out.messages[2].tool_calls[0].function.name, 'edit');
  assert.equal(out.messages[3].role, 'tool');
  assert.equal(out.messages[3].tool_call_id, 't1');
  assert.equal(out.tools[0].function.parameters.type, 'object');
});

test('openai response translates to anthropic message and SSE event sequence', () => {
  const result: ModelResponse = {
    model: 'deepseek-flash', id: 'r1', usage: { prompt_tokens: 10, completion_tokens: 5 },
    choices: [{ index: 0, finish_reason: 'tool_calls', message: { content: 'thinking', tool_calls: [{ id: 't1', type: 'function', function: { name: 'edit', arguments: '{"path":"main.go"}' } }] } }],
  };
  const msg = openAIToAnthropic(result) as Record<string, any>;
  assert.equal(msg.type, 'message');
  assert.equal(msg.stop_reason, 'tool_use');
  assert.equal(msg.content[0].type, 'text');
  assert.equal(msg.content[1].type, 'tool_use');
  assert.deepEqual(msg.content[1].input, { path: 'main.go' });
  assert.equal(msg.usage.input_tokens, 10);
  const sse = anthropicSSE(result).join('');
  assert.ok(sse.includes('event: message_start'));
  assert.ok(sse.includes('event: content_block_delta'));
  assert.ok(sse.includes('input_json_delta'));
  assert.ok(sse.trimEnd().endsWith('event: message_stop\ndata: {"type":"message_stop"}'));
});