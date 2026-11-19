import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ArtifactView, DeliveryView } from '../../../packages/contracts/src/delivery.js';
import { usesRepositoryScope } from '../../../packages/contracts/src/profile.js';
import { api, errorText } from './api.js';
import { reasonText, text } from './task-presenter.js';
import { Icon } from './icons.js';

function Code({ source }: { source: string }) {
  return <pre className="source-code"><code>{source.split('\n').map((line, i) => <span className="code-line" key={i}><span className="line-number" aria-hidden="true">{i + 1}</span><span>{line || ' '}</span></span>)}</code></pre>;
}
export function TaskInspector({ token, projectId, runId, view }: { token: string; projectId: string; runId: string; view: DeliveryView }) {
  const [codeTab, setCodeTab] = useState<'before' | 'after'>('after');
  const artifact = useQuery({ queryKey: ['artifact', projectId, runId, view.data?.artifactDigest], queryFn: () => api<ArtifactView>(token, `/projects/${projectId}/runs/${runId}/artifact`), enabled: !!view.data?.artifactDigest });
  const verification = view.data?.verification, harness = view.data?.harness;
  const workspacePath = text(harness?.workspacePath);
  const actualExecutor = text(harness?.executorId) ?? (workspacePath && view.config?.executorId === 'primary' ? 'primary' : null);
  const pullReview = view.data?.prReview;
  const declinedPull = view.data?.declinedPullCloseout;
  const issueResolution = view.data?.issueResolution;
  const compatibility = view.data?.requirementDecision;
  const externalPull = view.data?.externalPull;
  const pullReceipt = view.followups?.find(action => action.kind === 'pr_receipt' && action.status === 'confirmed')?.ref;
  const release = view.data?.release;
  const isPullRequest = !!view.pullRequestSource;
  const internal = view.config?.mode === 'live' && view.data?.configuration?.values.workflow?.delivery === 'internal';
  const profile = view.data?.profile;
  const automaticScope = profile && usesRepositoryScope(profile);
  const editable = automaticScope ? view.data?.plannedPaths : internal ? view.data?.plannedPaths ?? view.data?.profile?.scope.editable
    ?? (view.data?.fixture ? [`src/${view.data.fixture}.mjs`] : []) : view.data?.scope;
  const baselineFailed = verification?.baselineFailed ?? view.data?.baseline?.reproduced ?? false;
  const commentUrl = view.followups?.find(f => f.kind === 'pr_comment_final' && f.status === 'confirmed' && f.ref?.trim())?.ref
    ?? view.followups?.find(f => f.kind === 'pr_comment' && f.status === 'confirmed' && f.ref?.trim())?.ref
    ?? (view.data?.integration?.commentUrl?.trim() || null);
  return <aside className="result-inspector" aria-label="改动与结果">
    {declinedPull?.status && <section className="inspector-section"><h2><Icon name="shield" size={16} />PR 处置回执</h2>
      <p>{declinedPull.status === 'closed' ? '已关闭' : declinedPull.status === 'source_changed' ? 'PR 状态或版本已变化，关闭终止。' : '当前 GitHub 配置未授权关闭。'}</p>
      {declinedPull.commentUrl && <a href={declinedPull.commentUrl} target="_blank" rel="noreferrer">查看 GitHub 回复</a>}
    </section>}
    {compatibility && <section className="inspector-section"><h2><Icon name="shield" size={16} />{issueResolution?.issueUrl ? '交付前兼容性裁决' : 'AI 兼容性裁决'}</h2>
      <p>{{ as_requested: '按原要求进入规划和验收。', compatible_subset: '仅交付可兼容的要求。', preserve_contract: '维持主线既有契约。GitHub 状态以处置回执为准。',
        insufficient_evidence: '现有证据不足以决定如何兼容。' }[compatibility.outcome]}</p>
      {compatibility.clauses?.map((clause, index) => <details key={index}><summary>{clause.contract}</summary>
        <p>{clause.request} · {{ change: '待实现', already_met: '主线已满足', preserve: '保留兼容行为', unknown: '证据不足' }[clause.disposition]}</p>
        {clause.path && <p><code>{clause.path}</code> <code>{clause.quote}</code></p>}
      </details>)}
      {compatibility.coverageConfirmed === false && <p className="fine-print">{issueResolution?.issueUrl
        ? '交付前仅确认所列行为。发布后已在主线复验原需求。'
        : '已逐项复核所列行为。原 Issue 的完整覆盖待确认。'}</p>}
      <p className="fine-print">{compatibility.model} · 基线 <code>{compatibility.baseSha.slice(0, 12)}</code>
        {compatibility.relatedIssues.length > 0 && ` · 关联 ${compatibility.relatedIssues.map(issue => `#${issue.number}`).join('、')}`}</p>
      {compatibility.decisionId && <p className="fine-print">决策回执 <code>{compatibility.decisionId}</code></p>}
    </section>}
    {issueResolution?.verified && <section className="inspector-section"><h2><Icon name="shield" size={16} />主线结案回执</h2>
      <p>修复来自 <a href={issueResolution.verified.prUrl} target="_blank" rel="noreferrer">PR #{issueResolution.verified.prNumber}</a>，主线 <code>{issueResolution.verified.mainSha.slice(0, 12)}</code> 验收与回归通过。</p>
      {issueResolution.commentUrl && <p><a href={issueResolution.commentUrl} target="_blank" rel="noreferrer">GitHub 验收评论</a></p>}
      {issueResolution.issueUrl && <p><a href={issueResolution.issueUrl} target="_blank" rel="noreferrer">Issue #{issueResolution.issueNumber} 已关闭</a></p>}
    </section>}
    {isPullRequest && <section className="inspector-section pr-review-section"><div className="section-heading"><h2><Icon name="eye" size={16} />PR 自动审查</h2><span className="subtle-tag">{pullReview ? `${pullReview.findings.length} 项发现` : '等待审查'}</span></div>
      {pullReview ? <><p className="pr-review-summary">{pullReview.summary}</p><div className="pr-review-binding"><span>模型 {pullReview.model}</span><span>head <code>{pullReview.headSha.slice(0, 12)}</code></span><span>base <code>{pullReview.baseSha.slice(0, 12)}</code></span></div>
        {pullReview.findings.length ? <div className="pr-review-findings">{pullReview.findings.map((finding, index) => <article className={`pr-review-finding ${finding.severity}`} key={`${finding.path}:${finding.line}:${index}`}>
          <div className="pr-review-finding-heading"><strong>{finding.severity.toUpperCase()}</strong><code>{finding.path}{finding.line ? `:${finding.line}` : ''}</code></div><p>{finding.issue}</p><small>{finding.recommendation}</small>
        </article>)}</div> : <p className="pr-review-clean">未发现符合当前审查标准的明确问题。</p>}
        {view.pullRequestReviewAction?.status === 'confirmed' && view.pullRequestReviewAction.reviewUrl
          ? <p className="fine-print">GitHub COMMENT review <a href={view.pullRequestReviewAction.reviewUrl} target="_blank" rel="noreferrer">已发布<Icon name="external" size={11} /></a>；未批准、请求修改或合并。</p>
          : internal ? <p className="fine-print">仅内部审查，未授权写入 GitHub。</p>
          : view.data?.profile?.notify.pullRequestReview === true ? <p className="fine-print">审查绑定到上述代码版本；GitHub COMMENT review {view.pullRequestReviewAction?.status === 'unknown' ? '结果未知，正在只读对账' : '等待发布'}，不会批准、请求修改或合并。</p>
            : <p className="fine-print">审查结果绑定到上述代码版本。交付状态以独立验证、合并和发布回执为准。</p>}
      </> : <p className="empty">等待完整 diff 与模型回执；不完整改动不会显示为空审查。</p>}
    </section>}
    {externalPull && <section className="inspector-section"><h2><Icon name="shield" size={16} />外部 PR 交付</h2>
      <p>预合并树 <code>{externalPull.previewTree.slice(0, 12)}</code> · 独立验收 {verification?.runs ?? 0} 次</p>
      {view.data?.integration?.mergeSha && <p>合并提交 <code>{view.data.integration.mergeSha.slice(0, 12)}</code></p>}
      {release && <p><a href={release.url} target="_blank" rel="noreferrer">已发布 {release.tag}</a></p>}
      {pullReceipt && <p><a href={pullReceipt} target="_blank" rel="noreferrer">GitHub 交付评论</a></p>}
    </section>}
    {!isPullRequest && <section className="inspector-section"><div className="section-heading"><h2><Icon name="code" size={16} />改动产物</h2><span className="subtle-tag">{artifact.data?.files.length ?? 0} 文件</span></div>
      {editable?.length ? <div className="approved-scope"><span className="fine-print">{automaticScope ? '任务计划修改' : internal ? '内部候选修改范围' : '允许修改'}</span>{editable.map(path => <code key={path}>{path}</code>)}</div> : <p className="empty">{automaticScope ? '任务规划时自动定位文件。' : '尚未确定可修改的文件。'}</p>}
      {artifact.isError && <div className="inline-error" role="alert"><p>{errorText(artifact.error)}</p><button className="text-button" disabled={artifact.isFetching} onClick={() => void artifact.refetch()}>{artifact.isFetching ? '正在重新读取…' : '重新读取产物'}</button></div>}
      {artifact.isFetching && !artifact.data && <p className="muted">正在读取已导入产物…</p>}
      {artifact.data?.files.map(file => <div className="artifact-file" key={file.path}><div className="artifact-heading"><span><Icon name="file" size={14} />{file.path}</span></div><div className="code-tabs" aria-label="代码版本"><button aria-pressed={codeTab === 'before'} onClick={() => setCodeTab('before')}>原始代码</button><button aria-pressed={codeTab === 'after'} onClick={() => setCodeTab('after')}>Agent 改动</button></div><Code source={file[codeTab]} /></div>)}
      {!view.data?.artifactDigest && <p className="empty">还没有经过导入校验的代码产物。</p>}
      {artifact.data?.artifactDigest && <p className="fine-print">只展示已导入的固定产物，不是沙盒实时文件。<br />基线 <code>{artifact.data.baseSha?.slice(0, 12) ?? '未记录'}</code></p>}
    </section>}
    {!isPullRequest && view.data?.profile?.adapter === 'general' && <section className="inspector-section execution-identity"><h2><Icon name="file" size={16} />仓库契约与验收</h2><dl>
      <div><dt>适配器</dt><dd>通用 Go 仓库<small>{view.data.profile.repository}</small></dd></div>
      <div><dt>契约指纹</dt><dd><code>{view.data.profileDigest?.slice(0, 12) ?? '未冻结'}</code></dd></div>
      <div><dt>源码硬策略</dt><dd>{view.data.profile.sourcePolicy.module}<small>{view.data.profile.sourcePolicy.allowedImports?.length ?? 0} 个获准导入</small></dd></div>
      <div><dt>验证镜像</dt><dd><code>{view.data.profile.verification.image.replace('sha256:', '').slice(0, 12)}</code></dd></div>
      {view.data.snapshotMeta && <div><dt>冻结快照</dt><dd>{view.data.snapshotMeta.files} 文件<small>{(view.data.snapshotMeta.totalBytes / 1024).toFixed(0)} KB · {view.data.snapshotMeta.digest.slice(0, 12)}</small></dd></div>}
      {view.data.acceptance && <div><dt>独立验收</dt><dd>{view.data.acceptance.authorModel}<small>包 {view.data.acceptance.packageDir} · {view.data.acceptance.digest.slice(0, 12)}</small></dd></div>}
    </dl>
    {view.data.baseline && <div className={`verification-line ${view.data.baseline.reproduced ? 'passed' : ''}`}><Icon name={view.data.baseline.reproduced ? 'check' : 'clock'} size={15} /><div><strong>基线复现缺陷</strong><span>{view.data.baseline.reproduced ? '原始代码出现预期断言失败，验收测试由模型独立编写' : '尚未记录复现结果'}</span></div></div>}
    {!!view.data.repairCount && <p className="notice warning">已进行 {view.data.repairCount} 次有界修复{view.data.repairContext?.length ? `（${view.data.repairContext.map(r => reasonText(r.reason)).join('、')}）` : ''}，仍未通过则停止。</p>}
    </section>}
    {!isPullRequest && <section className="inspector-section"><h2><Icon name="shield" size={16} />独立验证</h2>
      <div className={`verification-line ${baselineFailed ? 'passed' : ''}`}><Icon name={baselineFailed ? 'check' : 'clock'} size={15} /><div><strong>基线复现问题</strong><span>{baselineFailed ? '原始代码出现预期断言失败' : '尚无已记录的复现结果'}</span></div></div>
      <div className={`verification-line ${verification?.passed ? 'passed' : ''}`}><Icon name={verification?.passed ? 'check' : 'clock'} size={15} /><div><strong>隔离回归与验收</strong><span>{verification?.passed ? `${verification.runs} 次独立容器验证通过` : '尚无已保存的独立验证通过回执'}</span></div></div>
      <p className="fine-print">仅展示已保存的验证证据，不采信 Agent 自述。模型审查单独判定；缺少回执不等于测试失败。</p>
    </section>}
    {!isPullRequest && internal && <section className="inspector-section"><h2><Icon name="external" size={16} />PR 与交付</h2><p className="empty">仅内部验证，未授权写入 GitHub。</p></section>}
    {!isPullRequest && !internal && <section className="inspector-section"><h2><Icon name="external" size={16} />PR 与交付</h2>{view.data?.prUrl ? <a className="pr-link" href={view.data.prUrl} target="_blank" rel="noreferrer"><span>Pull request <strong>#{view.data.prNumber}</strong></span><Icon name="external" size={15} /></a> : <p className="empty">尚未创建 Pull Request。</p>}
      {view.data?.checks?.map((check, i) => <div className="ci-check" key={i}><Icon name={check.conclusion === 'success' ? 'check' : 'clock'} size={14} />{check.url ? <a href={check.url} target="_blank" rel="noreferrer">{check.name}</a> : <span>{check.name}</span>}<small>{check.conclusion === 'success' ? '通过' : check.conclusion ?? check.status}</small></div>)}
      {view.data?.headSha && <p className="fine-print">PR 提交 <code>{view.data.headSha.slice(0, 12)}</code></p>}
      {commentUrl && <p className="fine-print">交付回执 <a href={commentUrl} target="_blank" rel="noreferrer">Issue 评论<Icon name="external" size={11} /></a></p>}
      {view.data?.profile?.adapter === 'general' && !view.data.profile.ci && <p className="notice neutral">未配置 GitHub CI；{verification?.passed === true ? '独立沙盒验证已通过' : '独立沙盒验证尚无通过记录'}。不会自动合并。</p>}
      {view.data?.integration?.merged
        ? <div className="release-boundary"><span className="state-dot succeeded" /><span>已合并 <code>{view.data.integration.mergeSha?.slice(0, 12)}</code> · {view.data.integration.method}<br />{release
          ? <small>源码版本 <a href={release.url} target="_blank" rel="noreferrer">{release.tag}<Icon name="external" size={11} /></a> 已发布</small>
          : <small>尚无已确认的 Release</small>}</span></div>
        : <div className="release-boundary"><span className="state-dot pending" /><span>{view.data?.profile?.adapter === 'general' ? view.data.profile.integration.merge === 'auto' ? '尚未合并 · 等待 CI 与授权门控' : '自动合并未启用' : '合并未接通'}</span></div>}
    </section>}
    <section className="inspector-section execution-identity"><h2><Icon name="terminal" size={16} />执行身份</h2><dl>
      <div><dt>Agent</dt><dd>{isPullRequest ? '只读 PR 审查' : text(harness?.agent) ?? view.config?.agentId ?? '未派发'}</dd></div>
      <div><dt>版本</dt><dd>{text(harness?.version) ?? '无历史回执'}</dd></div>
      {!isPullRequest && <><div><dt>执行主机</dt><dd>{actualExecutor === 'primary' ? '主执行服务器' : actualExecutor ? <code>{actualExecutor}</code> : '无执行回执'}</dd></div>
        {workspacePath && <div><dt>临时目录</dt><dd><code>{workspacePath}</code><small>不保留为长期 Git 工作区</small></dd></div>}</>}
      <div><dt>配置快照</dt><dd>{view.config ? `v${view.config.revision} · ${view.config.mode}` : '尚未冻结'}</dd></div>
      {view.routeSnapshots?.map(route => <div key={route.id}><dt>{route.role === 'coding' ? '代码路线' : '决策路线'}</dt><dd>{route.model}<small>v{route.revision} · {route.provider}</small></dd></div>)}
    </dl><p className="fine-print">实际响应模型见每次调用回执。</p></section>
  </aside>;
}
