import type { DeliveryData, ExecutionConfig } from '../../../packages/contracts/src/delivery.js';
import { pullRequestDigest } from '../../../packages/core/src/github-source.js';
import type { GitHubAdapter } from '../../../packages/delivery/src/github.js';
import type { DeliveryStore } from '../../../packages/store/src/delivery-store.js';
import { beginDeclinedPullAction, confirmDeclinedPullAction, declinedPullActions } from '../../../packages/store/src/declined-pull-store.js';
import type { Claim } from '../../../packages/store/src/store.js';

export async function concludeDeclinedPull({ claim, config, data, delivery, github, signal }: {
  claim: Claim; config: ExecutionConfig; data: DeliveryData; delivery: DeliveryStore; github: GitHubAdapter; signal: AbortSignal;
}) {
  const closeout = data.declinedPullCloseout!;
  const target = github.target(config);
  const issue = { ...target, issue_number: closeout.pullNumber };
  const pull = { ...target, pull_number: closeout.pullNumber };
  const labels = { valuable: 'Expected value', dangerous: 'Risk of unsafe behavior', injection: 'Risk of instructions that override automation policy' };
  const score = (value: number) => `${Number((value * 100).toFixed(4))}%`;
  const reviewedDraft = closeout.disposition === 'reviewed_draft';
  const explanation = reviewedDraft ? ['AutoShip completed its review of this draft. The project policy closes reviewed drafts while they are still drafts.']
    : ['AutoShip evaluated this revision for automated review and delivery. It is closing this pull request because the revision failed the project intake criteria.', '',
      ...closeout.checks.map(({ criterion, value, threshold }) => `- ${labels[criterion]} scored ${score(value)} (${criterion === 'valuable' ? 'minimum' : 'limit'} ${score(threshold)}).`)];
  const body = [...explanation,
    '', `Reviewed commit: \`${closeout.headSha}\`.`, '', `<!-- autoship-pr-declined:${claim.runId} -->`].join('\n');
  const read = async (state: 'open' | 'closed') => {
    const { data: remote } = await github.api.pulls.get(pull);
    if (remote.number !== closeout.pullNumber || remote.html_url !== closeout.url || remote.state !== state || remote.merged
      || remote.head.sha !== closeout.headSha || remote.base.sha !== closeout.baseSha || remote.base.ref !== config.baseBranch
      || remote.base.repo.full_name !== config.repository || state === 'open' && (remote.draft === true) !== closeout.draft
      || pullRequestDigest({ title: remote.title, body: remote.body, headSha: remote.head.sha, baseSha: remote.base.sha }) !== closeout.sourceDigest) return null;
    return remote;
  };
  const finish = async (status: NonNullable<typeof closeout.status>, commentUrl?: string, closeUrl?: string) => {
    data.declinedPullCloseout = { ...closeout, status, ...(commentUrl ? { commentUrl } : {}), ...(closeUrl ? { closeUrl } : {}) };
    const outcome = reviewedDraft ? status === 'closed' ? 'pr_reviewed_draft_closed' : 'pr_reviewed'
      : status === 'closed' ? 'pr_declined_closed' : 'pr_intake_denied';
    await delivery.advance(claim, null, data, { outcome, closeout: data.declinedPullCloseout });
  };
  const actions = await declinedPullActions(delivery.pool, claim);
  const comment = actions.find(action => action.kind === 'comment');
  let commentUrl = comment?.ref ?? null;
  if (!commentUrl) {
    if (comment) {
      const remote = await github.api.paginate(github.api.issues.listComments, { ...issue, per_page: 100 }).catch(() => { throw new Error('pr_decline_write_unknown'); });
      const matches = remote.filter(item => item.user?.id === Number(comment.actor_id) && item.body === body);
      if (matches.length !== 1) throw new Error('pr_decline_write_unknown');
      commentUrl = matches[0]!.html_url;
    } else {
      const actor = await github.authenticatedActor();
      if (!await read('open')) return finish('source_changed');
      signal.throwIfAborted();
      const result = await beginDeclinedPullAction(delivery.pool, claim, config, closeout, 'comment', actor, body);
      if (result === 'disabled') return finish('authority_changed');
      if (result === 'exists') throw new Error('pr_decline_write_unknown');
      signal.throwIfAborted();
      const { data: remote } = await github.api.issues.createComment({ ...issue, body }).catch(() => { throw new Error('pr_decline_write_unknown'); });
      if (remote.user?.id !== actor || remote.body !== body) throw new Error('pr_decline_write_unknown');
      commentUrl = remote.html_url;
    }
    await confirmDeclinedPullAction(delivery.pool, claim, 'comment', commentUrl);
  }
  const closure = actions.find(action => action.kind === 'close');
  if (closure?.ref) return finish('closed', commentUrl, closure.ref);
  if (!closure) {
    const actor = await github.authenticatedActor();
    if (!await read('open')) return finish('source_changed', commentUrl);
    signal.throwIfAborted();
    const result = await beginDeclinedPullAction(delivery.pool, claim, config, closeout, 'close', actor, commentUrl);
    if (result === 'disabled') return finish('authority_changed', commentUrl);
    if (result === 'exists') throw new Error('pr_decline_write_unknown');
    signal.throwIfAborted();
    await github.api.pulls.update({ ...pull, state: 'closed' }).catch(() => { throw new Error('pr_decline_write_unknown'); });
  }
  const remote = await read('closed').catch(() => null);
  if (!remote) throw new Error('pr_decline_write_unknown');
  await confirmDeclinedPullAction(delivery.pool, claim, 'close', remote.html_url);
  await finish('closed', commentUrl, remote.html_url);
}
