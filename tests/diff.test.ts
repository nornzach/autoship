import test from 'node:test';
import assert from 'node:assert/strict';
import { changeHunks } from '../packages/delivery/src/diff.js';

test('review-gate diff drops no-op edits and shows bounded contextual hunks', () => {
  assert.equal(changeHunks('a\nb\nc', 'a\nb\nc'), '');
  const before = ['l0', 'l1', 'l2', 'l3', 'l4', 'OLD', 'l6', 'l7', 'l8', 'l9'];
  const after = [...before.slice(0, 5), 'NEW', ...before.slice(6)];
  const diff = changeHunks(before.join('\n'), after.join('\n'));
  assert.match(diff, /^- OLD$/m);
  assert.match(diff, /^\+ NEW$/m);
  // Context lets the decision model judge intent; it must stay near the change.
  assert.match(diff, /^ {2}l4$/m);
  assert.match(diff, /^ {2}l6$/m);
  assert.doesNotMatch(diff, /l0/);
});

test('review-gate rejects oversized changes instead of silently omitting evidence', () => {
  assert.throws(() => changeHunks('a'.repeat(50000), 'b'.repeat(50000)), /review_evidence_too_large/);
  assert.throws(() => changeHunks('', '变'.repeat(6000)), /review_evidence_too_large/);
  assert.equal(changeHunks('', 'fresh line').includes('+ fresh line'), true);
});