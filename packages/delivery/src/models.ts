import { createHash } from 'node:crypto';
import type { FileEdit, ModelRoute } from '../../contracts/src/delivery.js';

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export class ModelUnavailable extends Error {}

export function validateEndpoint(route: Pick<ModelRoute, 'endpoint' | 'provider'>,
  allowed: readonly string[] = ['http://mock:4200', 'https://api.typesafe.ai', 'https://api.openai.com', 'https://api.deepseek.com']): void {
  const url = new URL(route.endpoint);
  if (url.username || url.password || url.search || url.hash || !allowed.includes(url.origin)
    || (route.provider === 'mock' ? url.origin !== 'http://mock:4200' : url.protocol !== 'https:')) throw new Error('endpoint_not_allowlisted');
}
async function headers(route: ModelRoute): Promise<Record<string, string>> {
  validateEndpoint(route);
  if (route.provider !== 'mock') throw new ModelUnavailable('use_budgeted_live_request');
  return { 'Content-Type': 'application/json' };
}
async function request(route: ModelRoute, path: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(`${route.endpoint.replace(/\/$/, '')}${path}`, {
    method: body ? 'POST' : 'GET', headers: await headers(route), redirect: 'error',
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new ModelUnavailable(`model_http_${response.status}`);
  const reader = response.body!.getReader();
  const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      bytes += value.length; if (bytes > 262144) throw new Error('model_response_too_large');
      chunks.push(value);
    }
  } finally { await reader.cancel(); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}
export async function probeRoute(route: ModelRoute): Promise<{ ready: boolean; reason: string; digest: string | null }> {
  if (route.provider !== 'mock') return { ready: false, reason: 'use_budgeted_live_probe', digest: null };
  try {
    const result = await request(route, '/v1/models');
    const listing = result as { data?: { id: string }[] };
    if (route.provider === 'mock' && !listing.data?.some(item => item.id === route.model)) throw new Error('model_not_listed');
    // Exercise the same protocol used by the worker, not just a liveness URL.
    if (route.role === 'decision') await decide({ ...route, probeStatus: 'not_probed' }, '[sum] probe', 'Probe fixture', new AbortController().signal);
    else await code(route, 'sum', {}, new AbortController().signal, true);
    return { ready: true, reason: 'mock_protocol_verified', digest: digest([route.id, route.revision, result]) };
  } catch (error) {
    return { ready: false, reason: error instanceof ModelUnavailable ? error.message : 'probe_failed', digest: null };
  }
}
export async function decide(route: ModelRoute, title: string, body: string, signal: AbortSignal) {
  if (route.provider !== 'mock' || route.probeStatus !== 'ready' && route.probeStatus !== 'not_probed') throw new ModelUnavailable('decision_route_not_ready');
  const result = await request(route, '/v1/decisions', { model: route.model, state: { title, body } }, signal) as { fixture?: string; mode?: string; allow?: boolean };
  if (result.mode !== 'mock' || !result.allow || !['sum', 'greet'].includes(result.fixture ?? '')) throw new Error('mock_fixture_not_supported');
  return result.fixture as 'sum' | 'greet';
}
export async function code(route: ModelRoute, fixture: string, files: Record<string, string>, signal: AbortSignal, probe = false): Promise<FileEdit[]> {
  const result = await request(route, '/v1/chat/completions', {
    model: route.model, messages: [{ role: 'system', content: 'Return JSON containing edits: [{path,content}]. Only edit the requested source file.' },
      { role: 'user', content: JSON.stringify({ fixture, files, probe }) }], response_format: { type: 'json_object' }, max_tokens: 2048,
  }, signal) as { choices?: { message?: { content?: string } }[] };
  const parsed = JSON.parse(result.choices?.[0]?.message?.content ?? '{}') as { edits?: FileEdit[] };
  if (!Array.isArray(parsed.edits) || parsed.edits.length !== 1) throw new Error('invalid_model_edits');
  const expected = fixture === 'sum' ? 'src/sum.mjs' : 'src/greet.mjs';
  for (const edit of parsed.edits) if (edit.path !== expected || typeof edit.content !== 'string' || edit.content.length > 16384) throw new Error('edit_outside_approved_scope');
  return parsed.edits;
}
