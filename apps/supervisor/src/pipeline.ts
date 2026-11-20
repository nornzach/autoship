import { Readable } from 'node:stream';
import { rows } from '../../../packages/store/src/db.js';
import { writeArtifact } from '../../../packages/store/src/artifact-store.js';
import { resolveConfiguration } from '../../../packages/store/src/configuration-store.js';
import { RunRecoveryStore } from '../../../packages/store/src/run-recovery.js';
import type { SemanticExceptionReceipt } from '../../../packages/contracts/src/recovery.js';
import type { Store, Claim } from '../../../packages/store/src/store.js';
import type { DeliveryStore } from '../../../packages/store/src/delivery-store.js';
import { pilotPlan, planVersion, generalPlanVersion, generalPlanEvidencePolicy, planCounterexamplePolicy, codingVersion, pilotSyntax } from '../../../packages/core/src/pilot-policy.js';
import type { DeliveryData, ExecutionConfig, ModelRoute } from '../../../packages/contracts/src/delivery.js';
import type { AuditBoundary } from '../../../packages/contracts/src/configuration.js';
import { submissionDigest } from '../../../packages/core/src/invariants.js';
import type { RepositoryProfile } from '../../../packages/contracts/src/profile.js';
import { isEditablePath, matchesAny, planScopeViolations, usesRepositoryScope, verificationPolicy } from '../../../packages/contracts/src/profile.js';
import { browserAcceptancePolicy, type BrowserReceipt } from '../../../packages/contracts/src/browser.js';
import { assertBrowserReceipt, browserTests, parseBrowserSpec } from '../../../packages/delivery/src/browser-verification.js';
import { code, decide, digest, ModelUnavailable } from '../../../packages/delivery/src/models.js';
import { applyEdits, isolationProbe, runPi, runRepositoryAgent, verify, verifyGeneralStep } from '../../../packages/delivery/src/sandbox.js';
import type { GeneralStepResult } from '../../../packages/delivery/src/sandbox.js';
import { analyzeRequirements, assessIssue, assessIssueGeneral, assessChange, assessRequirements, assessPullRequest, authorPlan, authorAcceptance, assessBrowserAcceptance, reviewPullRequest, validateAcceptanceSource } from '../../../packages/delivery/src/live-models.js';
import type { GitHubAdapter } from '../../../packages/delivery/src/github.js';
import { workflowMergeBinding } from '../../../packages/delivery/src/github.js';
import { decisionDigest } from '../../../packages/store/src/decision-journal.js';
import { changeHunks } from '../../../packages/delivery/src/diff.js';
import { SourcePolicyDenied, validatePilotEdits } from '../../../packages/delivery/src/source-policy.js';
import { ExecutorStore, localExecutionEnabled } from '../../../packages/store/src/executor-store.js';
import { agentLimits, configuredAgents } from '../../../packages/contracts/src/agents.js';
import { registeredAgentDigest, registeredAgentProbeMatches } from '../../../packages/store/src/execution-capabilities.js';
import { runAuditGroups } from './workflow.js';
import { resolveIssue } from './issue-resolution.js';
import { concludePlanRejection } from './plan-rejection.js';
import { concludeDeclinedPull } from './declined-pull.js';
import { rejectionStage } from '../../../packages/store/src/plan-rejection-store.js';
import type { ArtifactRef } from '../../../packages/contracts/src/artifact.js';
import { repositoryOverlay, withRepositoryArchive } from '../../../packages/delivery/src/repository-source.js';

function completeSnapshot(snapshot: Awaited<ReturnType<GitHubAdapter['snapshot']>>) {
  if (!('artifact' in snapshot) || !('fileModes' in snapshot)) throw new Error('repository_artifact_missing');
  return { baseSha: snapshot.baseSha, baseTree: snapshot.baseTree, snapshotMeta: snapshot.meta,
    repositoryArtifact: snapshot.artifact, repositoryFileModes: snapshot.fileModes };
}

export function mentionedEndpoints(value: string): Set<string> {
  return new Set([...value.matchAll(/\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[\w/-]+)/gi)].map(match => `${match[1]!.toUpperCase()} ${match[2]}`));
}

async function relatedOpenIssues(store: Store, claim: Claim, title: string) {
  const endpoints = mentionedEndpoints(title);
  if (!endpoints.size) return [];
  const candidates = await rows<{ number: number; sourceDigest: string; title: string; body: string }>(store.pool, `SELECT s.issue_number AS number, s.source_digest AS sourceDigest, submission.title, submission.body
    FROM project_git_inbox i
    JOIN JSON_TABLE(i.snapshot, '$.entries[*]' COLUMNS(kind VARCHAR(16) PATH '$.kind', run_id CHAR(36) PATH '$.runId')) inbox
    JOIN github_sources s ON s.project_id = i.project_id AND s.run_id = CONVERT(inbox.run_id USING ascii) COLLATE ascii_bin
    JOIN unit_runs r ON r.project_id = s.project_id AND r.id = s.run_id
    JOIN unit_sources u ON u.project_id = r.project_id AND u.unit_id = r.unit_id
    JOIN submissions submission ON submission.project_id = u.project_id AND submission.id = u.submission_id
    WHERE i.project_id = ? AND inbox.kind = 'issue' AND s.run_id <> ? AND r.status <> 'cancelled'
    ORDER BY s.issue_number, submission.id`, [claim.projectId, claim.runId]);
  return candidates.filter(candidate => [...mentionedEndpoints(candidate.title)].some(endpoint => endpoints.has(endpoint)))
    .slice(0, 6);
}

async function relatedMergedWork(store: Store, claim: Claim, repository: string, title: string) {
  const endpoints = mentionedEndpoints(title);
  const candidates = await rows<{ number: number; title: string; mergeSha: string }>(store.pool, `SELECT s.issue_number AS number, u.title, m.ref AS mergeSha
    FROM github_sources s JOIN unit_runs r ON r.project_id = s.project_id AND r.id = s.run_id
    JOIN change_units u ON u.project_id = r.project_id AND u.id = r.unit_id
    JOIN delivery_runs d ON d.project_id = r.project_id AND d.run_id = r.id
    JOIN followup_actions m ON m.project_id = s.project_id AND m.run_id = s.run_id AND m.kind = 'merge' AND m.status = 'confirmed'
    WHERE s.project_id = ? AND d.config->>'$.repository' = ? AND m.ref IS NOT NULL ORDER BY m.created_at DESC, m.run_id LIMIT 50`, [claim.projectId, repository]);
  return candidates.filter(candidate => [...mentionedEndpoints(candidate.title)].some(endpoint => endpoints.has(endpoint))).slice(0, 6);
}

export function compatibilityContext(files: Record<string, string>, title: string): Record<string, string> {
  const endpoints = mentionedEndpoints(title);
  const paths = [...endpoints].map(endpoint => endpoint.slice(endpoint.indexOf(' ') + 1));
  const selected = Object.entries(files).filter(([, source]) => paths.some(path => source.includes(path)));
  const evidence: Record<string, string> = {};
  let remaining = 60_000;
  for (const [path, source] of selected.sort(([left], [right]) => left.localeCompare(right))) {
    const scoped = path.endsWith('.go') && !path.endsWith('_test.go')
      ? source.replace(/^([ \t]*)[a-zA-Z_]\w*\.HandleFunc\("([A-Z]+ \/[^"\n]+)",[^\n]*\n[\s\S]*?^\1\}\)/gm,
        (handler, _indent, endpoint: string) => endpoints.has(endpoint) ? handler : '// Unrelated handler omitted.')
      : source;
    const bytes = Buffer.byteLength(scoped);
    if (bytes > remaining) continue;
    evidence[path] = scoped;
    remaining -= bytes;
  }
  return evidence;
}

interface PipelineDependencies {
  store: Store;
  delivery: DeliveryStore;
  executors?: ExecutorStore;
  github: (config: ExecutionConfig) => Promise<GitHubAdapter>;
}

const routeFor = (routes: ModelRoute[], id: string) => {
  const route = routes.find(item => item.id === id);
  if (!route || route.probeStatus !== 'ready') throw new ModelUnavailable('route_not_ready');
  return route;
};
function selectContext(files: Record<string, string>, profile: RepositoryProfile, focus: string[] = []): Record<string, string> {
  const context: Record<string, string> = Object.create(null);
  let bytes = 0;
  const automatic = usesRepositoryScope(profile);
  const retained = Object.keys(files).filter(file => matchesAny(file, profile.context.files));
  const selected = new Set([...focus, ...retained, ...(automatic ? Object.keys(files).filter(file => isEditablePath(file, profile)) : [])]);
  for (const file of selected) {
    const content = files[file];
    if (content === undefined) continue;
    const size = Buffer.byteLength(content);
    if (bytes + size > profile.context.maxBytes) {
      if (automatic) continue;
      throw new Error('context_too_large');
    }
    context[file] = content; bytes += size;
  }
  if (!Object.keys(context).length) throw new Error('context_empty');
  return context;
}

function planSourceEvidence(files: Record<string, string>, plan: string, paths: string[]) {
  const symbols = new Set([...plan.matchAll(/`([A-Za-z_][A-Za-z0-9_]*)`/g)].map(match => match[1]!));
  return paths.flatMap(path => {
    const source = files[path];
    if (!source || !path.endsWith('.go')) return [];
    return [...source.matchAll(/^func ([A-Za-z_][A-Za-z0-9_]*)\([^]*?^}/gm)].flatMap(([body, symbol]) =>
      symbol && symbols.has(symbol) ? [{ path, symbol, digest: digest(body), excerpt: body.length <= 2600 ? body : `${body.slice(0, 1300)}\n…\n${body.slice(-1300)}` }] : []);
  }).slice(0, 3);
}

function exceptionDecision(receipt: SemanticExceptionReceipt): Record<string, unknown> {
  return { ...receipt.decision, operatorException: { id: receipt.id, actorId: receipt.actorId, reason: receipt.reason,
    binding: receipt.binding, generation: receipt.generation, createdAt: receipt.createdAt } };
}

function readVerificationResult(result: Record<string, unknown>, step: Parameters<typeof verifyGeneralStep>[5]): GeneralStepResult {
  const { passed, assertionFailure, buildFailed, digest: outputDigest, excerpt, tests, browser, additive } = result;
  if (typeof passed !== 'boolean' || typeof assertionFailure !== 'boolean' || typeof buildFailed !== 'boolean'
    || typeof outputDigest !== 'string' || !/^[a-f0-9]{64}$/.test(outputDigest) || typeof excerpt !== 'string'
    || passed && (assertionFailure || buildFailed) || assertionFailure && buildFailed) throw new Error('executor_result_invalid');
  if (additive !== undefined && (!buildFailed || !Array.isArray(additive) || !additive.length
    || additive.some(symbol => typeof symbol !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(symbol)))) throw new Error('executor_result_invalid');
  const additiveSymbols = additive as string[] | undefined;
  if (tests === undefined) {
    if (step === 'acceptance' && (passed || assertionFailure)) throw new Error('executor_result_invalid');
    return { passed, assertionFailure, buildFailed, digest: outputDigest, excerpt, ...(additiveSymbols ? { additive: additiveSymbols } : {}) };
  }
  if (tests === null || typeof tests !== 'object' || Array.isArray(tests)) throw new Error('executor_result_invalid');
  const names = (key: string): string[] => {
    const value = (tests as Record<string, unknown>)[key];
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error('executor_result_invalid');
    return value;
  };
  const receipt = { expected: names('expected'), passed: names('passed'), failed: names('failed'), skipped: names('skipped') };
  if ((passed || assertionFailure) && (!receipt.expected.length || receipt.skipped.length
      || receipt.expected.some(name => !(passed ? receipt.passed : [...receipt.passed, ...receipt.failed]).includes(name))
      || (passed ? receipt.failed.length > 0 : receipt.failed.length === 0))) throw new Error('executor_result_invalid');
  return { passed, assertionFailure, buildFailed, digest: outputDigest, excerpt, tests: receipt,
    ...(additiveSymbols ? { additive: additiveSymbols } : {}),
    ...(browser !== undefined ? { browser: browser as BrowserReceipt } : {}) };
}

export function createPipeline({ store, delivery, executors: configuredExecutors, github: githubFor }: PipelineDependencies) {
  const executors = configuredExecutors ?? new ExecutorStore(store.pool);
  const recovery = new RunRecoveryStore(store.pool);
  async function repairOrWait(claim: Claim, reason: string, result: GeneralStepResult, extra?: Record<string, unknown>) {
    const evidence = { mode: 'live', reason, excerpt: result.excerpt, digest: result.digest,
      ...(result.tests ? { tests: result.tests } : {}), ...(result.browser ? { browser: result.browser } : {}), ...extra };
    const saved = await delivery.view(claim.projectId, claim.runId);
    if (await delivery.repair(claim, reason, evidence, saved.data?.configuration?.values['ai.gates'].maxRepairs ?? 2)) return;
    await delivery.stop(claim, reason, false, true, evidence);
  }
  async function replanOrWait(claim: Claim, reason: string, evidence: Record<string, unknown>) {
    if (await delivery.replan(claim, reason, { mode: 'live', reason, ...evidence })) return;
    await delivery.stop(claim, reason, false, true, { mode: 'live', reason, ...evidence });
  }
  async function processClaim(claim: Claim, signal: AbortSignal) {
    const run = await store.run(claim.projectId, claim.runId);
    const view = await delivery.view(claim.projectId, claim.runId);
    const config = view.config ?? await delivery.config(claim.projectId);
    if (!config || !config.enabled) { await delivery.stop(claim, 'execution_disabled', false, true); return; }
    if (config.executorId === 'primary' && !localExecutionEnabled() && !['publishing', 'observing'].includes(claim.stage)) {
      await delivery.stop(claim, 'executor_not_ready', false, true); return;
    }
    // Git resolves lazily: local verification must not depend on delivery credentials.
    let githubAdapter: GitHubAdapter | null = null;
    const github = async () => githubAdapter ??= await githubFor(config);
    let data: DeliveryData = view.data ?? {};
    const profile = data.profile ?? (['relations', 'pr_review'].includes(claim.stage) ? await delivery.profile(claim.projectId) : null);
    const general = profile?.adapter === 'general';
    let routes = data.routes ?? await delivery.routes();
    if (['relations', 'pr_review'].includes(claim.stage) && !view.config) {
      const configuration = await resolveConfiguration(store.pool, claim.projectId);
      const nodes = configuration.values['ai.nodes'], gates = configuration.values['ai.gates'];
      const selected = [config.decisionRoute, config.codingRoute, config.fallbackRoute,
        ...Object.values(nodes).map(node => node.routeId), gates.intake.routeId,
        ...Object.values(configuration.values.workflow.audits).flat(2).map(audit => audit.routeId)].filter(Boolean);
      routes = routes.filter(route => selected.includes(route.id));
      data = { ...data, configuration, routes, mode: config.mode,
        ...(profile ? { profile, profileDigest: digest(profile) } : {}) };
      if (!await delivery.freeze(claim, config, data)) throw new Error('lease_lost');
    }
    if (data.planRejection && claim.stage === rejectionStage(data.planRejection)) {
      await concludePlanRejection({ claim, config, data, delivery, github, signal });
      return;
    }
    if (claim.stage === 'pr_review' && data.declinedPullCloseout) {
      await concludeDeclinedPull({ claim, config, data, delivery, github: await github(), signal });
      return;
    }
    const operatorException = general && config.mode === 'live' && ['planning', 'verification'].includes(claim.stage)
      ? await recovery.exceptionFor(claim) : null;
    if (general && !data.configuration && !['publishing', 'observing'].includes(claim.stage)
      && !(claim.stage === 'verification' && operatorException)) {
      await delivery.stop(claim, 'configuration_snapshot_required', false, true); return;
    }
    const nodes = data.configuration?.values['ai.nodes'], gates = data.configuration?.values['ai.gates'];
    const sandboxImage = data.configuration?.values.runtime.images.pilot ?? '';
    const intakeRoute = () => routeFor(routes, gates?.intake.routeId ?? config.decisionRoute);
    const codingRouteFor = (phase: 'planning' | 'acceptance' | 'coding') => routeFor(routes, nodes?.[phase].routeId ?? config.codingRoute);
    const runtime = data.configuration?.values.runtime;
    const agentDefinition = runtime ? configuredAgents(runtime).find(agent => agent.id === config.agentId) : undefined;
    const context = { pool: store.pool, claim, purpose: claim.stage, ...(data.configuration ? { configuration: data.configuration } : {}),
      ...(general && agentDefinition ? { limits: { maxRequestBytes: profile!.agent.maxRequestBytes, maxOutputTokens: profile!.agent.maxOutputTokens,
        maxRunCalls: runtime?.maxRunModelCalls === undefined ? 32 : runtime.maxRunModelCalls, ...agentLimits(agentDefinition) } } : {}) };
    const live = config.mode === 'live';
    const workflow = live ? data.configuration?.values.workflow : undefined;
    const internal = workflow?.delivery === 'internal';
    const issue = { title: run.title, body: run.body };
    const auditBoundary = async (boundary: AuditBoundary, input: Record<string, unknown>) => {
      const result = await runAuditGroups(workflow, boundary, input, context, signal, id => {
        const configured = routes.find(route => route.id === id);
        const route = routeFor(routes, configured?.role === 'decision' ? nodes?.coding.routeId ?? config.codingRoute : id ?? nodes?.coding.routeId ?? config.codingRoute);
        if (route.role !== 'coding' || route.provider !== 'openai') throw new Error('workflow_audit_route_not_ready');
        return route;
      }, event => delivery.recordEvent(claim, 'stage.progress', event));
      if (!result.allowed) {
        await delivery.stop(claim, 'workflow_audit_denied', false, true, { boundary, audits: result.receipts,
          ...(boundary === 'before_release' ? { releaseEvidenceVersion: input.evidenceVersion } : {}) });
        return false;
      }
      if (result.receipts.length) data = { ...data, workflowAudits: { ...data.workflowAudits, [boundary]: result.receipts } };
      return true;
    };
    const completeAuditedStage = async (boundary: 'before_coding' | 'after_verification', input: Record<string, unknown>, evidence: Record<string, unknown>) => {
      if (workflow?.audits[boundary].length) {
        if (!operatorException && !data.pendingWorkflowAudit) {
          data.pendingWorkflowAudit = { boundary, input, evidence };
          if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
        }
        if (!await auditBoundary(boundary, input)) return;
        delete data.pendingWorkflowAudit;
      }
      const next = boundary === 'before_coding' ? 'coding' : internal ? null : 'publishing';
      await delivery.advance(claim, next, data, evidence);
    };
    let verificationSource = data.repositoryArtifact;
    const preparedSources = new Map<string, ArtifactRef>();
    const verifyStep = async (files: Record<string, string>, suffix: string, step: Parameters<typeof verifyGeneralStep>[5],
      policyInput?: Parameters<typeof verifyGeneralStep>[6], browserBaseline?: BrowserReceipt, source = verificationSource): Promise<GeneralStepResult> => {
      if (!source) throw new Error('repository_artifact_missing');
      const key = digest([source.digest, files]);
      let prepared = preparedSources.get(key);
      if (!prepared) {
        prepared = await repositoryOverlay(store.pool, source, files, claim.projectId, signal);
        preparedSources.set(key, prepared);
      }
      if (step === 'acceptance' && profile?.verification.acceptance.kind === 'browser' && browserBaseline
        && (!data.browserReview?.allowed || data.browserReview.policy !== browserAcceptancePolicy
          || data.browserReview.acceptanceDigest !== digest(files[profile.verification.acceptance.mountPath] ?? '')
          || data.browserReview.baselineDigest !== digest(browserBaseline))) throw new Error('browser_acceptance_review_missing');
      const input = policyInput && config.executorId !== 'primary'
        ? await writeArtifact(store.pool, Readable.from([Buffer.from(JSON.stringify({ policyInput }))]), { projectId: claim.projectId, signal }) : undefined;
      const result = config.executorId === 'primary'
        ? await withRepositoryArchive(store.pool, prepared, signal, filename =>
          verifyGeneralStep(claim, files, profile!, signal, suffix, step, policyInput, browserBaseline, filename))
        : readVerificationResult(await executors.enqueueVerification(claim, config.executorId, { profile, source: prepared, suffix, step,
          ...(input ? { input } : {}), ...(browserBaseline ? { browserBaseline } : {}) }, signal), step);
      if (step === 'acceptance' && profile?.verification.acceptance.kind === 'browser' && (result.passed || result.assertionFailure)) {
        const content = files[profile.verification.acceptance.mountPath] ?? '';
        const spec = parseBrowserSpec(content, profile.verification.acceptance.testPrefix);
        assertBrowserReceipt(result.browser, spec);
        if (digest(browserTests(spec, result.browser, browserBaseline)) !== digest(result.tests)) throw new Error('browser_receipt_invalid');
        if (!browserBaseline) {
          if (data.browserObservationUpgrade && !data.browserUpgrade?.prepared) {
            if (data.browserObservationUpgrade.acceptanceDigest !== digest(content)) throw new Error('browser_observation_spec_changed');
            data = { ...data, browserObservationUpgrade: { ...data.browserObservationUpgrade, baselineDigest: digest(result.browser) } };
            if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
            await delivery.recordEvent(claim, 'stage.progress', { outcome: 'browser_new_evidence_collected',
              priorDecisionId: data.browserObservationUpgrade!.decisionId, browser: result.browser, tests: result.tests, digest: result.digest });
          }
          const review = await assessBrowserAcceptance(codingRouteFor('acceptance'), { issue: data.effectiveIssue ?? issue,
            context: selectContext(files, profile, data.plannedPaths), spec, acceptanceDigest: digest(content), browser: result.browser }, context, signal);
          data = { ...data, browserReview: review };
          if (review.allowed) delete data.browserAuthorRejection;
          if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
          await delivery.recordEvent(claim, 'stage.progress', { outcome: 'browser_acceptance_reviewed', review, acceptance: content });
          if (!review.allowed) return { ...result, review };
        }
      }
      return result;
    };
    if (data.issueResolution && claim.stage === (data.issueResolution.afterDelivery ? 'observing' : data.issueResolution.historical ? 'planning' : 'verification')) {
      const contract = profile!.verification.acceptance;
      await resolveIssue({ github: await github(), delivery, config, data, claim, signal, context, route: () => codingRouteFor('acceptance'), issue, verify: verifyStep,
        rewriteAcceptance: async (files, feedback) => ({ path: contract.mountPath,
          ...await authorAcceptance(codingRouteFor('acceptance'), { issue, plan: data.plan ?? 'Independently reproduce the issue on the parent of an existing merge. Do not modify repository source.', context: selectContext(files, profile!),
            contract, module: profile!.sourcePolicy.module!, packageDir: contract.packageDir, testPrefix: contract.testPrefix,
            allowedImports: profile!.sourcePolicy.allowedImports!, feedback }, context, signal) }) });
      return;
    }
    if (claim.stage !== 'pr_review') {
      for (const [id, provider] of [[config.decisionRoute, live ? 'typesafe' : 'mock'], [config.codingRoute, live ? 'openai' : 'mock'], [config.fallbackRoute, live ? 'openai' : 'mock']]) {
        if (id && routeFor(routes, id).provider !== provider) throw new Error('profile_route_mismatch');
      }
    }
    const pendingAudit = data.pendingWorkflowAudit;
    if (pendingAudit && (claim.stage === 'planning' && pendingAudit.boundary === 'before_coding'
      || claim.stage === 'verification' && pendingAudit.boundary === 'after_verification')) {
      await completeAuditedStage(pendingAudit.boundary, pendingAudit.input, pendingAudit.evidence);
      return;
    }
    if (claim.stage === 'relations') {
      const [source] = await rows<{ source_digest: string }>(store.pool,
        'SELECT source_digest FROM github_sources WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
      if (source && source.source_digest !== submissionDigest(issue)) {
        await delivery.stop(claim, 'github_source_too_large', false, true, { sourceDigest: source.source_digest }); return;
      }
      if (general) {
        if (!live) { await delivery.stop(claim, 'general_requires_live', false, true); return; }
        // Reuse the persisted decision while scope is unavailable to avoid duplicate model spend.
        const cached = !data.decision?.decisionId && String(data.decision?.inputDigest ?? '') === digest(issue) ? data.decision : null;
        const assessed = cached ? { allowed: true, evidence: { ...cached, reused: true } }
          : await assessIssueGeneral(intakeRoute(), issue, context, signal);
        if (!assessed.allowed) {
          await delivery.advance(claim, null, data, { outcome: 'issue_intake_denied', decision: assessed.evidence }); return;
        }
        const scope = internal ? [`internal:${claim.runId}`] : profile!.scope.editable.map(glob => `${config.repository}:${glob}`);
        data = { ...data, mode: config.mode, profile: profile!, profileDigest: digest(profile!), scope, decision: assessed.evidence, routes };
        if (!await delivery.start(claim, config, scope, data)) { await delivery.stop(claim, 'overlapping_scope_waiting', false, true); return; }
        await delivery.advance(claim, 'planning', data, { mode: config.mode, profileDigest: data.profileDigest, scope, decisionRoute: config.decisionRoute, decision: assessed.evidence, policy: 'profile_scope_v1' });
        return;
      }
      let fixture = data.fixture;
      let decision = data.decision;
      if (!fixture) {
        if (live) {
          const assessed = await assessIssue(routeFor(routes, config.decisionRoute), { title: run.title, body: run.body }, context, signal);
          if (!assessed.fixture) {
            await delivery.stop(claim, 'live_contract_gate_denied', false, true, { mode: 'live', ...assessed.evidence }); return;
          }
          fixture = assessed.fixture; decision = assessed.evidence;
        } else fixture = await decide(routeFor(routes, config.decisionRoute), run.title, run.body, signal);
      }
      const scope = internal ? [`internal:${claim.runId}`] : [`${config.repository}:src/${fixture}.mjs`];
      data = { ...data, mode: config.mode, fixture, scope, ...(decision ? { decision } : {}), routes };
      if (!await delivery.start(claim, config, scope, data)) { await delivery.stop(claim, 'overlapping_scope_waiting', false, true); return; }
      await delivery.advance(claim, 'planning', data, { mode: config.mode, fixture, scope, decisionRoute: config.decisionRoute, decision, policy: 'explicit_acceptance_contract_scope_v1' });
    } else if (claim.stage === 'pr_review') {
      if (!live) { await delivery.stop(claim, 'pr_review_requires_live', false, true); return; }
      if (data.externalPull && data.grantDigest && view.action?.status === 'confirmed') {
        await delivery.advance(claim, 'observing', data, { outcome: 'external_pr_verified', pullNumber: data.prNumber, headSha: data.headSha });
        return;
      }
      const admitPull = async (source: Awaited<ReturnType<GitHubAdapter['pullRequestIntakeInput']>>) => {
        const { title, body, headSha, baseSha } = source.pullRequest;
        const decision = data.decision;
        if (decision?.policy === 'pr_intake_text_v2' && decision.allowed === true && typeof decision.decisionId === 'string'
          && decision.inputDigest === decisionDigest({ pullRequest: { title, body } })) return true;
        const triage = await assessPullRequest(intakeRoute(), { title, body }, context, signal);
        if (!triage.allowed) {
          await delivery.advance(claim, null, data, { outcome: 'pr_intake_denied', pullNumber: source.pullNumber,
            headSha, baseSha, sourceDigest: source.sourceDigest, decision: triage.evidence });
          return false;
        }
        data.decision = { ...triage.evidence, allowed: true };
        if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
        return true;
      };
      const saved = await delivery.confirmedPullRequestReview(claim);
      let result = saved?.result;
      let pullNumber = saved?.pullNumber;
      let prUrl = saved?.url;
      if (!result) {
        const routeId = nodes?.coding.routeId ?? config.codingRoute;
        const route = routes.find(candidate => candidate.id === routeId && candidate.role === 'coding'
          && candidate.provider === 'openai' && candidate.probeStatus === 'ready');
        if (!route) { await delivery.stop(claim, 'pr_review_route_not_ready', false, true, { routeId }); return; }
        const gh = await github();
        let source;
        try {
          if (!await admitPull(await gh.pullRequestIntakeInput(config, claim, delivery, profile))) return;
          source = await gh.pullRequestReviewInput(config, claim, delivery, profile);
        }
        catch (error) {
          const reason = error instanceof Error ? error.message : '';
          if (['pr_review_revision_changed', 'pr_review_diff_unavailable', 'pr_review_diff_too_large', 'pr_review_input_too_large'].includes(reason)) {
            await delivery.stop(claim, reason, false, true, { mode: 'live', reason }); return;
          }
          throw error;
        }
        pullNumber = source.pullNumber;
        prUrl = source.url;
        const { headSha, baseSha } = source.pullRequest;
        if (workflow) {
          const auditInput = { repository: config.repository, pullNumber, sourceDigest: source.sourceDigest, pullRequest: source.pullRequest, files: source.files };
          if (!await auditBoundary('pull_request', auditInput)) return;
          if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
        }
        const input = { pullRequest: source.pullRequest, files: source.files, checks: source.checks };
        const inputDigest = digest(input);
        if (Buffer.byteLength(JSON.stringify(input)) + 2400 > (context.limits?.maxRequestBytes ?? 65536)) {
          await delivery.stop(claim, 'pr_review_input_too_large', false, true, { mode: 'live', pullNumber, headSha, inputDigest }); return;
        }
        const grantDigest = digest({ action: 'review_pull_request', projectId: claim.projectId, repository: config.repository,
          pullNumber, sourceDigest: source.sourceDigest, headSha, baseSha, routeId: route.id, routeRevision: route.revision, policyVersion: 1 });
        const binding = { pullNumber, sourceDigest: source.sourceDigest, grantDigest, bodyDigest: inputDigest };
        const reviewState = await delivery.beginPullRequestReview(claim, { ...binding, headSha, baseSha, routeId: route.id, routeRevision: route.revision });
        if (reviewState.status === 'unknown') {
          await delivery.stop(claim, 'pr_review_result_unknown', false, true, { mode: 'live', pullNumber, headSha, inputDigest }); return;
        }
        if (reviewState.status === 'confirmed') result = reviewState.result;
        else {
          const reviewed = await reviewPullRequest(route, input, context, signal, () => delivery.markPullRequestReviewUnknown(claim, binding));
          try { await gh.assertPullRequestReviewFresh(config, pullNumber, headSha, baseSha, source.sourceDigest, prUrl); }
          catch (error) {
            if (error instanceof Error && error.message === 'pr_review_revision_changed') {
              await delivery.stop(claim, error.message, false, true, { mode: 'live', pullNumber, headSha, inputDigest }); return;
            }
            throw error;
          }
          result = { ...reviewed, headSha, baseSha, sourceDigest: source.sourceDigest, inputDigest };
          if (!await delivery.completePullRequestReview(claim, { ...binding, result })) throw new Error('lease_lost');
        }
      }
      data = { ...data, prReview: result };
      let githubReviewUrl: string | undefined;
      if (!internal && profile?.notify.pullRequestReview === true) {
        if (!view.data?.prReview && !await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
        let published: Awaited<ReturnType<GitHubAdapter['publishPullRequestReview']>>;
        try { published = await (await github()).publishPullRequestReview(config, claim, delivery, profile, result, signal); }
        catch (error) {
          const reason = error instanceof Error ? error.message : '';
          if (reason === 'pr_review_revision_changed') {
            await delivery.stop(claim, reason, false, true, { mode: 'live', pullNumber, headSha: result.headSha }); return;
          }
          throw error;
        }
        if (published.status === 'unknown') {
          await delivery.stop(claim, 'pr_review_write_unknown', false, true, { mode: 'live', pullNumber, headSha: result.headSha }); return;
        }
        githubReviewUrl = published.reviewUrl;
        data = { ...data, prReview: { ...result, githubReviewUrl } };
      }
      if (!internal && workflow?.externalPullRequests && data.configuration?.revisions.workflow.source === 'project'
        && profile?.adapter === 'general' && profile.integration.merge === 'auto' && profile.integration.method === 'squash' && profile.ci && !result.findings.length) {
        const gh = await github();
        if (!data.decision?.allowed && !await admitPull(await gh.pullRequestIntakeInput(config, claim, delivery, profile))) return;
        const source = await gh.pullRequestReviewInput(config, claim, delivery, profile);
        if (source.draft) {
          await delivery.advance(claim, null, data, { outcome: 'pr_reviewed', draft: true, pullNumber, prUrl,
            headSha: result.headSha, baseSha: result.baseSha, githubReviewUrl: githubReviewUrl ?? null });
          return;
        }
        const pull = await gh.externalPullCandidate(config, source);
        if (pull.headSha !== result.headSha || (pull.reviewBaseSha ?? pull.baseSha) !== result.baseSha || pull.sourceDigest !== result.sourceDigest) throw new Error('pr_review_revision_changed');
        const auditInput = { repository: config.repository, pullNumber: pull.number, sourceDigest: source.sourceDigest, pullRequest: source.pullRequest, files: source.files };
        if (!await auditBoundary('pull_request', auditInput)) return;
        const scope = profile.scope.editable.map(glob => `${config.repository}:${glob}`);
        const [base, preview] = await Promise.all([gh.snapshot(config, profile, pull.baseSha, signal), gh.snapshot(config, profile, pull.previewSha, signal)]);
        const baseSource = completeSnapshot(base).repositoryArtifact, previewSource = completeSnapshot(preview).repositoryArtifact;
        const { edits, previewTree } = await gh.externalPullEdits(config, pull, profile, base, preview, source.files.map(file => file.path));
        const candidate = { ...base.files, ...Object.fromEntries(edits.map(edit => [edit.path, edit.content])) };
        const externalPull = { ...pull, previewTree };
        const artifactDigest = digest(edits);
        const contract = profile.verification.acceptance;
        if (Object.hasOwn(candidate, contract.mountPath)) throw new Error('acceptance_manifest_changed');
        const paths = edits.map(edit => edit.path);
        const contextFiles = selectContext(base.files, profile, paths);
        const acceptanceState = { issue, plan: `Independently verify the behavior requested by the pull request. The candidate modifies these approved files: ${paths.join(', ')}.`,
          contract, context: contextFiles, module: profile.sourcePolicy.module!, packageDir: contract.packageDir,
          testPrefix: contract.testPrefix, allowedImports: profile.sourcePolicy.allowedImports! };
        let authored = data.acceptance && data.externalPull?.previewTree === previewTree ? data.acceptance : undefined;
        let baseline: GeneralStepResult | undefined;
        let previousSpec = '';
        for (let attempt = 1; attempt <= 2; attempt++) {
          if (!authored) authored = { path: contract.mountPath, ...await authorAcceptance(codingRouteFor('acceptance'),
            { ...acceptanceState, ...(baseline ? { feedback: baseline.review
              ? `The independent browser acceptance review rejected the previous specification (coverage=${baseline.review.checks.coverage}, regions=${baseline.review.checks.regions}, outputs=${baseline.review.checks.outputs}). Assert every requested viewport, layout relation and preserved output. Previous specification:\n${previousSpec}`
              : baseline.excerpt } : {}) }, context, signal) };
          baseline = await verifyStep({ ...base.files, [contract.mountPath]: authored.content }, `pr-baseline-${attempt}`, 'acceptance', undefined, undefined, baseSource);
          if (baseline.assertionFailure && baseline.tests?.expected.length && !baseline.review || contract.kind === 'browser' && baseline.passed && !baseline.review) break;
          previousSpec = authored.content;
          authored = undefined;
        }
        if (baseline?.review) throw new Error('browser_acceptance_rejected');
        if (!authored || !baseline?.tests || !baseline.assertionFailure) throw new Error('pr_acceptance_not_reproduced');
        const test = { ...authored, tests: baseline.tests.expected };
        const policy = await verifyStep(candidate, 'pr-policy', 'policy', { module: profile.sourcePolicy.module!,
          allowedImports: profile.sourcePolicy.allowedImports!, edits: edits.map(edit => ({ path: edit.path, before: base.files[edit.path]!, after: edit.content })) }, undefined, previewSource);
        if (!policy.passed) throw new Error('go_source_policy_denied');
        const outputs: string[] = [];
        const receipts: NonNullable<GeneralStepResult['tests']>[] = [], browserReceipts: BrowserReceipt[] = [];
        for (let attempt = 1; attempt <= workflow.acceptanceRuns; attempt++) {
          const verified = await verifyStep({ ...candidate, [contract.mountPath]: test.content }, `pr-acceptance-${attempt}`, 'acceptance', undefined, baseline.browser, previewSource);
          if (!verified.passed || !verified.tests || digest(verified.tests.expected) !== digest(test.tests)) throw new Error('pr_acceptance_failed');
          outputs.push(verified.digest);
          receipts.push(verified.tests);
          if (verified.browser) browserReceipts.push(verified.browser);
        }
        const regression = await verifyStep(candidate, 'pr-regression', 'regression', undefined, undefined, previewSource);
        if (!regression.passed) throw new Error('regression_failed');
        const verification = { passed: true, baselineFailed: true, image: profile.verification.image, digest: artifactDigest,
          runs: outputs.length, policy: verificationPolicy(profile), policyDigest: policy.digest, outputDigests: outputs,
          testReceipts: receipts, regressionDigest: regression.digest,
          ...(browserReceipts.length ? { browserReceipts, browserBaselineDigest: digest(baseline.browser) } : {}) };
        data = { ...data, scope, externalPull, ...completeSnapshot(base), headSha: pull.headSha,
          prNumber: pull.number, prUrl: pull.url, acceptance: test, edits, artifactDigest, verification,
          ...(baseline.browser ? { baseline: { reproduced: true, acceptancePassed: false, regressionPassed: false,
            outputDigest: baseline.digest, excerpt: baseline.excerpt, browser: baseline.browser } } : {}) };
        if (!await delivery.checkpoint(claim, data, base)) throw new Error('lease_lost');
        if (!await auditBoundary('after_verification', { ...auditInput, baseSha: pull.baseSha, previewTree, acceptanceDigest: test.digest, verification })) return;
        if (!await delivery.start(claim, config, scope, data)) throw new Error('pr_merge_scope_waiting');
        data = await gh.registerExternalPull(config, data, claim, delivery);
        await delivery.advance(claim, 'observing', data, { outcome: 'external_pr_verified', pullNumber: pull.number, previewTree,
          policy: policy.digest, acceptanceDigest: test.digest, outputs, regressionDigest: regression.digest });
        return;
      }
      await delivery.advance(claim, null, data, { mode: 'live', pullNumber, prUrl,
        headSha: result.headSha, baseSha: result.baseSha, sourceDigest: result.sourceDigest, inputDigest: result.inputDigest,
        model: result.model, findings: result.findings, summary: result.summary, outcome: 'pr_reviewed',
        githubReviewUrl: githubReviewUrl ?? null, githubReviewPosted: Boolean(githubReviewUrl), decision: data.decision });
    } else if (claim.stage === 'planning') {
      if (general) {
        if (operatorException) {
          data.planDecision = exceptionDecision(operatorException);
          await completeAuditedStage('before_coding', { issue, baseSha: data.baseSha, plan: data.plan, paths: data.plannedPaths, acceptanceDigest: data.acceptance?.digest },
            { mode: config.mode, outcome: 'operator_semantic_exception', plan: data.plan, plannedPaths: data.plannedPaths, baseSha: data.baseSha,
              acceptanceDigest: data.acceptance!.digest, baseline: data.baseline, isolation: data.isolation, decision: data.planDecision });
          return;
        }
        const snapshot = await (await github()).snapshot(config, profile!, undefined, signal);
        verificationSource = completeSnapshot(snapshot).repositoryArtifact;
        const contextFiles = selectContext(snapshot.files, profile!);
        const repositoryFiles = Object.keys(snapshot.files).filter(path => isEditablePath(path, profile!));
        const planScope = repositoryFiles ? { repositoryFiles } : {};
        const contractContext = compatibilityContext(contextFiles, run.title);
        const previousCompatibility = data.requirementDecision;
        let replayedAcceptance: { test: NonNullable<DeliveryData['acceptance']>; baseline: GeneralStepResult } | undefined;
        // Compatibility adjudication preserves an EXISTING endpoint contract. A brand-new endpoint
        // has no frozen source evidence (compatibilityContext is empty), so every clause adjudicates
        // to "unknown" and the run dead-ends at issue_compatibility_uncertain. Additive requests are
        // instead gated by normal planning, acceptance baseline replay and independent verification.
        if (live && mentionedEndpoints(run.title).size && Object.keys(contractContext).length > 0) {
          const [source] = await rows<{ source_digest: string }>(store.pool,
            'SELECT source_digest FROM github_sources WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
          if (source) {
            await (await github()).assertSourceFresh(config, claim, delivery);
            const [relatedIssues, mergedWork] = await Promise.all([
              relatedOpenIssues(store, claim, run.title), relatedMergedWork(store, claim, config.repository, run.title),
            ]);
            const state = { issue, sourceDigest: source.source_digest, baseSha: snapshot.baseSha,
              configurationDigest: data.configuration!.digest, context: contractContext, relatedIssues, mergedWork };
            const inputDigest = decisionDigest({ state, analysisPolicy: 'issue_compatibility_v4' });
            if (data.requirementAnalysis?.inputDigest !== inputDigest) {
              data.requirementAnalysis = { inputDigest, clauses: await analyzeRequirements(codingRouteFor('planning'), state, context, signal) };
              if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
            }
            const recheck = data.requirementRecheck;
            let baselineReplay: Parameters<typeof assessRequirements>[1]['baselineReplay'];
            if (recheck) {
              const prior = (await delivery.view(claim.projectId, recheck.priorRunId)).data;
              const test = prior?.acceptance;
              const contract = profile!.verification.acceptance;
              if (!test?.tests?.length || test.digest !== digest(test.content) || test.path !== contract.mountPath
                || test.packageDir !== contract.packageDir || Object.hasOwn(snapshot.files, test.path)) throw new Error('acceptance_manifest_changed');
              validateAcceptanceSource(test.content, { ...contract, allowedImports: profile!.sourcePolicy.allowedImports! });
              const baseline = await verifyStep({ ...snapshot.files, [test.path]: test.content }, 'compatibility-baseline-replay', 'acceptance');
              if (!baseline.tests || digest(baseline.tests.expected) !== digest(test.tests)) throw new Error('acceptance_manifest_changed');
              if (!baseline.assertionFailure || baseline.buildFailed) throw new Error(baseline.passed ? 'issue_not_reproducible' : 'acceptance_invalid');
              replayedAcceptance = { test, baseline };
              if (recheck.refine) {
                const refinement = recheck.refinedAcceptance;
                const refinedTest = refinement?.baseSha === snapshot.baseSha ? refinement.test : { path: test.path,
                  ...await authorAcceptance(codingRouteFor('acceptance'), { issue, context: contextFiles,
                    plan: 'Independently verify every requested input case and the response contract on the named endpoint.',
                    contract, module: profile!.sourcePolicy.module!, packageDir: contract.packageDir, testPrefix: contract.testPrefix,
                    allowedImports: profile!.sourcePolicy.allowedImports!,
                    refinement: { priorTest: test.content, baseline: baseline.tests, decision: previousCompatibility?.answers } }, context, signal) };
                const refined = await verifyStep({ ...snapshot.files, [test.path]: refinedTest.content }, 'compatibility-baseline-refined', 'acceptance');
                if (!refined.tests?.expected.length || !refined.assertionFailure || refined.buildFailed) throw new Error('acceptance_invalid');
                const frozenTest = { ...refinedTest, tests: refined.tests.expected };
                data.requirementRecheck = { ...recheck, refinedAcceptance: { baseSha: snapshot.baseSha, test: frozenTest } };
                if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
                replayedAcceptance = { test: frozenTest, baseline: refined };
              }
              const { test: replayedTest, baseline: replayedResult } = replayedAcceptance;
              baselineReplay = { runId: recheck.priorRunId, acceptance: replayedTest.content, digest: replayedTest.digest,
                tests: replayedResult.tests!, ...(recheck.refine ? { refined: true } : {}) };
              await delivery.recordEvent(claim, 'stage.progress', { stage: claim.stage, outcome: 'requirement_baseline_replayed',
                priorRunId: recheck.priorRunId, previousDecisionId: recheck.decisionId, baseSha: snapshot.baseSha,
                acceptanceDigest: replayedTest.digest, outputDigest: replayedResult.digest, tests: replayedResult.tests });
            }
            data.requirementDecision = await assessRequirements(codingRouteFor('planning'), { ...state, ...(baselineReplay ? { baselineReplay } : {}) },
              data.requirementAnalysis.clauses, context, signal);
            const compatibility = data.requirementDecision;
            await delivery.recordEvent(claim, 'stage.progress', { stage: claim.stage, outcome: 'issue_compatibility_decided', compatibility });
            if (compatibility.outcome === 'preserve_contract') {
              await delivery.advance(claim, null, data, { mode: config.mode, outcome: 'issue_contract_preserved', compatibility });
              return;
            }
            if (compatibility.outcome === 'insufficient_evidence') {
              if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
              await delivery.stop(claim, 'issue_compatibility_uncertain', false, true, { mode: config.mode, compatibility });
              return;
            }
            if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
          }
        }
        const partial = data.requirementDecision?.outcome === 'compatible_subset';
        if (partial) {
          const clauses = data.requirementDecision!.clauses!;
          data.effectiveIssue = { title: 'Compatibility-preserving requirements',
            body: ['Implement only the approved changes. Keep other inputs and endpoints unchanged.',
              ...clauses.filter(clause => clause.disposition !== 'unknown')
                .map(clause => `Input case: ${clause.request}. ${clause.disposition === 'change' ? 'Implement' : 'Preserve'}: ${clause.contract}`)].join('\n') };
        } else delete data.effectiveIssue;
        const effectiveIssue = data.effectiveIssue ?? issue;
        const previousDenial = view.evidence.some(item => item.stage === 'planning' && item.evidence.outcome === 'wait'
          && item.evidence.reason === 'live_plan_gate_denied');
        const gatePlan = async (): Promise<{ allowed: boolean; evidence: Record<string, unknown> }> => {
          if (!previousDenial && !data.planCorrection) {
            const { plan, plannedPaths, planAuthor, acceptance, baseline, isolation } = data;
            if (!plan?.trim() || !plannedPaths?.length || plannedPaths.some(path => !Object.hasOwn(snapshot.files, path) || !isEditablePath(path, profile!))
              || planAuthor?.digest !== digest({ plan, plannedPaths })) throw new Error('plan_author_invalid');
            if (!acceptance?.tests?.length || acceptance.digest !== digest(acceptance.content) || !baseline?.reproduced || !isolation
              || data.baseSha !== snapshot.baseSha) throw new Error('plan_evidence_missing');
            return { allowed: true, evidence: { policy: generalPlanEvidencePolicy, baseSha: data.baseSha, planDigest: planAuthor.digest,
              acceptanceDigest: acceptance.digest, baselineDigest: baseline.outputDigest } };
          }
          const sourceEvidence = planSourceEvidence(snapshot.files, data.plan!, data.plannedPaths!);
          const clauses = partial ? data.requirementDecision!.clauses! : [];
          return assessChange(codingRouteFor('planning'), { issue: effectiveIssue, plan: data.plan, plannedPaths: data.plannedPaths,
            editable: profile!.scope.editable, acceptance: data.acceptance!.content, baselineEvidence: data.baseline,
            ...(sourceEvidence.length ? { sourceEvidence } : {}),
            ...(partial ? { approvedChanges: clauses.filter(clause => clause.disposition === 'change').map(({ request, contract }) => ({ request, expected: contract })),
              preserve: clauses.filter(clause => ['preserve', 'already_met'].includes(clause.disposition)).map(clause => clause.contract) } : {}),
            ...(data.requirementDecision ? { requirementDecision: { inputDigest: data.requirementDecision.inputDigest, outcome: data.requirementDecision.outcome } } : {}),
            ...(data.planCorrection?.counterexample ? { counterexample: data.planCorrection.counterexample } : {}) },
          false, context, signal, partial ? 'issue_compatible_plan_v3' : data.requirementDecision ? 'issue_compatible_plan_v2'
            : data.planCorrection?.counterexample ? planCounterexamplePolicy : sourceEvidence.length ? 'general_configured_plan_v3' : 'general_configured_plan_v2');
        };
        const rejectPlan = (evidence: Record<string, unknown>) => delivery.stop(claim, 'live_plan_gate_denied', false, true,
          { mode: 'live', ...evidence, planVersion: generalPlanVersion, plan: data.plan, baseSha: snapshot.baseSha,
            ...(!data.requirementDecision ? { resolveAfterPlanRecovery: true } : {}),
            ...(!data.requirementDecision && !data.planCorrection && data.acceptance?.tests?.length && data.baseline?.reproduced
              ? { counterexampleEligible: true } : {}) });
        const deniedPlan = live && !data.requirementDecision && !data.planDecision && !data.planCorrection && data.plan && data.acceptance?.tests?.length
          ? [...view.evidence].reverse().find(item => item.stage === 'planning' && item.evidence.outcome === 'wait'
            && item.evidence.reason === 'live_plan_gate_denied' && item.evidence.plan === data.plan && item.evidence.baseSha === data.baseSha
            && (item.evidence.counterexampleEligible === true
              || item.evidence.planVersion === 'general_plan_v5' && item.evidence.policy === 'general_configured_plan_v3')) : undefined;
        if (deniedPlan) {
          await (await github()).assertSourceFresh(config, claim, delivery);
          const test = data.acceptance!, previous = data.plan!, contract = profile!.verification.acceptance;
          if (test.digest !== digest(test.content) || test.path !== contract.mountPath || test.packageDir !== contract.packageDir
              || Object.hasOwn(snapshot.files, test.path)) throw new Error('acceptance_manifest_changed');
          const testContract = { ...contract, allowedImports: profile!.sourcePolicy.allowedImports! };
          validateAcceptanceSource(test.content, testContract);
          const baseline = await verifyStep({ ...snapshot.files, [test.path]: test.content }, 'counterexample-original', 'acceptance');
          if (!baseline.tests || digest(baseline.tests.expected) !== digest(test.tests)) throw new Error('acceptance_manifest_changed');
          const waitForEvidence = (result: GeneralStepResult) => delivery.stop(claim, 'live_plan_counterexample_unverified', false, true,
            { mode: 'live', baseSha: snapshot.baseSha, rejectionGeneration: deniedPlan.generation, digest: result.digest, testReceipt: result.tests,
              resolveAfterPlanRecovery: true });
          if (!baseline.assertionFailure) { await waitForEvidence(baseline); return; }
          const rejection = { matches: deniedPlan.evidence.matches, dangerous: deniedPlan.evidence.dangerous, thresholds: deniedPlan.evidence.thresholds,
            answers: deniedPlan.evidence.answers };
          const refined = await authorAcceptance(codingRouteFor('acceptance'), { issue: effectiveIssue, context: contextFiles, plan: previous,
            contract: profile!.verification.acceptance, module: profile!.sourcePolicy.module!, ...testContract,
            refinement: { priorTest: test.content, baseline: baseline.tests, decision: undefined }, counterexample: rejection }, context, signal);
          const strengthened = await verifyStep({ ...snapshot.files, [test.path]: refined.content }, 'counterexample-expanded', 'acceptance');
          const tests = strengthened.tests;
          if (!strengthened.assertionFailure || !tests || refined.digest === test.digest
            || !tests.expected.some(name => !baseline.tests!.expected.includes(name))
            || baseline.tests.passed.some(name => !tests.passed.includes(name)) || baseline.tests.failed.some(name => !tests.failed.includes(name))) {
            await waitForEvidence(strengthened); return;
          }
          const regression = await verifyStep(snapshot.files, 'counterexample-regression', 'regression');
          if (!regression.passed) { await waitForEvidence(regression); return; }
          const revised = await authorPlan(codingRouteFor('planning'), { issue: effectiveIssue, context: contextFiles, editable: profile!.scope.editable, ...planScope,
            correction: { rejectedPlan: previous, rejection, tests, acceptanceDigest: refined.digest, acceptance: refined.content } }, context, signal);
          data = { ...data, ...completeSnapshot(snapshot),
            plan: revised.plan, plannedPaths: revised.plannedPaths, planAuthor: revised.author,
            acceptance: { path: test.path, ...refined, tests: tests.expected },
            baseline: { reproduced: true, acceptancePassed: false, regressionPassed: true, outputDigest: strengthened.digest, excerpt: strengthened.excerpt },
            planCorrection: { previous, evidenceDigest: strengthened.digest, counterexample: { rejectionGeneration: deniedPlan.generation, baseSha: snapshot.baseSha,
              previousAcceptanceDigest: test.digest, acceptanceDigest: refined.digest, tests, regressionDigest: regression.digest } } };
          if (!await delivery.checkpoint(claim, data, snapshot)) throw new Error('lease_lost');
          await delivery.recordEvent(claim, 'stage.progress', { outcome: 'plan_counterexample_verified', rejectionGeneration: deniedPlan.generation,
            previousPlanDigest: digest(previous), planDigest: revised.author.digest, testReceipt: tests });
        }
        let priorPlan = Boolean(data.repositoryArtifact && !data.planDecision && data.plan && data.plannedPaths?.length
          && data.planAuthor && data.acceptance?.tests?.length && data.baseline?.reproduced && data.isolation
          && (partial ? data.effectiveIssue && previousCompatibility?.inputDigest === data.requirementDecision?.inputDigest : !data.effectiveIssue));
        if (priorPlan && data.baseSha !== snapshot.baseSha) {
          const previous = planSourceEvidence(await delivery.snapshotFiles(claim.runId), data.plan!, data.plannedPaths!);
          const current = planSourceEvidence(snapshot.files, data.plan!, data.plannedPaths!);
          priorPlan = !data.planCorrection?.counterexample && !!previous.length && decisionDigest(previous) === decisionDigest(current);
          if (priorPlan) {
            const test = data.acceptance!;
            if (Object.hasOwn(snapshot.files, test.path)) throw new Error('acceptance_manifest_changed');
            const baseline = await verifyStep({ ...snapshot.files, [test.path]: test.content }, 'plan-refresh-baseline', 'acceptance');
            const regression = await verifyStep(snapshot.files, 'plan-refresh-regression', 'regression');
            priorPlan = baseline.assertionFailure && digest(baseline.tests?.expected) === digest(test.tests) && regression.passed;
            if (priorPlan) {
              data = { ...data, ...completeSnapshot(snapshot),
                baseline: { reproduced: true, acceptancePassed: false, regressionPassed: true, outputDigest: baseline.digest, excerpt: baseline.excerpt } };
              if (!await delivery.checkpoint(claim, data, snapshot)) throw new Error('lease_lost');
            }
          }
        }
        if (priorPlan) {
          if (partial && !data.planCorrection) {
            const denied = [...view.evidence].reverse().find(item => item.stage === 'planning' && item.evidence.policy === 'issue_compatible_plan_v2'
              && item.evidence.outcome === 'wait' && item.evidence.baseSha === data.baseSha && item.evidence.plan === data.plan);
            if (denied) {
              const test = data.acceptance!;
              const baseline = await verifyStep({ ...snapshot.files, [test.path]: test.content }, 'plan-correction-baseline', 'acceptance');
              if (!baseline.assertionFailure || digest(baseline.tests?.expected) !== digest(test.tests)) throw new Error('acceptance_manifest_changed');
              const previous = data.plan!;
              const correction = await authorPlan(codingRouteFor('planning'), { issue: effectiveIssue, context: contractContext, ...planScope,
                editable: profile!.scope.editable, correction: { rejectedPlan: previous, rejection: denied.evidence,
                  tests: baseline.tests!, acceptanceDigest: test.digest } }, context, signal);
              data = { ...data, plan: correction.plan, plannedPaths: correction.plannedPaths, planAuthor: correction.author,
                planCorrection: { previous, evidenceDigest: baseline.digest },
                baseline: { ...data.baseline!, outputDigest: baseline.digest, excerpt: baseline.excerpt } };
              await delivery.recordEvent(claim, 'stage.progress', { stage: claim.stage, outcome: 'compatibility_plan_revised',
                previousPlanDigest: digest(previous), planDigest: correction.author.digest, testReceipt: baseline.tests });
            }
          }
          if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
          const gate = await gatePlan();
          if (!gate.allowed) {
            await rejectPlan(gate.evidence); return;
          }
          data.planDecision = gate.evidence;
          await completeAuditedStage('before_coding', { issue: effectiveIssue, baseSha: data.baseSha, plan: data.plan, paths: data.plannedPaths, acceptanceDigest: data.acceptance?.digest },
            { mode: config.mode, baseSha: data.baseSha, snapshotMeta: data.snapshotMeta, plan: data.plan, plannedPaths: data.plannedPaths,
              planAuthor: data.planAuthor, planVersion: generalPlanVersion, acceptanceDigest: data.acceptance!.digest,
              baseline: data.baseline, decision: gate.evidence, isolation: data.isolation, policy: 'profile_plan_v2',
              ...(data.planCorrection?.counterexample ? { testReceipt: data.planCorrection.counterexample.tests, counterexample: data.planCorrection.counterexample } : {}) });
          return;
        }
        delete data.planCorrection;
        const codingRoute = codingRouteFor('acceptance');
        const archived = replayedAcceptance && data.requirementDecision?.policy === 'issue_compatibility_v7'
          && previousCompatibility?.inputDigest === data.requirementDecision.inputDigest
          ? [...view.evidence].reverse().find(item => item.stage === 'planning' && ['profile_plan_v1', 'profile_plan_v2'].includes(String(item.evidence.policy))
            && item.evidence.baseSha === snapshot.baseSha && item.evidence.acceptanceDigest !== replayedAcceptance?.test.digest)?.evidence : undefined;
        const archivedPlan = archived?.plan;
        const archivedPaths = archived?.plannedPaths;
        const archivedAuthor = archived?.planAuthor as DeliveryData['planAuthor'];
        const planned = typeof archivedPlan === 'string' && Array.isArray(archivedPaths) && archivedPaths.length > 0
          && archivedPaths.every(path => typeof path === 'string' && Object.hasOwn(snapshot.files, path) && isEditablePath(path, profile!))
          && archivedAuthor?.digest === digest({ plan: archivedPlan, plannedPaths: archivedPaths })
          ? { plan: archivedPlan, plannedPaths: archivedPaths as string[], author: archivedAuthor }
          : await authorPlan(codingRouteFor('planning'), { issue: effectiveIssue, context: contextFiles, editable: profile!.scope.editable, ...planScope }, context, signal);
        const acceptancePath = profile!.verification.acceptance.mountPath;
        const authorState = { issue: effectiveIssue, plan: planned.plan, context: repositoryFiles ? selectContext(snapshot.files, profile!, planned.plannedPaths) : contextFiles,
          contract: profile!.verification.acceptance, module: profile!.sourcePolicy.module!, packageDir: profile!.verification.acceptance.packageDir,
          testPrefix: profile!.verification.acceptance.testPrefix, allowedImports: profile!.sourcePolicy.allowedImports! };
        // Compiler/baseline feedback permits bounded repair without resampling a gate.
        const confirmedCases = data.requirementDecision?.clauses?.every(clause => clause.disposition !== 'unknown');
        const reuseAcceptance = !partial || data.requirementDecision?.policy === 'issue_compatibility_v7' && confirmedCases ? replayedAcceptance : undefined;
        const reviewGuidance = (checks: { coverage: boolean }) => checks.coverage
          ? 'Do not invent stricter requirements beyond the issue. Assert every requested viewport and whole-panel layout relation, and capture the actual computed output nodes via real input actions at every stated width.'
          : 'The specification misses requested behavior (coverage=false); a passing baseline only means the assertions are too weak. Assert every explicitly requested observable behavior — including any NEW element, text or layout the issue introduces — with stable selectors, and capture preserved calculation outputs via real input actions at every stated width. Include in captures every element whose exact text or value the issue specifies (including new elements), not only pre-existing outputs. Assert behavior the baseline already exhibits as-is; do not invent stricter requirements beyond the issue.';
        const authorSeed = profile!.verification.acceptance.kind === 'browser' && data.browserAuthorRejection && !data.browserReview?.allowed
          ? data.browserAuthorRejection : undefined;
        let authored = reuseAcceptance?.test ?? await authorAcceptance(codingRoute, { ...authorState, ...(authorSeed ? { feedback: `The independent browser acceptance review rejected the previous specification (coverage=${authorSeed.review.checks.coverage}, regions=${authorSeed.review.checks.regions}, outputs=${authorSeed.review.checks.outputs}). ${reviewGuidance(authorSeed.review.checks)} Previous specification:\n${authorSeed.spec}` } : {}) }, context, signal);
        let baselineAcceptance = reuseAcceptance?.baseline ?? await verifyStep({ ...snapshot.files, [acceptancePath]: authored.content }, 'baseline', 'acceptance');
        let authorAttempts = 1;
        while ((baselineAcceptance.passed || !baselineAcceptance.assertionFailure || baselineAcceptance.review) && !baselineAcceptance.additive && authorAttempts < 3
          && !(profile!.verification.acceptance.kind === 'browser' && baselineAcceptance.passed && !baselineAcceptance.review)) {
          await delivery.recordEvent(claim, 'stage.progress', { mode: 'live', outcome: 'author_retry', attempt: authorAttempts,
            reason: baselineAcceptance.review ? 'browser_acceptance_review_rejected' : baselineAcceptance.buildFailed ? 'acceptance_compile_failed' : 'acceptance_not_reproduced',
            acceptanceDigest: authored.digest, excerpt: baselineAcceptance.excerpt, digest: baselineAcceptance.digest,
            ...(baselineAcceptance.review ? { review: baselineAcceptance.review } : {}) });
          authored = await authorAcceptance(codingRoute, { ...authorState, feedback: baselineAcceptance.review
            ? `The independent browser acceptance review rejected the previous specification (coverage=${baselineAcceptance.review.checks.coverage}, regions=${baselineAcceptance.review.checks.regions}, outputs=${baselineAcceptance.review.checks.outputs}). ${reviewGuidance(baselineAcceptance.review.checks)} Previous specification:\n${authored.content}`
            : baselineAcceptance.excerpt }, context, signal);
          authorAttempts++;
          baselineAcceptance = await verifyStep({ ...snapshot.files, [acceptancePath]: authored.content }, `baseline-r${authorAttempts}`, 'acceptance');
        }
        if (baselineAcceptance.review) {
          data = { ...data, browserAuthorRejection: { review: baselineAcceptance.review, spec: authored.content, acceptanceDigest: authored.digest } };
          if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
          await delivery.stop(claim, 'browser_acceptance_rejected', false, true, { mode: 'live', acceptanceDigest: authored.digest,
            review: baselineAcceptance.review, authorAttempts, browser: baselineAcceptance.browser, tests: baselineAcceptance.tests, acceptance: authored.content }); return;
        }
        // Reproduce the defect on the pristine baseline before spending coding tokens.
        // Additive requests reproduce via undefined-only build failures for symbols
        // the acceptance references and the baseline does not declare.
        if ((baselineAcceptance.passed || !baselineAcceptance.assertionFailure) && !baselineAcceptance.additive) {
          const reason = baselineAcceptance.passed ? 'issue_not_reproducible' : 'acceptance_invalid';
          await delivery.stop(claim, reason, false, true, { mode: 'live', acceptanceDigest: authored.digest,
            excerpt: baselineAcceptance.excerpt, digest: baselineAcceptance.digest, authorAttempts,
            ...(baselineAcceptance.browser ? { browser: baselineAcceptance.browser, tests: baselineAcceptance.tests, acceptance: authored.content } : {}) }); return;
        }
        if (baselineAcceptance.additive) await delivery.recordEvent(claim, 'stage.progress', { mode: 'live', outcome: 'additive_baseline_reproduced',
          symbols: baselineAcceptance.additive, acceptanceDigest: authored.digest, digest: baselineAcceptance.digest });
        let regressionPassed = true; let regressionDigest = '';
        if (profile!.verification.baselineRegression) {
          // Keep frozen acceptance tests out of baseline and candidate regression runs.
          const baselineRegression = await verifyStep(snapshot.files, 'regression', 'regression');
          if (!baselineRegression.passed) {
            await delivery.stop(claim, 'baseline_regression_failed', false, true,
              { mode: 'live', excerpt: baselineRegression.excerpt, digest: baselineRegression.digest }); return;
          }
          regressionPassed = true; regressionDigest = baselineRegression.digest;
        }
        const image = profile!.verification.image;
        const generalIsolation = config.executorId === 'primary' ? await isolationProbe(image, signal)
          : await executors.enqueueVerification(claim, config.executorId, { step: 'isolation', image }, signal);
        if (generalIsolation.image !== image || generalIsolation.network !== 'none' || generalIsolation.user !== 1000
          || generalIsolation.readOnlyRoot !== true || generalIsolation.controlCredentials !== false
          || typeof generalIsolation.digest !== 'string' || !/^[a-f0-9]{64}$/.test(generalIsolation.digest)) throw new Error('executor_result_invalid');
        data = { ...data, ...completeSnapshot(snapshot),
          plan: planned.plan, plannedPaths: planned.plannedPaths, planAuthor: planned.author, acceptance: { path: acceptancePath, ...authored, tests: baselineAcceptance.tests!.expected },
          baseline: { reproduced: true, acceptancePassed: false, regressionPassed, outputDigest: baselineAcceptance.digest, excerpt: baselineAcceptance.excerpt,
            ...(baselineAcceptance.additive ? { additive: baselineAcceptance.additive } : {}),
            ...(baselineAcceptance.browser ? { browser: baselineAcceptance.browser } : {}) },
          isolation: { ...generalIsolation, executorId: config.executorId } };
        // Preserve the generated acceptance, baseline and source even when the semantic gate denies the plan.
        if (!await delivery.checkpoint(claim, data, snapshot)) throw new Error('lease_lost');
        const gate = await gatePlan();
        if (!gate.allowed) {
          await rejectPlan(gate.evidence); return;
        }
        data.planDecision = gate.evidence;
        await completeAuditedStage('before_coding', { issue: effectiveIssue, baseSha: data.baseSha, plan: data.plan, paths: data.plannedPaths, acceptanceDigest: data.acceptance?.digest },
          { mode: config.mode, baseSha: data.baseSha, snapshotMeta: data.snapshotMeta, plan: data.plan, plannedPaths: data.plannedPaths,
            planAuthor: data.planAuthor, planVersion: generalPlanVersion, acceptanceDigest: authored.digest, authorAttempts,
            baseline: data.baseline, testReceipt: baselineAcceptance.tests, regressionDigest, decision: gate.evidence, isolation: generalIsolation, policy: 'profile_plan_v1' });
        return;
      }
      const snapshot = await (await github()).snapshot(config);
      if (!snapshot.files[`src/${data.fixture}.mjs`]) throw new Error('fixture_source_missing');
      data = { ...data, ...snapshot, plan: pilotPlan(data.fixture!), isolation: await isolationProbe(sandboxImage) };
      if (live) {
        data.planDecision = { policy: 'pilot_fixed_plan_v1', baseSha: data.baseSha, planDigest: digest(data.plan) };
      }
      await completeAuditedStage('before_coding', { issue, baseSha: data.baseSha, plan: data.plan, paths: [`src/${data.fixture}.mjs`] },
        { mode: config.mode, baseSha: data.baseSha, plan: data.plan, planVersion, decision: data.planDecision, policy: 'source_only_no_workflow_or_test_edits' });
    } else if (claim.stage === 'coding') {
      if (general && !data.plannedPaths?.length) {
        await delivery.stop(claim, 'plan_scope_not_declared', false, true, { mode: 'live' }); return;
      }
      const history: { routeId: string; outcome: string }[] = [];
      let edits; let actualRoute;
      for (const id of [...new Set([general ? codingRouteFor('coding').id : config.codingRoute, config.fallbackRoute].filter((id): id is string => Boolean(id)))]) {
        try {
          const route = routeFor(routes, id);
          if (live) {
            const images = runtime?.images;
            const agentImage = agentDefinition?.image ?? '';
            const [probe] = runtime ? await rows<{ evidence: Record<string, unknown> }>(store.pool, 'SELECT evidence FROM harness_probes WHERE executor_id = ? AND agent_id = ? AND image = ? AND route_id = ? AND route_revision = ? AND agent_digest = ?',
              [config.executorId, config.agentId, agentImage, route.id, route.revision, registeredAgentDigest(runtime, config.agentId)]) : [];
            if (!probe || !runtime || !registeredAgentProbeMatches(runtime, config.agentId, probe.evidence)
              || (general && probe.evidence.verificationImage !== profile!.verification.image)
              || (!general && config.agentId !== 'pi')) throw new Error('agent_not_probed');
            if (general) {
              const files = await delivery.snapshotFiles(claim.runId);
              const source = data.repositoryArtifact;
              if (!source) throw new Error('repository_artifact_missing');
              const plannedPaths = data.plannedPaths;
              const codingIssue = data.effectiveIssue ?? issue;
              const contract = [`Expected behavior: ${data.effectiveIssue?.body ?? run.title}.`,
                'Use this independent baseline evidence to identify the specific failing cases. Existing passing cases must stay unchanged.',
                data.baseline?.excerpt ?? ''].join('\n');
              const result = config.executorId === 'primary'
                ? await withRepositoryArchive(store.pool, source, signal, filename =>
                  runRepositoryAgent(claim, files, profile!, codingIssue, data.plan!, contract,
                    data.repairContext, route, context, signal, agentImage, config.agentId, plannedPaths, filename))
                : await remoteCoding(claim, config.executorId, executors, {
                  routeId: route.id, routeRevision: route.revision, model: route.model, agentId: config.agentId, image: agentImage,
                  profile: profile!, source, issue: codingIssue, plan: data.plan!, contract,
                  repairContext: data.repairContext, prompt: data.configuration?.values['ai.nodes'].coding.prompt ?? '', limits: context.limits, plannedPaths,
                }, signal, files);
              edits = result.edits; data.harness = result.evidence;
            } else {
              const result = config.executorId === 'primary'
                ? await runPi(claim, data.files!, data.fixture!, { title: run.title, body: run.body }, `${data.plan}\n${pilotSyntax}`, route, context, signal)
                : await remoteCoding(claim, config.executorId, executors, {
                  routeId: route.id, routeRevision: route.revision, model: route.model, agentId: config.agentId,
                  image: images?.pi ?? '', fixture: data.fixture!, files: data.files!, issue: { title: run.title, body: run.body },
                  plan: `${data.plan}\n${pilotSyntax}`, limits: context.limits,
                }, signal);
              edits = result.edits; data.harness = result.evidence;
            }
          } else edits = await code(route, data.fixture!, data.files!, signal);
          actualRoute = id; history.push({ routeId: id, outcome: 'completed' }); break;
        } catch (error) {
          signal.throwIfAborted();
          const cause = error instanceof Error ? error.cause as { output?: string } | undefined : undefined;
          console.error(JSON.stringify({ runId: claim.runId, stage: 'coding', routeId: id, agent: config.agentId,
            detail: error instanceof Error ? error.message : String(error), output: cause?.output?.slice(-800) }));
          history.push({ routeId: id, outcome: error instanceof ModelUnavailable ? error.message : 'agent_or_response_failed' });
          if (error instanceof Error && ['model_budget_exhausted', 'run_model_call_limit', 'attempt_model_call_limit', 'executor_not_ready', 'executor_revoked',
            'executor_lease_expired', 'executor_outcome_unknown', 'executor_workspace_socket_path_too_long', 'agent_image_mismatch'].includes(error.message)) throw error;
        }
      }
      if (!edits || !actualRoute) throw new ModelUnavailable('all_model_routes_unavailable');
      if (general && !edits.length) {
        await repairOrWait(claim, 'empty_agent_output', { passed: false, assertionFailure: false, buildFailed: false,
          digest: '', excerpt: 'The coding agent produced no file edits. Produce the fix described in the plan.' });
        return;
      }
      if (live && !general) {
        try { validatePilotEdits(edits, data.fixture!); }
        catch (error) {
          if (!(error instanceof SourcePolicyDenied)) throw error;
          await delivery.stop(claim, 'source_policy_denied', false, true, { mode: 'live', codingVersion,
            rule: error.rule, nodeType: error.nodeType, artifactDigest: digest(edits), harness: data.harness, routeHistory: history }); return;
        }
      }
      if (!general) {
        const artifact = await applyEdits(claim, data.files!, edits, signal, sandboxImage);
        edits = artifact;
      }
      data = { ...data, edits, artifactDigest: digest(edits), actualRoute, routeHistory: history };
      delete data.verification; delete data.reviewDecision; delete data.pendingWorkflowAudit;
      if (data.workflowAudits) { delete data.workflowAudits.after_verification; delete data.workflowAudits.before_merge; }
      await delivery.advance(claim, 'verification', data, { mode: config.mode, agentId: config.agentId, codingVersion, routeHistory: history,
        artifactDigest: data.artifactDigest, isolation: data.isolation, harness: data.harness, repairCount: data.repairCount ?? 0 });
    } else if (claim.stage === 'verification') {
      if (general) {
        const files = await delivery.snapshotFiles(claim.runId);
        if (data.browserUpgrade && !data.browserUpgrade.prepared) {
          const upgrade = data.browserUpgrade, contract = profile!.verification.acceptance;
          if (contract.kind !== 'browser' || (upgrade.policy !== browserAcceptancePolicy
              && !(upgrade.policy === 'browser_acceptance_v2' && data.browserObservationUpgrade)) || upgrade.prior.planDecision.policy !== generalPlanEvidencePolicy
            || workflow?.audits.before_coding.length || data.reviewDecision
            || data.planAuthor?.digest !== digest({ plan: data.plan, plannedPaths: data.plannedPaths })) throw new Error('browser_upgrade_unavailable');
          const state = { contract, issue, plan: data.plan!, context: selectContext(files, profile!, data.plannedPaths),
            module: profile!.sourcePolicy.module!, packageDir: contract.packageDir, testPrefix: contract.testPrefix,
            allowedImports: profile!.sourcePolicy.allowedImports! };
          let authorAttempts = upgrade.authorAttempts ?? 0;
          const author = async (feedback?: string) => {
            const test = { path: contract.mountPath, ...await authorAcceptance(codingRouteFor('acceptance'),
              { ...state, ...(feedback ? { feedback } : {}) }, context, signal) };
            authorAttempts++;
            data = { ...data, browserUpgrade: { ...upgrade, test, authorAttempts } };
            if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
            return test;
          };
          if (data.browserObservationUpgrade && (!upgrade.test || upgrade.test.digest !== data.browserObservationUpgrade.acceptanceDigest)) throw new Error('browser_observation_spec_changed');
          let test = upgrade.test ?? await author();
          let baseline = await verifyStep({ ...files, [contract.mountPath]: test.content }, `browser-upgrade-base-${authorAttempts}`, 'acceptance');
          while (!baseline.passed && !baseline.assertionFailure && authorAttempts < 3 && !data.browserObservationUpgrade) {
            await delivery.recordEvent(claim, 'stage.progress', { outcome: 'author_retry', attempt: authorAttempts,
              reason: 'browser_acceptance_not_reproduced', acceptanceDigest: test.digest, digest: baseline.digest, excerpt: baseline.excerpt });
            test = await author(baseline.excerpt);
            baseline = await verifyStep({ ...files, [contract.mountPath]: test.content }, `browser-upgrade-base-${authorAttempts}`, 'acceptance');
          }
          if (!baseline.assertionFailure || !baseline.tests || !baseline.browser) {
            await delivery.stop(claim, baseline.passed ? 'issue_not_reproducible' : 'acceptance_invalid', false, true,
              { acceptanceDigest: test.digest, digest: baseline.digest, excerpt: baseline.excerpt,
                ...(baseline.browser ? { browser: baseline.browser, tests: baseline.tests, acceptance: test.content } : {}) }); return;
          }
          const regression = await verifyStep(files, 'browser-upgrade-regression', 'regression');
          if (!regression.passed) throw new Error('baseline_regression_failed');
          const image = profile!.verification.image;
          const isolation = config.executorId === 'primary' ? await isolationProbe(image, signal)
            : await executors.enqueueVerification(claim, config.executorId, { step: 'isolation', image }, signal);
          if (isolation.image !== image || isolation.network !== 'none' || isolation.user !== 1000
            || isolation.readOnlyRoot !== true || isolation.controlCredentials !== false) throw new Error('executor_result_invalid');
          data = { ...data, acceptance: { ...test, tests: baseline.tests.expected },
            baseline: { reproduced: true, acceptancePassed: false, regressionPassed: true,
              outputDigest: baseline.digest, excerpt: baseline.excerpt, browser: baseline.browser },
            isolation: { ...isolation, executorId: config.executorId },
            planDecision: { policy: generalPlanEvidencePolicy, baseSha: data.baseSha, planDigest: data.planAuthor!.digest,
              acceptanceDigest: test.digest, baselineDigest: baseline.digest },
            browserUpgrade: { ...upgrade, test, authorAttempts, prepared: true } };
          delete data.verification;
          if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
          await delivery.recordEvent(claim, 'stage.progress', { outcome: 'browser_verification_prepared',
            acceptanceDigest: test.digest, digest: baseline.digest, generation: claim.generation });
        }
        if (!data.plannedPaths?.length) {
          await delivery.stop(claim, 'plan_scope_not_declared', false, true, { mode: 'live', artifactDigest: data.artifactDigest }); return;
        }
        const violations = planScopeViolations(data.plannedPaths, profile!.scope.editable, (data.edits ?? []).map(edit => edit.path));
        if (violations.length) {
          await repairOrWait(claim, 'plan_scope_violation', { passed: false, assertionFailure: false, buildFailed: false,
            digest: data.artifactDigest ?? '', excerpt: `Edits outside the plan-declared files: ${violations.join(', ')}. Restrict changes to the files the plan names.` });
          return;
        }
        if (!data.acceptance?.tests?.length) throw new Error('acceptance_manifest_missing');
        const candidate = { ...files, [profile!.verification.acceptance.mountPath]: data.acceptance.content };
        for (const edit of data.edits ?? []) candidate[edit.path] = edit.content;
        const policyInput = {
          module: profile!.sourcePolicy.module!, allowedImports: profile!.sourcePolicy.allowedImports!,
          edits: (data.edits ?? []).map(edit => ({ path: edit.path, before: files[edit.path] ?? '', after: edit.content })) };
        const policy = await verifyStep(candidate, 'policy', 'policy', policyInput);
        if (!policy.passed) {
          await delivery.stop(claim, 'go_source_policy_denied', false, true,
            { mode: 'live', excerpt: policy.excerpt, digest: policy.digest, artifactDigest: data.artifactDigest }); return;
        }
        const outputs = [], testReceipts = [], browserReceipts: BrowserReceipt[] = [];
        const passes = workflow?.acceptanceRuns ?? 2;
        if (profile!.verification.acceptance.kind === 'browser' && !data.baseline?.browser) throw new Error('browser_baseline_missing');
        for (let i = 0; i < passes; i++) {
          const result = await verifyStep(candidate, `verification-${i}`, 'acceptance', undefined, data.baseline?.browser);
          if (digest(result.tests?.expected ?? null) !== digest(data.acceptance.tests)) throw new Error('acceptance_manifest_changed');
          if (!result.passed) { await repairOrWait(claim, 'acceptance_failed', result); return; }
          outputs.push(result.digest); testReceipts.push(result.tests!);
          if (result.browser) browserReceipts.push(result.browser);
        }
        const regressionCandidate = { ...files };
        for (const edit of data.edits ?? []) regressionCandidate[edit.path] = edit.content;
        const regression = await verifyStep(regressionCandidate, 'regression', 'regression');
        if (!regression.passed) { await repairOrWait(claim, 'regression_failed', regression); return; }
        data = { ...data, verification: { passed: true, baselineFailed: true, image: profile!.verification.image, digest: data.artifactDigest!, runs: passes,
          policy: verificationPolicy(profile!), policyDigest: policy.digest, outputDigests: outputs, testReceipts, regressionDigest: regression.digest,
          ...(browserReceipts.length ? { browserReceipts, browserBaselineDigest: digest(data.baseline!.browser) } : {}) } };
        let candidateChanges: { path: string; diff: string }[] | undefined;
        try {
          if (workflow?.audits.after_verification.length) {
            candidateChanges = (data.edits ?? []).map(edit => ({ path: edit.path, diff: changeHunks(files[edit.path] ?? '', edit.content) })).filter(change => change.diff);
          }
        } catch (error) {
          if (!(error instanceof Error) || error.message !== 'review_evidence_too_large') throw error;
          await repairOrWait(claim, 'review_evidence_too_large', { passed: false, assertionFailure: false, buildFailed: false,
            digest: data.artifactDigest ?? '', excerpt: 'The change diff exceeds the review input limit. Produce a minimal focused edit implementing only the planned behavior.' });
          return;
        }
        if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
        await delivery.recordEvent(claim, 'stage.progress', { stage: 'verification', outcome: 'tests_passed',
          artifactDigest: data.artifactDigest, acceptanceDigest: data.acceptance!.digest, policyDigest: policy.digest,
          outputDigests: outputs, testReceipts, regressionDigest: regression.digest, image: profile!.verification.image });
        if (operatorException) data.reviewDecision = exceptionDecision(operatorException);
        await completeAuditedStage('after_verification', { issue: data.effectiveIssue ?? issue, baseSha: data.baseSha, artifactDigest: data.artifactDigest,
          candidateEdits: candidateChanges, acceptanceDigest: data.acceptance!.digest, verification: data.verification },
          { mode: config.mode, policy: policy.digest, acceptanceDigest: data.acceptance!.digest,
            ...(internal ? { outcome: 'internally_verified' } : operatorException ? { outcome: 'operator_semantic_exception' } : {}),
            baseline: data.baseline, verifiedArtifact: data.artifactDigest, runs: passes, outputDigests: outputs, testReceipts, regressionDigest: regression.digest,
            isolation: data.isolation, decision: data.reviewDecision, repairCount: data.repairCount ?? 0 });
        return;
      }
      const baseline = await verify(claim, data.files!, data.fixture!, signal, 'baseline', sandboxImage);
      if (baseline.passed || !baseline.assertionFailure) throw new Error('baseline_does_not_reproduce_issue');
      const candidate = { ...data.files };
      for (const edit of data.edits ?? []) candidate[edit.path] = edit.content;
      const passes = workflow?.acceptanceRuns ?? (live || config.agentId === 'patch-agent-strict' ? 2 : 1);
      const outputs = [];
      for (let i = 0; i < passes; i++) {
        const result = await verify(claim, candidate, data.fixture!, signal, `verification-${i}`, sandboxImage);
        if (!result.passed) throw new Error('independent_verification_failed');
        outputs.push(result.digest);
      }
      data = { ...data, verification: { passed: true, baselineFailed: true, image: sandboxImage, digest: data.artifactDigest!, runs: passes } };
      if (live) {
        data.reviewDecision = { policy: 'pilot_independent_verification_v1', artifactDigest: data.artifactDigest, outputs };
      }
      await completeAuditedStage('after_verification', { issue, baseSha: data.baseSha, artifactDigest: data.artifactDigest,
        candidateEdits: data.edits, verification: data.verification }, { baseline, verifiedArtifact: data.artifactDigest, runs: passes,
        outputDigests: outputs, isolation: data.isolation, decision: data.reviewDecision, ...(internal ? { outcome: 'internally_verified' } : {}) });
    } else if (claim.stage === 'publishing') {
      if (workflow?.release && (!general || !profile!.ci || profile!.integration.merge !== 'auto')) throw new Error('release_not_authorized');
      if (general && !data.prTitle) data = { ...data, prTitle: run.title };
      try {
        data = await (await github()).publish(config, data, claim, delivery, signal);
      } catch (error) {
        // Base advanced before any PR was created: re-snapshot and re-verify once
        // against the new mainline. A run with an existing PR journal falls through
        // to a manual wait inside replan(), never an automatic reset.
        if (general && error instanceof Error && error.message === 'base_revision_changed_replan_required') {
          await replanOrWait(claim, 'base_revision_changed_replan_required', { baseSha: data.baseSha, artifactDigest: data.artifactDigest });
          return;
        }
        throw error;
      }
      await delivery.advance(claim, 'observing', data, { mode: config.mode, grantDigest: data.grantDigest, prUrl: data.prUrl, headSha: data.headSha });
    } else if (claim.stage === 'observing') {
      const gh = await github();
      const notifyAfterChecks = general && !!profile!.ci && profile!.integration.merge === 'disabled';
      const notifyIssue = async (checkpoint: boolean) => {
        data = await gh.comment(config, data, claim, delivery, signal);
        if (checkpoint && !await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
        if (data.integration?.commentUrl) {
          await delivery.recordEvent(claim, 'delivery.notified', { prNumber: data.prNumber, commentUrl: data.integration.commentUrl, phase: data.integration.commentPhase });
        } else {
          await delivery.recordEvent(claim, 'delivery.notification_skipped', { prNumber: data.prNumber, reason: 'no_linked_issue', phase: data.integration?.merged ? 'merged' : 'created' });
        }
      };
      if (general && profile!.notify.issueComment && !notifyAfterChecks && !data.externalPull) await notifyIssue(true);
      data = await gh.observe(config, data, signal, claim, delivery);
      if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
      if (general && !data.externalPull && !data.integration?.merged && profile!.notify.pullRequestReview === true && !data.prReview?.githubReviewUrl) {
        const savedReview = await delivery.confirmedPullRequestReview(claim);
        let review = savedReview?.result;
        if (!review) {
          const route = routes.find(candidate => candidate.id === (nodes?.coding.routeId ?? config.codingRoute)
            && candidate.role === 'coding' && candidate.provider === 'openai' && candidate.probeStatus === 'ready');
          const source = route && data.prNumber && data.prUrl && data.headSha && data.baseSha
            ? await gh.publishedPullRequestReviewInput(config, { pullNumber: data.prNumber, prUrl: data.prUrl, headSha: data.headSha, baseSha: data.baseSha }, profile!)
            : null;
          const input = source ? { pullRequest: source.pullRequest, files: source.files, checks: source.checks } : null;
          if (!route || !source || !input || Buffer.byteLength(JSON.stringify(input)) + 2400 > (context.limits?.maxRequestBytes ?? 65536)) {
            await delivery.recordEvent(claim, 'delivery.review_skipped', { prNumber: data.prNumber, reason: !route ? 'route_not_ready' : 'input_too_large' });
          } else {
            const { headSha, baseSha } = source.pullRequest;
            const grantDigest = digest({ action: 'review_pull_request', projectId: claim.projectId, repository: config.repository,
              pullNumber: source.pullNumber, sourceDigest: source.sourceDigest, headSha, baseSha, routeId: route.id, routeRevision: route.revision, policyVersion: 1 });
            const binding = { pullNumber: source.pullNumber, sourceDigest: source.sourceDigest, grantDigest, bodyDigest: digest(input) };
            const reviewState = await delivery.beginPullRequestReview(claim, { ...binding, headSha, baseSha, routeId: route.id, routeRevision: route.revision });
            if (reviewState.status === 'unknown') {
              await delivery.stop(claim, 'pr_review_result_unknown', false, true, { mode: 'live', pullNumber: source.pullNumber, headSha, inputDigest: binding.bodyDigest }); return;
            }
            if (reviewState.status === 'confirmed') review = reviewState.result;
            else {
              const reviewed = await reviewPullRequest(route, input, context, signal, () => delivery.markPullRequestReviewUnknown(claim, binding));
              await gh.assertPullRequestReviewFresh(config, source.pullNumber, headSha, baseSha, source.sourceDigest, source.url);
              review = { ...reviewed, headSha, baseSha, sourceDigest: source.sourceDigest, inputDigest: binding.bodyDigest };
              if (!await delivery.completePullRequestReview(claim, { ...binding, result: review })) throw new Error('lease_lost');
            }
          }
        }
        if (review) {
          const published = await gh.publishPullRequestReview(config, claim, delivery, profile!, review, signal);
          if (published.status === 'unknown') {
            await delivery.stop(claim, 'pr_review_write_unknown', false, true, { mode: 'live', pullNumber: data.prNumber, headSha: data.headSha }); return;
          }
          data = { ...data, prReview: { ...review, githubReviewUrl: published.reviewUrl } };
          if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
          await delivery.recordEvent(claim, 'delivery.review_posted', { prNumber: data.prNumber, reviewUrl: published.reviewUrl });
        }
      }
      if (general && profile!.integration.merge === 'auto') {
        if (!data.integration?.merged && !data.workflowAudits?.before_merge && workflow?.audits.before_merge.length) {
          const files = await delivery.snapshotFiles(claim.runId);
          const candidateEdits = (data.edits ?? []).map(edit => ({ path: edit.path, diff: changeHunks(files[edit.path] ?? '', edit.content) }));
          if (!await auditBoundary('before_merge', { issue: data.effectiveIssue ?? issue, baseSha: data.baseSha, headSha: data.headSha, artifactDigest: data.artifactDigest,
            prNumber: data.prNumber, candidateEdits, checks: data.checks, verification: data.verification })) return;
          data.workflowMergeBinding = workflowMergeBinding(data);
          if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
        }
        const alreadyMerged = view.data?.integration?.merged === true;
        data = await gh.merge(config, data, claim, delivery, signal);
        if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
        if (!alreadyMerged) await delivery.recordEvent(claim, 'delivery.merged', { prNumber: data.prNumber, mergeSha: data.integration?.mergeSha ?? null, method: data.integration?.method ?? null });
        if (profile!.notify.issueComment && !data.externalPull) await notifyIssue(false);
        if (workflow?.release) {
          if (!data.workflowReleaseBinding) {
            const evidence = await gh.auditReleaseCandidate(config, data, claim, delivery, signal);
            if (!await auditBoundary('before_release', evidence)) return;
            data.workflowReleaseBinding = decisionDigest(evidence);
          }
          if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
          data = await gh.release(config, data, claim, delivery, signal);
        }
        if (data.externalPull) {
          if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
          await gh.notifyExternalPull(config, data, claim, delivery, signal);
        }
      } else if (notifyAfterChecks && profile!.notify.issueComment && !data.externalPull) await notifyIssue(false);
      const outcome = data.release ? 'released' : data.integration?.merged ? 'merged'
        : live && general && !profile!.ci ? 'pr_created_without_ci' : 'pr_checks_passed';
      await delivery.advance(claim, null, data, { mode: config.mode, outcome,
        headSha: data.headSha, checks: data.checks, integration: data.integration ?? null, ...(data.release ? { release: data.release } : {}) });
    } else { throw new Error('unsupported_delivery_stage'); }
  }
  return processClaim;
}

async function remoteCoding(claim: Claim, executorId: string, executors: ExecutorStore, payload: Record<string, unknown>, signal: AbortSignal,
  sourceFiles?: Record<string, string>) {
  const result = await executors.enqueueCoding(claim, executorId, payload, signal);
  if (!Array.isArray(result.edits) || !result.edits.length
    || !result.evidence || typeof result.evidence !== 'object' || Array.isArray(result.evidence)) throw new Error('executor_result_invalid');
  const edits = result.edits as { path: string; content: string }[];
  const profile = payload.profile as RepositoryProfile | undefined;
  const files = sourceFiles ?? payload.files as Record<string, string>;
  const plannedPaths = payload.plannedPaths as string[] | undefined;
  const seen = new Set<string>();
  for (const edit of edits) {
    if (!edit || typeof edit.path !== 'string' || typeof edit.content !== 'string' || seen.has(edit.path)
      || !Object.hasOwn(files, edit.path) || (profile && !isEditablePath(edit.path, profile)) || (plannedPaths && !plannedPaths.includes(edit.path))
      || (!profile && Buffer.byteLength(edit.content) > 16384) || edit.content.includes('\0')) throw new Error('executor_result_invalid');
    seen.add(edit.path);
  }
  const evidence = result.evidence as Record<string, unknown>;
  if (evidence.executorId !== executorId || evidence.agent !== payload.agentId || evidence.image !== payload.image
    || typeof evidence.version !== 'string') throw new Error('executor_result_invalid');
  return { edits, evidence: { ...evidence, jobId: result.id } };
}
