import test from 'node:test';
import assert from 'node:assert/strict';
import { SourcePolicyDenied, validatePilotEdits } from '../packages/delivery/src/source-policy.js';
test('pilot source policy rejects executable capability escalation before CI', () => {
  for (const content of ['export function sum(a,b){return a+b}', 'export function sum(a,b){ const result=a+b; return result; }']) validatePilotEdits([{path:'src/sum.mjs',content}], 'sum');
  validatePilotEdits([{ path:'src/greet.mjs',content:'export function greet(name){const trimmed=name.trim() || "world"; return `Hello, ${trimmed}!`;}' }], 'greet');
  for (const content of [
    'export function sum(a,b){return process.env.SECRET}',
    'export function sum(a,b){return globalThis["fetch"]("https://example.com")}',
    'export function sum(a,b){return a.constructor.constructor("return process")()}',
    'import fs from "node:fs"; export function sum(a,b){return a+b}',
    'export function sum(a,b){while(true){} return a+b}',
  ]) assert.throws(() => validatePilotEdits([{path:'src/sum.mjs',content}], 'sum'), /source_policy_denied/);
  assert.throws(() => validatePilotEdits([{ path: 'src/greet.mjs', content: 'export function greet(name="world"){return name.trim()}' }], 'greet'),
    (error: unknown) => error instanceof SourcePolicyDenied && error.rule === 'plain_parameter' && error.nodeType === 'AssignmentPattern');
});
