import { createParser } from 'eventsource-parser';

// Protocol parsing belongs to the library. This adapter only enforces our
// numeric string cursor and memory limit; BIGINT cursors must never be Numbers.
export function eventParser(onEvent: (id: string, data: string) => void) {
  const parser = createParser({
    maxBufferSize: 1048576,
    onEvent: ({ id, data }) => {
      if (id && /^(0|[1-9][0-9]*)$/.test(id)) onEvent(id, data);
    },
    onError: (error) => {
      if (error.type === 'max-buffer-size-exceeded') throw new Error('event_frame_too_large');
    },
  });
  return (chunk: string) => parser.feed(chunk);
}
