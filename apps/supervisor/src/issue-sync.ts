import { DomainError, submissionDigest } from '../../../packages/core/src/invariants.js';
import { githubContent, githubSubmission, pullRequestDigest } from '../../../packages/core/src/github-source.js';
import { rows } from '../../../packages/store/src/db.js';
import type { Store } from '../../../packages/store/src/store.js';
import type { DeliveryStore } from '../../../packages/store/src/delivery-store.js';
import type { GitHubAdapter } from '../../../packages/delivery/src/github.js';
import type { ExecutionConfig, GitInboxEntry } from '../../../packages/contracts/src/delivery.js';
import { recordGitInbox, recordSyncHealth } from '../../../packages/store/src/observability.js';
import { resolveConfiguration } from '../../../packages/store/src/configuration-store.js';
import { IssueResolutionStore } from '../../../packages/store/src/issue-resolution-store.js';
import { enqueuePlanClosure } from '../../../packages/store/src/plan-rejection-store.js';
import { enqueueDeclinedPull } from '../../../packages/store/src/declined-pull-store.js';

export async function syncIssues(store: Store, delivery: DeliveryStore, githubFor: (config: ExecutionConfig) => Promise<GitHubAdapter>): Promise<void> {
  const resolutions = new IssueResolutionStore(delivery.pool);
  for (const project of await store.projects()) {
    try {
      const config = await delivery.config(project.id);
      if (!config) continue;
      const github = await githubFor(config);
      const profile = await delivery.profile(project.id);
      if (profile?.adapter === 'general') await github.assertProfile(config, profile); else await github.assertPrivate(config);
      const workflow = config.enabled && config.mode === 'live' && profile?.adapter === 'general'
        ? await resolveConfiguration(delivery.pool, project.id) : null;
      const promoteInternal = workflow?.revisions.workflow.source === 'project' && workflow.values.workflow.delivery === 'github';
      const target = github.target(config);
      const entries: GitInboxEntry[] = [];
      type Entry = Pick<GitInboxEntry, 'kind' | 'number' | 'title' | 'draft'>;
      type Source = NonNullable<Parameters<Store['submit']>[4]>;
      const admit = async (entry: Entry, input: ReturnType<typeof githubSubmission>, source: Source, fallbackRun?: string) => {
        if (!config.enabled) { entries.push({ ...entry, reason: 'paused' }); return; }
        try {
          const suffix = 'issueNumber' in source ? source.retryOnBase ? source.retryOnBase.unlimited ? '-current-budget' : '-new-base' : source.promoteFrom ? '-delivery' : '' : '';
          const task = await store.submit(project.id, 'github-poller', `github-${entry.kind === 'issue' ? 'issue' : 'pr'}-${entry.number}-${source.digest.slice(0, 20)}${suffix}`,
            input, source, config.revision);
          entries.push({ ...entry, reason: 'task', runId: task.runId });
        } catch (error) {
          if (!(error instanceof DomainError) || error.code !== 'github_dispatch_changed') throw error;
          entries.push(fallbackRun ? { ...entry, reason: 'task', runId: fallbackRun } : { ...entry, reason: 'configuration_changed' });
        }
      };
      const options = { ...target, state: 'open' as const, per_page: 100, sort: 'created' as const, direction: 'asc' as const };
      let mainSha: string | undefined;
      for await (const page of github.api.paginate.iterator(github.api.issues.listForRepo, options)) {
        for (const issue of page.data) {
          if (issue.pull_request) continue;
          const entry: Entry = { kind: 'issue', number: issue.number, title: issue.title.slice(0, 256) };
          const content = githubContent(issue.title, issue.body ?? null);
          const sourceDigest = submissionDigest(content);
          const [existing] = await rows<{ run_id: string; dispatch_kind: number; reason: string | null }>(delivery.pool,
            `SELECT s.run_id, s.dispatch_kind, r.reason FROM github_sources s JOIN unit_runs r ON r.project_id = s.project_id AND r.id = s.run_id
            WHERE s.project_id = ? AND s.issue_number = ? AND s.source_digest = ? ORDER BY s.dispatch_kind DESC LIMIT 1`,
            [project.id, issue.number, sourceDigest]);
          if (promoteInternal && existing && [1, 3].includes(existing.dispatch_kind) && existing.reason === 'run_model_call_limit') {
            mainSha ??= (await github.api.git.getRef({ ...target, ref: `heads/${config.baseBranch}` })).data.object.sha;
            await admit(entry, githubSubmission(content), { issueNumber: issue.number, digest: sourceDigest,
              retryOnBase: { runId: existing.run_id, baseSha: mainSha, ...(existing.dispatch_kind === 3 ? { unlimited: true } : {}) } }, existing.run_id);
            continue;
          }
          if (existing && (!promoteInternal || existing.dispatch_kind !== 0 || existing.reason !== 'internally_verified')) {
            if (promoteInternal && profile?.notify.issueComment) {
              const queuedResolution = profile.integration.merge === 'auto'
                && ['released', 'issue_not_reproducible', 'live_review_gate_denied', 'issue_resolution_gate_denied', 'issue_resolution_not_verified', 'decision_outcome_unknown'].includes(existing.reason ?? '')
                && await resolutions.enqueue(config, existing.run_id, issue.number, sourceDigest, workflow.revisions.workflow.revision, content.title);
              if (!queuedResolution && (existing.reason === 'issue_plan_declined' || workflow.values.workflow.closeUndeliveredIssues
                && ['issue_intake_denied', 'issue_contract_preserved', 'released', 'acceptance_invalid', 'issue_resolution_gate_denied'].includes(existing.reason ?? ''))) {
                await enqueuePlanClosure(delivery.pool, config, existing.run_id, { issue_number: issue.number, source_digest: sourceDigest }, workflow.revisions.workflow.revision);
              }
            }
            entries.push({ ...entry, reason: 'task', runId: existing.run_id }); continue;
          }
          await admit(entry, githubSubmission(content), { issueNumber: issue.number, digest: sourceDigest,
            ...(existing ? { promoteFrom: existing.run_id } : {}) });
        }
      }
      for await (const page of github.api.paginate.iterator(github.api.pulls.list, options)) {
        for (const pull of page.data) {
          const entry: Entry = { kind: 'pull', number: pull.number, title: pull.title.slice(0, 256), draft: pull.draft === true };
          const ownRun = /^autoship\/([a-f0-9-]{36})$/.exec(pull.head.ref)?.[1];
          if (ownRun && pull.head.repo?.full_name.toLowerCase() === config.repository.toLowerCase()) {
            const [managed] = await rows<{ run_id: string }>(delivery.pool, `SELECT run_id FROM external_actions
              WHERE project_id = ? AND run_id = ? AND branch = ? AND head_sha = ? AND (pr_number = ? OR pr_number IS NULL)`,
              [project.id, ownRun, pull.head.ref, pull.head.sha, pull.number]);
            if (managed) { entries.push({ ...entry, reason: 'managed_pr', runId: managed.run_id }); continue; }
          }
          const input = githubSubmission(githubContent(pull.title, pull.body));
          const sourceDigest = pullRequestDigest({ title: pull.title, body: pull.body, headSha: pull.head.sha, baseSha: pull.base.sha });
          const [existing] = await rows<{ run_id: string; status: string; reason: string | null }>(delivery.pool, `SELECT s.run_id, r.status, r.reason
            FROM github_pr_sources s JOIN unit_runs r ON r.project_id = s.project_id AND r.id = s.run_id
            WHERE s.project_id = ? AND s.pull_number = ? AND s.source_digest = ?`, [project.id, pull.number, sourceDigest]);
          if (existing) {
            if (config.enabled && existing.status === 'waiting_model_capacity' && existing.reason === 'pr_intake_denied') {
              await delivery.finalizeDeniedPull(project.id, existing.run_id, sourceDigest);
            }
            if (promoteInternal && (existing.reason === 'pr_intake_denied' && workflow.values.workflow.closeDeclinedPullRequests
              || existing.reason === 'pr_reviewed' && pull.draft && workflow.values.workflow.closeReviewedDrafts)) {
              await enqueueDeclinedPull(delivery.pool, config, existing.run_id, { pullNumber: pull.number, sourceDigest,
                headSha: pull.head.sha, baseSha: pull.base.sha, url: pull.html_url, draft: pull.draft === true }, workflow.revisions.workflow.revision);
            }
            if (promoteInternal && workflow.values.workflow.externalPullRequests && profile?.integration.merge === 'auto' && !pull.draft) {
              await delivery.queueExternalPull(config, existing.run_id);
            }
            entries.push({ ...entry, reason: 'task', runId: existing.run_id }); continue;
          }
          await admit(entry, input, {
            pullNumber: pull.number, repository: config.repository, digest: sourceDigest, headSha: pull.head.sha, baseSha: pull.base.sha, url: pull.html_url,
          });
        }
      }
      await recordGitInbox(delivery.pool, project.id, { repository: config.repository, entries });
      if (config.enabled) await github.releaseClosedScopes(config, delivery);
      await recordSyncHealth(delivery.pool, project.id, true, null);
    } catch (error) {
      const reason = error instanceof Error && /^[a-z0-9_]+$/.test(error.message) ? error.message : 'external_operation_failed';
      console.error(JSON.stringify({ event: 'project_issue_sync_failed', projectId: project.id, reason }));
      await recordSyncHealth(delivery.pool, project.id, false, reason).catch(() => undefined);
    }
  }
}
