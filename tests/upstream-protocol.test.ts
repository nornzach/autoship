import test from 'node:test';
import assert from 'node:assert/strict';
import type { ModelRoute } from '../packages/contracts/src/delivery.js';
import { validateLiveRoute } from '../packages/delivery/src/live-models.js';
import { normalizeUpstream, upstreamCall } from '../packages/delivery/src/upstream.js';
import { reservationMicrousd, settlementRates } from '../packages/store/src/model-budget.js';

const route = (patch: Partial<ModelRoute> = {}): ModelRoute => ({ id: 'custom', name: 'custom', role: 'coding', provider: 'openai',
  model: 'any-model', endpoint: 'https://llm.example.com', credentialRef: 'key_1', revision: 1, probeStatus: 'ready', probeReason: null, probeDigest: null,
  protocol: 'anthropic_messages', inputUsdPerMtok: 3, outputUsdPerMtok: 15, ...patch });
const origins = ['https://llm.example.com', 'https://api.deepseek.com'];

test('custom coding routes need an allowlisted origin, a known protocol and an explicit price', () => {
  validateLiveRoute(route(), origins);
  assert.throws(() => validateLiveRoute(route({ endpoint: 'https://other.example.com' }), origins), /endpoint_not_allowlisted/);
  assert.throws(() => validateLiveRoute(route({ inputUsdPerMtok: null, outputUsdPerMtok: null }), origins), /model_price_required/);
  assert.throws(() => validateLiveRoute(route({ outputUsdPerMtok: null }), origins), /model_price_required/);
  assert.throws(() => validateLiveRoute(route({ protocol: 'grpc' as never }), origins), /model_protocol_not_supported/);
  assert.throws(() => validateLiveRoute(route({ credentialRef: null }), origins), /credential_not_configured/);
  // The pilot route keeps its built-in price, but a different model on the same host does not inherit it.
  const pilot = { endpoint: 'https://api.deepseek.com', model: 'deepseek-flash', protocol: 'openai_chat' as const, inputUsdPerMtok: null, outputUsdPerMtok: null };
  validateLiveRoute(route(pilot), origins);
  assert.throws(() => validateLiveRoute(route({ ...pilot, model: 'other' }), origins), /model_price_required/);
});

test('anthropic upstream request keeps tool round trips and normalises usage including cache tokens', () => {
  const chat = { model: 'claude-x', max_tokens: 512, messages: [
    { role: 'system', content: 'be terse' }, { role: 'user', content: 'fix it' },
    { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'edit', arguments: '{"path":"main.go"}' } }] },
    { role: 'tool', tool_call_id: 't1', content: 'ok' }, { role: 'user', content: 'continue' },
  ], tools: [{ type: 'function', function: { name: 'edit', description: 'edit', parameters: { type: 'object' } } }] };
  const call = upstreamCall(route(), chat, 'secret');
  assert.equal(call.url, 'https://llm.example.com/v1/messages');
  assert.equal(call.headers['x-api-key'], 'secret');
  assert.equal(call.headers.Authorization, undefined);
  const body = call.body as { system: string; messages: { role: string; content: Record<string, unknown>[] }[] };
  assert.equal(body.system, 'be terse');
  // Consecutive tool_result + user text must merge: Anthropic rejects two adjacent user turns.
  assert.deepEqual(body.messages.map(m => m.role), ['user', 'assistant', 'user']);
  assert.equal(body.messages[2]!.content[0]!.type, 'tool_result');
  assert.equal(upstreamCall(route({ endpoint: 'https://llm.example.com/v1/' }), chat, 'k').url, 'https://llm.example.com/v1/messages');
  const result = normalizeUpstream(route(), { id: 'm1', model: 'claude-x', stop_reason: 'tool_use',
    content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 't2', name: 'edit', input: { path: 'a.go' } }],
    usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 2, output_tokens: 4 } });
  assert.equal(result.choices![0]!.finish_reason, 'tool_calls');
  assert.equal(result.usage.input_tokens, 17);
  assert.equal(result.usage.output_tokens, 4);
  assert.equal((result.choices![0]!.message.tool_calls as { id: string }[])[0]!.id, 't2');
});

test('responses upstream request and response map to the internal chat shape', () => {
  const responses = route({ protocol: 'openai_responses' });
  const call = upstreamCall(responses, { model: 'm', max_tokens: 64, messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }] }, 'secret');
  assert.equal(call.url, 'https://llm.example.com/responses');
  assert.equal(call.headers.Authorization, 'Bearer secret');
  assert.deepEqual(call.body, { model: 'm', input: [{ role: 'user', content: 'hi' }], store: false, instructions: 's', max_output_tokens: 64 });
  const result = normalizeUpstream(responses, { id: 'r1', model: 'm', status: 'completed', usage: { input_tokens: 3, output_tokens: 2 },
    output: [{ type: 'function_call', call_id: 'c1', name: 'edit', arguments: '{"path":"a.go"}' }] });
  assert.equal(result.choices![0]!.finish_reason, 'tool_calls');
  assert.equal(normalizeUpstream(responses, { model: 'm', status: 'incomplete', output: [] }).choices![0]!.finish_reason, 'length');
});

test('openai chat uses max_completion_tokens only on api.openai.com', () => {
  const chat = route({ protocol: 'openai_chat', endpoint: 'https://api.openai.com' });
  const hosted = upstreamCall(chat, { model: 'm', max_tokens: 9, messages: [] }, 'k');
  assert.equal(hosted.url, 'https://api.openai.com/chat/completions');
  assert.deepEqual(hosted.body, { model: 'm', messages: [], max_completion_tokens: 9 });
  assert.equal((upstreamCall(route({ protocol: 'openai_chat' }), { model: 'm', max_tokens: 9, messages: [] }, 'k').body as { max_tokens: number }).max_tokens, 9);
});

test('budget reservation and settlement follow the route price and keep the pilot default', () => {
  const limits = { maxRequestBytes: 1000000, maxOutputTokens: 4096 };
  const pilot = reservationMicrousd(limits, route({ inputUsdPerMtok: null, outputUsdPerMtok: null }));
  assert.equal(pilot, Math.ceil(1000000 * 0.3 + 4096 * 1.2));
  // A dearer route must reserve more, otherwise the budget cap could be exceeded before settlement.
  assert.ok(reservationMicrousd(limits, route({ inputUsdPerMtok: 3, outputUsdPerMtok: 15 })) > pilot);
  assert.deepEqual(settlementRates(route({ inputUsdPerMtok: null, outputUsdPerMtok: null })), { input: 0.3, output: 1.2 });
  assert.deepEqual(settlementRates(route({ provider: 'typesafe', inputUsdPerMtok: null, outputUsdPerMtok: null })), { input: 0.042, output: 0 });
  assert.deepEqual(settlementRates(route()), { input: 3, output: 15 });
});
