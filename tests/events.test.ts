import test from 'node:test';
import assert from 'node:assert/strict';
import { eventParser } from '../packages/contracts/src/sse.ts';

test('SSE transport survives arbitrary chunk boundaries without losing cursor precision', () => {
  const events: [string, string][] = [];
  const parse = eventParser((id, data) => events.push([id, data]));
  const wire = ': heartbeat\r\n\r\nid: 9007199254740993\r\nevent: update\r\ndata: {"reason":"等待模型"}\r\n\r\nid: 9007199254740994\ndata: {"ok":true}\n\n';
  for (const char of wire) parse(char);
  assert.deepEqual(events, [['9007199254740993', '{"reason":"等待模型"}'], ['9007199254740994', '{"ok":true}']]);
});

