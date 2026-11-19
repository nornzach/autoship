import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { verifyGeneralStep } from '../../packages/delivery/src/sandbox.js';
import type { RepositoryProfile } from '../../packages/contracts/src/profile.js';
import type { Claim } from '../../packages/store/src/store.js';

if (process.env.AUTOSHIP_REMOTE_TEST !== '1' || !process.env.WORKSPACE_ROOT?.startsWith('/home/zach/autoship/')) throw new Error('remote_test_environment_required');
const profile: RepositoryProfile = JSON.parse(await readFile(new URL('../../deploy/profiles/llm-calculate.json', import.meta.url), 'utf8'));
profile.repository = 'fixture/verification';
profile.sourcePolicy = { kind: 'go-ast', module: 'fixture', allowedImports: ['testing', 'os'] };
profile.verification.image = process.env.VERIFY_TEST_IMAGE!;
const acceptancePath = profile.verification.acceptance.mountPath;
const acceptance = 'package main\nimport "testing"\nfunc TestAutoshipAcceptanceAdd(t *testing.T) { if Add(2,3) != 5 { t.Fatal("wrong sum") } }\n';
const source = 'package main\nfunc Add(a,b int) int { return a+b }\n';
async function verify(code: string, tests = acceptance) {
  const claim: Claim = { projectId: randomUUID(), runId: randomUUID(), workItemId: randomUUID(), attemptId: randomUUID(), owner: randomUUID(), generation: 1, stage: 'verification' };
  return verifyGeneralStep(claim, { 'go.mod': 'module fixture\n\ngo 1.25\n', 'main.go': code, [acceptancePath]: tests }, profile, AbortSignal.timeout(180000), 'verification-0', 'acceptance');
}
async function denied(code: string, tests = acceptance) {
  const result = await verify(code, tests).catch(error => {
    if (error instanceof Error && error.message === 'go_verification_contract_denied') return { passed: false };
    throw error;
  });
  assert.equal(result.passed, false);
}

test('a real failing baseline and successful candidate retain distinct outcomes', async () => {
  const baseline = await verify(source.replace('a+b', 'a-b'));
  assert.equal(baseline.passed, false); assert.equal(baseline.assertionFailure, true);
  assert.equal((await verify(source)).passed, true);
});
test('skipped acceptance is not verification success', async () => {
  await denied(source, acceptance.replace('if Add', 't.Skip("skip fixture"); if Add'));
});
test('commented test declarations do not count as executed acceptance', async () => {
  await denied(source, 'package main\nimport "testing"\nvar _ testing.T\n// func TestAutoshipAcceptanceAdd(t *testing.T) {}\n');
});
test('TestMain cannot return success without executing acceptance', async () => {
  await denied(source, acceptance.replace('import "testing"', 'import ("testing"; "os")') + 'func TestMain(m *testing.M) { os.Exit(0) }\n');
});
test('package init and global initializers cannot bypass acceptance', async () => {
  await denied('package main\nimport "os"\nfunc Add(a,b int) int { return a-b }\nfunc init() { os.Exit(0) }\n');
  await denied('package main\nimport "os"\nfunc Add(a,b int) int { return a-b }\nvar _ = func() int { os.Exit(0); return 0 }()\n');
});
