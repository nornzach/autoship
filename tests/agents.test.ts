import assert from 'node:assert/strict';
import { test } from 'node:test';
import { adapters, parseJson } from '../apps/server/src/agents.js';

const parse = (id: keyof typeof adapters, lines: unknown[]) => {
  const parser = adapters[id].parser();
  return lines.flatMap(line => parser(JSON.stringify(line)));
};

test('pi events become deltas, tool calls, messages, usage and errors', () => {
  const events = parse('pi', [
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hel' } },
    { type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'npm test' } },
    { type: 'tool_execution_end', toolCallId: 't1', isError: false, result: { content: [{ type: 'text', text: 'ok' }] } },
    { type: 'message_end', message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'Done' }],
      usage: { input: 10, output: 5, cacheRead: 2, cost: { total: 0.01 } }, stopReason: 'error', errorMessage: 'boom' } },
  ]);
  assert.deepEqual(events, [
    { type: 'delta', text: 'Hel' },
    { type: 'tool', id: 't1', name: 'bash', input: { command: 'npm test' } },
    { type: 'tool_result', id: 't1', ok: true, output: 'ok' },
    { type: 'message', text: 'Done' },
    { type: 'usage', total: false, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, costUsd: 0.01 } },
    { type: 'model', model: 'm' },
    { type: 'error', message: 'boom' },
  ]);
});

test('claude code stream-json becomes the same event shapes with a total usage', () => {
  const events = parse('claude-code', [
    { type: 'system', subtype: 'init', model: 'glm-5' },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Reading' }, { type: 'tool_use', id: 'u1', name: 'Read', input: { file_path: 'a.ts' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'u1', content: [{ type: 'text', text: 'file' }], is_error: true }] } },
    { type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.2, usage: { input_tokens: 3, cache_creation_input_tokens: 4, output_tokens: 5, cache_read_input_tokens: 6 } },
  ]);
  assert.deepEqual(events, [
    { type: 'model', model: 'glm-5' },
    { type: 'delta', text: 'Hi' },
    { type: 'message', text: 'Reading' },
    { type: 'tool', id: 'u1', name: 'Read', input: { file_path: 'a.ts' } },
    { type: 'tool_result', id: 'u1', ok: false, output: 'file' },
    { type: 'usage', total: true, usage: { inputTokens: 7, outputTokens: 5, cacheReadTokens: 6, costUsd: 0.2 } },
  ]);
});

test('a successful pi retry clears a transient failure while exhausted retries preserve the final error', () => {
  const attempt = { type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'terminated' } };
  assert.deepEqual(parse('pi', [attempt, { type: 'auto_retry_end', success: true }]), [{ type: 'error', message: 'terminated' }, { type: 'recovered' }]);
  assert.deepEqual(parse('pi', [{ type: 'auto_retry_end', success: false, finalError: 'unavailable' }]), [{ type: 'error', message: 'unavailable' }]);
});

test('claude code gets the configured model injected for every model slot', () => {
  const provider = { id: 'p', name: 'p', protocol: 'anthropic-messages' as const, baseUrl: 'https://example.com/anthropic', models: ['glm-5'], hasKey: true, createdAt: '', apiKey: 'k' };
  const launch = adapters['claude-code'].launch({ prompt: 'x', system: 's', readOnly: true, provider, baseUrl: provider.baseUrl, model: 'glm-5', execution: 'docker', sessionDir: '/s' });
  assert.equal(launch.env.ANTHROPIC_BASE_URL, provider.baseUrl);
  assert.equal(launch.env.ANTHROPIC_AUTH_TOKEN, 'k');
  for (const key of ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL']) {
    assert.equal(launch.env[key], 'glm-5');
  }
  assert.ok(launch.args.includes('--disallowedTools'));
});

test('pi resolves the provider key at request time without persisting it in the session config', () => {
  const provider = { id: 'local', name: 'test', protocol: 'openai-chat' as const, baseUrl: 'https://example.test/v1', models: ['test'], hasKey: true, createdAt: '', apiKey: 'fixture-secret' };
  const launch = adapters.pi.launch({ prompt: 'check', system: '', readOnly: true, provider, baseUrl: provider.baseUrl, model: 'test', execution: 'host', sessionDir: '/session' });
  assert.equal(launch.env.AUTOSHIP_MODEL_KEY, provider.apiKey);
  assert.equal(JSON.parse(launch.files[0]!.content).providers.autoship.apiKey, '!printenv AUTOSHIP_MODEL_KEY');
  assert.ok(!JSON.stringify([launch.files, launch.args]).includes(provider.apiKey));
});

test('parseJson extracts the final JSON object even when prose includes braces or markdown fences', () => {
  assert.deepEqual(parseJson('Inspecting {foo} first.\n```json\n{"action":"reply","reason":"ok"}\n```'), { action: 'reply', reason: 'ok' });
  assert.deepEqual(parseJson('Example {a: 1} in prose.\n{"verdict":"ok","summary":"done"}'), { verdict: 'ok', summary: 'done' });
  assert.equal(parseJson('[1, 2, 3]'), null);
});
