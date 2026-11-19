import Fastify from 'fastify';
const app = Fastify({ logger: false, bodyLimit: 262144 });
app.get('/healthz', async () => ({ mode: 'mock' }));
app.get('/v1/models', async () => ({ data: ['mock-decisions-v1', 'mock-code-primary', 'mock-code-backup', 'mock-code-transient'].map(id => ({ id })) }));
app.post<{ Body: { state?: { title?: string } } }>('/v1/decisions', async request => {
  const title = request.body.state?.title ?? '';
  const fixture = title.startsWith('[sum]') ? 'sum' : title.startsWith('[greet]') ? 'greet' : null;
  return { mode: 'mock', allow: fixture !== null, fixture, reason: fixture ? 'explicit_fixture' : 'unsupported_fixture' };
});
app.post<{ Body: { model: string; messages: { content: string }[] } }>('/v1/chat/completions', async (request, reply) => {
  const input = JSON.parse(request.body.messages.at(-1)?.content ?? '{}') as { fixture: string; probe?: boolean };
  if (request.body.model === 'mock-code-transient' && !input.probe) return reply.code(503).send({ error: 'fixture_provider_unavailable' });
  const edit = input.fixture === 'sum'
    ? { path: 'src/sum.mjs', content: 'export function sum(a, b) {\n  return a + b;\n}\n' }
    : { path: 'src/greet.mjs', content: 'export function greet(name) {\n  const normalized = name.trim();\n  return `Hello, ${normalized || "world"}!`;\n}\n' };
  return { id: 'mock-completion', model: request.body.model, mode: 'mock', choices: [{ message: { role: 'assistant', content: JSON.stringify({ edits: [edit] }) } }], usage: { prompt_tokens: 0, completion_tokens: 0 } };
});
await app.listen({ host: '0.0.0.0', port: 4200 });
