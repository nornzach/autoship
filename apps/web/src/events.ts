import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { eventParser } from '../../../packages/contracts/src/sse.js';
import { sessionExpired } from './api.js';

export function useProjectEvents(token: string, projectId: string) {
  const client = useQueryClient();
  const [state, setState] = useState<'connecting' | 'live' | 'reconnecting' | 'unauthorized'>('connecting');
  useEffect(() => {
    if (!projectId) return;
    const controller = new AbortController();
    let cursor = '0';
    const wait = () => new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); controller.signal.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, 3000);
      controller.signal.addEventListener('abort', done, { once: true });
      if (controller.signal.aborted) done();
    });
    const loop = async () => {
      setState('connecting');
      while (!controller.signal.aborted) {
        const connection = new AbortController();
        let heartbeat = setTimeout(() => connection.abort(), 15000);
        try {
          const response = await fetch(`/api/projects/${projectId}/events`, {
            headers: { Authorization: `Bearer ${token}`, 'Last-Event-ID': cursor }, credentials: 'omit', signal: AbortSignal.any([controller.signal, connection.signal]),
          });
          if (response.status === 401) { setState('unauthorized'); sessionExpired(token); break; }
          if (response.status === 409) {
            cursor = '0';
            await client.invalidateQueries({ queryKey: ['runs', projectId] });
            await client.invalidateQueries({ queryKey: ['run', projectId] });
          }
          if (!response.ok || !response.body) throw new Error('stream_unavailable');
          setState('live');
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          const parse = eventParser((id, data) => {
            JSON.parse(data); // Advance only after a complete, valid event frame.
            if (BigInt(id) <= BigInt(cursor)) return;
            cursor = id;
            void client.invalidateQueries({ queryKey: ['runs', projectId] });
            void client.invalidateQueries({ queryKey: ['run', projectId] });
            void client.invalidateQueries({ queryKey: ['delivery', projectId] });
            void client.invalidateQueries({ queryKey: ['artifact', projectId] });
            void client.invalidateQueries({ queryKey: ['monitor', projectId] });
          });
          try {
            while (!controller.signal.aborted) {
              const chunk = await reader.read();
              if (chunk.done) break;
              clearTimeout(heartbeat);
              heartbeat = setTimeout(() => connection.abort(), 15000);
              parse(decoder.decode(chunk.value, { stream: true }));
            }
          } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
        } catch { /* persistent cursor is retained across transient disconnects */ }
        finally { clearTimeout(heartbeat); }
        if (!controller.signal.aborted) { setState('reconnecting'); await wait(); }
      }
    };
    void loop();
    return () => controller.abort();
  }, [token, projectId, client]);
  return state;
}
