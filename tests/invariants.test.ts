import test from 'node:test';
import assert from 'node:assert/strict';
import { matchesBearer, normalizeSubmission, parseCursor, parseWorkMessage, retryAfterExpiry, submissionDigest } from '../packages/core/src/invariants.ts';

test('idempotency compares canonical content and distinguishes changed requirements', () => {
  const original = normalizeSubmission({ title: ' Save preferences ', body: ' Restart retains theme.\n' });
  assert.equal(submissionDigest(original), submissionDigest({ title: 'Save preferences', body: 'Restart retains theme.' }));
  assert.notEqual(submissionDigest(original), submissionDigest({ ...original, body: 'Restart clears theme.' }));
});

test('blank and oversized requirements cannot enter the workflow', () => {
  for (const input of [{ title: ' ', body: 'hello' }, { title: 'a', body: '\n\t' }, { title: 'a'.repeat(161), body: 'x' }, { title: 'x', body: 'a'.repeat(16001) }]) {
    assert.throws(() => normalizeSubmission(input), /invalid_submission/);
  }
});

test('bearer credentials reject partial, unrelated and missing identities without throwing', () => {
  const secret = 'x'.repeat(40);
  assert.equal(matchesBearer(`Bearer ${secret}`, secret), true);
  for (const header of [undefined, '', 'Bearer x', `Basic ${secret}`, `Bearer ${secret} `, `Bearer ${'y'.repeat(40)}`]) {
    assert.equal(matchesBearer(header, secret), false);
  }
});

test('SSE cursors preserve BIGINT precision and reject unsafe SQL-shaped input', () => {
  assert.equal(parseCursor(undefined), '0');
  assert.equal(parseCursor('9007199254740993'), '9007199254740993');
  for (const cursor of ['-1', '1e3', '01', '1 OR 1=1', '9223372036854775808', '']) assert.throws(() => parseCursor(cursor));
});

test('queue transport rejects unsupported stages and malformed generation', () => {
  const message = { projectId: '00000000-0000-4000-8000-000000000001', workItemId: '00000000-0000-4000-8000-000000000002', generation: 1, dispatchSeq: 1, stage: 'intake' };
  assert.deepEqual(parseWorkMessage(message), message);
  for (const patch of [{ generation: 0 }, { generation: 1.5 }, { dispatchSeq: '1' }, { stage: 'arbitrary-shell' }, { workItemId: '../../tmp' }]) {
    assert.throws(() => parseWorkMessage({ ...message, ...patch }), /invalid_work_message/);
  }
});

test('expired attempts have a finite retry budget', () => {
  assert.equal(retryAfterExpiry(1), 'queued');
  assert.equal(retryAfterExpiry(2), 'queued');
  assert.equal(retryAfterExpiry(3), 'failed');
  assert.equal(retryAfterExpiry(100), 'failed');
});
