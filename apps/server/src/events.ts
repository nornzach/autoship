import { EventEmitter } from 'node:events';
import type { EventType, LiveEvent, RunEvent } from '../../../packages/contracts/src/index.js';
import { exec, iso, json, rows } from './db.js';

export const bus = new EventEmitter();
bus.setMaxListeners(0);

const chains = new Map<string, Promise<unknown>>();

export function publish(event: LiveEvent) {
  bus.emit('live', event);
}

export function record(runId: string, type: EventType, data: Record<string, unknown>, sessionId: string | null = null): Promise<RunEvent> {
  const previous = chains.get(runId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    const [last] = await rows<{ seq: number }>('SELECT COALESCE(MAX(seq), 0) AS seq FROM run_events WHERE run_id = ?', [runId]);
    const seq = Number(last?.seq ?? 0) + 1;
    await exec('INSERT INTO run_events (run_id, seq, session_id, type, data) VALUES (?, ?, ?, ?, ?)', [runId, seq, sessionId, type, json(data)]);
    const event: RunEvent = { seq, type, sessionId, at: new Date().toISOString(), data };
    publish({ kind: 'event', runId, event });
    return event;
  });
  chains.set(runId, next);
  void next.finally(() => { if (chains.get(runId) === next) chains.delete(runId); });
  return next;
}

export async function flush(runId: string) {
  await chains.get(runId)?.catch(() => undefined);
}

export async function eventsAfter(runId: string, after: number): Promise<RunEvent[]> {
  const found = await rows('SELECT * FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq', [runId, after]);
  return found.map(r => ({ seq: r.seq, type: r.type, sessionId: r.session_id, at: iso(r.created_at)!, data: r.data }));
}

export function touched(runId: string, projectId: string) {
  publish({ kind: 'run', runId, projectId });
}
