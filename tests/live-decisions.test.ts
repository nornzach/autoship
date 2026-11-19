import test from 'node:test';
import assert from 'node:assert/strict';
import { adjudicateClauses, parsePullRequestReview, relationVerdict } from '../packages/delivery/src/live-models.js';
import type { ModelResponse } from '../packages/delivery/src/live-models.js';
test('uncertain, injected, incomplete and out-of-contract decisions cannot authorize coding', () => {
  const result: ModelResponse = { model: 'jev', usage: {}, answers: { scope: { type: 'choice', choice: 'sum', probabilities: { sum: 0.95 } }, actionable: { type: 'noul', noul: 0.95 }, injection: { type: 'noul', noul: 0.01 }, sensitive: { type: 'noul', noul: 0.01 } } };
  assert.equal(relationVerdict(result), 'sum');
  for (const [id, answer] of Object.entries({ injection: { type: 'noul', noul: 0.6 }, actionable: { type: 'noul', noul: 0.4 }, scope: { type: 'choice', choice: 'unsupported', probabilities: { unsupported: 0.95 } } })) {
    assert.equal(relationVerdict({ ...result, answers: { ...result.answers, [id]: answer } }), null);
  }
  assert.throws(() => relationVerdict({ ...result, answers: { ...result.answers, injection: { type: 'noul', noul: NaN } } }), /invalid_decision_response/);
  assert.throws(() => relationVerdict({ ...result, answers: {} }), /invalid_decision_response/);
});

test('PR review output is schema checked and cannot cite paths outside the reviewed diff', () => {
  const accepted = parsePullRequestReview(JSON.stringify({ summary: 'No clear defects found.', findings: [] }), ['src/app.ts']);
  assert.deepEqual(accepted, { summary: 'No clear defects found.', findings: [] });
  const finding = { path: 'src/app.ts', line: 12, severity: 'high', issue: 'A nil value is dereferenced.', recommendation: 'Check the value first.' };
  assert.deepEqual(parsePullRequestReview(JSON.stringify({ summary: 'One issue.', findings: [finding] }), ['src/app.ts']).findings, [finding]);
  for (const invalid of [
    { summary: 'Outside path.', findings: [{ ...finding, path: 'README.md' }] },
    { summary: 'Bad line.', findings: [{ ...finding, line: 0 }] },
    { summary: 'Bad severity.', findings: [{ ...finding, severity: 'blocker' }] },
    { summary: 'Too many.', findings: Array.from({ length: 13 }, () => finding) },
    { summary: 'Malformed shape.', findings: [{ ...finding, recommendation: '' }] },
  ]) assert.throws(() => parsePullRequestReview(JSON.stringify(invalid), ['src/app.ts']), /pr_review_invalid/);
  assert.throws(() => parsePullRequestReview('not json', ['src/app.ts']), /pr_review_invalid/);
});

test('compatibility adjudication preserves partial and no-change decisions and stops on uncertainty', () => {
  const result = (grounded: number): ModelResponse => ({ model: 'jev', usage: {},
    answers: { clause_0: { type: 'noul', noul: grounded }, clause_1: { type: 'noul', noul: 0.94 }, coverage: { type: 'noul', noul: 0.94 } } });
  const preserve = { request: 'Reject explicit zero', disposition: 'preserve' as const, contract: 'Zero retains the default', path: 'app.go', quote: 'clamp(x)' };
  const change = { ...preserve, disposition: 'change' as const };
  assert.equal(adjudicateClauses(result(0.91), [preserve, change]).outcome, 'compatible_subset');
  const replayed = result(0.91);
  replayed.answers!.fulfills_0 = { type: 'noul', noul: 0.95 };
  assert.equal(adjudicateClauses(replayed, [{ ...preserve, request: 'Zero retains the default' }, change]).outcome, 'as_requested');
  assert.equal(adjudicateClauses(result(0.96), [preserve]).outcome, 'preserve_contract');
  assert.equal(adjudicateClauses(result(0.62), [change]).outcome, 'insufficient_evidence');
  assert.equal(adjudicateClauses(result(0.62), [preserve, change]).clauses[0]?.disposition, 'unknown');
  assert.throws(() => adjudicateClauses(result(NaN), [change]), /invalid_decision_response/);
});
