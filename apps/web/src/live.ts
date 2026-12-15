import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { LiveEvent, RunEvent } from '../../../packages/contracts/src/index.js';
import { api } from './api.js';

export type LiveStatus = 'idle' | 'connected' | 'reconnecting';
let liveStatus: LiveStatus = 'idle';
const statusListeners = new Set<() => void>();
function setLiveStatus(next: LiveStatus) {
  if (liveStatus === next) return;
  liveStatus = next;
  statusListeners.forEach(listener => listener());
}
export function useLiveStatus(): LiveStatus {
  return useSyncExternalStore(listener => { statusListeners.add(listener); return () => statusListeners.delete(listener); }, () => liveStatus);
}

let source: EventSource | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let everConnected = false;
const pendingInvalidations = new Map<string, readonly unknown[]>();
let invalidateTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleInvalidate(client: QueryClient, queryKey: readonly unknown[]) {
  pendingInvalidations.set(JSON.stringify(queryKey), queryKey);
  if (invalidateTimer) return;
  invalidateTimer = setTimeout(() => {
    invalidateTimer = null;
    const batch = [...pendingInvalidations.values()];
    pendingInvalidations.clear();
    for (const key of batch) void client.invalidateQueries({ queryKey: key });
  }, 250);
}

export function connectLive(client: QueryClient) {
  if (source) return;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  source = new EventSource('/api/stream');
  source.onopen = () => {
    setLiveStatus('connected');
    if (everConnected) {
      scheduleInvalidate(client, ['inbox']);
      scheduleInvalidate(client, ['run']);
      scheduleInvalidate(client, ['monitor']);
    }
    everConnected = true;
  };
  source.onmessage = message => {
    const event = JSON.parse(message.data) as LiveEvent;
    if (event.kind === 'run') {
      scheduleInvalidate(client, ['inbox']);
      scheduleInvalidate(client, ['run', event.runId]);
      scheduleInvalidate(client, ['project', event.projectId]);
      scheduleInvalidate(client, ['onboarding', event.projectId]);
      scheduleInvalidate(client, ['memories', event.projectId]);
    }
    if (event.kind === 'event' && ['action', 'phase', 'session', 'note', 'error'].includes(event.event.type)) {
      scheduleInvalidate(client, ['run', event.runId]);
    }
  };
  source.onerror = () => {
    if (everConnected) setLiveStatus('reconnecting');
    if (source?.readyState === EventSource.CLOSED) {
      source = null;
      reconnectTimer = setTimeout(() => { reconnectTimer = null; connectLive(client); }, 3000);
    }
  };
}

export function disconnectLive() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (invalidateTimer) { clearTimeout(invalidateTimer); invalidateTimer = null; }
  pendingInvalidations.clear();
  source?.close();
  source = null;
  everConnected = false;
  setLiveStatus('idle');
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
      setEvents(current => {
        const lastSeq = current.at(-1)?.seq ?? 0;
        const inOrder = fresh.every((event, index) => event.seq > (index === 0 ? lastSeq : fresh[index - 1]!.seq));
        return inOrder ? [...current, ...fresh] : [...current, ...fresh].sort((a, b) => a.seq - b.seq);
      });
      if (fresh.some(event => event.type === 'message' || event.type === 'session')) setStreaming(null);
    };
    const pending: RunEvent[] = [];
    let loaded = false;
    let openedOnce = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let runSource: EventSource | null = null;
    const catchUp = () => {
      void api<RunEvent[]>(`/runs/${runId}/events?after=${contiguous.current}`).then(missed => { if (alive) merge(missed); }).catch(() => undefined);
    };
    const open = () => {
      if (!alive) return;
      runSource = new EventSource(`/api/stream?runId=${encodeURIComponent(runId)}`);
      runSource.onopen = () => {
        if (openedOnce) catchUp();
        openedOnce = true;
      };
      runSource.onmessage = message => {
        const event = JSON.parse(message.data) as LiveEvent;
        if (event.runId !== runId) return;
        if (event.kind === 'event') loaded ? merge([event.event]) : pending.push(event.event);
        if (event.kind === 'delta') setStreaming(current => ({ sessionId: event.sessionId, text: (current?.sessionId === event.sessionId ? current.text : '') + event.text }));
      };
      runSource.onerror = () => {
        if (runSource?.readyState === EventSource.CLOSED) {
          runSource = null;
          if (alive) retryTimer = setTimeout(open, 3000);
        }
      };
    };
    open();
    let historyTimer: ReturnType<typeof setTimeout> | null = null;
    const loadHistory = (attempt: number) => {
      void api<RunEvent[]>(`/runs/${runId}/events?after=0`).then(history => {
        if (!alive) return;
        loaded = true;
        merge([...history, ...pending]);
      }).catch(() => {
        if (!alive) return;
        if (attempt < 3) { historyTimer = setTimeout(() => loadHistory(attempt + 1), 1000 * (attempt + 1)); return; }
        loaded = true;
        merge(pending);
      });
    };
    loadHistory(0);
    return () => {
      alive = false;
      if (retryTimer) clearTimeout(retryTimer);
      if (historyTimer) clearTimeout(historyTimer);
      runSource?.close();
    };
  }, [runId]);
  return { events, streaming };
}
