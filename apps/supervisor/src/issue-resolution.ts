import type { DeliveryData, ExecutionConfig, IssueResolutionCandidate, ModelRoute } from '../../../packages/contracts/src/delivery.js';
import { githubContent } from '../../../packages/core/src/github-source.js';
import { submissionDigest } from '../../../packages/core/src/invariants.js';
import { rows } from '../../../packages/store/src/db.js';
import { assessIssueResolution } from '../../../packages/delivery/src/live-models.js';
import type { GitHubAdapter } from '../../../packages/delivery/src/github.js';
import { digest } from '../../../packages/delivery/src/models.js';
import type { GeneralStepResult } from '../../../packages/delivery/src/sandbox.js';
import type { DeliveryStore } from '../../../packages/store/src/delivery-store.js';
import { IssueResolutionStore } from '../../../packages/store/src/issue-resolution-store.js';
import type { ModelContext } from '../../../packages/store/src/model-budget.js';
import type { Claim } from '../../../packages/store/src/store.js';

interface IssueResolutionOrigin { issueNumber: number; sourceDigest: string; }

interface ResolutionInput {
  github: GitHubAdapter; delivery: DeliveryStore; config: ExecutionConfig; data: DeliveryData; claim: Claim;
  signal: AbortSignal; context: ModelContext; route: () => ModelRoute; issue: { title: string; body: string };
  verify: (files: Record<string, string>, suffix: string, step: 'acceptance' | 'regression') => Promise<GeneralStepResult>;
  rewriteAcceptance: (files: Record<string, string>, feedback: string) => Promise<NonNullable<DeliveryData['acceptance']>>;
}

function terms(value: string): Set<string> {
  return new Set(value.toLowerCase().match(/[a-z][a-z0-9_-]{2,}|\/[a-z0-9/-]+|[a-z]+=[0-9]+/g) ?? []);
}

async function historicalCandidates(github: GitHubAdapter, config: ExecutionConfig, issueTitle: string): Promise<IssueResolutionCandidate[]> {
  const queryTerms = terms(issueTitle);
  if (!queryTerms.size) return [];
  const target = github.target(config);
  const { data } = await github.api.pulls.list({ ...target, state: 'closed', base: config.baseBranch, sort: 'updated', direction: 'desc', per_page: 50 });
  return data.flatMap(pull => {
    if (!pull.merged_at || !pull.merge_commit_sha) return [];
    const score = [...terms(pull.title)].filter(term => queryTerms.has(term)).length;
    return score ? [{ prNumber: pull.number, prUrl: pull.html_url, headSha: pull.head.sha, mergeSha: pull.merge_commit_sha, score }] : [];
  }).sort((left, right) => right.score - left.score).slice(0, 3).map(({ score: _score, ...candidate }) => candidate);
}

export async function resolveIssue({ github, delivery, config, data, claim, signal, context, route, issue, verify, rewriteAcceptance }: ResolutionInput): Promise<void> {
  const resolution = data.issueResolution!;
  const originalAcceptance = data.acceptance;
  let acceptance = resolution.historicalAcceptance ?? resolution.coverageRepair?.acceptance ?? originalAcceptance;
  const profile = data.profile!;
  const store = new IssueResolutionStore(delivery.pool);
  const target = github.target(config);
  const endpoint = { ...target, issue_number: resolution.issueNumber };
  const head = async () => (await github.api.git.getRef({ ...target, ref: `heads/${config.baseBranch}` })).data.object.sha;
  const readIssue = async () => {
    const { data: remote } = await github.api.issues.get(endpoint);
    if (remote.number !== resolution.issueNumber || remote.pull_request || submissionDigest(githubContent(remote.title, remote.body ?? null)) !== resolution.sourceDigest) {
      throw new Error('source_revision_changed');
    }
    return remote;
  };
  const sameTests = (result: GeneralStepResult, names: string[] | undefined) => !!names?.length
    && JSON.stringify(result.tests?.expected.slice().sort()) === JSON.stringify(names.slice().sort());
  if (!resolution.evidence) {
    if ((await readIssue()).state !== 'open') throw new Error('source_revision_changed');
    if (acceptance && (acceptance.digest !== digest(acceptance.content) || acceptance.path !== profile.verification.acceptance.mountPath)) throw new Error('verification_contract_changed');
    if (resolution.historical && !resolution.candidates.length) {
      resolution.candidates = await historicalCandidates(github, config, issue.title);
      if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
    }
    const main = await github.snapshot(config, profile);
    const withTest = (files: Record<string, string>, test: NonNullable<DeliveryData['acceptance']>) => {
      if (Object.hasOwn(files, test.path) || test.path !== profile.verification.acceptance.mountPath) throw new Error('acceptance_manifest_changed');
      return { ...files, [test.path]: test.content };
    };
    for (const candidate of resolution.candidates) {
      const { data: pull } = await github.api.pulls.get({ ...target, pull_number: candidate.prNumber });
      type CandidateRejection = 'merge_receipt_mismatch' | 'merge_not_on_main' | 'merge_parent_ambiguous' | 'baseline_not_reproduced' | 'main_test_failed' | 'merge_test_failed';
      const reject = (reason: CandidateRejection, result?: GeneralStepResult) => delivery.recordEvent(claim, 'stage.progress', {
        outcome: 'issue_resolution_candidate_rejected', reason, prNumber: candidate.prNumber, mergeSha: candidate.mergeSha,
        ...(result ? { outputDigest: result.digest, excerpt: result.excerpt } : {}) });
      if (!pull.merged || pull.merge_commit_sha !== candidate.mergeSha || pull.head.sha !== candidate.headSha || pull.html_url !== candidate.prUrl
        || pull.base.ref !== config.baseBranch || pull.base.repo?.full_name !== config.repository) { await reject('merge_receipt_mismatch'); continue; }
      const { data: ancestry } = await github.api.repos.compareCommitsWithBasehead({ ...target, basehead: `${candidate.mergeSha}...${main.baseSha}` });
      if (ancestry.merge_base_commit.sha !== candidate.mergeSha || !['ahead', 'identical'].includes(ancestry.status)) { await reject('merge_not_on_main'); continue; }
      const { data: merged } = await github.api.git.getCommit({ ...target, commit_sha: candidate.mergeSha });
      if (merged.parents.length !== 1) { await reject('merge_parent_ambiguous'); continue; }
      const parentSha = merged.parents[0]!.sha;
      const parent = await github.snapshot(config, profile, parentSha);
      let independentlyVerified: GeneralStepResult | undefined;
      if (resolution.historical && !resolution.historicalAcceptance) {
        let feedback = 'Use these files as the historical parent. Write the smallest independent test that exercises every explicit requirement, including unchanged observable behavior. The historical parent should fail an assertion for the reported defect. Use the exact available API signatures.';
        for (let attempt = 1; attempt <= 2; attempt++) {
          acceptance = await rewriteAcceptance(parent.files, feedback);
          const result = await verify(withTest(parent.files, acceptance), `resolution-history-${candidate.prNumber}-${attempt}`, 'acceptance');
          if (result.assertionFailure && result.tests?.expected.length) {
            acceptance.tests = result.tests.expected;
            independentlyVerified = result;
            break;
          }
          feedback += `\nPrevious test did not reproduce the issue: ${result.excerpt}`;
        }
        if (!independentlyVerified) { await reject('baseline_not_reproduced'); continue; }
      }
      if (resolution.coverageRepair && !resolution.coverageRepair.acceptance) {
        if (!originalAcceptance) throw new Error('verification_contract_changed');
        let feedback = 'The closure audit found incomplete test coverage. Produce independent assertions for every explicit expected behavior, including output fields and status when specified. Assert the actual values, rather than documenting them in comments. This historical parent revision must reproduce the defect; fixed behavior must continue to pass the preserved contract.';
        for (let attempt = 1; attempt <= 2; attempt++) {
          acceptance = await rewriteAcceptance(parent.files, `${feedback}\nPrevious acceptance source:\n${originalAcceptance.content}`);
          if (acceptance.digest === originalAcceptance.digest) continue;
          const result = await verify(withTest(parent.files, acceptance), `resolution-rewrite-${attempt}`, 'acceptance');
          if (result.assertionFailure && result.tests?.expected.length) {
            acceptance.tests = result.tests.expected;
            resolution.coverageRepair.acceptance = acceptance;
            if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
            break;
          }
          feedback += `\nPrevious generated test did not reproduce the issue: ${result.excerpt}`;
        }
        if (!resolution.coverageRepair.acceptance) break;
      }
      if (!acceptance) throw new Error('verification_contract_changed');
      const baseline = independentlyVerified ?? await verify(withTest(parent.files, acceptance), `resolution-parent-${candidate.prNumber}`, 'acceptance');
      if (!baseline.assertionFailure || !sameTests(baseline, acceptance.tests)) { await reject('baseline_not_reproduced', baseline); continue; }
      const current = await verify(withTest(main.files, acceptance), `resolution-main-${candidate.prNumber}`, 'acceptance');
      if (!current.passed || !sameTests(current, acceptance.tests)) { await reject('main_test_failed', current); continue; }
      const merge = candidate.mergeSha === main.baseSha ? main : await github.snapshot(config, profile, candidate.mergeSha);
      const after = merge === main ? current : await verify(withTest(merge.files, acceptance), `resolution-merged-${candidate.prNumber}`, 'acceptance');
      if (!after.passed || !sameTests(after, acceptance.tests)) { await reject('merge_test_failed', after); continue; }
      const mergeRegression = resolution.historical && merge !== main ? await verify(merge.files, 'resolution-merge-regression', 'regression') : null;
      if (mergeRegression && !mergeRegression.passed) { await reject('merge_test_failed', mergeRegression); continue; }
      const regression = await verify(main.files, 'resolution-regression', 'regression');
      if (!regression.passed) throw new Error('baseline_regression_failed');
      if (resolution.historical) resolution.historicalAcceptance = acceptance;
      resolution.evidence = { ...candidate, mainSha: main.baseSha, parentSha, acceptanceDigest: acceptance.digest,
        outputDigests: [baseline.digest, after.digest, current.digest, regression.digest, ...(mergeRegression ? [mergeRegression.digest] : [])],
        testResults: { parentFailed: baseline.tests!.failed, parentPassed: baseline.tests!.passed,
          mergedPassed: after.tests!.passed, currentMainPassed: current.tests!.passed } };
      if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
      break;
    }
  }
  const evidence = resolution.evidence;
  if (!evidence) {
    if (resolution.afterDelivery) await delivery.advance(claim, null, data, { outcome: 'issue_resolution_not_verified' });
    else await delivery.stop(claim, 'issue_resolution_not_verified', false, true);
    return;
  }
  if (!resolution.verified) {
    if (!acceptance || evidence.acceptanceDigest !== acceptance.digest) throw new Error('verification_contract_changed');
    if ((await readIssue()).state !== 'open') throw new Error('source_revision_changed');
    if (await head() !== evidence.mainSha) throw new Error('issue_resolution_main_changed');
    const { data: change } = await github.api.repos.compareCommitsWithBasehead({ ...target, basehead: `${evidence.parentSha}...${evidence.mergeSha}` });
    const files = change.files?.map(file => ({ path: file.filename, patch: file.patch }));
    if (change.total_commits !== 1 || !files?.length || files.some(file => !file.patch)
      || Buffer.byteLength(JSON.stringify(files)) > 16_384) throw new Error('issue_resolution_diff_unavailable');
    const [origin] = evidence.testResults ? await rows<IssueResolutionOrigin>(delivery.pool, `SELECT s.issue_number AS issueNumber, s.source_digest AS sourceDigest
      FROM external_actions a JOIN github_sources s ON s.project_id = a.project_id AND s.run_id = a.run_id
      JOIN followup_actions m ON m.project_id = a.project_id AND m.run_id = a.run_id AND m.kind = 'merge'
      WHERE a.project_id = ? AND a.pr_number = ? AND a.head_sha = ? AND a.status = 'confirmed' AND m.status = 'confirmed' AND m.ref = ?`,
    [claim.projectId, evidence.prNumber, evidence.headSha, evidence.mergeSha]) : [];
    const judgment = await assessIssueResolution(route(), { issue, acceptance: acceptance.content, ...evidence, files,
      ...(evidence.testResults ? { currentIssueNumber: resolution.issueNumber, ...(origin ? { recordedPullRequestOrigin: origin } : {}) } : {}),
      results: { expectedTests: acceptance.tests, parent: 'failed_expected_assertion', merge: 'all_passed', currentMain: 'all_passed', repositoryRegression: 'passed' } }, context, signal);
    if (!judgment.allowed || !judgment.decisionId) {
      if (resolution.afterDelivery) await delivery.advance(claim, null, data, { outcome: 'issue_resolution_gate_denied', ...evidence, decision: judgment });
      else await delivery.stop(claim, 'issue_resolution_gate_denied', false, true, { ...evidence, decision: judgment });
      return;
    }
    resolution.verified = { ...evidence, decisionId: judgment.decisionId };
    if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
  }
  const verified = resolution.verified;
  const body = `AutoShip independently rechecked this issue. The same acceptance tests reproduced the reported behavior before [PR #${verified.prNumber}](${verified.prUrl}) and passed after its merge and on the current default branch. Repository regression checks also passed.\n\n- Merge: \`${verified.mergeSha}\`\n- Verified revision: \`${verified.mainSha}\`\n- Acceptance digest: \`${verified.acceptanceDigest}\`\n\n<!-- autoship-issue-resolution:${claim.runId} -->`;
  const actorId = await github.authenticatedActor();
  const assertFresh = async () => {
    if (await head() !== verified.mainSha) throw new Error('issue_resolution_main_changed');
    const remote = await readIssue();
    if (remote.state !== 'open') throw new Error('source_revision_changed');
    signal.throwIfAborted();
  };
  const actions = await store.actions(claim);
  if (actions.comment) {
    const matches = (await github.api.paginate(github.api.issues.listComments, { ...endpoint, per_page: 100 })).filter(comment =>
      comment.user?.id === Number(actions.comment!.actor_id) && comment.body === body && (!actions.comment!.ref || actions.comment!.ref === comment.html_url));
    if (matches.length !== 1) throw new Error('issue_resolution_write_unknown');
    await store.confirm(claim, 'comment', matches[0]!.html_url);
    resolution.commentUrl = matches[0]!.html_url;
  } else {
    await assertFresh();
    if (!await store.begin(claim, config, resolution, 'comment', actorId)) throw new Error('issue_resolution_write_unknown');
    signal.throwIfAborted();
    const { data: comment } = await github.api.issues.createComment({ ...endpoint, body }).catch(() => { throw new Error('issue_resolution_write_unknown'); });
    if (comment.user?.id !== actorId || comment.body !== body) throw new Error('issue_resolution_write_unknown');
    await store.confirm(claim, 'comment', comment.html_url);
    resolution.commentUrl = comment.html_url;
  }
  if (!actions.close) {
    if (!await delivery.checkpoint(claim, data)) throw new Error('lease_lost');
    await assertFresh();
    if (!await store.begin(claim, config, resolution, 'close', actorId)) throw new Error('issue_resolution_write_unknown');
    signal.throwIfAborted();
    await github.api.issues.update({ ...endpoint, state: 'closed', state_reason: 'completed' }).catch(() => { throw new Error('issue_resolution_write_unknown'); });
  }
  const closed = await readIssue();
  if (closed.state !== 'closed' || closed.state_reason !== 'completed') throw new Error('issue_resolution_write_unknown');
  await store.confirm(claim, 'close', closed.html_url);
  resolution.issueUrl = closed.html_url;
  await delivery.advance(claim, null, data, { outcome: 'issue_resolved_on_main', ...resolution });
}
