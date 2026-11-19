import test from 'node:test';
import assert from 'node:assert/strict';
import { executionEvent } from '../packages/core/src/telemetry.js';

test('tool telemetry reconstructs bounded metadata without source, secrets or client identity', () => {
  const event = executionEvent({ sequence: 2, kind: 'tool.started', tool: 'edit', toolCallId: 'call_12', path: '/workspace/src/greet.mjs',
    args: { newText: 'private-source-marker' }, result: 'secret-output', attemptId: 'forged', routeId: 'forged', sessionId: 'forged', source: 'verified' });
  assert.deepEqual(event, { sequence: 2, kind: 'tool.started', tool: 'edit', toolCallId: 'call_12', path: 'src/greet.mjs' });
  for (const path of ['/etc/passwd', '../../secrets/token', 'src/../secret', 'customer/private-name.txt', 'src/sum.mjs\nsecret']) {
    assert.equal(executionEvent({ ...event, path }).path, undefined);
  }
  assert.deepEqual(executionEvent({ sequence: 3, kind: 'tool.finished', tool: 'edit', toolCallId: 'call_12', isError: true, content: 'private' }),
    { sequence: 3, kind: 'tool.finished', tool: 'edit', toolCallId: 'call_12', isError: true });
  assert.deepEqual(executionEvent({ sequence: 4, kind: 'tool.finished', tool: 'exec', toolCallId: 'item_1', isError: false, aggregatedOutput: 'private' }),
    { sequence: 4, kind: 'tool.finished', tool: 'exec', toolCallId: 'item_1', isError: false });
  assert.throws(() => executionEvent({ sequence: 5, kind: 'tool.finished', tool: 'edit', isError: false }));
});

test('telemetry rejects unbounded counters and unsupported tool capabilities', () => {
  for (const sequence of [0, 129, -1, 1.5, '2', Infinity]) assert.throws(() => executionEvent({ sequence, kind: 'session.started' }));
  assert.throws(() => executionEvent({ sequence: 1, kind: 'tool.started', tool: 'bash', toolCallId: 'call_1' }));
  assert.throws(() => executionEvent({ sequence: 2, kind: 'tool.finished', tool: 'read', toolCallId: 'call_1', isError: 'false' }));
  assert.throws(() => executionEvent({ sequence: 3, kind: 'turn.finished', turn: 33 }));
  assert.throws(() => executionEvent({ sequence: 2, kind: 'tool.started', tool: 'read', toolCallId: 'secret\nvalue' }));
});
