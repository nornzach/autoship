import { useEffect, useRef, useState } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { LiveEvent, RunEvent } from '../../../packages/contracts/src/index.js';
import { api } from './api.js';

type Listener = (event: LiveEvent) => void;
const listeners = new Set<Listener>();
const reconnectListeners = new Set<() => void>();
let source: EventSource | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let everConnected = false;

export function connectLive(client: QueryClient) {
  if (source) return;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  source = new EventSource('/api/stream');
  source.onopen = () => {
    if (everConnected) {
      void client.invalidateQueries({ queryKey: ['inbox'] });
      void client.invalidateQueries({ queryKey: ['run'] });
      for (const listener of reconnectListeners) listener();
    }
    everConnected = true;
  };
  source.onmessage = message => {
    const event = JSON.parse(message.data) as LiveEvent;
    if (event.kind === 'run') {
      void client.invalidateQueries({ queryKey: ['inbox'] });
      void client.invalidateQueries({ queryKey: ['run', event.runId] });
      void client.invalidateQueries({ queryKey: ['project', event.projectId] });
      void client.invalidateQueries({ queryKey: ['onboarding', event.projectId] });
      void client.invalidateQueries({ queryKey: ['memories', event.projectId] });
    }
    if (event.kind === 'event' && ['action', 'phase', 'session', 'note', 'error'].includes(event.event.type)) {
      void client.invalidateQueries({ queryKey: ['run', event.runId] });
    }
    for (const listener of listeners) listener(event);
  };
  source.onerror = () => {
    if (source?.readyState === EventSource.CLOSED) {
      source = null;
      reconnectTimer = setTimeout(() => { reconnectTimer = null; connectLive(client); }, 3000);
    }
  };
}

export function disconnectLive() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  source?.close();
  source = null;
  everConnected = false;
}

export function useRunEvents(runId: string) {
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [streaming, setStreaming] = useState<{ sessionId: string; text: string } | null>(null);
  const seen = useRef(new Set<number>());
  const contiguous = useRef(0);
  useEffect(() => {
    let alive = true;
    seen.current = new Set();
    contiguous.current = 0;
    setEvents([]);
    setStreaming(null);
    const merge = (incoming: RunEvent[]) => {
      const fresh = incoming.filter(event => !seen.current.has(event.seq));
      if (!fresh.length) return;
      for (const event of fresh) seen.current.add(event.seq);
      while (seen.current.has(contiguous.current + 1)) contiguous.current++;
      setEvents(current => [...current, ...fresh].sort((a, b) => a.seq - b.seq));
      if (fresh.some(event => event.type === 'message' || event.type === 'session')) setStreaming(null);
    };
    const pending: RunEvent[] = [];
    let loaded = false;
    const listener: Listener = event => {
      if (event.runId !== runId) return;
      if (event.kind === 'event') loaded ? merge([event.event]) : pending.push(event.event);
      if (event.kind === 'delta') setStreaming(current => ({ sessionId: event.sessionId, text: (current?.sessionId === event.sessionId ? current.text : '') + event.text }));
    };
    const catchUp = () => {
      void api<RunEvent[]>(`/runs/${runId}/events?after=${contiguous.current}`).then(missed => { if (alive) merge(missed); }).catch(() => undefined);
    };
    listeners.add(listener);
    reconnectListeners.add(catchUp);
    void api<RunEvent[]>(`/runs/${runId}/events?after=0`).then(history => {
      if (!alive) return;
      loaded = true;
      merge([...history, ...pending]);
    }).catch(() => { loaded = true; });
    return () => { alive = false; listeners.delete(listener); reconnectListeners.delete(catchUp); };
  }, [runId]);
  return { events, streaming };
}
