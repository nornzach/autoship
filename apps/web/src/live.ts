import { useEffect, useRef, useState } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { LiveEvent, RunEvent } from '../../../packages/contracts/src/index.js';
import { api } from './api.js';

type Listener = (event: LiveEvent) => void;
const listeners = new Set<Listener>();
let source: EventSource | null = null;

export function connectLive(client: QueryClient) {
  if (source) return;
  source = new EventSource('/api/stream');
  source.onmessage = message => {
    const event = JSON.parse(message.data) as LiveEvent;
    if (event.kind === 'run') {
      void client.invalidateQueries({ queryKey: ['inbox'] });
      void client.invalidateQueries({ queryKey: ['run', event.runId] });
    }
    if (event.kind === 'event' && ['action', 'phase', 'session', 'note', 'error'].includes(event.event.type)) {
      void client.invalidateQueries({ queryKey: ['run', event.runId] });
    }
    for (const listener of listeners) listener(event);
  };
  source.onerror = () => {
    if (source?.readyState === EventSource.CLOSED) { source = null; setTimeout(() => connectLive(client), 3000); }
  };
}

export function disconnectLive() {
  source?.close();
  source = null;
}

export function useRunEvents(runId: string) {
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [streaming, setStreaming] = useState<{ sessionId: string; text: string } | null>(null);
  const last = useRef(0);
  useEffect(() => {
    let alive = true;
    last.current = 0;
    setEvents([]);
    setStreaming(null);
    const merge = (incoming: RunEvent[]) => {
      const fresh = incoming.filter(event => event.seq > last.current).sort((a, b) => a.seq - b.seq);
      if (!fresh.length) return;
      last.current = fresh[fresh.length - 1]!.seq;
      setEvents(current => [...current, ...fresh]);
      if (fresh.some(event => event.type === 'message' || event.type === 'session')) setStreaming(null);
    };
    const pending: RunEvent[] = [];
    let loaded = false;
    const listener: Listener = event => {
      if (event.runId !== runId) return;
      if (event.kind === 'event') loaded ? merge([event.event]) : pending.push(event.event);
      if (event.kind === 'delta') setStreaming(current => ({ sessionId: event.sessionId, text: (current?.sessionId === event.sessionId ? current.text : '') + event.text }));
    };
    listeners.add(listener);
    void api<RunEvent[]>(`/runs/${runId}/events?after=0`).then(history => {
      if (!alive) return;
      loaded = true;
      merge([...history, ...pending]);
    });
    return () => { alive = false; listeners.delete(listener); };
  }, [runId]);
  return { events, streaming };
}
