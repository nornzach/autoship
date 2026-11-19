import type { ModelResponse } from './live-models.js';

// Minimal Anthropic <-> OpenAI translation for the trusted per-attempt broker.
// Only the shapes the supported CLIs emit are handled; anything else is rejected
// upstream by the budget gate. Upstream stays bounded non-streaming; streaming
// clients receive synthesized SSE after the usage receipt commits.
type Block = Record<string, unknown>;

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(b => (b as Block).type === 'text' ? String((b as Block).text ?? '') : '').join('');
  return '';
}

export function anthropicToOpenAI(body: Record<string, unknown>, model: string): Record<string, unknown> {
  const messages: Record<string, unknown>[] = [];
  const system = textOf(body.system);
  if (system) messages.push({ role: 'system', content: system });
  for (const raw of (Array.isArray(body.messages) ? body.messages : []) as Block[]) {
    const role = raw.role === 'assistant' ? 'assistant' : 'user';
    const content = raw.content;
    if (typeof content === 'string') { messages.push({ role, content }); continue; }
    const blocks = (Array.isArray(content) ? content : []) as Block[];
    if (role === 'assistant') {
      const text = blocks.filter(b => b.type === 'text').map(b => String(b.text ?? '')).join('');
      const toolCalls = blocks.filter(b => b.type === 'tool_use').map(b => ({
        id: String(b.id ?? ''), type: 'function', function: { name: String(b.name ?? ''), arguments: JSON.stringify(b.input ?? {}) },
      }));
      messages.push({ role, content: text || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
    } else {
      const toolResults = blocks.filter(b => b.type === 'tool_result');
      if (toolResults.length) {
        for (const b of toolResults) messages.push({ role: 'tool', tool_call_id: String(b.tool_use_id ?? ''), content: textOf(b.content) });
        const text = blocks.filter(b => b.type === 'text').map(b => String(b.text ?? '')).join('');
        if (text) messages.push({ role, content: text });
      } else {
        messages.push({ role, content: textOf(content) });
      }
    }
  }
  const tools = (Array.isArray(body.tools) ? body.tools : []) as Block[];
  return {
    model, messages, max_tokens: body.max_tokens,
    ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
    ...(tools.length ? { tools: tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description ?? '', parameters: t.input_schema ?? { type: 'object' } } })) } : {}),
    ...(body.stream ? { stream: true } : {}),
  };
}

function stopReason(finish: string): string {
  return finish === 'tool_calls' ? 'tool_use' : finish === 'length' ? 'max_tokens' : 'end_turn';
}

export function openAIToAnthropic(result: ModelResponse): Record<string, unknown> {
  const choice = result.choices?.[0];
  const message = (choice?.message ?? {}) as Block;
  const content: Block[] = [];
  const text = typeof message.content === 'string' ? message.content : '';
  if (text) content.push({ type: 'text', text });
  for (const tool of (Array.isArray(message.tool_calls) ? message.tool_calls : []) as Block[]) {
    const fn = (tool.function ?? {}) as Block;
    let input: unknown = {};
    try { input = JSON.parse(String(fn.arguments ?? '{}')); } catch { input = {}; }
    content.push({ type: 'tool_use', id: String(tool.id ?? ''), name: String(fn.name ?? ''), input });
  }
  return {
    id: result.id ?? 'msg_autoship', type: 'message', role: 'assistant', model: result.model,
    content, stop_reason: stopReason(choice?.finish_reason ?? 'stop'), stop_sequence: null,
    usage: { input_tokens: result.usage?.input_tokens ?? result.usage?.prompt_tokens ?? 0, output_tokens: result.usage?.output_tokens ?? result.usage?.completion_tokens ?? 0 },
  };
}

export function anthropicSSE(result: ModelResponse): string[] {
  const message = openAIToAnthropic(result);
  const blocks = message.content as Block[];
  const events: Record<string, unknown>[] = [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { input_tokens: (message.usage as Block).input_tokens, output_tokens: 0 } } },
  ];
  blocks.forEach((block, index) => {
    if (block.type === 'text') {
      events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
      events.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: String(block.text ?? '') } });
    } else {
      events.push({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
      events.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input ?? {}) } });
    }
    events.push({ type: 'content_block_stop', index });
  });
  events.push({ type: 'message_delta', delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: (message.usage as Block).output_tokens } });
  events.push({ type: 'message_stop' });
  return events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
}