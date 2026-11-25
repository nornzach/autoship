import assert from 'node:assert/strict';
import { test } from 'node:test';
import { informationalReview } from '../apps/server/src/github.js';
import { newFeedback } from '../apps/server/src/store.js';
import type { Comment } from '../packages/contracts/src/index.js';

test('approvals and automated reports do not wake the coding run; actionable reviews are consumed once', () => {
  const report = 'AutoShip automated code review (COMMENT only)\n\nFindings\n<!-- autoship-pr-review:report -->';
  assert.equal(informationalReview(report, 'COMMENTED'), true);
  assert.equal(informationalReview('检查摘要\n<!-- autoship-pr-review:report -->', 'COMMENTED'), true);
  assert.equal(informationalReview(report, 'CHANGES_REQUESTED'), false);
  assert.equal(informationalReview('Please fix the layout', 'COMMENTED'), false);
  const review: Comment = { id: 'review:7', author: 'maintainer', trust: 'owner', at: '2026-01-01', body: 'Approved', informational: informationalReview('Approved', 'APPROVED') };
  const change = { ...review, body: 'Please fix the layout', informational: false };
  assert.deepEqual(newFeedback([review], []), []);
  assert.deepEqual(newFeedback([change], [review]), [change]);
  assert.deepEqual(newFeedback([change], [change]), []);
});
