import type { ModelResponse } from './live-models.js';

// OpenAI Responses API <-> chat/completions translation for the trusted broker.
// Codex >=0.169 only speaks wire_api="responses"; upstream stays bounded
// non-streaming chat and streaming clients get synthesized Responses SSE.
type Item = Record<string, unknown>;

function joinText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(p => {
    const part = p as Item;
    return part.type === 'input_text' || part.type === 'output_text' || part.type === 'text' ? String(part.text ?? '') : '';
  }).join('');
  return '';
}

export function responsesToOpenAI(body: Record<string, unknown>, model: string): Record<string, unknown> {
  const messages: Record<string, unknown>[] = [];
  if (typeof body.instructions === 'string' && body.instructions) messages.push({ role: 'system', content: body.instructions });
  for (const raw of (Array.isArray(body.input) ? body.input : []) as Item[]) {
    if (raw.type === 'function_call') {
      messages.push({ role: 'assistant', content: null, tool_calls: [{ id: String(raw.call_id ?? ''), type: 'function', function: { name: String(raw.name ?? ''), arguments: String(raw.arguments ?? '{}') } }] });
    } else if (raw.type === 'function_call_output') {
      messages.push({ role: 'tool', tool_call_id: String(raw.call_id ?? ''), content: String(raw.output ?? '') });
    } else {
      const role = raw.role === 'assistant' ? 'assistant' : raw.role === 'user' ? 'user' : 'system';
      messages.push({ role, content: joinText(raw.content) });
    }
  }
  const tools = (Array.isArray(body.tools) ? body.tools : []) as Item[];
  return {
    model, messages,
    ...(typeof body.max_output_tokens === 'number' ? { max_tokens: body.max_output_tokens } : {}),
    ...(tools.length ? { tools: tools.filter(t => t.type === 'function').map(t => ({ type: 'function', function: { name: t.name, description: t.description ?? '', parameters: t.parameters ?? { type: 'object' } } })) } : {}),
    ...(body.stream ? { stream: true } : {}),
  };
}

export function openAIToResponses(result: ModelResponse): Record<string, unknown> {
  const choice = result.choices?.[0];
  const message = (choice?.message ?? {}) as Item;
  const output: Item[] = [];
  const toolCalls = (Array.isArray(message.tool_calls) ? message.tool_calls : []) as Item[];
  if (toolCalls.length) {
    for (const tool of toolCalls) {
      const fn = (tool.function ?? {}) as Item;
      output.push({ type: 'function_call', id: `fc_${tool.id}`, call_id: String(tool.id ?? ''), name: String(fn.name ?? ''), arguments: String(fn.arguments ?? '{}'), status: 'completed' });
    }
  } else {
    output.push({ type: 'message', id: `msg_${result.id ?? 'autoship'}`, role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: typeof message.content === 'string' ? message.content : '', annotations: [] }] });
  }
  const input = result.usage?.input_tokens ?? result.usage?.prompt_tokens ?? 0;
  const out = result.usage?.output_tokens ?? result.usage?.completion_tokens ?? 0;
  return { id: result.id ?? 'resp_autoship', object: 'response', model: result.model, status: 'completed', output,
    usage: { input_tokens: input, output_tokens: out, total_tokens: input + out } };
}

export function responsesSSE(result: ModelResponse): string[] {
  const response = openAIToResponses(result);
  const output = response.output as Item[];
  const events: Record<string, unknown>[] = [{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } }];
  output.forEach((item, index) => {
    events.push({ type: 'response.output_item.added', output_index: index, item: { ...item, status: 'in_progress', ...(item.type === 'message' ? { content: [] } : {}) } });
    if (item.type === 'message') {
      const part = ((item.content as Item[]) ?? [])[0] ?? { type: 'output_text', text: '' };
      events.push({ type: 'response.content_part.added', item_id: item.id, output_index: index, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
      events.push({ type: 'response.output_text.delta', item_id: item.id, output_index: index, content_index: 0, delta: String(part.text ?? '') });
      events.push({ type: 'response.output_text.done', item_id: item.id, output_index: index, content_index: 0, text: String(part.text ?? ''), annotations: [] });
      events.push({ type: 'response.content_part.done', item_id: item.id, output_index: index, content_index: 0, part });
    } else {
      events.push({ type: 'response.function_call_arguments.delta', item_id: item.id, output_index: index, delta: String(item.arguments ?? '') });
      events.push({ type: 'response.function_call_arguments.done', item_id: item.id, output_index: index, arguments: String(item.arguments ?? '') });
    }
    events.push({ type: 'response.output_item.done', output_index: index, item });
  });
  events.push({ type: 'response.completed', response });
  return events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
}