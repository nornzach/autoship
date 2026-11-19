import type { DeliveryData, ExecutionConfig } from '../../../packages/contracts/src/delivery.js';
import { githubContent } from '../../../packages/core/src/github-source.js';
import { submissionDigest } from '../../../packages/core/src/invariants.js';
import type { GitHubAdapter } from '../../../packages/delivery/src/github.js';
import { rows } from '../../../packages/store/src/db.js';
import type { DeliveryStore } from '../../../packages/store/src/delivery-store.js';
import { beginPlanAction, confirmPlanAction, planClosure, planComment, rejectionOutcome } from '../../../packages/store/src/plan-rejection-store.js';
import type { Claim } from '../../../packages/store/src/store.js';

export async function concludePlanRejection({ claim, config, data, delivery, github, signal }: {
  claim: Claim; config: ExecutionConfig; data: DeliveryData; delivery: DeliveryStore; github: () => Promise<GitHubAdapter>; signal: AbortSignal;
}) {
  const rejection = data.planRejection!;
  const finish = async (result: Pick<typeof rejection, 'notification' | 'commentUrl' | 'closure' | 'issueUrl'>) => {
    data.planRejection = { ...rejection, ...result };
    await delivery.advance(claim, null, data, { ...data.planRejection, outcome: rejectionOutcome(rejection) });
  };
  const workflow = data.configuration;
  if (!rejection.authority) {
    if (workflow?.values.workflow.delivery === 'internal') return finish({ notification: 'internal' });
    if (workflow?.revisions.workflow.source !== 'project' || !data.profile?.notify.issueComment) return finish({ notification: 'disabled' });
  }
  const [source] = await rows<{ issue_number: number; source_digest: string }>(delivery.pool,
    'SELECT issue_number, source_digest FROM github_sources WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
  if (!source) return finish({ notification: 'disabled' });
  const adapter = await github(), endpoint = { ...adapter.target(config), issue_number: source.issue_number };
  const percent = (value: number) => `${Number((value * 100).toFixed(4))}%`;
  const plan = rejection.kind === undefined || rejection.kind === 'plan' ? rejection : null;
  const checks = plan?.blockedBy.map(dimension => dimension === 'matches'
    ? `- Requirement and allowed source scope: ${percent(plan.matches)}, minimum ${percent(plan.matchesMin)}.`
    : `- Project plan risk check: ${percent(plan.dangerous)}, limit ${percent(plan.dangerousMax)}.`) ?? [];
  const reproduction = plan?.reproduced ? ['Independent checks reproduced the reported behavior on the base revision.'] : [];
  const marker = `<!-- autoship-plan-declined:${claim.runId} -->`;
  let message: string[];
  switch (rejection.kind) {
    case 'intake': {
      const criteria = { actionable: 'Concrete, verifiable requirement', injection: 'Risk of overriding automation rules', sensitive: 'Risk of requesting sensitive operations' };
      message = ['AutoShip evaluated the title and description and is closing this issue as not planned under the repository’s intake policy.', '',
        ...rejection.checks.map(({ criterion, value, threshold }) => `- ${criteria[criterion]}: ${percent(value)} (${criterion === 'actionable' ? 'minimum' : 'limit'} ${percent(threshold)}).`)];
      break;
    }
    case 'contract':
      message = [`AutoShip reviewed the requested changes against commit \`${rejection.baseSha}\` and decided to retain the existing behavior for the cases it could assess.`,
        ...(rejection.coverageConfirmed ? [] : ['The review could not confirm coverage of every requested case.']),
        'AutoShip is closing this issue as not planned.'];
      break;
    case 'partial':
      message = [`AutoShip released the compatible portion of this request in PR #${rejection.prNumber} at commit \`${rejection.releaseSha}\`.`,
        rejection.remainder === 'incompatible' ? 'The compatibility review identified requested behavior that conflicts with the established contract.'
          : 'The review could not verify the remaining requested behavior.',
        'AutoShip is closing the remaining request as not planned.'];
      break;
    case 'acceptance':
      message = [`AutoShip made ${rejection.authorAttempts} attempts to produce an independent acceptance test and could not get a usable baseline result.`,
        'AutoShip is closing this issue as not planned. This run produced no verified implementation.'];
      break;
    case 'coverage':
      message = ['The independent tests AutoShip could run passed on the reviewed mainline revision. The closure review returned these scores:', '',
        `- Requirement coverage: ${percent(rejection.matches)} (minimum ${percent(rejection.matchesMin)}).`,
        `- Risk of an unresolved requirement: ${percent(rejection.dangerous)} (limit ${percent(rejection.dangerousMax)}).`, '',
        'AutoShip is closing this issue as not planned because it could not verify the original request in full.'];
      break;
    default:
      message = ['AutoShip completed its review of the proposed fix.', ...reproduction, '', ...checks, '',
        'The review returned scores only.',
        'AutoShip is closing this issue as not planned because the proposal did not meet the project’s review criteria. The reported behavior has no verified fix from this run.'];
  }
  const body = [...message, '', marker].join('\n');
  const previousBody = plan ? ['AutoShip completed its review of the proposed fix and will not ship this proposal.', ...reproduction,
    '', ...checks, '', 'The review returned scores without identifying a specific offending edit. The issue remains open.', '', marker].join('\n') : null;
  const sourceFresh = async () => {
    try {
      await adapter.assertSourceFresh(config, claim, delivery);
      if (rejection.kind === 'contract') {
        const { data: head } = await adapter.api.git.getRef({ ...adapter.target(config), ref: `heads/${config.baseBranch}` });
        if (head.object.sha !== rejection.baseSha) {
          const { files } = await adapter.snapshot(config, data.profile, head.object.sha);
          const clauses = data.requirementDecision?.clauses ?? [];
          if (!clauses.length || clauses.some(({ path, quote }) => !quote || !files[path]?.includes(quote))) return false;
        }
      }
      return true;
    }
    catch (error) { if (error instanceof Error && error.message === 'source_revision_changed') return false; throw error; }
  };
  const [existing] = await planComment(delivery.pool, claim, source);
  let commentUrl: string;
  if (existing) {
    if (existing.run_id !== claim.runId) return finish({ notification: 'disabled' });
    if (existing.ref) commentUrl = existing.ref;
    else {
      const comments = await adapter.api.paginate(adapter.api.issues.listComments, { ...endpoint, per_page: 100 });
      const matched = comments.filter(comment => comment.user?.id === Number(existing.actor_id) && [body, previousBody].includes(comment.body ?? ''));
      if (matched.length !== 1) throw new Error('issue_plan_comment_unknown');
      commentUrl = matched[0]!.html_url;
      await confirmPlanAction(delivery.pool, claim, 'comment', commentUrl);
    }
  } else {
    const actor = await adapter.authenticatedActor();
    if (!await sourceFresh()) return finish({ notification: 'source_changed' });
    signal.throwIfAborted();
    const result = await beginPlanAction(delivery.pool, claim, config, source, 'comment', body, actor);
    if (result === 'disabled') return finish({ notification: 'disabled' });
    if (result === 'exists') throw new Error('issue_plan_comment_unknown');
    signal.throwIfAborted();
    const { data: comment } = await adapter.api.issues.createComment({ ...endpoint, body }).catch(() => { throw new Error('issue_plan_comment_unknown'); });
    if (comment.user?.id !== actor || comment.body !== body) throw new Error('issue_plan_comment_unknown');
    commentUrl = comment.html_url;
    await confirmPlanAction(delivery.pool, claim, 'comment', commentUrl);
  }
  const [existingClosure] = await planClosure(delivery.pool, claim);
  if (existingClosure?.ref) return finish({ notification: 'posted', commentUrl, closure: 'not_planned', issueUrl: existingClosure.ref });
  if (!existingClosure) {
    const actor = await adapter.authenticatedActor();
    if (!await sourceFresh()) return finish({ notification: 'posted', commentUrl, closure: 'source_changed' });
    signal.throwIfAborted();
    const result = await beginPlanAction(delivery.pool, claim, config, source, 'close', commentUrl, actor);
    if (result === 'disabled') return finish({ notification: 'posted', commentUrl, closure: 'authority_changed' });
    if (result === 'exists') throw new Error('issue_plan_close_unknown');
    signal.throwIfAborted();
    await adapter.api.issues.update({ ...endpoint, state: 'closed', state_reason: 'not_planned' }).catch(() => { throw new Error('issue_plan_close_unknown'); });
  }
  const { data: remote } = await adapter.api.issues.get(endpoint).catch(() => { throw new Error('issue_plan_close_unknown'); });
  if (remote.pull_request || remote.state !== 'closed' || remote.state_reason !== 'not_planned'
    || submissionDigest(githubContent(remote.title, remote.body ?? null)) !== source.source_digest) throw new Error('issue_plan_close_unknown');
  await confirmPlanAction(delivery.pool, claim, 'close', remote.html_url);
  await finish({ notification: 'posted', commentUrl, closure: 'not_planned', issueUrl: remote.html_url });
}
