import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { uuidSchema } from '../../../packages/contracts/src/index.js';
import { archiveRunSchema, canReplanRun, restartClosedIssueSchema, semanticExceptionInputSchema } from '../../../packages/contracts/src/recovery.js';
import type { ArchiveRunInput, RestartClosedIssueInput, SemanticExceptionInput } from '../../../packages/contracts/src/recovery.js';
import { githubContent, githubSubmission } from '../../../packages/core/src/github-source.js';
import { DomainError, submissionDigest } from '../../../packages/core/src/invariants.js';
import { GitHubAdapter } from '../../../packages/delivery/src/github.js';
import { rows } from '../../../packages/store/src/db.js';
import { DeliveryStore } from '../../../packages/store/src/delivery-store.js';
import { RunRecoveryStore } from '../../../packages/store/src/run-recovery.js';
import type { Store } from '../../../packages/store/src/store.js';

type Params = { projectId: string; runId: string };
const params = { type: 'object', additionalProperties: false, required: ['projectId', 'runId'],
  properties: { projectId: uuidSchema, runId: uuidSchema } } as const;

// Inherits single-maintainer authentication; this is run/project scoping, not
// a new customer authorization model. No actor is accepted from the request body.
export function recoveryApi(app: FastifyInstance, store: Store): void {
  const recovery = new RunRecoveryStore(store.pool);
  const delivery = new DeliveryStore(store.pool);
  const base = '/api/projects/:projectId/runs/:runId/recovery';
  // onSend also covers auth/validation errors, before route onRequest can run.
  app.addHook('onSend', async (request, reply, payload) => {
    if (request.routeOptions.url === base || request.routeOptions.url?.startsWith(`${base}/`)) {
      reply.header('Cache-Control', 'no-store');
    }
    return payload;
  });
  const options = { onRequest: async (_request: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store');
  } };
  app.get<{ Params: Params }>(base, { ...options, schema: { params } },
    async request => recovery.view(request.params.projectId, request.params.runId));
  app.post<{ Params: Params; Body: SemanticExceptionInput }>(`${base}/semantic-exception`, {
    ...options, schema: { params, body: semanticExceptionInputSchema },
  }, async request => recovery.allow(request.params.projectId, request.params.runId, request.body, request.auth!.user.id));
  app.post<{ Params: Params; Body: RestartClosedIssueInput }>(`${base}/browser-verification`, {
    ...options, schema: { params, body: restartClosedIssueSchema },
  }, async request => recovery.upgradeBrowserVerification(request.params.projectId, request.params.runId, request.body, request.auth!.user.id));
  app.post<{ Params: Params; Body: RestartClosedIssueInput }>(`${base}/browser-observations`, {
    ...options, schema: { params, body: restartClosedIssueSchema },
  }, async request => recovery.upgradeBrowserVerification(request.params.projectId, request.params.runId, request.body, request.auth!.user.id, true));
  app.post<{ Params: Params; Body: RestartClosedIssueInput }>(`${base}/retry-observation`, {
    ...options, schema: { params, body: restartClosedIssueSchema },
  }, async request => recovery.retryObservation(request.params.projectId, request.params.runId, request.body, request.auth!.user.id));
  app.post<{ Params: Params; Body: RestartClosedIssueInput }>(`${base}/retry-planning`, {
    ...options, schema: { params, body: restartClosedIssueSchema },
  }, async request => recovery.retryPlanning(request.params.projectId, request.params.runId, request.body, request.auth!.user.id));
  app.post<{ Params: Params; Body: ArchiveRunInput }>(`${base}/archive`, {
    ...options, schema: { params, body: archiveRunSchema },
  }, async request => {
    await store.archiveRun(request.params.projectId, request.params.runId, request.body.generation, request.body.archived, request.auth!.user.id);
    return { archived: request.body.archived };
  });
  app.post<{ Params: Params; Body: RestartClosedIssueInput }>(`${base}/replan`, {
    ...options, schema: { params, body: restartClosedIssueSchema },
  }, async request => {
    const { projectId, runId } = request.params;
    const { generation } = request.body;
    const run = await store.run(projectId, runId);
    const [existing] = await rows<{ runId: string }>(store.pool, `SELECT data->>'$.nextRunId' AS runId FROM audit_events
      WHERE project_id = ? AND run_id = ? AND kind = 'run.replanned' AND CAST(data->>'$.generation' AS UNSIGNED) = ? LIMIT 1`,
    [projectId, runId, generation]);
    if (existing) return existing;
    if (!canReplanRun(run) || run.workItems.find(item => item.stage === run.stage)?.generation !== generation) {
      throw new DomainError('run_replan_unavailable', 409);
    }
    const config = await delivery.config(projectId);
    if (!config?.enabled || config.mode !== 'live') throw new DomainError('run_replan_unavailable', 409);
    const [source] = await rows<{ issueNumber: number; digest: string; repository: string; baseBranch: string }>(store.pool,
      `SELECT s.issue_number AS issueNumber, s.source_digest AS digest, d.config->>'$.repository' AS repository,
        d.config->>'$.baseBranch' AS baseBranch FROM github_sources s JOIN delivery_runs d ON d.project_id = s.project_id AND d.run_id = s.run_id
        WHERE s.project_id = ? AND s.run_id = ?`, [projectId, runId]);
    if (source) {
      if (source.repository !== config.repository || source.baseBranch !== config.baseBranch) throw new DomainError('run_replan_unavailable', 409);
      const github = await GitHubAdapter.create(store.pool, config);
      const { data: issue } = await github.api.issues.get({ ...github.target(config), issue_number: source.issueNumber })
        .catch(() => { throw new DomainError('github_read_unavailable', 503); });
      if (issue.number !== source.issueNumber || issue.state !== 'open' || issue.pull_request
        || submissionDigest(githubContent(issue.title, issue.body ?? null)) !== source.digest) throw new DomainError('run_replan_issue_changed', 409);
    }
    return store.submit(projectId, request.auth!.user.id, `replan-${runId}-${generation}`, { title: run.title, body: run.body },
      source, config.revision, { runId, generation });
  });
  app.post<{ Params: Params; Body: RestartClosedIssueInput }>(`${base}/restart-closed-issue`, {
    ...options, schema: { params, body: restartClosedIssueSchema },
  }, async request => {
    const { projectId, runId } = request.params;
    const [run, config] = await Promise.all([store.run(projectId, runId), delivery.config(projectId)]);
    const [source] = await rows<{ issue_number: number; source_digest: string; pr_number: number; pr_url: string; head_sha: string; branch: string; repository: string; base_branch: string }>(store.pool,
      `SELECT s.issue_number, s.source_digest, a.pr_number, a.pr_url, a.head_sha, a.branch,
        d.config->>'$.repository' AS repository, d.config->>'$.baseBranch' AS base_branch
        FROM github_sources s JOIN external_actions a ON a.project_id = s.project_id AND a.run_id = s.run_id
        JOIN delivery_runs d ON d.project_id = s.project_id AND d.run_id = s.run_id
        WHERE s.project_id = ? AND s.run_id = ? AND s.dispatch_kind < 2 AND a.status = 'confirmed' AND a.authorization_revoked_at IS NOT NULL`, [projectId, runId]);
    if (!config?.enabled || config.mode !== 'live' || run.status !== 'cancelled' || run.reason !== 'pr_closed_without_merge'
      || run.stage !== 'observing' || run.workItems.find(item => item.stage === run.stage)?.generation !== request.body.generation
      || !source?.pr_number || source.repository !== config.repository || source.base_branch !== config.baseBranch) {
      throw new DomainError('issue_restart_unavailable', 409);
    }
    const github = await GitHubAdapter.create(store.pool, config);
    const target = github.target(config);
    const [{ data: issue }, { data: pull }] = await Promise.all([
      github.api.issues.get({ ...target, issue_number: source.issue_number }),
      github.api.pulls.get({ ...target, pull_number: source.pr_number }),
    ]).catch(() => { throw new DomainError('github_read_unavailable', 503); });
    const content = githubContent(issue.title, issue.body ?? null);
    if (issue.state !== 'open' || issue.pull_request || issue.number !== source.issue_number || submissionDigest(content) !== source.source_digest
      || pull.state !== 'closed' || pull.merged !== false || pull.number !== source.pr_number || pull.html_url !== source.pr_url
      || pull.head.sha !== source.head_sha || pull.head.ref !== source.branch || pull.head.repo?.full_name !== config.repository
      || pull.base.repo?.full_name !== config.repository || pull.base.ref !== config.baseBranch) throw new DomainError('issue_restart_unavailable', 409);
    return store.submit(projectId, request.auth!.user.id, `restart-${runId}-${request.body.generation}`, githubSubmission(content),
      { issueNumber: source.issue_number, digest: source.source_digest, restart: { runId, generation: request.body.generation } }, config.revision);
  });
}
