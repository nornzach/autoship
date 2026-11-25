import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from '../apps/server/src/process.js';

test('idleTimeoutMs does not kill a process that keeps emitting output', async () => {
  const result = await run(process.execPath, ['-e', `
    let n = 0;
    console.log('start');
    const t = setInterval(() => {
      console.log('tick', ++n);
      if (n >= 6) { clearInterval(t); process.exit(0); }
    }, 100);
  `], { idleTimeoutMs: 400 });
  assert.equal(result.code, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.idleTimedOut, false);
});

test('idleTimeoutMs terminates a completely silent hung process', async () => {
  const result = await run(process.execPath, ['-e', 'setTimeout(() => {}, 10_000);'], { idleTimeoutMs: 200 });
  assert.equal(result.timedOut, true);
  assert.equal(result.idleTimedOut, true);
});
