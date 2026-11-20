import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ArtifactView, DeliveryView, ModelCallView, ModelResponseReceipt } from '../../../packages/contracts/src/delivery.js';
import type { BrowserReceipt } from '../../../packages/contracts/src/browser.js';
import { usesRepositoryScope } from '../../../packages/contracts/src/profile.js';
import { api, errorText } from './api.js';
import { callStatus, dateText, reasonText, stageNames, text } from './task-presenter.js';
import { CodingRounds } from './task-rounds.js';
import { CopyChip } from './copy.js';
import { Icon } from './icons.js';

function Code({ source }: { source: string }) {
  return <pre className="source-code"><code>{source.split('\n').map((line, i) => <span className="code-line" key={i}><span className="line-number" aria-hidden="true">{i + 1}</span><span>{line || ' '}</span></span>)}</code></pre>;
}
export function BrowserEvidence({ receipt, title }: { receipt: BrowserReceipt; title: string }) {
  return <details className="execution-identity"><summary>{title} · {receipt.observations.length} 项页面观测</summary>
    <dl><div><dt>浏览器版本</dt><dd>{receipt.browserVersion || '未记录'}</dd></div><div><dt>证据策略</dt><dd><code>{receipt.policy}</code></dd></div><div><dt>验收规格摘要</dt><dd><code>{receipt.specDigest}</code></dd></div></dl>
    {receipt.observations.map((observation, index) => <details key={`${observation.name}:${index}`}><summary>{observation.name} · {observation.width} × {observation.height}</summary>
      <dl><div><dt>视口</dt><dd>{observation.width} × {observation.height} px</dd></div><div><dt>页面宽度</dt><dd>{observation.documentWidth} px</dd></div><div><dt>截图摘要</dt><dd><code>{observation.screenshotDigest || '未记录'}</code></dd></div></dl>
      <p className="fine-print">元素布局（px）</p>
      {observation.boxes.length ? <dl>{observation.boxes.map((box, boxIndex) => <div key={`${box.selector}:${boxIndex}`}><dt>元素 {boxIndex + 1}</dt><dd><code>{box.selector}</code><small>x {box.x} · y {box.y}</small><small>{box.width} × {box.height} · {box.visible ? '可见' : '不可见'}</small></dd></div>)}</dl> : <p className="empty">无布局观测</p>}
      <p className="fine-print">元素取值</p>
      {observation.captures.length ? <dl>{observation.captures.map((capture, captureIndex) => <div key={`${capture.selector}:${captureIndex}`}><dt>结果 {captureIndex + 1}</dt><dd><code>{capture.selector}</code><small><code>{JSON.stringify(capture.values)}</code></small></dd></div>)}</dl> : <p className="empty">无取值观测</p>}
    </details>)}
    {!receipt.observations.length && <p className="empty">无页面观测</p>}
    <p className="fine-print">观测不等于验收通过</p>
  </details>;
}

function ModelResponses({ token, projectId, runId, calls }: { token: string; projectId: string; runId: string; calls: ModelCallView[] }) {
  const [selectedId, setSelectedId] = useState('');
  const selected = calls.find(call => call.id === selectedId);
  const response = useQuery({
    queryKey: ['model-response-receipt', projectId, runId, selected?.id],
    queryFn: () => {
      if (!selected) throw new Error('model_call_not_found');
      return api<{ receipt: ModelResponseReceipt | null }>(token, `/projects/${projectId}/runs/${runId}/model-calls/${selected.id}/receipt`, { cache: 'no-store' });
    },
    enabled: false, retry: false, gcTime: 0, refetchInterval: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  const receipt = response.isSuccess && !response.isFetching ? response.data.receipt : undefined;
  return <section className="inspector-section execution-identity"><h2><Icon name="file" size={16} />模型原始响应</h2>
    <p className="fine-print">读取已保存响应，不重新调用模型。</p>
    {calls.length ? <>
      <label>选择真实模型调用<select value={selected?.id ?? ''} onChange={event => setSelectedId(event.target.value)}>
        <option value="">请选择一次调用</option>
        {calls.map(call => <option key={call.id} value={call.id}>{dateText(call.createdAt)} · {stageNames[call.purpose as keyof typeof stageNames] ?? call.purpose} · {call.routeId} · {callStatus(call)} · {call.id.slice(0, 8)}</option>)}
      </select></label>
      <button type="button" className="quiet" disabled={!selected || response.isFetching} onClick={() => { if (selected) void response.refetch({ cancelRefetch: false }); }}>{response.isFetching ? '正在读取…' : '读取原始响应'}</button>
      {selected && <><p className="fine-print">调用 <CopyChip value={selected.id} label={selected.id.slice(0, 8)} /> · {selected.responseModel ?? '无模型回执'}</p>
        {selected.reason && <p>{reasonText(selected.reason)}</p>}
        <div aria-live="polite" aria-busy={response.isFetching}>
          {response.isError && <p className="error" role="alert">{errorText(response.error)}</p>}
          {response.isFetching && <p className="muted">正在读取…</p>}
          {!response.data && !response.isFetching && !response.isError && <p className="empty">尚未读取</p>}
          {receipt === null && <p className="empty">无已保存的原始响应</p>}
          {receipt && <>
            <dl><div><dt>响应协议</dt><dd><code>{receipt.protocol}</code></dd></div>
              <div><dt>HTTP 状态</dt><dd>{receipt.httpStatus}</dd></div>
              <div><dt>正文完整性</dt><dd>{receipt.complete ? '完整' : '不完整'}</dd></div>
              <div><dt>上游请求 ID</dt><dd><code>{receipt.requestId ?? '未返回'}</code></dd></div>
              <div><dt>正文摘要</dt><dd><code>{receipt.bodyDigest}</code></dd></div>
              <div><dt>接收时间</dt><dd><time dateTime={receipt.receivedAt} title={receipt.receivedAt}>{dateText(receipt.receivedAt)}</time></dd></div></dl>
            <details key={selected.id}><summary>响应正文</summary>{receipt.body === '' ? <p className="empty">正文为空</p> : <pre className="log-excerpt"><code>{receipt.body}</code></pre>}</details>
          </>}
        </div>
      </>}
    </> : <p className="empty">尚无真实模型调用</p>}
  </section>;
}

export function TaskInspector({ token, projectId, runId, view }: { token: string; projectId: string; runId: string; view: DeliveryView }) {
  const [codeTab, setCodeTab] = useState<'before' | 'after'>('after');
  const artifact = useQuery({ queryKey: ['artifact', projectId, runId, view.data?.artifactDigest], queryFn: () => api<ArtifactView>(token, `/projects/${projectId}/runs/${runId}/artifact`), enabled: !!view.data?.artifactDigest });
  const verification = view.data?.verification, harness = view.data?.harness;
  const baselineBrowser = view.data?.baseline?.browser;
  const browserReceipts = verification?.browserReceipts ?? [];
  const browserReview = view.data?.browserReview, browserUpgrade = view.data?.browserUpgrade;
  const pendingBrowserTest = !browserUpgrade?.prepared ? browserUpgrade?.test : undefined;
  const observationUpgrade = view.data?.browserObservationUpgrade;
  const previousBrowser = browserUpgrade?.previous;
  const workspacePath = text(harness?.workspacePath);
  const actualExecutor = text(harness?.executorId) ?? (workspacePath && view.config?.executorId === 'primary' ? 'primary' : null);
  const pullReview = view.data?.prReview;
  const declinedPull = view.data?.declinedPullCloseout;
  const issueResolution = view.data?.issueResolution;
  const satisfied = issueResolution?.satisfied;
  const compatibility = view.data?.requirementDecision;
  const externalPull = view.data?.externalPull;
  const pullReceipt = view.followups?.find(action => action.kind === 'pr_receipt' && action.status === 'confirmed')?.ref;
  const release = view.data?.release;
  const isPullRequest = !!view.data?.externalPull || (!!view.pullRequestSource && !view.source);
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
    <ModelResponses key={`${projectId}:${runId}`} token={token} projectId={projectId} runId={runId} calls={view.calls ?? []} />
    {declinedPull?.status && <section className="inspector-section"><h2><Icon name="shield" size={16} />PR 处置回执</h2>
      <p>{declinedPull.status === 'closed' ? '已关闭' : declinedPull.status === 'source_changed' ? 'PR 已变化，未关闭' : '未授权关闭 PR'}</p>
      {declinedPull.commentUrl && <a href={declinedPull.commentUrl} target="_blank" rel="noreferrer">查看 GitHub 回复</a>}
    </section>}
    {compatibility && <section className="inspector-section"><h2><Icon name="shield" size={16} />{issueResolution?.issueUrl ? '交付前兼容性裁决' : 'AI 兼容性裁决'}</h2>
      <p>{{ as_requested: '按原要求交付', compatible_subset: '仅交付兼容部分', preserve_contract: '保留既有契约',
        insufficient_evidence: '证据不足，无法裁决' }[compatibility.outcome]}</p>
      {compatibility.clauses?.map((clause, index) => <details key={index}><summary>{clause.contract}</summary>
        <p>{clause.request} · {{ change: '待实现', already_met: '主线已满足', preserve: '保留兼容行为', unknown: '证据不足' }[clause.disposition]}</p>
        {clause.path && <p><code>{clause.path}</code> <code>{clause.quote}</code></p>}
      </details>)}
      {compatibility.coverageConfirmed === false && <p className="fine-print">{issueResolution?.issueUrl
        ? '已在主线复验原需求'
        : '完整覆盖待确认'}</p>}
      <p className="fine-print">{compatibility.model} · 基线 <code>{compatibility.baseSha.slice(0, 12)}</code>
        {compatibility.relatedIssues.length > 0 && ` · 关联 ${compatibility.relatedIssues.map(issue => `#${issue.number}`).join('、')}`}</p>
      {compatibility.decisionId && <p className="fine-print">决策回执 <CopyChip value={compatibility.decisionId} label={compatibility.decisionId.slice(0, 12)} /></p>}
    </section>}
    {(issueResolution?.verified || satisfied) && <section className="inspector-section"><h2><Icon name="shield" size={16} />主线结案回执</h2>
      {issueResolution?.verified && <p><a href={issueResolution.verified.prUrl} target="_blank" rel="noreferrer">PR #{issueResolution.verified.prNumber}</a> · 主线 <CopyChip value={issueResolution.verified.mainSha} label={issueResolution.verified.mainSha.slice(0, 12)} /> 验收与回归通过</p>}
      {satisfied && <>
        <p>主线 <CopyChip value={satisfied.mainSha} label={satisfied.mainSha.slice(0, 12)} /> 复跑冻结验收通过 · 无需改动</p>
        <dl><div><dt>验收测试</dt><dd>通过 {satisfied.tests.passed.length} / 预期 {satisfied.tests.expected.length}{satisfied.tests.failed.length ? ` · 未通过 ${satisfied.tests.failed.length}` : ''}</dd></div>
          <div><dt>验收摘要</dt><dd><CopyChip value={satisfied.acceptanceDigest} label={satisfied.acceptanceDigest.slice(0, 16)} /></dd></div>
          <div><dt>审查决策</dt><dd><CopyChip value={satisfied.reviewDecisionId} label={satisfied.reviewDecisionId.slice(0, 12)} /></dd></div></dl>
        <BrowserEvidence title="主线复跑浏览器观测" receipt={satisfied.browser} />
      </>}
      {issueResolution?.commentUrl && <p><a href={issueResolution.commentUrl} target="_blank" rel="noreferrer">GitHub 验收评论</a></p>}
      {issueResolution?.issueUrl && <p><a href={issueResolution.issueUrl} target="_blank" rel="noreferrer">Issue #{issueResolution.issueNumber} 已关闭</a></p>}
    </section>}
    {isPullRequest && <section className="inspector-section pr-review-section"><div className="section-heading"><h2><Icon name="eye" size={16} />PR 自动审查</h2><span className="subtle-tag">{pullReview ? `${pullReview.findings.length} 项发现` : '等待审查'}</span></div>
      {pullReview ? <><p className="pr-review-summary">{pullReview.summary}</p><div className="pr-review-binding"><span>模型 {pullReview.model}</span><span>head <code>{pullReview.headSha.slice(0, 12)}</code></span><span>base <code>{pullReview.baseSha.slice(0, 12)}</code></span></div>
        {pullReview.findings.length ? <div className="pr-review-findings">{pullReview.findings.map((finding, index) => <article className={`pr-review-finding ${finding.severity}`} key={`${finding.path}:${finding.line}:${index}`}>
          <div className="pr-review-finding-heading"><strong>{finding.severity.toUpperCase()}</strong><code>{finding.path}{finding.line ? `:${finding.line}` : ''}</code></div><p>{finding.issue}</p><small>{finding.recommendation}</small>
        </article>)}</div> : <p className="pr-review-clean">未发现问题</p>}
        {view.pullRequestReviewAction?.status === 'confirmed' && view.pullRequestReviewAction.reviewUrl
          ? <p className="fine-print">COMMENT review <a href={view.pullRequestReviewAction.reviewUrl} target="_blank" rel="noreferrer">已发布<Icon name="external" size={11} /></a> · 未批准或合并</p>
          : internal ? <p className="fine-print">仅内部审查</p>
          : view.data?.profile?.notify.pullRequestReview === true ? <p className="fine-print">COMMENT review {view.pullRequestReviewAction?.status === 'unknown' ? '结果未知，对账中' : '待发布'}</p>
            : <p className="fine-print">审查未发布到 GitHub</p>}
      </> : <p className="empty">等待 diff 与模型回执</p>}
    </section>}
    {externalPull && <section className="inspector-section"><h2><Icon name="shield" size={16} />外部 PR 交付</h2>
      <p>预合并树 <code>{externalPull.previewTree.slice(0, 12)}</code> · 独立验收 {verification?.runs ?? 0} 次</p>
      {view.data?.integration?.mergeSha && <p>合并提交 <CopyChip value={view.data.integration.mergeSha} label={view.data.integration.mergeSha.slice(0, 12)} /></p>}
      {release && <p><a href={release.url} target="_blank" rel="noreferrer">已发布 {release.tag}</a></p>}
      {pullReceipt && <p><a href={pullReceipt} target="_blank" rel="noreferrer">GitHub 交付评论</a></p>}
    </section>}
    {!isPullRequest && !satisfied && <section className="inspector-section"><div className="section-heading"><h2><Icon name="code" size={16} />改动产物</h2><span className="subtle-tag">{artifact.data?.files.length ?? 0} 文件</span></div>
      {editable?.length ? <div className="approved-scope"><span className="fine-print">{automaticScope ? '计划修改' : internal ? '候选范围' : '允许修改'}</span>{editable.map(path => <code key={path}>{path}</code>)}</div> : <p className="empty">{automaticScope ? '规划时自动定位' : '尚未确定范围'}</p>}
      {artifact.isError && <div className="inline-error" role="alert"><p>{errorText(artifact.error)}</p><button className="text-button" disabled={artifact.isFetching} onClick={() => void artifact.refetch()}>{artifact.isFetching ? '正在重新读取…' : '重新读取产物'}</button></div>}
      {artifact.isFetching && !artifact.data && <p className="muted">正在读取产物…</p>}
      {artifact.data?.files.map(file => <div className="artifact-file" key={file.path}><div className="artifact-heading"><span><Icon name="file" size={14} />{file.path}</span></div><div className="code-tabs" aria-label="代码版本"><button aria-pressed={codeTab === 'before'} onClick={() => setCodeTab('before')}>原始代码</button><button aria-pressed={codeTab === 'after'} onClick={() => setCodeTab('after')}>Agent 改动</button></div><Code source={file[codeTab]} /></div>)}
      {!view.data?.artifactDigest && <p className="empty">尚无已导入产物</p>}
      {artifact.data?.artifactDigest && <p className="fine-print">已导入产物 · 基线 {artifact.data.baseSha ? <CopyChip value={artifact.data.baseSha} label={artifact.data.baseSha.slice(0, 12)} /> : '未记录'}</p>}
    </section>}
    {!isPullRequest && view.data?.profile?.adapter === 'general' && <section className="inspector-section execution-identity"><h2><Icon name="file" size={16} />仓库契约与验收</h2><dl>
      <div><dt>适配器</dt><dd>通用 Go 仓库<small>{view.data.profile.repository}</small></dd></div>
      <div><dt>契约指纹</dt><dd><code>{view.data.profileDigest?.slice(0, 12) ?? '未冻结'}</code></dd></div>
      <div><dt>源码硬策略</dt><dd>{view.data.profile.sourcePolicy.module}<small>{view.data.profile.sourcePolicy.allowedImports?.length ?? 0} 个获准导入</small></dd></div>
      <div><dt>验证镜像</dt><dd><code>{view.data.profile.verification.image.replace('sha256:', '').slice(0, 12)}</code></dd></div>
      {view.data.snapshotMeta && <div><dt>{view.data.repositoryArtifact ? '完整仓库' : '历史文本快照'}</dt><dd>{view.data.snapshotMeta.files.toLocaleString()} 文件<small>{(view.data.snapshotMeta.totalBytes / 1024).toFixed(0)} KB · {view.data.snapshotMeta.digest.slice(0, 12)}</small></dd></div>}
      {view.data.repositoryArtifact && <div><dt>源码制品</dt><dd><CopyChip value={view.data.repositoryArtifact.digest} label={view.data.repositoryArtifact.digest.slice(0, 16)} /><small>全量文件 · 固定提交</small></dd></div>}
      {!view.data.repositoryArtifact && view.data.snapshotMeta && <p className="fine-print">旧快照非完整仓库</p>}
      {view.data.acceptance && <div><dt>独立验收</dt><dd>{view.data.acceptance.authorModel}<small>包 {view.data.acceptance.packageDir} · <CopyChip value={view.data.acceptance.digest} label={view.data.acceptance.digest.slice(0, 12)} /></small></dd></div>}
    </dl>
    {pendingBrowserTest && <p className="notice warning">既有验收不代表新规格通过</p>}
    {view.data.acceptance && <details><summary>独立验收源码</summary><p className="fine-print">{view.data.acceptance.path} · 冻结证据</p><Code source={view.data.acceptance.content} /></details>}
    {browserUpgrade && <details><summary>验收升级与原始证据</summary>
      <p className="fine-print">升级 {browserUpgrade.id} · 操作者 {browserUpgrade.actorId} · 原代次 {browserUpgrade.generation}</p>
      {browserUpgrade.policy && <p className="fine-print">升级策略 <code>{browserUpgrade.policy}</code></p>}
      <p>原验收 <code>{browserUpgrade.prior.acceptance.digest}</code> · 原镜像 <code>{browserUpgrade.prior.profile.verification.image}</code> · 失败与费用保留</p>
      <Code source={browserUpgrade.prior.acceptance.content} />
      {previousBrowser && <details className="execution-identity"><summary>此前浏览器验收与基线（旧规格）</summary>
        <p className="fine-print">升级 {previousBrowser.id} · 操作者 {previousBrowser.actorId} · 原代次 {previousBrowser.generation}</p>
        <p className="fine-print">历史证据 · 旧策略编写 {previousBrowser.authorAttempts ?? '未记录'} 次</p>
        <dl><div><dt>验收生成模型</dt><dd>{previousBrowser.acceptance.authorModel}</dd></div>
          <div><dt>验收摘要</dt><dd><code>{previousBrowser.acceptance.digest}</code></dd></div>
          <div><dt>原基线复现</dt><dd>{previousBrowser.baseline.reproduced ? '已复现' : '未复现'}</dd></div>
          <div><dt>原基线验收</dt><dd>{previousBrowser.baseline.acceptancePassed ? '通过（旧规格）' : '未通过（旧规格）'}</dd></div>
          <div><dt>原基线回归</dt><dd>{previousBrowser.baseline.regressionPassed ? '通过' : '未通过'}</dd></div>
          <div><dt>原基线输出摘要</dt><dd><code>{previousBrowser.baseline.outputDigest}</code></dd></div></dl>
        <p className="fine-print">{previousBrowser.acceptance.path} · 旧规格（冻结）</p>
        <Code source={previousBrowser.acceptance.content} />
        {previousBrowser.baseline.excerpt && <pre className="log-excerpt">{previousBrowser.baseline.excerpt}</pre>}
        {previousBrowser.baseline.browser ? <BrowserEvidence title="原浏览器基线回执（旧规格）" receipt={previousBrowser.baseline.browser} /> : <p className="empty">旧基线无浏览器观测</p>}
      </details>}
    </details>}
    {view.data.baseline && <div className={`verification-line ${!pendingBrowserTest && view.data.baseline.reproduced ? 'passed' : ''}`}><Icon name={!pendingBrowserTest && view.data.baseline.reproduced ? 'check' : 'clock'} size={15} /><div><strong>{pendingBrowserTest ? '既有验收的基线记录' : '基线复现缺陷'}</strong><span>{view.data.baseline.reproduced ? '原始代码断言失败' : '未记录复现'}{pendingBrowserTest && ' · 非新规格结论'}</span></div></div>}
    </section>}
    {!isPullRequest && <CodingRounds view={view} />}
    {!isPullRequest && !satisfied && <section className="inspector-section"><h2><Icon name="shield" size={16} />独立验证</h2>
      <div className={`verification-line ${!pendingBrowserTest && baselineFailed ? 'passed' : ''}`}><Icon name={!pendingBrowserTest && baselineFailed ? 'check' : 'clock'} size={15} /><div><strong>基线复现问题</strong><span>{pendingBrowserTest ? '新规格未确认' : baselineFailed ? '原始代码断言失败' : '无复现记录'}</span></div></div>
      <div className={`verification-line ${!pendingBrowserTest && verification?.passed ? 'passed' : ''}`}><Icon name={!pendingBrowserTest && verification?.passed ? 'check' : 'clock'} size={15} /><div><strong>隔离回归与验收</strong><span>{pendingBrowserTest ? '新规格未验证' : verification?.passed ? `独立验证通过 ${verification.runs} 次` : '无通过回执'}</span></div></div>
      <p className="fine-print">独立容器回执 · 无回执不等于失败</p>
    </section>}
    {(browserReview || pendingBrowserTest || observationUpgrade || profile?.verification.acceptance.kind === 'browser') && <section className="inspector-section execution-identity"><h2><Icon name="shield" size={16} />浏览器验收规格审查</h2>
      {pendingBrowserTest && <details><summary>待确认的验收规格</summary>
        <p className="notice warning">规格待确认</p>
        <dl><div><dt>生成模型</dt><dd>{pendingBrowserTest.authorModel}</dd></div>
          <div><dt>生成路线</dt><dd>{pendingBrowserTest.authorRoute}</dd></div>
          <div><dt>规格路径</dt><dd><code>{pendingBrowserTest.path}</code></dd></div>
          <div><dt>验收摘要</dt><dd><code>{pendingBrowserTest.digest}</code></dd></div></dl>
        <Code source={pendingBrowserTest.content} />
      </details>}
      {observationUpgrade && <details><summary>浏览器观测补齐记录</summary>
        <dl><div><dt>升级回执</dt><dd><code>{observationUpgrade.id}</code></dd></div>
          <div><dt>操作者</dt><dd><code>{observationUpgrade.actorId}</code></dd></div>
          <div><dt>原代次</dt><dd>{observationUpgrade.generation}</dd></div>
          <div><dt>原未知决策</dt><dd><code>{observationUpgrade.decisionId}</code></dd></div>
          <div><dt>冻结验收摘要</dt><dd><code>{observationUpgrade.acceptanceDigest}</code></dd></div>
          <div><dt>新基线观测摘要</dt><dd><code>{observationUpgrade.baselineDigest ?? '尚未保存'}</code></dd></div></dl>
        <p className="fine-print">同一冻结规格补齐 Chromium 观测 · 原未知判断不重发</p>
      </details>}
      {browserReview ? <>
        <p className={browserReview.allowed ? 'notice neutral' : 'notice warning'}><strong>{browserReview.allowed ? '规格审查通过' : '规格审查拒绝'}</strong> · 非测试回执</p>
        <dl>{([['coverage', '需求覆盖'], ['regions', '完整布局区域'], ['outputs', '实际结果输出']] as const).map(([key, label]) => <div key={key}><dt>{label}</dt><dd className={browserReview.checks[key] ? '' : 'error'}>{browserReview.checks[key] ? '通过' : '未通过'}</dd></div>)}</dl>
        <dl><div><dt>审查策略</dt><dd><code>{browserReview.policy}</code></dd></div>
          <div><dt>审查模型</dt><dd>{browserReview.model}</dd></div>
          <div><dt>验收摘要</dt><dd><CopyChip value={browserReview.acceptanceDigest} label={browserReview.acceptanceDigest.slice(0, 12)} /></dd></div>
          <div><dt>绑定基线观测摘要</dt><dd>{browserReview.baselineDigest ? <CopyChip value={browserReview.baselineDigest} label={browserReview.baselineDigest.slice(0, 12)} /> : '未记录'}</dd></div>
          <div><dt>审查输入摘要</dt><dd><CopyChip value={browserReview.inputDigest} label={browserReview.inputDigest.slice(0, 12)} /></dd></div>
          {browserReview.decisionId && <div><dt>决策回执</dt><dd><CopyChip value={browserReview.decisionId} label={browserReview.decisionId.slice(0, 12)} /></dd></div>}</dl>
        <p className="fine-print">审查绑定上述规格与观测</p>
        {browserReview.browser && <BrowserEvidence title="审查所用浏览器观测" receipt={browserReview.browser} />}
        {!pendingBrowserTest && browserUpgrade?.test?.digest === browserReview.acceptanceDigest && <details><summary>本次审查的验收规格</summary><Code source={browserUpgrade.test.content} /></details>}
      </> : <p className="empty">尚无规格审查回执</p>}
    </section>}
    {(!isPullRequest || baselineBrowser || browserReceipts.length > 0) && <section className="inspector-section"><h2><Icon name="eye" size={16} />浏览器验收证据</h2>
      {pendingBrowserTest && <p className="notice warning">既有回执 · 非新规格结论</p>}
      {baselineBrowser ? <BrowserEvidence title={pendingBrowserTest ? '既有基线浏览器回执' : '基线浏览器回执'} receipt={baselineBrowser} /> : <p className="empty">基线无浏览器回执</p>}
      {browserReceipts.length ? browserReceipts.map((receipt, index) => <BrowserEvidence key={`${receipt.specDigest}:${index}`} title={`独立验证浏览器回执 ${index + 1}`} receipt={receipt} />) : <p className="empty">尚无验证通过回执</p>}
      <p className="fine-print">截图仅存摘要</p>
    </section>}
    {!isPullRequest && internal && <section className="inspector-section"><h2><Icon name="external" size={16} />PR 与交付</h2><p className="empty">仅内部验证</p></section>}
    {!isPullRequest && !internal && !satisfied && <section className="inspector-section"><h2><Icon name="external" size={16} />PR 与交付</h2>{view.data?.prUrl ? <a className="pr-link" href={view.data.prUrl} target="_blank" rel="noreferrer"><span>Pull request <strong>#{view.data.prNumber}</strong></span><Icon name="external" size={15} /></a> : <p className="empty">尚未创建 PR</p>}
      {view.data?.checks?.map((check, i) => <div className="ci-check" key={i}><Icon name={check.conclusion === 'success' ? 'check' : 'clock'} size={14} />{check.url ? <a href={check.url} target="_blank" rel="noreferrer">{check.name}</a> : <span>{check.name}</span>}<small>{check.conclusion === 'success' ? '通过' : check.conclusion ?? check.status}</small></div>)}
      {view.data?.headSha && <p className="fine-print">PR 提交 <CopyChip value={view.data.headSha} label={view.data.headSha.slice(0, 12)} /></p>}
      {commentUrl && <p className="fine-print">交付回执 <a href={commentUrl} target="_blank" rel="noreferrer">Issue 评论<Icon name="external" size={11} /></a></p>}
      {view.data?.profile?.adapter === 'general' && !view.data.profile.ci && <p className="notice neutral">未配置 CI · {verification?.passed === true ? '独立验证已通过' : '独立验证无通过记录'} · 不自动合并</p>}
      {view.data?.integration?.merged
        ? <div className="release-boundary"><span className="state-dot succeeded" /><span>已合并 {view.data.integration.mergeSha ? <CopyChip value={view.data.integration.mergeSha} label={view.data.integration.mergeSha.slice(0, 12)} /> : '—'} · {view.data.integration.method}<br />{release
          ? <small>源码版本 <a href={release.url} target="_blank" rel="noreferrer">{release.tag}<Icon name="external" size={11} /></a> 已发布</small>
          : <small>未发布</small>}</span></div>
        : <div className="release-boundary"><span className="state-dot pending" /><span>{view.data?.profile?.adapter === 'general' ? view.data.profile.integration.merge === 'auto' ? '未合并 · 等待 CI' : '自动合并未启用' : '合并未接通'}</span></div>}
    </section>}
    <section className="inspector-section execution-identity"><h2><Icon name="terminal" size={16} />执行身份</h2><dl>
      <div><dt>Agent</dt><dd>{isPullRequest ? '只读 PR 审查' : text(harness?.agent) ?? view.config?.agentId ?? '未派发'}</dd></div>
      <div><dt>版本</dt><dd>{text(harness?.version) ?? '无历史回执'}</dd></div>
      {!isPullRequest && <><div><dt>执行主机</dt><dd>{actualExecutor === 'primary' ? '主执行服务器' : actualExecutor ? <code>{actualExecutor}</code> : '无执行回执'}</dd></div>
        {workspacePath && <div><dt>临时目录</dt><dd><code>{workspacePath}</code><small>不长期保留</small></dd></div>}</>}
      <div><dt>配置快照</dt><dd>{view.config ? `v${view.config.revision} · ${view.config.mode}` : '尚未冻结'}</dd></div>
      {view.routeSnapshots?.map(route => <div key={route.id}><dt>{route.role === 'coding' ? '代码路线' : '决策路线'}</dt><dd>{route.model}<small>v{route.revision} · {route.provider}</small></dd></div>)}
    </dl></section>
  </aside>;
}
