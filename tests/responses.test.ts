import test from 'node:test';
import assert from 'node:assert/strict';
import { responsesToOpenAI, openAIToResponses, responsesSSE } from '../packages/delivery/src/responses.js';
import type { ModelResponse } from '../packages/delivery/src/live-models.js';

test('codex responses request translates to chat and back with tool round-trip', () => {
  const body = {
    model: 'ignored', instructions: 'be terse', stream: true, max_output_tokens: 256,
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix it' }] },
      { type: 'function_call', call_id: 'c1', name: 'edit', arguments: '{"path":"main.go"}' },
      { type: 'function_call_output', call_id: 'c1', output: 'ok' },
    ],
    tools: [{ type: 'function', name: 'edit', description: 'edit', parameters: { type: 'object' } }],
  };
  const out = responsesToOpenAI(body, 'deepseek-flash') as Record<string, any>;
  assert.equal(out.model, 'deepseek-flash');
  assert.equal(out.messages[0].role, 'system');
  assert.equal(out.messages[2].tool_calls[0].id, 'c1');
  assert.equal(out.messages[3].role, 'tool');
  const result: ModelResponse = { model: 'deepseek-flash', id: 'r1', usage: { prompt_tokens: 7, completion_tokens: 3 },
    choices: [{ index: 0, finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'edit', arguments: '{"path":"main.go"}' } }] } }] };
  const resp = openAIToResponses(result) as Record<string, any>;
  assert.equal(resp.object, 'response');
  assert.equal(resp.status, 'completed');
  assert.equal(resp.output[0].type, 'function_call');
  assert.equal(resp.output[0].call_id, 'c2');
  assert.equal(resp.usage.total_tokens, 10);
  const sse = responsesSSE(result).join('');
  assert.ok(sse.includes('event: response.created'));
  assert.ok(sse.includes('response.function_call_arguments.delta'));
  assert.ok(sse.includes('event: response.completed'));
});