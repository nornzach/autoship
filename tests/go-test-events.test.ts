import test from 'node:test';
import assert from 'node:assert/strict';
import { goTestFailureExcerpt, inspectGoTestOutput } from '../packages/delivery/src/go-test-events.js';

test('repair evidence includes the failed assertion even after verbose passing tests', () => {
  const failed = 'TestAcceptance/range';
  const passed = 'TestAcceptance/default';
  const output = [
    { Action: 'output', Test: failed, Output: '=== RUN range' },
    { Action: 'output', Test: failed, Output: 'handler_test.go:42: expected 400, got 200' },
    { Action: 'output', Test: passed, Output: 'passing output '.repeat(500) },
  ].map(event => JSON.stringify(event)).join('\n');
  assert.equal(goTestFailureExcerpt(output, [failed]), `${failed}: handler_test.go:42: expected 400, got 200`);
});

const name = 'TestAcceptanceAdd', pkg = 'fixture';
const event = (Action: string, Test?: string, Package = pkg) => ({ Action, Package, ...(Test ? { Test } : {}) });
const output = (events: unknown[]) => events.map(value => JSON.stringify(value)).join('\n');
const success = [event('start'), event('run', name), event('pass', name), event('pass')];

test('Go receipt distinguishes expected failure from successful acceptance', () => {
  const passed = inspectGoTestOutput(output(success), pkg, [name], 0);
  assert.equal(passed.passed, true); assert.equal(passed.assertionFailure, false);
  assert.deepEqual(passed.tests.passed, [name]);
  const failed = inspectGoTestOutput(output([event('start'), event('run', name), event('fail', name), event('fail')]), pkg, [name], 1);
  assert.equal(failed.passed, false); assert.equal(failed.assertionFailure, true);
});
test('Go receipt rejects empty, missing, skipped, duplicate and wrong-package test results', () => {
  for (const events of [[], [event('start'), event('pass')],
    [event('start'), event('run', name), event('skip', name), event('pass')],
    [...success.slice(0, 3), event('pass', name), event('pass')],
    [event('start'), event('pass', name), event('pass')],
    success.map(value => ({ ...value, Package: 'unrelated' }))]) {
    const result = inspectGoTestOutput(output(events), pkg, [name], 0);
    assert.equal(result.passed, false); assert.equal(result.assertionFailure, false);
  }
  assert.equal(inspectGoTestOutput(output(success), pkg, [name, 'TestAcceptanceOther'], 0).passed, false);
  assert.equal(inspectGoTestOutput(output(success), pkg, [], 0).passed, false);
});
test('skipped subtests and incomplete or corrupted output are not acceptance proof', () => {
  const skipped = [event('start'), event('run', name), event('run', `${name}/edge`), event('skip', `${name}/edge`), event('pass', name), event('pass')];
  assert.equal(inspectGoTestOutput(output(skipped), pkg, [name], 0).passed, false);
  assert.equal(inspectGoTestOutput(output(success.slice(0, -1)), pkg, [name], 0).passed, false);
  assert.equal(inspectGoTestOutput(`${output(success)}\n{"Action":`, pkg, [name], 0).passed, false);
  assert.equal(inspectGoTestOutput(`${output(success)}\nnull`, pkg, [name], 0).passed, false);
});
test('compiler failure and unrelated test failure cannot reproduce the requested defect', () => {
  const build = inspectGoTestOutput(output([{ Action: 'build-fail', Package: pkg }]), pkg, [name], 1);
  assert.equal(build.buildFailed, true); assert.equal(build.assertionFailure, false);
  const unrelated = [event('start'), event('run', 'TestUnrelated'), event('fail', 'TestUnrelated'), event('fail')];
  assert.equal(inspectGoTestOutput(output(unrelated), pkg, [name], 1).assertionFailure, false);
});
