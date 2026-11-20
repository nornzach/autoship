import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePlanObject, stripModelArtifacts } from '../packages/delivery/src/live-models.js';

// Verbatim shape of the saved DeepSeek Flash receipt that stopped run bd8f3b80:
// two comma-joined top-level objects instead of one.
const joined = '{"plan":"Add Percentile to calc/calc.go with a sorted copy and linear interpolation."},{"paths":["calc/calc.go","calc/calc_test.go"]}';
const closeTag = (name: string) => '</' + name + '>';
const dsmlTrailer = ['｜｜DSML｜｜ parameter', '｜｜DSML｜｜ invoke', '｜｜DSML｜｜ calls'].map(name => closeTag(name)).join('\n');

test('plan parse accepts a single object and markdown fences', () => {
  assert.deepEqual(parsePlanObject('{"plan":"p","paths":["a.go"]}'), { plan: 'p', paths: ['a.go'] });
  assert.deepEqual(parsePlanObject('```json\n{"plan":"p","paths":["a.go"]}\n```'), { plan: 'p', paths: ['a.go'] });
  assert.deepEqual(parsePlanObject('{"blocked":"no Go toolchain"}'), { blocked: 'no Go toolchain' });
});

test('plan parse merges comma-joined top-level objects with disjoint keys', () => {
  assert.deepEqual(parsePlanObject(joined), { plan: 'Add Percentile to calc/calc.go with a sorted copy and linear interpolation.', paths: ['calc/calc.go', 'calc/calc_test.go'] });
});

test('plan parse rejects ambiguous or malformed author output', () => {
  assert.throws(() => parsePlanObject('{"plan":"p"},{"plan":"other"}'), /plan_author_invalid/);
  assert.throws(() => parsePlanObject('{"plan":"p"},["paths"]'), /plan_author_invalid/);
  assert.throws(() => parsePlanObject('not json at all'), /plan_author_invalid/);
  assert.throws(() => parsePlanObject('"just a string"'), /plan_author_invalid/);
  assert.throws(() => parsePlanObject('{"plan":"p"},{"paths":["a.go"]},{"extra":1},{"more":2}'), /plan_author_invalid/);
});

test('trailing upstream tool-serialization markup is stripped, code kept intact', () => {
  const go = 'package main\nfunc TestAcceptanceX(t *testing.T) {}\n';
  assert.equal(stripModelArtifacts(go + '\n' + dsmlTrailer), go);
  assert.equal(stripModelArtifacts(go + '\n' + ['parameter', 'invoke', 'calls'].map(closeTag).join('\n')), go);
  assert.equal(stripModelArtifacts(go), go);
  const mid = go + 'var s = "' + closeTag('invoke') + '"\n';
  assert.equal(stripModelArtifacts(mid + dsmlTrailer), mid);
  assert.deepEqual(parsePlanObject('{"plan":"p","paths":["a.go"]}\n' + dsmlTrailer), { plan: 'p', paths: ['a.go'] });
});