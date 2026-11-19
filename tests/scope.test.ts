import test from 'node:test';
import assert from 'node:assert/strict';
import { planScopeViolations } from '../packages/contracts/src/profile.js';

const editable = ['calc/calc.go', 'main.go'];

test('plan scope uses explicit exact paths rather than mentions or basenames', () => {
  assert.deepEqual(planScopeViolations(['main.go'], editable, ['main.go', 'calc/calc.go']), ['calc/calc.go']);
  assert.deepEqual(planScopeViolations(['calc/calc.go'], editable, ['calc/calc.go']), []);
  assert.deepEqual(planScopeViolations(['calc.go'], editable, ['calc/calc.go']), ['calc/calc.go']);
});

test('missing or unauthorized planned paths fail closed', () => {
  assert.deepEqual(planScopeViolations([], editable, ['main.go', 'calc/calc.go']), ['main.go', 'calc/calc.go']);
  assert.deepEqual(planScopeViolations(['go.mod'], editable, ['go.mod']), ['go.mod']);
  assert.deepEqual(planScopeViolations(['calc/*.go'], ['calc/**/*.go'], ['calc/calc.go']), ['calc/calc.go']);
});
