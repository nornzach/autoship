import type { Pool } from 'mysql2/promise';
import { decisionDigest } from '../../store/src/decision-journal.js';
import { readCredential } from '../../store/src/credentials.js';
import { Octokit } from '@octokit/rest';
import { setTimeout as delay } from 'node:timers/promises';
import type { ClosedPullRequest, DeliveryData, ExecutionConfig, FollowupKind, WorkflowAuditReceipt } from '../../contracts/src/delivery.js';
import type { RepositoryProfile } from '../../contracts/src/profile.js';
import type { AuditBoundary } from '../../contracts/src/configuration.js';
import { releaseTagPrefixPattern } from '../../contracts/src/configuration.js';
import { isEditablePath, verificationPolicy } from '../../contracts/src/profile.js';
import { browserVerificationValid } from './browser-verification.js';
import type { Claim } from '../../store/src/store.js';
import type { DeliveryStore } from '../../store/src/delivery-store.js';
import { rows } from '../../store/src/db.js';
import { submissionDigest } from '../../core/src/invariants.js';
import { githubContent, pullRequestDigest } from '../../core/src/github-source.js';
import { digest } from './models.js';
import { validatePilotEdits } from './source-policy.js';
import { generalPlanEvidencePolicy } from '../../core/src/pilot-policy.js';
import { treeWithReplacements } from './git-tree.js';
import { checkoutRepositorySnapshot } from './repository-source.js';
type CheckRun = Awaited<ReturnType<Octokit['checks']['listForRef']>>['data']['check_runs'][number];
type PullRequest = Awaited<ReturnType<Octokit['pulls']['get']>>['data'];
type Comment = Awaited<ReturnType<Octokit['issues']['listComments']>>['data'][number];
export interface PullRequestReviewInput {
  pullNumber: number; url: string; sourceDigest: string;
  draft?: boolean;
  pullRequest: { title: string; body: string; baseBranch: string; baseSha: string; headSha: string };
  files: { path: string; patch: string }[];
  checks: { name: string; status: string; conclusion: string | null }[];
}
interface ActionJournal {
  grant_digest: string; branch: string; head_sha: string | null;
  pr_number: number | null; pr_url: string | null; status: string;
}
interface FollowupJournal { kind: FollowupKind; grant_digest: string; ref: string | null; status: string; }

function grantChecks(checks: DeliveryData['checks']) {
  return checks?.map(({ name, status, conclusion, url }) => ({ name, status, conclusion, url }));
}

function grantAuditReceipts(receipts: WorkflowAuditReceipt[]) {
  return receipts.map(({ boundary, group, node, pass, name, routeId, routeRevision, decisionId, modelCallId, reused,
    inputDigest, model, risk, riskMax, allowed }) => ({ boundary, group, node, pass, name, routeId, routeRevision,
    decisionId, modelCallId, reused, inputDigest, model, risk, riskMax, allowed }));
}

export function workflowMergeBinding(data: DeliveryData) {
  return decisionDigest({ workflow: data.configuration?.digest, artifact: data.artifactDigest, head: data.headSha,
    base: data.baseSha, pr: data.prNumber, checks: data.checks });
}

function releaseEvidence(data: DeliveryData) {
  const snapshot = data.configuration;
  const workflow = snapshot?.values.workflow;
  if (snapshot?.revisions.workflow.source !== 'project' || workflow?.delivery !== 'github' || !workflow.release
    || !new RegExp(releaseTagPrefixPattern).test(workflow.release.tagPrefix)
    || data.profile?.adapter !== 'general' || data.profile.integration.merge !== 'auto' || !data.profile.ci
    || data.integration?.merged !== true || !data.integration.mergeSha || !data.verification?.passed
    || !data.checks?.length || !data.prNumber || !data.headSha || !data.prUrl) throw new Error('release_not_authorized');
  return { repository: data.profile.repository, profile: data.profileDigest, workflow: snapshot.digest,
    tag: `${workflow.release.tagPrefix}${data.prNumber}`, commitSha: data.integration.mergeSha, prNumber: data.prNumber,
    prUrl: data.prUrl, headSha: data.headSha, baseSha: data.baseSha, checks: data.checks,
    artifact: data.artifactDigest, acceptance: data.acceptance?.digest, verification: data.verification };
}

function assertWorkflowAudits(data: DeliveryData, boundary: AuditBoundary) {
  const groups = data.configuration?.values.workflow?.audits[boundary] ?? [];
  const receipts = data.workflowAudits?.[boundary] ?? [];
  const count = groups.flat().reduce((total, audit) => total + audit.repeats, 0);
  if (receipts.length !== count || groups.some((audits, group) => audits.some((audit, node) =>
    Array.from({ length: audit.repeats }, (_, pass) => pass).some(pass => !receipts.some(receipt =>
      receipt.boundary === boundary && receipt.group === group && receipt.node === node && receipt.pass === pass
      && receipt.name === audit.name && receipt.allowed && receipt.risk <= audit.riskMax && !!receipt.decisionId))))) {
    throw new Error('workflow_audit_evidence_missing');
  }
}

export type GitHubDeliveryStore = Pick<DeliveryStore, 'pool' | 'action' | 'confirmAction' | 'followupAction' | 'confirmFollowup'
  | 'beginPullRequestReviewAction' | 'markPullRequestReviewActionUnknown' | 'confirmPullRequestReviewAction' | 'registerPullSource'>;

async function readOrMissing<Receipt>(request: Promise<{ data: Receipt }>): Promise<Receipt | null> {
  try { return (await request).data; }
  catch (error) {
    if ((error as { status?: number } | null)?.status === 404) return null;
    throw error;
  }
}

function reviewText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/([\\`*_{}\[\]()#+.!|<>@~-])/g, '\\$1');
}

function pullRequestReviewBody(review: NonNullable<DeliveryData['prReview']>, marker: string): string {
  const lines = ['AutoShip automated code review (COMMENT only)', '', reviewText(review.summary)];
  for (const finding of review.findings) {
    lines.push('', `**${finding.severity.toUpperCase()}** \`${reviewText(finding.path)}${finding.line ? `:${finding.line}` : ''}\``,
      `- Finding: ${reviewText(finding.issue)}`, `- Recommendation: ${reviewText(finding.recommendation)}`);
  }
  lines.push('', 'This review does not approve, request changes, or merge the pull request.', '', marker);
  const body = lines.join('\n');
  if (Buffer.byteLength(body) > 60000) throw new Error('pr_review_comment_too_large');
  return body;
}

export class GitHubAdapter {
  private actorId: Promise<number> | undefined;
  constructor(readonly api: Octokit, private readonly binding?: { repository: string; credentialId: string }, private readonly pool?: Pool) {}
  static async create(pool: Pool, config?: Pick<ExecutionConfig, 'repository' | 'githubCredentialId'>) {
    // Historical grants predate project credentials and retain their migrated binding.
    const credentialId = config?.githubCredentialId ?? 'LEGACY_GITHUB_TOKEN';
    const token = (await readCredential(pool, credentialId, 'github')).trim();
    if (!token) throw new Error('github_credential_missing');
    return new GitHubAdapter(new Octokit({ auth: token, request: { timeout: 20000 }, log: { debug() {}, info() {}, warn() {}, error() {} } }),
      config?.githubCredentialId ? { repository: config.repository, credentialId } : undefined, pool);
  }
  target(config: ExecutionConfig) {
    const allowed = this.binding ? this.binding.repository === config.repository && this.binding.credentialId === config.githubCredentialId
      : (process.env.GITHUB_ALLOWED_REPOSITORIES ?? '').split(',').includes(config.repository);
    if (!allowed || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(config.repository)) throw new Error('repository_not_allowlisted');
    const [owner, repo] = config.repository.split('/');
    return { owner: owner!, repo: repo! };
  }
  async assertPrivate(config: ExecutionConfig): Promise<void> {
    const repo = await this.api.repos.get(this.target(config));
    if (!repo.data.private || repo.data.default_branch !== config.baseBranch || repo.data.archived
      || repo.data.full_name !== config.repository) throw new Error('repository_profile_changed');
  }
  // General profiles bind visibility explicitly; a public repo is only writable
  // when the operator profile says public AND the repo is allowlisted.
  async assertProfile(config: ExecutionConfig, profile: RepositoryProfile): Promise<void> {
    const repo = await this.api.repos.get(this.target(config));
    if (repo.data.archived) throw new Error('repository_profile_changed');
    if (profile.visibility === 'private' ? !repo.data.private : repo.data.private) throw new Error('repository_visibility_changed');
    if (repo.data.full_name !== config.repository) throw new Error('repository_profile_changed');
  }
  async snapshot(config: ExecutionConfig, profile?: RepositoryProfile | null, revision?: string, signal = AbortSignal.timeout(300000)) {
    if (profile?.adapter !== 'general') {
      if (revision) throw new Error('repository_profile_changed');
      await this.assertPrivate(config);
      const target = this.target(config);
      const ref = await this.api.git.getRef({ ...target, ref: `heads/${config.baseBranch}` });
      const commit = await this.api.git.getCommit({ ...target, commit_sha: ref.data.object.sha });
      const tree = await this.api.git.getTree({ ...target, tree_sha: commit.data.tree.sha, recursive: '1' });
      if (tree.data.truncated || tree.data.tree.length > 50) throw new Error('mock_repository_too_large');
      const files: Record<string, string> = {};
      for (const item of tree.data.tree) {
        if (!item.path || !/^(src\/(sum|greet)\.mjs|tests\/[a-zA-Z0-9_-]+\.test\.mjs|package\.json)$/.test(item.path)) continue;
        if (item.type !== 'blob' || item.mode !== '100644' || !item.sha || (item.size ?? Infinity) > 32768) throw new Error('unsafe_repository_file');
        const blob = await this.api.git.getBlob({ ...target, file_sha: item.sha });
        files[item.path] = Buffer.from(blob.data.content, 'base64').toString('utf8');
      }
      if (!files['tests/regression.test.mjs']) throw new Error('regression_test_missing');
      return { baseSha: ref.data.object.sha, baseTree: commit.data.tree.sha, files, blobShas: {} as Record<string, string>, meta: { files: Object.keys(files).length, totalBytes: 0, digest: '' } };
    }
    await this.assertProfile(config, profile);
    const target = this.target(config);
    if (revision !== undefined && !/^[a-f0-9]{40}$/.test(revision)) throw new Error('repository_revision_invalid');
    const baseSha = revision ?? (await this.api.git.getRef({ ...target, ref: `heads/${config.baseBranch}` })).data.object.sha;
    if (!this.pool) throw new Error('repository_store_not_configured');
    return checkoutRepositorySnapshot(this.pool, this.binding?.credentialId ?? 'LEGACY_GITHUB_TOKEN', config.repository, baseSha, config.projectId, signal);
  }
  async assertSourceFresh(config: ExecutionConfig, claim: Claim, store: GitHubDeliveryStore, allowClosed = false): Promise<void> {
    const [source] = await rows<{ issue_number: number; source_digest: string }>(store.pool,
      'SELECT issue_number, source_digest FROM github_sources WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
    if (!source) return;
    const issue = await this.api.issues.get({ ...this.target(config), issue_number: source.issue_number });
    // Only a reconciled, journaled merge permits a closed source for a final
    // receipt. Its title/body must still be the exact accepted revision.
    if ((!allowClosed && issue.data.state !== 'open') || issue.data.pull_request
      || submissionDigest(githubContent(issue.data.title, issue.data.body ?? null)) !== source.source_digest) throw new Error('source_revision_changed');
  }
  async pullRequestIntakeInput(config: ExecutionConfig, claim: Claim, store: Pick<GitHubDeliveryStore, 'pool'>,
    profile?: RepositoryProfile | null): Promise<Omit<PullRequestReviewInput, 'files' | 'checks'>> {
    const [source] = await rows<{ pull_number: number; repository: string; source_digest: string; head_sha: string; base_sha: string; pr_url: string }>(store.pool,
      `SELECT pull_number, repository, source_digest, head_sha, base_sha, pr_url FROM github_pr_sources
        WHERE project_id = ? AND run_id = ?`, [claim.projectId, claim.runId]);
    if (!source) throw new Error('pr_review_source_missing');
    if (profile?.adapter === 'general') await this.assertProfile(config, profile);
    else await this.assertPrivate(config);
    const target = this.target(config);
    const { data: pull } = await this.api.pulls.get({ ...target, pull_number: source.pull_number });
    const expectedDigest = pullRequestDigest({ title: pull.title, body: pull.body, headSha: pull.head.sha, baseSha: pull.base.sha });
    if (source.repository !== config.repository || pull.state !== 'open' || pull.number !== source.pull_number || pull.html_url !== source.pr_url
      || pull.base.repo?.full_name !== config.repository || pull.base.ref !== config.baseBranch
      || pull.head.sha !== source.head_sha || pull.base.sha !== source.base_sha || expectedDigest !== source.source_digest) {
      throw new Error('pr_review_revision_changed');
    }
    if (Buffer.byteLength(pull.title) > 512 || Buffer.byteLength(pull.body ?? '') > 8192) throw new Error('pr_review_input_too_large');
    return { pullNumber: source.pull_number, url: pull.html_url, sourceDigest: source.source_digest, draft: pull.draft === true,
      pullRequest: { title: pull.title, body: pull.body?.trim() || '', baseBranch: pull.base.ref,
        baseSha: pull.base.sha, headSha: pull.head.sha } };
  }
  async pullRequestReviewInput(config: ExecutionConfig, claim: Claim, store: Pick<GitHubDeliveryStore, 'pool'>,
    profile?: RepositoryProfile | null): Promise<PullRequestReviewInput> {
    const source = await this.pullRequestIntakeInput(config, claim, store, profile);
    const { headSha, baseSha } = source.pullRequest;
    const { files, checks } = await this.reviewDiffAndChecks(config, source.pullNumber, headSha);
    await this.assertPullRequestReviewFresh(config, source.pullNumber, headSha, baseSha, source.sourceDigest, source.url);
    return { ...source, files, checks };
  }
  async publishedPullRequestReviewInput(config: ExecutionConfig,
    published: { pullNumber: number; prUrl: string; headSha: string; baseSha: string }, profile: RepositoryProfile): Promise<PullRequestReviewInput> {
    await this.assertProfile(config, profile);
    const { data: pull } = await this.api.pulls.get({ ...this.target(config), pull_number: published.pullNumber });
    if (pull.number !== published.pullNumber || pull.html_url !== published.prUrl || pull.state !== 'open'
      || pull.base.repo?.full_name !== config.repository || pull.base.ref !== config.baseBranch
      || pull.head.sha !== published.headSha || pull.base.sha !== published.baseSha) throw new Error('pr_review_revision_changed');
    if (Buffer.byteLength(pull.title) > 512 || Buffer.byteLength(pull.body ?? '') > 8192) throw new Error('pr_review_input_too_large');
    const source = { pullNumber: pull.number, url: pull.html_url,
      sourceDigest: pullRequestDigest({ title: pull.title, body: pull.body, headSha: pull.head.sha, baseSha: pull.base.sha }),
      draft: pull.draft === true,
      pullRequest: { title: pull.title, body: pull.body?.trim() || '', baseBranch: pull.base.ref, baseSha: pull.base.sha, headSha: pull.head.sha } };
    const { files, checks } = await this.reviewDiffAndChecks(config, source.pullNumber, source.pullRequest.headSha);
    await this.assertPullRequestReviewFresh(config, source.pullNumber, source.pullRequest.headSha, source.pullRequest.baseSha, source.sourceDigest, source.url);
    return { ...source, files, checks };
  }
  private async reviewDiffAndChecks(config: ExecutionConfig, pullNumber: number, headSha: string) {
    const listed: Awaited<ReturnType<Octokit['pulls']['listFiles']>>['data'] = [];
    const target = this.target(config);
    for await (const page of this.api.paginate.iterator(this.api.pulls.listFiles, { ...target, pull_number: pullNumber, per_page: 100 })) {
      listed.push(...page.data);
    }
    if (!listed.length) throw new Error('pr_review_diff_too_large');
    let diffBytes = 0;
    const files = listed.map(file => {
      if (typeof file.patch !== 'string' || !file.patch.trim()) throw new Error('pr_review_diff_unavailable');
      const size = Buffer.byteLength(file.patch);
      if (size > 12000) throw new Error('pr_review_diff_too_large');
      diffBytes += size;
      return { path: file.filename, patch: file.patch };
    });
    if (diffBytes > 32768) throw new Error('pr_review_diff_too_large');
    const checkRuns = await this.api.paginate(this.api.checks.listForRef, { ...target, ref: headSha, per_page: 100 });
    const checks = checkRuns.filter(check => check.head_sha === headSha).slice(0, 100).map(check => ({
      name: check.name, status: check.status, conclusion: check.conclusion,
    }));
    return { files, checks };
  }
  async assertPullRequestReviewFresh(config: ExecutionConfig, pullNumber: number, headSha: string, baseSha: string, sourceDigest: string,
    url?: string): Promise<void> {
    const { data: pull } = await this.api.pulls.get({ ...this.target(config), pull_number: pullNumber });
    if (pull.number !== pullNumber || (url && pull.html_url !== url) || pull.state !== 'open'
      || pull.base.repo?.full_name !== config.repository || pull.base.ref !== config.baseBranch
      || pull.head.sha !== headSha || pull.base.sha !== baseSha
      || pullRequestDigest({ title: pull.title, body: pull.body, headSha: pull.head.sha, baseSha: pull.base.sha }) !== sourceDigest) {
      throw new Error('pr_review_revision_changed');
    }
  }
  async publishPullRequestReview(config: ExecutionConfig, claim: Claim, store: GitHubDeliveryStore,
    profile: RepositoryProfile, review: NonNullable<DeliveryData['prReview']>, signal: AbortSignal): Promise<
      { status: 'confirmed'; reviewId: string; reviewUrl: string } | { status: 'unknown' }> {
    if (config.mode !== 'live' || profile.notify.pullRequestReview !== true) throw new Error('pr_review_write_not_enabled');
    if (config.projectId !== claim.projectId || profile.repository !== config.repository || profile.baseBranch !== config.baseBranch) {
      throw new Error('pr_review_profile_changed');
    }
    const [source] = await rows<{ pull_number: number; repository: string; source_digest: string; head_sha: string; base_sha: string; pr_url: string }>(store.pool,
      `SELECT pull_number, repository, source_digest, head_sha, base_sha, pr_url FROM github_pr_sources
        WHERE project_id = ? AND run_id = ?`, [claim.projectId, claim.runId]);
    if (!source || source.repository !== config.repository || source.head_sha !== review.headSha || source.base_sha !== review.baseSha
      || source.source_digest !== review.sourceDigest) throw new Error('pr_review_receipt_required');
    const [saved] = await rows<{ status: string; review_json: NonNullable<DeliveryData['prReview']> | null }>(store.pool,
      `SELECT status, review_json FROM github_pr_reviews WHERE project_id = ? AND run_id = ? AND pull_number = ? AND source_digest = ?`,
      [claim.projectId, claim.runId, source.pull_number, source.source_digest]);
    const reviewDigest = decisionDigest(review);
    if (saved?.status !== 'confirmed' || decisionDigest(saved.review_json) !== reviewDigest) {
      throw new Error('pr_review_receipt_required');
    }
    const marker = `<!-- autoship-pr-review:${claim.projectId}:${claim.runId}:${source.source_digest}:${review.inputDigest} -->`;
    const body = pullRequestReviewBody(review, marker), bodyDigest = digest(body);
    const grantDigest = digest({ action: 'publish_pull_request_comment_review', projectId: claim.projectId,
      repository: config.repository, pullNumber: source.pull_number, sourceDigest: source.source_digest,
      headSha: source.head_sha, baseSha: source.base_sha, reviewDigest, bodyDigest,
      profileDigest: decisionDigest(profile), credentialId: config.githubCredentialId ?? null, policyVersion: 1 });
    const binding = { pullNumber: source.pull_number, sourceDigest: source.source_digest, grantDigest, bodyDigest };
    const action = await store.beginPullRequestReviewAction(claim, { ...binding, headSha: source.head_sha, baseSha: source.base_sha });
    if (action.status === 'confirmed') return { status: 'confirmed', reviewId: action.reviewId, reviewUrl: action.reviewUrl };

    const target = { ...this.target(config), pull_number: source.pull_number };
    type Review = Awaited<ReturnType<Octokit['pulls']['listReviews']>>['data'][number];
    const matches = (receipt: Review, actorId: string) => Number.isSafeInteger(receipt.id) && receipt.id > 0 && String(receipt.user?.id) === actorId
      && receipt.commit_id === source.head_sha && receipt.state === 'COMMENTED' && receipt.body === body
      && receipt.html_url === `https://github.com/${config.repository}/pull/${source.pull_number}#pullrequestreview-${receipt.id}`;
    const confirm = async (receipt: Review) => {
      const reviewId = String(receipt.id), reviewUrl = receipt.html_url;
      signal.throwIfAborted();
      if (!await store.confirmPullRequestReviewAction(claim, { ...binding, reviewId, reviewUrl })) throw new Error('lease_lost');
      return { status: 'confirmed' as const, reviewId, reviewUrl };
    };
    if (action.status === 'unknown') {
      let matching: Review[];
      try {
        const reviews = await this.api.paginate(this.api.pulls.listReviews, { ...target, per_page: 100, request: { signal } });
        matching = reviews.filter(receipt => matches(receipt, action.actorId));
      } catch {
        return { status: 'unknown' };
      }
      return matching.length === 1 ? confirm(matching[0]!) : { status: 'unknown' };
    }

    await this.assertWriteProfile(config, { mode: 'live', profile });
    const actor = await this.authenticatedActor();
    if (!Number.isSafeInteger(actor) || actor <= 0) throw new Error('pr_review_actor_invalid');
    await this.assertPullRequestReviewFresh(config, source.pull_number, source.head_sha, source.base_sha, source.source_digest, source.pr_url);
    signal.throwIfAborted();
    await store.markPullRequestReviewActionUnknown(claim, { ...binding, actorId: String(actor) });
    let receipt: Review;
    try {
      const response = await this.api.pulls.createReview({ ...target, commit_id: source.head_sha, body, event: 'COMMENT', request: { signal } });
      receipt = response.data;
    } catch {
      return { status: 'unknown' };
    }
    return matches(receipt, String(actor)) ? confirm(receipt) : { status: 'unknown' };
  }
  authenticatedActor(): Promise<number> {
    return this.actorId ??= this.api.users.getAuthenticated().then(response => response.data.id);
  }
  private assertFrozen(config: ExecutionConfig, data: DeliveryData, claim: Pick<Claim, 'projectId'>): void {
    if (config.projectId !== claim.projectId) throw new Error('project_changed');
    if (!browserVerificationValid(data)) throw new Error('browser_verification_missing');
    if (data.profile?.adapter === 'general' && (!data.profileDigest || digest(data.profile) !== data.profileDigest
      || data.profile.repository !== config.repository || data.profile.baseBranch !== config.baseBranch)) throw new Error('profile_changed');
  }
  private publishGrant(config: ExecutionConfig, data: DeliveryData, runId: string): string {
    if (data.externalPull) return decisionDigest({ action: 'deliver_reviewed_pull_v1', config, runId, source: data.externalPull,
      profile: data.profileDigest, workflow: data.configuration?.digest, review: data.prReview?.inputDigest,
      verification: data.verification, acceptance: data.acceptance?.digest, artifact: data.artifactDigest });
    const general = data.profile?.adapter === 'general';
    // Keep the existing digest format: historical grants are immutable.
    return digest({ config, profileDigest: data.profileDigest ?? null, baseSha: data.baseSha, artifactDigest: data.artifactDigest,
      acceptanceDigest: data.acceptance?.digest ?? null, verification: data.verification,
      ...(data.repositoryArtifact ? { repositoryArtifact: data.repositoryArtifact, repositoryFileModes: data.repositoryFileModes } : {}),
      ...(config.mode === 'live' && data.configuration?.values.workflow ? { workflow: data.configuration.digest,
        audits: decisionDigest([data.workflowAudits?.before_coding ?? [], data.workflowAudits?.after_verification ?? []]) } : {}),
      ...(config.mode === 'live' ? { decisions: [data.decision, data.planDecision, data.reviewDecision], harness: data.harness } : {}),
      ...(data.requirementDecision ? { compatibility: decisionDigest([data.requirementDecision, data.effectiveIssue ?? null]) } : {}),
      action: general ? `create_${data.profile!.visibility}_${config.mode}_pr` : config.mode === 'live' ? 'create_private_live_pr' : 'create_private_mock_pr',
      branch: `autoship/${runId}`, policyVersion: general ? 2 : 1 });
  }
  private mergeGrant(data: DeliveryData, runId: string): string {
    return digest({ action: 'merge_verified_pr', runId, prNumber: data.prNumber, headSha: data.headSha,
      ...(data.workflowMergeBinding ? { workflowMergeBinding: data.workflowMergeBinding, audits: decisionDigest(data.workflowAudits?.before_merge ?? []) } : {}),
      baseSha: data.baseSha, profileDigest: data.profileDigest, checks: grantChecks(data.checks),
      ...(data.mergeRequiredChecks ? { requiredChecks: grantChecks(data.mergeRequiredChecks) } : {}), method: data.profile?.integration.method, policyVersion: 1 });
  }
  private commentGrant(data: DeliveryData, runId: string): string {
    return digest({ action: 'issue_status_comment', runId, prNumber: data.prNumber, headSha: data.headSha,
      profileDigest: data.profileDigest ?? null, checks: grantChecks(data.checks), merged: data.integration?.merged ?? false,
      ...(data.requirementDecision?.outcome === 'compatible_subset' ? { compatibility: data.requirementDecision.inputDigest } : {}), policyVersion: 1 });
  }
  private assertAction(config: ExecutionConfig, data: DeliveryData, runId: string, action: ActionJournal): void {
    const grant = this.publishGrant(config, data, runId);
    if (action.grant_digest !== grant || (data.grantDigest && data.grantDigest !== grant)
      || action.branch !== (data.externalPull?.headRef ?? `autoship/${runId}`) || !['prepared', 'unknown', 'confirmed'].includes(action.status)) throw new Error('grant_changed');
    if ((data.headSha && action.head_sha && data.headSha !== action.head_sha)
      || (data.prNumber && action.pr_number && data.prNumber !== action.pr_number)
      || (data.prUrl && action.pr_url && data.prUrl !== action.pr_url)) throw new Error('pr_identity_changed');
  }
  private async actionJournal(config: ExecutionConfig, data: DeliveryData, claim: Claim, store: GitHubDeliveryStore, required = true): Promise<ActionJournal | undefined> {
    this.assertFrozen(config, data, claim);
    const [action] = await rows<ActionJournal>(store.pool,
      'SELECT grant_digest, branch, head_sha, pr_number, pr_url, status FROM external_actions WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
    if (action) this.assertAction(config, data, claim.runId, action);
    if (required && (!action?.head_sha || !action.pr_number)) throw new Error('pr_journal_missing');
    return action;
  }
  private async followups(claim: Claim, store: GitHubDeliveryStore): Promise<Map<FollowupKind, FollowupJournal>> {
    const found = await rows<FollowupJournal>(store.pool,
      'SELECT kind, grant_digest, ref, status FROM followup_actions WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
    if (found.some(row => !['prepared', 'unknown', 'confirmed'].includes(row.status))) throw new Error('followup_authorization_revoked');
    return new Map(found.map(row => [row.kind, row]));
  }
  private assertPullIdentity(config: ExecutionConfig, data: DeliveryData, action: ActionJournal, pr: PullRequest): void {
    if (!action.head_sha || pr.head.sha !== action.head_sha || pr.head.ref !== action.branch
      || pr.head.repo?.full_name !== (data.externalPull?.headRepository ?? config.repository) || pr.base.repo?.full_name !== config.repository || pr.base.ref !== config.baseBranch
      || (action.pr_number && pr.number !== action.pr_number) || (data.prNumber && pr.number !== data.prNumber)
      || (action.pr_url && pr.html_url !== action.pr_url) || (data.prUrl && pr.html_url !== data.prUrl)) throw new Error('pr_identity_changed');
  }
  private async readPull(config: ExecutionConfig, data: DeliveryData, action: ActionJournal): Promise<PullRequest> {
    if (!action.pr_number) throw new Error('pr_journal_missing');
    const { data: pr } = await this.api.pulls.get({ ...this.target(config), pull_number: action.pr_number });
    this.assertPullIdentity(config, data, action, pr);
    if (pr.user?.id !== (data.externalPull?.authorId ?? await this.authenticatedActor())) throw new Error('pr_author_changed');
    return pr;
  }
  async externalPullCandidate(config: ExecutionConfig, source: PullRequestReviewInput) {
    const target = this.target(config);
    const { data: pull } = await this.api.pulls.get({ ...target, pull_number: source.pullNumber });
    const { headSha, baseSha } = source.pullRequest;
    const sourceDigest = pullRequestDigest({ title: pull.title, body: pull.body, headSha: pull.head.sha, baseSha: pull.base.sha });
    if (sourceDigest !== source.sourceDigest || pull.number !== source.pullNumber || pull.html_url !== source.url || pull.state !== 'open'
      || !pull.head.repo?.full_name || !pull.user?.id || pull.head.ref.length > 160 || pull.base.ref !== config.baseBranch || pull.base.repo?.full_name !== config.repository) throw new Error('pr_review_revision_changed');
    if (pull.draft) throw new Error('pr_draft_awaiting_author');
    if (pull.mergeable === false) throw new Error('pr_merge_conflict');
    if (pull.mergeable !== true || !pull.merge_commit_sha) throw new Error('pr_merge_preview_pending');
    const [base, preview] = await Promise.all([
      this.api.git.getRef({ ...target, ref: `heads/${config.baseBranch}` }),
      this.api.git.getCommit({ ...target, commit_sha: pull.merge_commit_sha }),
    ]);
    const currentBase = base.data.object.sha;
    const previewBase = preview.data.parents[0]?.sha;
    if (preview.data.parents.length !== 2 || (previewBase !== currentBase && previewBase !== baseSha) || preview.data.parents[1]?.sha !== headSha) {
      throw new Error('pr_merge_preview_pending');
    }
    return { number: pull.number, url: pull.html_url, sourceDigest, headRef: pull.head.ref, headRepository: pull.head.repo.full_name,
      authorId: pull.user.id, baseSha: currentBase, ...(currentBase !== baseSha ? { reviewBaseSha: baseSha } : {}),
      ...(previewBase !== currentBase ? { previewBaseSha: previewBase } : {}),
      headSha, previewSha: preview.data.sha, previewTree: preview.data.tree.sha };
  }
  async registerExternalPull(config: ExecutionConfig, data: DeliveryData, claim: Claim, store: Pick<DeliveryStore, 'registerExternalPull'>) {
    await this.assertWriteProfile(config, data);
    this.assertFrozen(config, data, claim);
    if (!data.externalPull || !data.prReview || data.prReview.sourceDigest !== data.externalPull.sourceDigest
      || data.prReview.headSha !== data.externalPull.headSha || data.prReview.baseSha !== (data.externalPull.reviewBaseSha ?? data.externalPull.baseSha)) throw new Error('pr_review_revision_changed');
    await this.assertPullRequestReviewFresh(config, data.externalPull.number, data.externalPull.headSha, data.prReview.baseSha, data.externalPull.sourceDigest, data.externalPull.url);
    await this.assertBaseFresh(config, data);
    const grantDigest = this.publishGrant(config, data, claim.runId);
    await store.registerExternalPull(claim, { ...data, grantDigest });
    return { ...data, grantDigest };
  }
  private async completeTree(target: { owner: string; repo: string }, sha: string) {
    const { data } = await this.api.git.getTree({ ...target, tree_sha: sha, recursive: '1' });
    if (!data.truncated) return data.tree;
    const entries: typeof data.tree = [], pending = [{ sha, prefix: '' }];
    while (pending.length) {
      const next = pending.pop()!;
      const { data: subtree } = await this.api.git.getTree({ ...target, tree_sha: next.sha });
      if (subtree.truncated) throw new Error('repository_tree_truncated');
      for (const entry of subtree.tree) {
        if (!entry.path || !entry.sha || entry.path.includes('/')) throw new Error('repository_tree_invalid');
        const name = next.prefix + entry.path;
        entries.push({ ...entry, path: name });
        if (entry.type === 'tree') pending.push({ sha: entry.sha, prefix: `${name}/` });
      }
    }
    return entries;
  }
  async externalPullEdits(config: ExecutionConfig, data: NonNullable<DeliveryData['externalPull']> & { previewBaseSha?: string }, profile: RepositoryProfile,
    base: { baseTree: string; files: Record<string, string>; blobShas: Record<string, string> },
    candidate: { baseTree: string; files: Record<string, string>; blobShas: Record<string, string> }, reviewedPaths: string[]) {
    if (candidate.baseTree !== data.previewTree) throw new Error('pr_merge_tree_changed');
    const target = this.target(config);
    let beforeTree = base.baseTree;
    if (data.previewBaseSha) {
      const [ancestor, oldBase] = await Promise.all([
        this.api.repos.compareCommitsWithBasehead({ ...target, basehead: `${data.previewBaseSha}...${data.baseSha}`, per_page: 1 }),
        this.api.git.getCommit({ ...target, commit_sha: data.previewBaseSha }),
      ]);
      if (ancestor.data.status !== 'ahead' || ancestor.data.merge_base_commit.sha !== data.previewBaseSha) throw new Error('pr_merge_conflict');
      beforeTree = oldBase.data.tree.sha;
    }
    const before = await this.completeTree(target, beforeTree), after = await this.completeTree(target, candidate.baseTree);
    const entries = (tree: typeof before) => new Map(tree.filter(entry => entry.type !== 'tree').map(entry => [entry.path, entry]));
    const oldEntries = entries(before), newEntries = entries(after);
    const paths = [...new Set([...oldEntries.keys(), ...newEntries.keys()])].sort();
    const edits = paths.flatMap(path => {
      const oldEntry = oldEntries.get(path), newEntry = newEntries.get(path);
      if (oldEntry?.sha === newEntry?.sha && oldEntry?.mode === newEntry?.mode && oldEntry?.type === newEntry?.type) return [];
      if (!path || !isEditablePath(path, profile) || !['100644', '100755'].includes(oldEntry?.mode ?? '') || newEntry?.mode !== oldEntry?.mode
        || oldEntry?.type !== 'blob' || newEntry?.type !== 'blob' || !Object.hasOwn(base.files, path) || !Object.hasOwn(candidate.files, path)) throw new Error('pr_merge_scope_denied');
      if (base.blobShas[path] !== oldEntry.sha) throw new Error('pr_merge_conflict');
      if (candidate.blobShas[path] !== newEntry.sha) throw new Error('pr_merge_tree_changed');
      return [{ path, content: candidate.files[path]! }];
    });
    if (!edits.length) throw new Error('pr_merge_scope_denied');
    if (JSON.stringify(edits.map(edit => edit.path)) !== JSON.stringify([...reviewedPaths].sort())) throw new Error('pr_review_revision_changed');
    if (!data.previewBaseSha) return { edits, previewTree: candidate.baseTree };
    const current = await this.completeTree(target, base.baseTree);
    const replacements = new Map(edits.map(edit => [edit.path, candidate.blobShas[edit.path]!]));
    return { edits, previewTree: treeWithReplacements(current, base.baseTree, replacements) };
  }
  private async assertWriteProfile(config: ExecutionConfig, data: DeliveryData): Promise<void> {
    if (data.profile?.adapter === 'general') await this.assertProfile(config, data.profile); else await this.assertPrivate(config);
  }
  private async assertBaseFresh(config: ExecutionConfig, data: DeliveryData): Promise<void> {
    const base = await this.api.git.getRef({ ...this.target(config), ref: `heads/${config.baseBranch}` });
    if (!data.baseSha || base.data.object.sha !== data.baseSha) throw new Error('base_revision_changed_replan_required');
  }
  private async readChecks(config: ExecutionConfig, data: DeliveryData) {
    const general = data.profile?.adapter === 'general';
    if (general && !data.profile!.ci?.jobs.length) throw new Error('ci_not_configured');
    const requiredJobs = general ? data.profile!.ci!.jobs : ['regression'];
    const workflowPath = general ? data.profile!.ci!.workflowPath : '.github/workflows/checks.yml';
    const target = this.target(config);
    const runs = await this.api.paginate(this.api.checks.listForRef, { ...target, ref: data.headSha!, per_page: 100 });
    const matched = new Map<string, CheckRun>();
    for (const check of runs) {
      if (!requiredJobs.includes(check.name) || check.app?.slug !== 'github-actions' || check.head_sha !== data.headSha) continue;
      const runId = check.html_url?.match(/\/actions\/runs\/(\d+)\/job\//)?.[1];
      if (!runId) continue;
      const workflow = await this.api.actions.getWorkflowRun({ ...target, run_id: Number(runId) });
      if (workflow.data.event === 'pull_request' && workflow.data.head_sha === data.headSha && workflow.data.path === workflowPath
        && workflow.data.pull_requests?.some(item => item.number === data.prNumber)
        && (!matched.has(check.name) || matched.get(check.name)!.id < check.id)) matched.set(check.name, check);
    }
    const completed = requiredJobs.every(job => matched.get(job)?.status === 'completed');
    if (completed && requiredJobs.some(job => matched.get(job)!.conclusion !== 'success')) throw new Error('github_required_check_failed');
    const describe = (check: CheckRun) => ({ name: check.name, status: check.status, conclusion: check.conclusion, url: check.html_url });
    return { checks: runs.map(describe), completed, required: [...matched.values()].sort((left, right) => left.name.localeCompare(right.name)).map(describe) };
  }
  private async reconcileMerged(config: ExecutionConfig, data: DeliveryData, claim: Claim, store: GitHubDeliveryStore,
    pr: PullRequest, signal: AbortSignal, journals?: Map<FollowupKind, FollowupJournal>): Promise<DeliveryData> {
    const journal = (journals ?? await this.followups(claim, store)).get('merge');
    if (!journal) throw new Error('merge_journal_missing');
    if (data.profile?.adapter !== 'general' || data.profile.integration.merge !== 'auto') throw new Error('merge_not_authorized');
    if (!pr.merged || !pr.merge_commit_sha || pr.merged_by?.id !== await this.authenticatedActor()) throw new Error('merge_receipt_changed');
    let recovered = data;
    if (!data.checks?.length) {
      // Older workers did not checkpoint checks before merge. Only reconstruct
      // them if the resulting digest EXACTLY matches the existing journal; never
      // manufacture success or rewrite that grant when remote checks changed.
      const observed = await this.readChecks(config, data);
      if (!observed.completed) throw new Error('merge_evidence_unavailable');
      recovered = { ...data, checks: observed.checks };
    }
    if (journal.grant_digest !== this.mergeGrant(recovered, claim.runId)) throw new Error('grant_changed');
    if (journal.ref && journal.ref !== pr.merge_commit_sha) throw new Error('merge_receipt_changed');
    if (data.externalPull) {
      const { data: merged } = await this.api.git.getCommit({ ...this.target(config), commit_sha: pr.merge_commit_sha });
      if (merged.tree.sha !== data.externalPull.previewTree || merged.parents.length !== 1
        || merged.parents[0]?.sha !== data.externalPull.baseSha) throw new Error('pr_merge_tree_changed');
    }
    signal.throwIfAborted();
    await store.confirmFollowup(claim, 'merge', pr.merge_commit_sha);
    return { ...recovered, integration: { ...data.integration, merged: true, mergeSha: pr.merge_commit_sha, method: data.profile.integration.method } };
  }
  async publish(config: ExecutionConfig, data: DeliveryData, claim: Claim, store: GitHubDeliveryStore, signal: AbortSignal): Promise<DeliveryData> {
    const profile = data.profile;
    const general = profile?.adapter === 'general';
    if (!data.verification?.passed || data.verification.digest !== data.artifactDigest || !data.baseSha || !data.baseTree || !data.edits?.length) throw new Error('verification_gate_denied');
    if (general) {
      if (!data.profileDigest || digest(profile) !== data.profileDigest) throw new Error('profile_changed');
      if (!data.acceptance || digest(data.acceptance.content) !== data.acceptance.digest) throw new Error('acceptance_changed');
      for (const edit of data.edits) if (!isEditablePath(edit.path, profile!)
        || data.repositoryArtifact && !['100644', '100755'].includes(data.repositoryFileModes?.[edit.path] ?? '')) throw new Error('edit_outside_approved_scope');
    } else validatePilotEdits(data.edits, data.fixture!);
    if (digest(data.edits) !== data.artifactDigest) throw new Error('artifact_changed');
    if (config.mode === 'live' && (!data.decision || !data.planDecision || data.harness?.agent !== config.agentId)) throw new Error('live_gates_missing');
    if (config.mode === 'live' && !data.reviewDecision) {
      const verification = data.verification;
      if (!general || !data.plannedPaths?.length || data.edits.some(edit => !data.plannedPaths!.includes(edit.path))
        || !data.acceptance?.tests?.length || verification.policy !== verificationPolicy(profile!) || !verification.baselineFailed
        || verification.image !== profile.verification.image || !verification.policyDigest || !verification.regressionDigest
        || verification.outputDigests?.length !== verification.runs || verification.testReceipts?.length !== verification.runs) throw new Error('verification_gate_denied');
      if (data.planDecision?.policy === generalPlanEvidencePolicy && (data.planDecision.baseSha !== data.baseSha
        || data.planDecision.planDigest !== digest({ plan: data.plan, plannedPaths: data.plannedPaths })
        || data.planDecision.acceptanceDigest !== data.acceptance.digest)) throw new Error('verification_gate_denied');
    }
    if (config.mode === 'live' && data.configuration?.values.workflow) {
      if (data.configuration.values.workflow.delivery !== 'github') throw new Error('workflow_internal_delivery');
      if (data.verification.runs < data.configuration.values.workflow.acceptanceRuns) throw new Error('verification_gate_denied');
      assertWorkflowAudits(data, 'before_coding');
      assertWorkflowAudits(data, 'after_verification');
    }
    this.assertFrozen(config, data, claim);
    const target = this.target(config);
    const branch = `autoship/${claim.runId}`;
    const grantDigest = this.publishGrant(config, data, claim.runId);
    let action = await this.actionJournal(config, data, claim, store, false);
    let headSha = action?.head_sha;
    const findPr = async (): Promise<PullRequest | undefined> => {
      if (action?.pr_number) return this.readPull(config, data, action);
      // Do not filter by base: a PR retargeted to another base is a conflict,
      // not permission to create a second PR on the same deterministic branch.
      const prs = await this.api.paginate(this.api.pulls.list, { ...target, head: `${target.owner}:${branch}`, state: 'all', per_page: 100 });
      const candidates = prs.filter(pr => pr.head.ref === branch);
      if (!candidates.length) return undefined;
      if (!action?.head_sha) throw new Error('pr_journal_missing');
      if (candidates.length !== 1) throw new Error('multiple_prs_for_branch');
      const pr = (await this.api.pulls.get({ ...target, pull_number: candidates[0]!.number })).data;
      this.assertPullIdentity(config, data, action, pr);
      if (pr.user?.id !== await this.authenticatedActor()
        || !pr.body?.split('\n').includes(`- Run: ${claim.runId}`)
        || !pr.body.split('\n').includes(`- Grant: ${grantDigest}`)) throw new Error('pr_receipt_changed');
      return pr;
    };
    const confirmPr = async (pr: PullRequest): Promise<DeliveryData> => {
      if (!action?.head_sha) throw new Error('pr_journal_missing');
      this.assertPullIdentity(config, data, action, pr);
      let result: DeliveryData = { ...data, grantDigest, headSha: action.head_sha, prNumber: pr.number, prUrl: pr.html_url };
      if (pr.merged) result = await this.reconcileMerged(config, result, claim, store, pr, signal);
      else if (pr.state !== 'open') throw new Error('pr_head_or_state_changed');
      signal.throwIfAborted();
      await store.confirmAction(claim, pr.number, pr.html_url);
      await store.registerPullSource(claim, { repository: config.repository, pullNumber: pr.number,
        sourceDigest: pullRequestDigest({ title: pr.title, body: pr.body, headSha: pr.head.sha, baseSha: pr.base.sha }),
        headSha: pr.head.sha, baseSha: pr.base.sha, prUrl: pr.html_url });
      return result;
    };
    // Reconcile completed external work before mutable source/base/profile
    // freshness checks. Those checks authorize NEW writes, not historical facts.
    const priorPr = await findPr();
    if (priorPr) return confirmPr(priorPr);
    if (action?.pr_number) throw new Error('pr_receipt_missing');
    const existingRef = await this.api.git.getRef({ ...target, ref: `heads/${branch}` }).catch((error: unknown) => {
      if ((error as { status?: number }).status === 404) return null; throw error;
    });
    if (existingRef && !action?.head_sha) throw new Error('branch_journal_missing');
    if (existingRef && existingRef.data.object.sha !== headSha) throw new Error('remote_branch_diverged');
    const authorize = async () => {
      await this.assertWriteProfile(config, data);
      await this.assertBaseFresh(config, data);
      await this.assertSourceFresh(config, claim, store);
      if (general && (data.verification?.policy !== verificationPolicy(profile!) || !data.acceptance?.tests?.length)) throw new Error('verification_contract_changed');
      signal.throwIfAborted();
      await store.action(claim, grantDigest, branch, headSha ?? undefined);
      signal.throwIfAborted();
    };
    if (!headSha) {
      await authorize();
      const tree = await this.api.git.createTree({ ...target, base_tree: data.baseTree,
        tree: data.edits.map(edit => ({ path: edit.path, mode: data.repositoryFileModes?.[edit.path] ?? '100644', type: 'blob' as const, content: edit.content })) });
      const subject = general ? (data.prTitle ?? 'Automated fix').slice(0, 120) : `fix: ${data.fixture} acceptance case`;
      await authorize();
      const commit = await this.api.git.createCommit({ ...target, tree: tree.data.sha, parents: [data.baseSha],
        message: `${subject} [autoship ${config.mode}]\n\nAutoship-Run: ${claim.runId}\nGrant: ${grantDigest}` });
      headSha = commit.data.sha;
      signal.throwIfAborted();
      await store.action(claim, grantDigest, branch, headSha);
    }
    action = { grant_digest: grantDigest, branch, head_sha: headSha, pr_number: null, pr_url: null, status: 'prepared' };
    if (!existingRef) {
      await authorize();
      await this.api.git.createRef({ ...target, ref: `refs/heads/${branch}`, sha: headSha });
    }
    const concurrentPr = await findPr();
    if (concurrentPr) return confirmPr(concurrentPr);
    {
      const [source] = await rows<{ issue_number: number }>(store.pool, 'SELECT issue_number FROM github_sources WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
      const title = general ? `[autoship] ${(data.prTitle ?? 'Automated fix').slice(0, 120)}` : `[autoship ${config.mode}] Fix ${data.fixture} acceptance case`;
      const agentLabel = config.agentId === 'codex' ? 'Codex CLI' : config.agentId === 'claude-code' ? 'Claude Code' : config.agentId === 'pi' ? 'pi CLI' : config.agentId;
      const semanticExceptions = [data.planDecision?.operatorException ? 'plan' : null, data.reviewDecision?.operatorException ? 'review' : null].filter(Boolean);
      const exceptionNotice = semanticExceptions.length ? `\n- Human-authorized semantic exceptions: ${semanticExceptions.join(', ')}. Original model judgments were retained; hard checks were not bypassed.` : '';
      const partial = data.requirementDecision?.outcome === 'compatible_subset';
      const issueLink = source && profile?.integration.merge === 'auto' ? partial
        ? `\n\nRelated issue #${source.issue_number}. This PR addresses a compatibility-preserving subset. The original issue remains open.`
        : `\n\nFixes #${source.issue_number}` : '';
      const body = general
        ? `${partial ? 'Compatibility-preserving improvement' : data.prTitle ?? 'Automated fix'}\n\n${config.mode === 'live' ? `Jev made the issue, plan and change judgments. An isolated ${agentLabel} edited the approved source paths; independent acceptance and repository regression ran in fresh remote containers.` : 'Model responses are mocked; GitHub, MySQL, Redis, remote execution, commits and this PR are real.'}\n\n- Run: ${claim.runId}\n- Base: ${data.baseSha}\n- Artifact: ${data.artifactDigest}\n- Acceptance: ${data.acceptance?.digest}\n- Agent: ${config.agentId}\n- Model route: ${data.actualRoute}\n- Grant: ${grantDigest}${exceptionNotice}${issueLink}`
        : `The ${data.fixture} fixture failed its independent acceptance check. This change corrects the source behavior and passes the original regression tests plus the read-only acceptance suite in fresh remote containers.\n\n${config.mode === 'live' ? 'Jev made the issue, plan and change judgments. The isolated pi CLI used DeepSeek Flash to read and edit the source. Model calls and remote execution are real. This is a bounded acceptance repository.' : 'Model responses are mocked. GitHub, MySQL, Redis, remote sandbox execution, commits and this PR are real.'}\n\n- Run: ${claim.runId}\n- Base: ${data.baseSha}\n- Artifact: ${data.artifactDigest}\n- Agent: ${config.agentId}\n- Model route: ${data.actualRoute}\n- Grant: ${grantDigest}`;
      // Recheck the branch before the final source/base preflight and fence.
      // These reads are not an atomic GitHub base or branch compare-and-swap.
      const ref = await this.api.git.getRef({ ...target, ref: `heads/${branch}` });
      if (ref.data.object.sha !== headSha) throw new Error('remote_branch_diverged');
      await authorize();
      const response = await this.api.pulls.create({ ...target, head: branch, base: config.baseBranch, title, body });
      if (response.data.user?.id !== await this.authenticatedActor()) throw new Error('pr_author_changed');
      return confirmPr(response.data);
    }
  }
  async observe(config: ExecutionConfig, data: DeliveryData, signal: AbortSignal, claim: Claim, store: GitHubDeliveryStore): Promise<DeliveryData> {
    if (!data.headSha || !data.prNumber) throw new Error('pr_evidence_missing');
    const action = (await this.actionJournal(config, data, claim, store))!;
    for (let count = 0; count < 90; count++) {
      signal.throwIfAborted();
      const pr = await this.readPull(config, data, action);
      // A merged PR is closed. Recover a matching journal BEFORE enforcing open
      // state or polling CI, which may have changed after the authorized merge.
      if (pr.merged) return this.reconcileMerged(config, data, claim, store, pr, signal);
      if (pr.state !== 'open' || data.integration?.merged) throw new Error('pr_head_or_state_changed');
      if (config.mode === 'live' && data.profile?.adapter === 'general' && !data.profile.ci && data.profile.integration.merge === 'disabled') {
        return { ...data, checks: [] };
      }
      const observed = await this.readChecks(config, data);
      if (observed.completed) {
        const finalPr = await this.readPull(config, data, action);
        const result = { ...data, checks: observed.checks };
        if (finalPr.merged) return this.reconcileMerged(config, result, claim, store, finalPr, signal);
        if (finalPr.state !== 'open') throw new Error('pr_head_or_state_changed');
        return result;
      }
      await delay(5000, undefined, { signal });
    }
    throw new Error('github_checks_timeout');
  }
  private receiptBody(data: DeliveryData, runId: string): string {
    const ciConfigured = data.profile?.adapter !== 'general' || !!data.profile?.ci;
    const status = data.integration?.merged ? `merged as ${data.integration.mergeSha}`
      : data.checks?.length ? 'PR checks passed; awaiting merge'
      : ciConfigured ? 'PR created and independently verified; awaiting CI checks'
      : 'PR created and independently verified; repository CI not configured, awaiting merge';
    const compatibility = data.requirementDecision?.outcome === 'compatible_subset'
      ? '\n\nThis delivery covers the requested subset that preserves the existing contract. The incompatible portion remains open.' : '';
    return `autoship-run:${runId}\n\nAutoship status: ${status}.${compatibility}\n\n- PR: ${data.prUrl}\n- Head: ${data.headSha}\n- Artifact: ${data.artifactDigest}\n- Acceptance: ${data.acceptance?.digest ?? 'n/a'}\n- Run: ${runId}\n\nThis is an automated delivery receipt, not a human review.`;
  }
  private initialReceiptBodies(data: DeliveryData, runId: string, journal: FollowupJournal): Set<string> {
    const unchecked = { ...data, integration: { merged: false } }; delete unchecked.checks;
    const candidates = [unchecked, { ...data, integration: { merged: false } }, data];
    // The v1 journal stored only its hash. Known historical preimages may be
    // reconciled, but cannot authorize a different status under the same hash.
    return new Set(candidates.filter(candidate => this.commentGrant(candidate, runId) === journal.grant_digest)
      .map(candidate => this.receiptBody(candidate, runId)));
  }
  async comment(config: ExecutionConfig, input: DeliveryData, claim: Claim, store: GitHubDeliveryStore, signal: AbortSignal): Promise<DeliveryData> {
    const [source] = await rows<{ issue_number: number }>(store.pool, 'SELECT issue_number FROM github_sources WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
    if (!source) return input;
    if (!input.prNumber || !input.headSha) throw new Error('pr_evidence_missing');
    const action = (await this.actionJournal(config, input, claim, store))!;
    const pr = await this.readPull(config, input, action);
    const journals = await this.followups(claim, store);
    let data: DeliveryData = { ...input, prUrl: pr.html_url };
    if (pr.merged) data = await this.reconcileMerged(config, data, claim, store, pr, signal, journals);
    else if (pr.state !== 'open' || data.integration?.merged) throw new Error('pr_head_or_state_changed');
    const isMerged = data.integration?.merged === true;
    const original = journals.get('pr_comment');
    const final = journals.get('pr_comment_final');
    if (final && !isMerged) throw new Error('comment_receipt_changed');
    const originalBodies = original ? this.initialReceiptBodies(data, claim.runId, original) : new Set<string>();
    if (original && !originalBodies.size) throw new Error('grant_changed');
    const body = this.receiptBody(data, claim.runId);
    const target = this.target(config);
    const actor = await this.authenticatedActor();
    const comments = await this.api.paginate(this.api.issues.listComments, { ...target, issue_number: source.issue_number, per_page: 100 });
    const authored = comments.filter(comment => comment.user?.id === actor && comment.body?.split('\n')[0] === `autoship-run:${claim.runId}`);
    if (!original && !final && authored.length) throw new Error('comment_journal_missing');
    const refs = [original?.ref, final?.ref].filter((ref): ref is string => !!ref);
    if (new Set(refs).size > 1) throw new Error('comment_receipt_changed');
    // A known URL must still identify our receipt. Never modify another author's
    // comment, or treat a copied marker/body on an unrelated comment as success.
    const candidates = authored.filter(comment => refs.length ? refs.includes(comment.html_url)
      : originalBodies.has(comment.body ?? '') || (!!final && comment.body === body));
    if (candidates.length > 1) throw new Error('comment_receipt_ambiguous');
    const prior = candidates[0];
    if ((refs.length || authored.length) && !prior) throw new Error('comment_receipt_changed');
    if (prior && !originalBodies.has(prior.body ?? '') && !(final && prior.body === body)) throw new Error('comment_receipt_changed');
    const result = (comment: Comment): DeliveryData => ({ ...data,
      integration: { ...data.integration, merged: isMerged, commented: true, commentUrl: comment.html_url, commentPhase: isMerged ? 'merged' : 'created' } });
    if (!isMerged && prior && original) {
      signal.throwIfAborted(); await store.confirmFollowup(claim, 'pr_comment', prior.html_url);
      return result(prior);
    }
    // Legacy receipts created after a merge are already final, but only if their
    // original grant actually bound merged=true (rather than a marker alone).
    if (isMerged && prior?.body === body && originalBodies.has(body) && !final) {
      signal.throwIfAborted(); await store.confirmFollowup(claim, 'pr_comment', prior.html_url);
      return result(prior);
    }
    const kind: FollowupKind = isMerged ? 'pr_comment_final' : 'pr_comment';
    if (original && prior && !original.ref) {
      signal.throwIfAborted(); await store.confirmFollowup(claim, 'pr_comment', prior.html_url);
    }
    const grantDigest = isMerged ? digest({ action: 'issue_merged_comment', runId: claim.runId, repository: config.repository,
      issueNumber: source.issue_number, prNumber: data.prNumber, headSha: data.headSha, profileDigest: data.profileDigest,
      mergeGrantDigest: journals.get('merge')!.grant_digest, mergeSha: data.integration!.mergeSha,
      originalCommentUrl: original ? (original.ref ?? prior?.html_url ?? null) : null, bodyDigest: digest(body), policyVersion: 1 })
      : this.commentGrant(data, claim.runId);
    const journal = journals.get(kind);
    if (journal && journal.grant_digest !== grantDigest) throw new Error('grant_changed');
    if (prior?.body === body && journal) {
      signal.throwIfAborted(); await store.confirmFollowup(claim, kind, prior.html_url);
      return result(prior);
    }
    if (journal?.status === 'confirmed') throw new Error('comment_receipt_changed');
    // An absent receipt cannot distinguish a failed request from a still-in-flight
    // create. Do not duplicate unknown creates; updates to the same bound URL and
    // exact final body are idempotent and can be retried after reconciliation.
    if (!prior && (original || final)) throw new Error('comment_outcome_unknown');
    await this.assertWriteProfile(config, data);
    const finalPr = await this.readPull(config, data, action);
    if (isMerged) {
      data = await this.reconcileMerged(config, data, claim, store, finalPr, signal, journals);
    } else if (finalPr.merged || finalPr.state !== 'open') throw new Error('pr_state_changed_retry_reconciliation');
    await this.assertSourceFresh(config, claim, store, isMerged);
    signal.throwIfAborted();
    await store.followupAction(claim, kind, grantDigest, prior?.html_url);
    signal.throwIfAborted();
    const response = prior
      ? await this.api.issues.updateComment({ ...target, comment_id: prior.id, body })
      : await this.api.issues.createComment({ ...target, issue_number: source.issue_number, body });
    if (response.data.user?.id !== actor || response.data.body !== body
      || (prior && response.data.html_url !== prior.html_url)) throw new Error('comment_receipt_changed');
    signal.throwIfAborted();
    await store.confirmFollowup(claim, kind, response.data.html_url);
    return result(response.data);
  }
  async merge(config: ExecutionConfig, data: DeliveryData, claim: Claim, store: GitHubDeliveryStore & Partial<Pick<DeliveryStore, 'checkpoint'>>, signal: AbortSignal): Promise<DeliveryData> {
    const profile = data.profile;
    if (profile?.adapter !== 'general' || profile.integration.merge !== 'auto') throw new Error('merge_not_authorized');
    if (!data.prNumber || !data.headSha) throw new Error('pr_evidence_missing');
    const action = (await this.actionJournal(config, data, claim, store))!;
    const pr = await this.readPull(config, data, action);
    const journals = await this.followups(claim, store);
    if (pr.merged) return this.reconcileMerged(config, data, claim, store, pr, signal, journals);
    if (pr.state !== 'open' || data.integration?.merged) throw new Error('pr_head_or_state_changed');
    const prior = journals.get('merge');
    if (prior) {
      if (prior.grant_digest !== this.mergeGrant(data, claim.runId)) throw new Error('grant_changed');
      // Open is not proof that an earlier merge request is no longer in flight.
      throw new Error('merge_outcome_unknown');
    }
    if (!data.checks?.length) throw new Error('pr_evidence_missing');
    if (config.mode === 'live' && data.configuration?.values.workflow?.audits.before_merge.length) {
      assertWorkflowAudits(data, 'before_merge');
      if (workflowMergeBinding(data) !== data.workflowMergeBinding) throw new Error('workflow_merge_evidence_changed');
    }
    await this.assertWriteProfile(config, data);
    const observed = await this.readChecks(config, data);
    if (!observed.completed || digest(observed.checks) !== digest(data.checks)) throw new Error('github_checks_changed');
    const finalPr = await this.readPull(config, data, action);
    if (finalPr.merged) return this.reconcileMerged(config, data, claim, store, finalPr, signal);
    if (finalPr.state !== 'open') throw new Error('pr_head_or_state_changed');
    if (finalPr.base.sha !== (data.externalPull?.reviewBaseSha ?? data.baseSha)) throw new Error('base_revision_changed_replan_required');
    if (data.externalPull) {
      if (finalPr.draft || finalPr.mergeable !== true || !finalPr.merge_commit_sha
        || pullRequestDigest({ title: finalPr.title, body: finalPr.body, headSha: finalPr.head.sha, baseSha: finalPr.base.sha }) !== data.externalPull.sourceDigest) throw new Error('pr_review_revision_changed');
      if (finalPr.merge_commit_sha !== data.externalPull.previewSha) {
        const { data: preview } = await this.api.git.getCommit({ ...this.target(config), commit_sha: finalPr.merge_commit_sha });
        if (preview.tree.sha !== data.externalPull.previewTree || preview.parents.length !== 2
          || preview.parents[0]?.sha !== data.baseSha || preview.parents[1]?.sha !== data.headSha) throw new Error('pr_merge_tree_changed');
      }
    }
    await this.assertBaseFresh(config, data);
    await this.assertSourceFresh(config, claim, store);
    if (data.configuration?.values.workflow?.release) {
      data = { ...data, mergeRequiredChecks: observed.required };
      if (!await store.checkpoint?.(claim, data)) throw new Error('lease_lost');
    }
    signal.throwIfAborted();
    await store.followupAction(claim, 'merge', this.mergeGrant(data, claim.runId));
    signal.throwIfAborted();
    // GitHub's sha parameter fences HEAD ONLY. The base/issue/PR target can still
    // change after these reads. A true atomic base guarantee requires hosted
    // merge queue/required up-to-date rules; this adapter never changes rules.
    const response = await this.api.pulls.merge({ ...this.target(config), pull_number: finalPr.number, sha: finalPr.head.sha, merge_method: profile.integration.method }).catch((error: unknown) => {
      if (data.externalPull) throw new Error('merge_outcome_unknown');
      throw error;
    });
    if (!response.data.merged || !response.data.sha) throw new Error('merge_not_completed');
    const merged = await this.readPull(config, data, action);
    if (merged.merge_commit_sha !== response.data.sha) throw new Error('merge_receipt_changed');
    return this.reconcileMerged(config, data, claim, store, merged, signal);
  }
  private async verifyMergedChecks(config: ExecutionConfig, data: DeliveryData, headSha: string) {
    const ci = data.profile!.ci!;
    const target = this.target(config);
    const saved = data.mergeRequiredChecks ?? data.checks!;
    return Promise.all(ci.jobs.slice().sort().map(async name => {
      const matches = saved.filter(check => check.name === name);
      const job = matches[0];
      const ids = job?.url?.match(/^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/job\/(\d+)$/);
      if (matches.length !== 1 || !job || job.status !== 'completed' || job.conclusion !== 'success' || !ids
        || !job.url!.startsWith(`https://github.com/${config.repository}/actions/runs/`)) throw new Error('release_ci_receipt_missing');
      const runId = Number(ids[1]), jobId = Number(ids[2]);
      const [workflow, action] = await Promise.all([
        this.api.actions.getWorkflowRun({ ...target, run_id: runId }),
        this.api.actions.getJobForWorkflowRun({ ...target, job_id: jobId }),
      ]);
      if (workflow.data.id !== runId || workflow.data.event !== 'pull_request' || workflow.data.path !== ci.workflowPath
        || workflow.data.head_sha !== headSha || (workflow.data.pull_requests?.length && !workflow.data.pull_requests.some(pr => pr.number === data.prNumber))
        || action.data.id !== jobId || action.data.run_id !== runId || action.data.name !== name || action.data.html_url !== job.url
        || action.data.head_sha !== headSha || action.data.status !== 'completed' || action.data.conclusion !== 'success') throw new Error('release_ci_receipt_changed');
      return { name, jobId, runId, headSha, status: 'completed', conclusion: 'success', url: job.url };
    }));
  }
  private async verifyReleaseCandidate(config: ExecutionConfig, data: DeliveryData, evidence: ReturnType<typeof releaseEvidence>) {
    const target = this.target(config);
    const [head, merge, ancestry, checks] = await Promise.all([
      this.api.git.getCommit({ ...target, commit_sha: evidence.headSha }),
      this.api.git.getCommit({ ...target, commit_sha: evidence.commitSha }),
      this.api.repos.compareCommitsWithBasehead({ ...target, basehead: `${evidence.commitSha}...${config.baseBranch}`, per_page: 1 }),
      this.verifyMergedChecks(config, data, evidence.headSha),
    ]);
    if (head.data.sha !== evidence.headSha || merge.data.sha !== evidence.commitSha
      || (data.externalPull?.previewTree ?? head.data.tree.sha) !== merge.data.tree.sha || !['identical', 'ahead'].includes(ancestry.data.status)
      || ancestry.data.merge_base_commit.sha !== evidence.commitSha) throw new Error('release_merge_tree_changed');
    return { evidenceVersion: 2, repository: config.repository, tag: evidence.tag, releaseTargetCommit: evidence.commitSha,
      githubPullRequest: { number: evidence.prNumber, url: evidence.prUrl, merged: true, headSha: head.data.sha,
        recordedMergeCommit: merge.data.sha, targetBranch: config.baseBranch, mergeCommitOnTargetBranch: true },
      verifiedTrees: { testedPullRequest: data.externalPull?.previewTree ?? head.data.tree.sha, mergedCommit: merge.data.tree.sha, identical: true },
      githubCI: { workflow: data.profile!.ci!.workflowPath, event: 'pull_request', pullNumber: evidence.prNumber,
        requiredJobs: data.profile!.ci!.jobs, requiredChecks: checks, allRequiredPassed: true },
      independentVerification: { passed: true, baselineReproduced: evidence.verification.baselineFailed,
        runs: evidence.verification.runs, artifactDigest: evidence.artifact, acceptanceDigest: evidence.acceptance },
      frozenGrantInputs: { profile: evidence.profile, workflow: evidence.workflow, baseSha: evidence.baseSha } };
  }
  async auditReleaseCandidate(config: ExecutionConfig, data: DeliveryData, claim: Claim, store: GitHubDeliveryStore, signal: AbortSignal) {
    if (config.mode !== 'live') throw new Error('release_not_authorized');
    const evidence = releaseEvidence(data);
    const action = (await this.actionJournal(config, data, claim, store))!;
    if (action.status !== 'confirmed') throw new Error('release_not_authorized');
    const pull = await this.readPull(config, data, action);
    const reconciled = await this.reconcileMerged(config, data, claim, store, pull, signal);
    if (reconciled.integration?.mergeSha !== evidence.commitSha) throw new Error('release_receipt_changed');
    return this.verifyReleaseCandidate(config, data, evidence);
  }
  async notifyExternalPull(config: ExecutionConfig, data: DeliveryData, claim: Claim,
    store: GitHubDeliveryStore & Pick<DeliveryStore, 'beginExternalPullReceipt'>, signal: AbortSignal): Promise<void> {
    if (!data.externalPull || !data.integration?.mergeSha || !data.verification?.passed) throw new Error('pr_merge_evidence_missing');
    const action = (await this.actionJournal(config, data, claim, store))!;
    const pull = await this.readPull(config, data, action);
    const journals = await this.followups(claim, store);
    const reconciled = await this.reconcileMerged(config, data, claim, store, pull, signal, journals);
    if (reconciled.integration?.mergeSha !== data.integration.mergeSha) throw new Error('merge_receipt_changed');
    const actorId = await this.authenticatedActor();
    const grant = decisionDigest({ action: 'pr_delivery_receipt', actorId, pr: data.grantDigest, merge: data.integration.mergeSha,
      release: data.release?.url ?? null });
    const body = `AutoShip verified this pull request. Independent acceptance, repository regression and required GitHub checks passed.\n\n- Reviewed head: \`${data.externalPull.headSha}\`\n- Squash merge: \`${data.integration.mergeSha}\`${data.release ? `\n- [Source release](${data.release.url})` : ''}\n\n<!-- autoship-pr-receipt:${grant} -->`;
    const endpoint = { ...this.target(config), issue_number: pull.number };
    const matches = (comment: Comment) => comment.user?.id === actorId && comment.body === body
      && comment.html_url === `${data.externalPull!.url}#issuecomment-${comment.id}`;
    const prior = journals.get('pr_receipt');
    if (prior) {
      if (prior.grant_digest !== grant) throw new Error('grant_changed');
      const receipts = (await this.api.paginate(this.api.issues.listComments, { ...endpoint, per_page: 100 }))
        .filter(comment => matches(comment) && (!prior.ref || prior.ref === comment.html_url));
      if (receipts.length !== 1) throw new Error('pr_delivery_receipt_unknown');
      signal.throwIfAborted();
      await store.confirmFollowup(claim, 'pr_receipt', receipts[0]!.html_url);
      return;
    }
    signal.throwIfAborted();
    if (!await store.beginExternalPullReceipt(claim, grant)) throw new Error('pr_delivery_receipt_unknown');
    signal.throwIfAborted();
    const response = await this.api.issues.createComment({ ...endpoint, body }).catch(() => { throw new Error('pr_delivery_receipt_unknown'); });
    if (!matches(response.data)) throw new Error('pr_delivery_receipt_unknown');
    signal.throwIfAborted();
    await store.confirmFollowup(claim, 'pr_receipt', response.data.html_url);
  }
  async release(config: ExecutionConfig, data: DeliveryData, claim: Claim,
    store: GitHubDeliveryStore & Pick<DeliveryStore, 'beginReleaseFollowup'>, signal: AbortSignal): Promise<DeliveryData> {
    if (config.mode !== 'live') throw new Error('release_not_authorized');
    const evidence = releaseEvidence(data);
    const binding = data.workflowReleaseBinding;
    assertWorkflowAudits(data, 'before_release');
    if (!binding) throw new Error('workflow_release_evidence_changed');
    const action = (await this.actionJournal(config, data, claim, store))!;
    if (action.status !== 'confirmed') throw new Error('release_not_authorized');
    const pull = await this.readPull(config, data, action);
    const reconciled = await this.reconcileMerged(config, data, claim, store, pull, signal);
    if (reconciled.integration?.mergeSha !== evidence.commitSha) throw new Error('release_receipt_changed');
    const journals = await this.followups(claim, store);
    const target = this.target(config);
    const { tag, commitSha } = evidence;
    const grant = digest({ action: 'publish_verified_source_release', version: 1, config, runId: claim.runId, binding,
      mergeGrant: journals.get('merge')!.grant_digest, audits: grantAuditReceipts(data.workflowAudits?.before_release ?? []) });
    const tagGrant = digest({ grant, action: 'create_lightweight_release_tag' });
    const tagJournal = journals.get('release_tag'), releaseJournal = journals.get('release');
    if ((tagJournal && tagJournal.grant_digest !== tagGrant) || (releaseJournal && releaseJournal.grant_digest !== grant)) throw new Error('grant_changed');
    const ref = `tags/${tag}`;
    const readTag = () => readOrMissing(this.api.git.getRef({ ...target, ref }));
    const readRelease = () => readOrMissing(this.api.repos.getReleaseByTag({ ...target, tag }));
    const assertTag = (receipt: NonNullable<Awaited<ReturnType<typeof readTag>>>) => {
      if (receipt.ref !== `refs/${ref}` || receipt.object.type !== 'commit' || receipt.object.sha !== commitSha) throw new Error('release_tag_conflict');
    };
    const body = `AutoShip verified source release.\n\n- Pull request: ${evidence.prUrl}\n- Merge commit: ${commitSha}\n\n<!-- autoship-release:${grant} -->`;
    const verifyCandidate = async () => {
      const current = await this.verifyReleaseCandidate(config, data, evidence);
      if (decisionDigest(current) !== binding || (data.workflowAudits?.before_release ?? []).some(receipt =>
        receipt.inputDigest !== decisionDigest({ boundary: receipt.boundary, group: receipt.group, node: receipt.node,
          pass: receipt.pass, criterion: receipt.name, evidence: current }))) throw new Error('workflow_release_evidence_changed');
    };
    let remoteRelease = await readRelease();
    if (remoteRelease && !releaseJournal) throw new Error('release_tag_conflict');
    const assertRelease = async (receipt: NonNullable<typeof remoteRelease>) => {
      if (receipt.tag_name !== tag || receipt.draft || receipt.prerelease || !receipt.published_at || receipt.body !== body
        || receipt.author?.id !== await this.authenticatedActor()
        || receipt.html_url !== `https://github.com/${config.repository}/releases/tag/${tag}`
        || (releaseJournal?.ref && releaseJournal.ref !== receipt.html_url)) throw new Error('release_receipt_changed');
    };
    if (remoteRelease) await assertRelease(remoteRelease);
    let tagReceipt = await readTag();
    if (tagReceipt) {
      if (!tagJournal) throw new Error('release_tag_conflict');
      assertTag(tagReceipt);
    } else {
      if (tagJournal?.status === 'confirmed' || releaseJournal) throw new Error('release_receipt_changed');
      if (tagJournal) throw new Error('release_outcome_unknown');
      await this.assertWriteProfile(config, data);
      await verifyCandidate();
      signal.throwIfAborted();
      if (!await store.beginReleaseFollowup(claim, 'release_tag', tagGrant, commitSha)) throw new Error('release_outcome_unknown');
      signal.throwIfAborted();
      try { await this.api.git.createRef({ ...target, ref: `refs/${ref}`, sha: commitSha }); }
      catch { throw new Error('release_outcome_unknown'); }
      tagReceipt = await readTag();
      if (!tagReceipt) throw new Error('release_outcome_unknown');
      assertTag(tagReceipt);
    }
    signal.throwIfAborted();
    await store.confirmFollowup(claim, 'release_tag', commitSha);
    if (!remoteRelease) {
      if (releaseJournal?.status === 'confirmed') throw new Error('release_receipt_changed');
      if (releaseJournal) throw new Error('release_outcome_unknown');
      await this.assertWriteProfile(config, data);
      await verifyCandidate();
      const currentTag = await readTag();
      if (!currentTag) throw new Error('release_receipt_changed');
      assertTag(currentTag);
      signal.throwIfAborted();
      if (!await store.beginReleaseFollowup(claim, 'release', grant, commitSha)) throw new Error('release_outcome_unknown');
      signal.throwIfAborted();
      try {
        await this.api.repos.createRelease({ ...target, tag_name: tag, target_commitish: commitSha, name: tag,
          body, draft: false, prerelease: false, generate_release_notes: false, make_latest: 'false' });
      } catch { throw new Error('release_outcome_unknown'); }
      remoteRelease = await readRelease();
      if (!remoteRelease) throw new Error('release_outcome_unknown');
      await assertRelease(remoteRelease);
    }
    const finalTag = await readTag();
    if (!finalTag) throw new Error('release_receipt_changed');
    assertTag(finalTag);
    signal.throwIfAborted();
    await store.confirmFollowup(claim, 'release', remoteRelease.html_url);
    return { ...data, release: { id: remoteRelease.id, tag, url: remoteRelease.html_url, commitSha } };
  }
  async releaseClosedScopes(config: ExecutionConfig, store: GitHubDeliveryStore & {
    revokeClosedPullRequest(observation: ClosedPullRequest): Promise<boolean>;
  }): Promise<void> {
    const actions = await rows<ActionJournal & { run_id: string; config: ExecutionConfig; data: DeliveryData }>(store.pool,
      `SELECT a.run_id, a.grant_digest, a.branch, a.head_sha, a.pr_number, a.pr_url, a.status, d.config, d.data
        FROM external_actions a JOIN delivery_runs d ON d.project_id = a.project_id AND d.run_id = a.run_id
        WHERE a.project_id = ? AND a.status = 'confirmed' AND a.pr_number IS NOT NULL AND a.authorization_revoked_at IS NULL`, [config.projectId]);
    for (const action of actions) {
      // Current project configuration must never reinterpret a historical PR in
      // another repository. The store rechecks this complete identity under lock.
      const frozen = action.config;
      const adapter = this.binding && frozen.githubCredentialId !== this.binding.credentialId
        ? await GitHubAdapter.create(store.pool, frozen) : this;
      adapter.assertFrozen(frozen, action.data, { projectId: config.projectId });
      adapter.assertAction(frozen, action.data, action.run_id, action);
      const pr = await adapter.readPull(frozen, action.data, action);
      if (pr.state !== 'closed') continue;
      // Store integration MUST atomically revoke external-write authorization and
      // fence generations/leases before releasing this run's scopes. It must
      // refuse active/unreconciled work (including a pending final receipt), audit
      // the observation, and never steal scopes transferred to another run.
      await store.revokeClosedPullRequest({ projectId: config.projectId, runId: action.run_id, repository: frozen.repository,
        baseBranch: frozen.baseBranch, grantDigest: action.grant_digest, branch: action.branch, headSha: action.head_sha!,
        prNumber: pr.number, prUrl: pr.html_url, merged: pr.merged, mergeSha: pr.merge_commit_sha });
    }
  }
}
