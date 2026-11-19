import assert from 'node:assert/strict';
const fixture = process.argv[2];
if (fixture === 'sum') {
  const { sum } = await import('/workspace/src/sum.mjs');
  assert.equal(sum(2, 3), 5); assert.equal(sum(-4, 7), 3); assert.equal(sum(0, 0), 0);
  assert.equal(sum(0.5, 0.25), 0.75);
} else if (fixture === 'greet') {
  const { greet } = await import('/workspace/src/greet.mjs');
  assert.equal(greet('  Zach  '), 'Hello, Zach!'); assert.equal(greet('  '), 'Hello, world!');
  assert.equal(greet('Ada'), 'Hello, Ada!');
} else { throw new Error('unknown_fixture'); }
console.log('acceptance_passed');
