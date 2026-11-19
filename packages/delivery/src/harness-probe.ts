import { randomUUID } from 'node:crypto';
import type { HarnessSetupRequest } from '../../contracts/src/onboarding.js';
import { pinnedImagePattern, supportedOnboardingAgents } from '../../contracts/src/onboarding.js';
import { validateProfile } from '../../contracts/src/profile.js';
import type { Claim } from '../../store/src/store.js';
import type { AgentModelContext } from './model-broker.js';
import { runRepositoryAgent, verifyGeneralStep } from './sandbox.js';
import type { GeneralStepResult } from './sandbox.js';

export function verificationSummary(result: GeneralStepResult): Record<string, unknown> {
  return { passed: result.passed, assertionFailure: result.assertionFailure, buildFailed: result.buildFailed, digest: result.digest };
}
function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

// Real, paid CLI compatibility probe. The caller supplies the frozen route and
// images; no existing project's profile or hardcoded model is consulted. This
// helper never publishes to GitHub or writes readiness to the database.
export async function runHarnessProbe(request: HarnessSetupRequest, context: AgentModelContext,
  signal: AbortSignal): Promise<Record<string, unknown>> {
  const { route, agentId, agentImage, verificationImage } = request;
  if (!supportedOnboardingAgents.some(id => id === agentId) || !pinnedImagePattern.test(agentImage)) throw new Error('agent_image_not_configured');
  if (!pinnedImagePattern.test(verificationImage)) throw new Error('verification_image_not_ready');
  if (route.role !== 'coding' || route.provider !== 'openai' || route.probeStatus !== 'ready') throw new Error('coding_route_not_ready');
  const profile = validateProfile({
    version: 1, adapter: 'general', repository: 'probe/local', baseBranch: 'main', visibility: 'private', language: 'go',
    snapshot: { include: ['**/*.go', 'go.mod'], exclude: [], maxFiles: 10, maxFileBytes: 1048576, maxTotalBytes: 1048576 },
    context: { files: ['main.go', 'go.mod'], maxBytes: 262144 }, scope: { editable: ['main.go'], maxFiles: 1, maxFileBytes: 262144 },
    sourcePolicy: { kind: 'go-ast', module: 'probe', allowedImports: ['testing'] },
    verification: { image: verificationImage, memory: '1g', cpus: '2', pids: 128, timeoutMs: 180000, tmpfsExec: true,
      regression: [{ name: 'go-test', argv: ['test', '-count=1', './...'] }],
      acceptance: { kind: 'go-test', mountPath: 'zz_autoship_acceptance_test.go', packageDir: '.', testPrefix: 'TestAutoshipAcceptance',
        argv: ['test', '-run', '^TestAutoshipAcceptance', '-count=1', '.'] }, baselineRegression: true },
    agent: { contextWindow: 16000, maxRequestBytes: 1048576, maxOutputTokens: 4096 },
    ci: null, integration: { merge: 'disabled', method: 'squash' }, notify: { issueComment: false },
  });
  const files: Record<string, string> = {
    'go.mod': 'module probe\n\ngo 1.25\n',
    'main.go': 'package main\n\nfunc Add(a, b int) int { return a - b }\n\nfunc main() {}\n',
    'main_test.go': 'package main\n\nimport "testing"\n\nfunc TestExistingIdentity(t *testing.T) { if Add(2, 0) != 2 { t.Fatal("identity regression") } }\n',
  };
  const acceptanceSource = 'package main\n\nimport "testing"\n\nfunc TestAutoshipAcceptanceAdd(t *testing.T) {\n\tif got := Add(2, 3); got != 5 {\n\t\tt.Fatalf("Add(2,3) = %d, want 5", got)\n\t}\n}\n';
  const mount = profile.verification.acceptance.mountPath;
  // This identity names isolated temporary directories only. ModelContext has
  // no fabricated workflow Claim; its real MySQL budget/usage path is mandatory.
  const claim: Claim = { projectId: randomUUID(), runId: randomUUID(), workItemId: randomUUID(), generation: 1,
    attemptId: randomUUID(), owner: randomUUID(), stage: 'coding' };
  const baselineRegression = await verifyGeneralStep(claim, files, profile, signal, 'baseline-regression', 'regression');
  const baseline = await verifyGeneralStep(claim, { ...files, [mount]: acceptanceSource }, profile, signal, 'baseline', 'acceptance');
  if (!baselineRegression.passed || baseline.passed || !baseline.assertionFailure) throw new Error('harness_probe_verification_failed');
  const agentTools = agentId === 'codex' ? { allowedTools: ['exec_command', 'write_stdin', 'apply_patch', 'view_image', 'shell'], maxTools: 8 }
    : agentId === 'claude-code' ? { allowedTools: ['Read', 'Edit', 'Write'], maxTools: 3 }
    : { allowedTools: ['read', 'edit', 'write'], maxTools: 3 };
  const result = await runRepositoryAgent(claim, files, profile,
    { title: 'Add returns a-b instead of a+b', body: 'Add(2,3) must equal 5.' },
    'Correct Add in main.go to return a + b. Only main.go may change.',
    'Expected behavior: Add(2,3)=5. The frozen acceptance test reproduces this on baseline.', undefined,
    route, { ...context, limits: { maxRequestBytes: 1048576, maxCalls: 12, maxOutputTokens: 4096, maxRunCalls: 32, ...agentTools } }, signal, agentImage, agentId);
  if (result.edits.length !== 1 || result.edits[0]!.path !== 'main.go' || count(result.evidence.toolCalls) < 1 || count(result.evidence.modelCalls) < 1) {
    throw new Error('harness_probe_verification_failed');
  }
  const candidate = { ...files, 'main.go': result.edits[0]!.content };
  const policy = await verifyGeneralStep(claim, candidate, profile, signal, 'policy', 'policy', {
    module: 'probe', allowedImports: ['testing'], edits: [{ path: 'main.go', before: files['main.go']!, after: candidate['main.go'] }],
  });
  const fixed = await verifyGeneralStep(claim, { ...candidate, [mount]: acceptanceSource }, profile, signal, 'verification-0', 'acceptance');
  const regression = await verifyGeneralStep(claim, candidate, profile, signal, 'regression', 'regression');
  if (!policy.passed || !fixed.passed || !regression.passed) throw new Error('harness_probe_verification_failed');
  return {
    agentId, agentVersion: result.evidence.version, image: agentImage, verificationImage, routeId: route.id, routeRevision: route.revision,
    toolCalls: count(result.evidence.toolCalls), modelCalls: count(result.evidence.modelCalls), turns: count(result.evidence.turns),
    network: 'none', credentials: false, baseline: verificationSummary(baseline), baselineRegression: verificationSummary(baselineRegression),
    policy: verificationSummary(policy), fixed: verificationSummary(fixed), regression: verificationSummary(regression),
  };
}
