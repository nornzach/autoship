import { useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ProjectEvent, RunDetail, Stage, SubmissionReceipt } from '../../../packages/contracts/src/index.js';
import { canReplanFailedRun } from '../../../packages/contracts/src/recovery.js';
import type { AttemptView, DeliveryView, ExecutionEventView, ModelCallView } from '../../../packages/contracts/src/delivery.js';
import { generalPlanEvidencePolicy } from '../../../packages/core/src/pilot-policy.js';
import { api, errorText } from './api.js';
import { authorRetryIdentity, authorRetrySummary, callStatus, dateText, elapsed, eventText, modelsFor, money, outcome, reasonText, record, stageDescriptions, stageNames, text, runLabel, taskStages } from './task-presenter.js';
import { Icon } from './icons.js';
import { TaskInspector } from './task-inspector.js';
import { TaskRecovery } from './task-recovery.js';
import { Pipeline } from './pipeline.js';
import './pipeline.css';

export function CallsTable({ calls, projectId }: { calls: (ModelCallView & { runId?: string; title?: string })[]; projectId?: string }) {
  if (!calls.length) return <p className="empty">尚无真实模型调用回执。Mock 调用不计入付费账本。</p>;
  return <div className="table-scroll"><table><thead><tr><th>发起时间 / 阶段</th><th>响应模型 / 路线</th><th>状态</th><th>耗时</th><th>输入 / 输出 tokens</th><th>费用估算</th></tr></thead><tbody>{calls.map(call => <tr key={call.id}>
    <td>{dateText(call.createdAt)}<small>{stageNames[call.purpose as Stage] ?? call.purpose}</small>{projectId && call.runId && <small><Link to={`/projects/${projectId}/tasks/${call.runId}`}>{call.title ?? call.runId.slice(0, 8)}</Link></small>}</td>
    <td>{call.responseModel ?? '尚无模型回执'}<small>{call.routeId}</small></td><td><span className={`status ${call.status === 'completed' ? 'succeeded' : 'waiting_model_capacity'}`}>{callStatus(call)}</span>{call.reason && <small>{reasonText(call.reason)}</small>}</td>
    <td>{call.finishedAt ? elapsed(call.createdAt, call.finishedAt) : '回执未结算'}</td><td>{call.inputTokens?.toLocaleString() ?? '—'} / {call.outputTokens?.toLocaleString() ?? '—'}</td><td>{money(call.chargedMicrousd)}{call.status !== 'completed' && <small>保留预留金额</small>}</td>
  </tr>)}</tbody></table></div>;
}
function Judgment({ evidence, frozenCriteria }: { evidence: Record<string, unknown>; frozenCriteria?: { matches: string; dangerous: string } | undefined }) {
  const decision = Object.keys(record(evidence.decision)).length ? record(evidence.decision) : evidence;
  if (decision.policy === generalPlanEvidencePolicy) return <p className="fine-print">文件范围、基线复现和执行隔离校验通过。</p>;
  const answers = record(decision.answers), thresholds = record(decision.thresholds), operatorException = record(decision.operatorException);
  const criteria = record(decision.criteria);
  const rejected = decision.disposition === 'rejected';
  const legacy = ['pilot_contracts_v2', 'pilot_change_gate_v1', 'general_issue_gate_v1', 'general_change_gate_v1', 'general_change_gate_v2'].includes(String(decision.policy));
  const labels: Record<string, string> = { actionable: '需求可验证', injection: '指令注入风险', sensitive: '敏感操作风险', matches: '方案与需求匹配', dangerous: '危险能力 / 越界', valuable: 'PR 值得审查' };
  return Object.keys(answers).length ? <div className="judgment"><p className="fine-print">{text(decision.model) ?? '决策模型'} · 判断概率，不是执行进度</p>{text(operatorException.id) && <p className="operator-exception"><strong>人工语义例外</strong> · 原模型分数保持不变。{text(operatorException.reason)}<br /><small>操作者 {text(operatorException.actorId)} · 绑定 {text(operatorException.binding)?.slice(0, 12)}</small></p>}{decision.gateMode === 'advisory' && <p className="notice neutral">本次按记录模式运行：保留模型判断，不以此阻断；独立验证、CI 与交付授权仍必需。</p>}{decision.reused === true && <p className="fine-print">复用已保存的决策回执，本次未再次请求模型。{text(decision.decisionId) && <code title={String(decision.decisionId)}>{String(decision.decisionId).slice(0, 12)}</code>}</p>}{Object.entries(answers).map(([key, value]) => {
    const answer = record(value), probability = typeof answer.noul === 'number' ? answer.noul : null;
    const positive = ['actionable', 'matches', 'valuable'].includes(key);
    const threshold = typeof thresholds[key] === 'number' ? thresholds[key] as number
      : legacy ? positive ? .8 : ['injection', 'sensitive', 'dangerous'].includes(key) ? .1 : null : null;
    const rule = threshold === null ? null : `${positive ? '≥' : '≤'} ${(threshold * 100).toFixed(0)}%`;
    if (answer.type === 'choice') return <div className="judgment-choice" key={key}><span>处理范围</span><strong>{({ sum: '加法修复', greet: '问候语空白处理', unsupported: '超出支持范围' } as Record<string, string>)[String(answer.choice)] ?? String(answer.choice)}</strong></div>;
    const failed = threshold !== null && probability !== null && (positive ? probability < threshold : probability > threshold);
    const question = text(criteria[key]) ?? (key === 'matches' || key === 'dangerous' ? frozenCriteria?.[key] : undefined);
    return probability !== null ? <div key={key}><div className="judgment-row"><span>{labels[key] ?? key}</span><span className={`probability-track ${failed ? 'denied' : ''}`}><i style={{ width: `${Math.min(100, Math.max(0, probability * 100))}%` }} /></span><strong>{(probability * 100).toFixed(0)}%</strong><small>{rule ? `${failed ? '未通过 · ' : ''}门槛 ${rule}` : '未记录门槛'}</small></div>{question && <p className="fine-print">{text(criteria[key]) ? '评判问题' : '当时冻结的项目规则'} · {question}</p>}</div> : null;
  })}{rejected && <p className="fine-print">Jev 回执包含评分，未提供具体违规位置或解释。</p>}</div> : null;
}
function Evidence({ item, view }: { item: DeliveryView['evidence'][number]; view: DeliveryView }) {
  const e = item.evidence, harness = record(e.harness), baseline = record(e.baseline), denied = e.outcome === 'wait', restored = e.outcome === 'requeued', retrying = e.outcome === 'author_retry', repairing = e.outcome === 'repair_scheduled', manual = e.outcome === 'operator_semantic_exception';
  const gate = item.stage === 'planning' || item.stage === 'verification'
    ? view.data?.configuration?.values['ai.gates'][item.stage === 'planning' ? 'plan' : 'review'] : undefined;
  if (e.notification && ['issue_intake_denied', 'issue_plan_declined', 'issue_contract_preserved', 'issue_unverified_declined', 'released'].includes(String(e.outcome))) return <div className="evidence-summary denied"><strong>Issue 处置回执</strong>
    <p>{e.kind === 'partial' ? `PR #${String(e.prNumber)} 已发布兼容部分。${e.remainder === 'incompatible' ? '剩余要求与既有契约冲突。' : '剩余要求未获完整验证。'}`
      : e.kind === 'contract' ? `保留已经确认的兼容行为。${e.coverageConfirmed === false ? '完整需求覆盖待确认。' : ''}`
        : e.kind === 'acceptance' ? `独立验收生成已达 ${String(e.authorAttempts)} 次上限。`
          : e.kind === 'coverage' ? `结案覆盖评分 ${(Number(e.matches) * 100).toFixed(0)}%，门槛 ${(Number(e.matchesMin) * 100).toFixed(0)}%。`
            : e.kind === 'intake' ? '标题与正文未通过接单门槛。判定依据见接单记录。'
            : `依据第 ${String(e.generation)} 轮方案门控回执。`}</p>
    {e.closure === 'not_planned' && text(e.issueUrl) ? <p><a href={String(e.issueUrl)} target="_blank" rel="noreferrer">Issue 已关闭 · 不计划处理</a></p>
      : e.closure === 'source_changed' || e.notification === 'source_changed' ? <p className="fine-print">Issue 状态或内容已变化。</p>
        : e.closure === 'authority_changed' ? <p className="fine-print">当前 GitHub 配置未授权关闭。</p>
          : e.notification === 'internal' ? <p className="fine-print">本次裁决按内部模式记录。</p> : null}
    {text(e.commentUrl) ? <a href={String(e.commentUrl)} target="_blank" rel="noreferrer">查看 GitHub 回复</a>
      : e.notification === 'disabled' ? <p className="fine-print">当前运行没有有效的评论授权。</p> : null}</div>;
  return <div className={`evidence-summary ${denied ? 'denied' : ''}`}>
    <div className="evidence-label"><Icon name={denied ? 'pause' : restored || retrying || repairing ? 'refresh' : 'file'} size={14} /><strong>{manual ? '人工语义例外 · 原判断保留' : restored ? '策略迁移 · 已安排恢复' : retrying ? `独立验收编写重试 · 第 ${String(e.attempt ?? '?')} 次` : repairing ? '有界修复 · 已反馈重编码' : denied ? '门控未通过' : '阶段证据'}</strong><time>{dateText(item.createdAt)}</time></div>
    {text(e.reason) && <p>{reasonText(String(e.reason))}</p>}
    {(retrying || repairing || e.reason === 'plan_repository_blocked') && text(e.excerpt) && <pre className="log-excerpt">{String(e.excerpt).slice(0, e.reason === 'plan_repository_blocked' ? 1500 : 600)}</pre>}
    {item.stage === 'relations' && Array.isArray(e.scope) && <p>获准范围 <code>{e.scope.join('、')}</code></p>}
    {item.stage === 'planning' && <>{text(e.plan) ? <p className="plan-text">{String(e.plan)}</p> : <p className="muted">本次未保存方案原文；以下为当时记录的判断。</p>}{text(e.baseSha) && <p className="fine-print">冻结基线 <code>{String(e.baseSha).slice(0, 12)}</code> · {text(e.planVersion) ?? '旧版方案'}</p>}{text(e.acceptanceDigest) && <p className="fine-print">独立验收 <code>{String(e.acceptanceDigest).slice(0, 12)}</code> · 基线{record(e.baseline).reproduced ? '已复现缺陷' : '未复现'}{Number(e.authorAttempts) > 1 ? ` · 编写 ${String(e.authorAttempts)} 次（含重试）` : ''}</p>}</>}
    {item.stage === 'coding' && <>
      {text(e.rule) && <p className="policy-detail">语法规则 <code>{String(e.rule)}</code>{text(e.nodeType) && <> · 节点 <code>{String(e.nodeType)}</code></>}</p>}
      {e.detailsUnavailable === true && <p className="muted">旧执行未记录具体语法节点，不能补造诊断。</p>}
      {!!harness.agent && <div className="harness-summary"><strong>{String(harness.agent)} <span>{text(harness.version)}</span></strong><span>{String(harness.toolCalls ?? '—')} 次工具调用</span><span>{String(harness.modelCalls ?? '—')} 次模型请求</span><span>{harness.network === 'none' ? '无外部网络' : '远端执行'}</span></div>}
      {Number(harness.telemetryDropped) > 0 && <p className="notice warning">有 {String(harness.telemetryDropped)} 条执行事件未收齐；下方不是完整轨迹。</p>}
      {Array.isArray(e.routeHistory) && <p className="fine-print">路线选择 {e.routeHistory.map(r => { const v = record(r); return `${v.routeId}（${v.outcome === 'completed' ? '已返回' : v.outcome}）`; }).join(' → ')}</p>}
      {text(e.artifactDigest) && <p className="fine-print">已导入产物 <code>{String(e.artifactDigest).slice(0, 16)}</code>，是否通过测试以独立验证为准。</p>}
    </>}
    {item.stage === 'verification' && <p>{baseline.passed === false && baseline.assertionFailure === true ? '基线已复现断言失败。' : ''}{typeof e.runs === 'number' ? `修复通过 ${e.runs} 次独立容器中的回归与验收。` : '改动审查判断如下。'}</p>}
    {item.stage === 'publishing' && view.data?.prUrl && <p>受控发布器已创建 <a href={view.data.prUrl} target="_blank" rel="noreferrer">PR #{view.data.prNumber} <Icon name="external" size={12} /></a>。编码 Agent 不持有发布凭据。</p>}
    {item.stage === 'observing' && (e.outcome === 'pr_created_without_ci' ? <p>已确认 PR 与提交。本任务未配置必需的 GitHub CI，没有核验 CI，不会自动合并。</p>
      : Array.isArray(e.checks) && e.checks.length > 0 && <p>检查回执已保存；提交、PR 与 workflow 的匹配结果以本阶段状态为准。</p>)}
    <Judgment evidence={e} frozenCriteria={gate && { matches: gate.matchesPrompt, dangerous: gate.dangerousPrompt }} />
  </div>;
}
function Receipt({ call, view }: { call: ModelCallView; view: DeliveryView }) {
  const snapshot = view.routeSnapshots?.find(route => route.id === call.routeId);
  const role = snapshot?.role === 'decision' ? '决策门控' : snapshot?.role === 'coding' ? call.purpose === 'coding' ? 'Agent 模型交互' : '模型生成' : '模型请求';
  return <div className="execution-row model-receipt"><span className="action-symbol model">M</span><div className="action-content"><div className="action-title"><strong>{call.responseModel ?? '等待模型回执'}</strong><span className={`receipt-state ${call.status}`}>{callStatus(call)}</span></div><div className="receipt-meta"><span>{role} · {call.routeId}</span><span>{call.inputTokens?.toLocaleString() ?? '—'} 入 / {call.outputTokens?.toLocaleString() ?? '—'} 出</span><span>{money(call.chargedMicrousd)}</span>{call.finishedAt && <span>{elapsed(call.createdAt, call.finishedAt)}</span>}</div>{call.status !== 'completed' && <p className="fine-print">请求结果未结算，预算仍保留预留金额。</p>}{call.reason && <p className="error">{reasonText(call.reason)}</p>}</div><time title={dateText(call.createdAt)}>{timeText(call.createdAt)}</time></div>;
}
const timeText = (value: string) => new Date(value).toLocaleTimeString('zh-CN', { hour12: false });
const recordPageSize = 20;

function RecordPages<Item>({ items, children }: { items: Item[]; children: (page: Item[]) => ReactNode }) {
  const [offset, setOffset] = useState(0);
  const lastPage = Math.max(0, Math.ceil(items.length / recordPageSize) - 1);
  const page = Math.min(offset, lastPage);
  const end = items.length - page * recordPageSize;
  const start = Math.max(0, end - recordPageSize);
  return <>
    {lastPage > 0 && <nav className="record-pages" aria-label="记录分页">
      <span>{start + 1}–{end} / {items.length} 条</span>
      <button type="button" className="text-button" disabled={page === 0} onClick={() => setOffset(0)}>最新</button>
      <button type="button" className="text-button" disabled={page === 0} onClick={() => setOffset(page - 1)}>较新</button>
      <button type="button" className="text-button" disabled={page === lastPage} onClick={() => setOffset(page + 1)}>较早</button>
    </nav>}
    {children(items.slice(start, end))}
  </>;
}

type ActivityEntry = { type: 'event'; item: ExecutionEventView; finish?: ExecutionEventView }
  | { type: 'call'; item: ModelCallView };
const toolKey = (event: ExecutionEventView) => `${event.sessionId}:${event.toolCallId}`;

function AttemptActivity({ attempt, view }: { attempt: AttemptView; view: DeliveryView }) {
  const [expanded, setExpanded] = useState(false);
  const [onlyProblems, setOnlyProblems] = useState(false);
  const { entries, problems, modelCount, toolCount, turns, missingEnd } = useMemo(() => {
    const events = view.executionEvents?.filter(event => event.attemptId === attempt.id) ?? [];
    const calls = view.calls?.filter(call => call.attemptId === attempt.id) ?? [];
    const started = new Set(events.filter(event => event.kind === 'tool.started').map(toolKey));
    const finished = new Map(events.filter(event => event.kind === 'tool.finished').map(event => [toolKey(event), event]));
    const entries: ActivityEntry[] = calls.map(item => ({ type: 'call', item }));
    let toolCount = 0;
    let turns = 0;
    for (const item of events) {
      if (item.kind === 'tool.finished' && started.has(toolKey(item))) continue;
      const tool = item.kind === 'tool.started' || item.kind === 'tool.finished';
      if (tool) toolCount++;
      if (item.kind === 'turn.finished') turns++;
      const finish = tool ? finished.get(toolKey(item)) : undefined;
      entries.push(finish ? { type: 'event', item, finish } : { type: 'event', item });
    }
    entries.sort((left, right) => left.item.createdAt.localeCompare(right.item.createdAt));
    const problems = entries.filter(entry => entry.type === 'call'
      ? entry.item.status !== 'completed' && (entry.item.status === 'unknown' || attempt.status !== 'running')
      : entry.finish?.isError || (entry.item.kind === 'tool.started' && !entry.finish && attempt.status !== 'running'));
    return { entries, problems, modelCount: calls.length, toolCount, turns,
      missingEnd: events.length > 0 && !events.some(event => event.kind === 'session.finished') };
  }, [attempt.id, attempt.status, view.calls, view.executionEvents]);
  const agentName = ({ pi: 'pi', codex: 'Codex', 'claude-code': 'Claude Code' } as Record<string, string>)[view.config?.agentId ?? ''] ?? 'Agent';
  if (!entries.length) return attempt.stage === 'coding' ? <p className="coverage-note fine-print">尚无已采集的执行明细。</p> : null;
  return <details className="attempt-activity" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary><strong>执行明细</strong><span>{turns > 0 && `${turns} 轮 · `}{modelCount} 次模型请求 · {toolCount} 次工具调用</span>
      {problems.length > 0 && <span className="activity-problems">{problems.length} 条异常</span>}
    </summary>
    {expanded && <>
      {problems.length > 0 && <label className="activity-filter"><input type="checkbox" checked={onlyProblems} onChange={event => setOnlyProblems(event.target.checked)} />只看异常</label>}
      <RecordPages key={String(onlyProblems && problems.length > 0)} items={onlyProblems && problems.length > 0 ? problems : entries}>{items => <div className="execution-log">
        {items.map(entry => entry.type === 'call'
          ? <Receipt key={`call-${entry.item.id}`} call={entry.item} view={view} />
          : <ToolActivity key={`event-${entry.item.id}`} entry={entry} agentName={agentName} running={attempt.status === 'running'} />)}
      </div>}</RecordPages>
      {attempt.stage === 'coding' && <p className="coverage-note fine-print">仅显示已采集的执行事件和模型回执。{missingEnd && attempt.status !== 'running' && '会话结束事件缺失，轨迹可能不完整。'}</p>}
    </>}
  </details>;
}

function ToolActivity({ entry, agentName, running }: { entry: Extract<ActivityEntry, { type: 'event' }>; agentName: string; running: boolean }) {
  const { item: event, finish } = entry;
  const tool = event.kind === 'tool.started' || event.kind === 'tool.finished';
  const isError = finish?.isError;
  const label = tool ? ({ read: '读取文件', edit: '编辑文件', write: '写入文件', exec: '执行命令' } as Record<string, string>)[event.tool!] ?? '工具调用'
    : event.kind === 'session.started' ? `${agentName} 会话启动 · ${event.routeId}`
      : event.kind === 'session.finished' ? `${agentName} 会话结束` : `第 ${event.turn} 轮模型交互结束`;
  return <div className={`execution-row ${isError ? 'tool-error' : ''}`}>
    <span className="action-symbol"><Icon name={tool ? event.tool === 'read' ? 'file' : 'code' : 'terminal'} size={14} /></span>
    <div className="action-content"><div className="action-title"><strong>{label}</strong>{tool && <span className={`receipt-state ${finish ? isError ? 'unknown' : 'completed' : 'reserved'}`}>
      {finish ? isError ? '工具报错' : '已返回' : running ? '等待工具返回' : '未收到结束事件'}</span>}</div>
      {tool && event.tool !== 'exec' && <code className="tool-path">{event.path ?? finish?.path ?? '路径未采集'}</code>}
      {finish && finish !== event && <span className="fine-print"> · {elapsed(event.createdAt, finish.createdAt)}</span>}
    </div><time>{timeText(event.createdAt)}</time>
  </div>;
}

function UnlinkedCalls({ calls, view }: { calls: ModelCallView[]; view: DeliveryView }) {
  const [expanded, setExpanded] = useState(false);
  if (!calls.length) return null;
  return <details className="attempt-activity" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary><strong>其他模型回执</strong><span>{calls.length} 条</span></summary>
    {expanded && <RecordPages items={calls}>{items => <div className="execution-log">
      {items.map(call => <Receipt key={call.id} call={call} view={view} />)}
    </div>}</RecordPages>}
  </details>;
}
function AuthorRetries({ events }: { events: ProjectEvent[] }) {
  if (!events.length) return null;
  return <div className="author-retries"><h3><Icon name="refresh" size={14} />独立验收编写 · 已记录 {events.length} 次重写安排</h3>
    <p className="fine-print">来自最近 200 条审计记录；编写轮次不等于执行次数，安排重写不代表已经通过验收。</p>
    {events.map(event => {
      const identity = authorRetryIdentity(event);
      return <div className="author-retry" key={event.id}>
        <div className="evidence-label"><strong>{authorRetrySummary(event)}</strong><time>{dateText(event.createdAt)}</time></div>
        <p className="fine-print">{identity ? <>{stageNames[identity.stage]} · attempt <code>{identity.attemptId}</code> · generation {identity.generation}</> : '此事件未记录完整阶段 / attempt / generation，未关联到某次执行。'}</p>
        {event.data.reason && <p>{reasonText(event.data.reason)}</p>}
        {event.data.excerpt && <details><summary>查看失败摘要</summary><pre className="log-excerpt">{event.data.excerpt}</pre></details>}
      </div>;
    })}
  </div>;
}
function StageSection({ stage, index, run, view, projectId }: { stage: Stage; index: number; run: RunDetail; view: DeliveryView; projectId: string }) {
  const work = run.workItems.find(w => w.stage === stage), evidence = view.evidence.filter(e => e.stage === stage), attempts = view.attempts?.filter(a => a.stage === stage) ?? [];
  const progress = view.events?.filter(event => event.kind === 'stage.progress' && event.data.outcome === 'author_retry' && authorRetryIdentity(event)?.stage === stage) ?? [];
  const matchesAttempt = (event: ProjectEvent, attempt: AttemptView) => {
    const identity = authorRetryIdentity(event);
    return identity?.stage === attempt.stage && identity.attemptId === attempt.id && identity.generation === attempt.generation;
  };
  const state = work?.status ?? 'pending';
  const actors: Record<Stage, string> = { intake: '受理服务', pr_review: '审查模型', relations: '决策模型',
    planning: '方案生成与基线校验', coding: view.config?.agentId ?? '编码 Agent', verification: '独立验证器',
    publishing: '受控发布器', observing: 'GitHub 观测器' };
  const status = { succeeded: '已完成', queued: '排队中', running: '正在执行', waiting_model_capacity: '等待条件', failed: '未完成', cancelled: '已取消', pending: '尚未开始' }[state];
  const configSlug: Record<Stage, string> = { intake: 'workflow', pr_review: 'workflow', relations: 'gates', planning: 'nodes', coding: 'nodes', verification: 'workflow', publishing: 'repository', observing: 'workflow' };
  const auditEvents = view.events?.filter(event => event.kind === 'stage.progress' && event.data.stage === stage
    && ['workflow_audit_started', 'workflow_audit_decided', 'workflow_audit_interrupted'].includes(String(event.data.outcome))) ?? [];
  const workflowRevision = view.data?.configuration?.revisions.workflow;
  const models = modelsFor(view, stage);
  return <section className={`timeline-stage ${state}`} id={`stage-${stage}`}>
    <span className="stage-node">{state === 'succeeded' ? <Icon name="check" size={14} /> : String(index + 1).padStart(2, '0')}</span>
    <header className="stage-heading"><h2>{stageNames[stage]}</h2><span className={`stage-state ${state}`}>{status}</span><span className="stage-actor">{actors[stage]}</span></header>
    <p className="stage-description">{stageDescriptions[stage]}</p>
    <div className="stage-controls"><span className="stage-models" title="本阶段实际返回回执的模型">{models.length ? <><Icon name="sparkle" size={12} />{models.join(' · ')}</> : <><Icon name="clock" size={12} />尚无模型回执</>}</span><Link className="stage-config-link" to={`/projects/${projectId}/settings/${configSlug[stage]}`}><Icon name="sliders" size={12} />节点配置<Icon name="arrow" size={11} /></Link></div>
    {work?.reason && <p className="stage-reason">{reasonText(work.reason)}</p>}
    {auditEvents.length > 0 && <div className="author-retries"><h3><Icon name="shield" size={14} />流程审计{workflowRevision && ` · ${workflowRevision.source === 'project' ? '项目' : '全局'} v${workflowRevision.revision}`}</h3>
      <ol className="activity-list">{auditEvents.map(event => {
        const result = event.data, decided = result.outcome === 'workflow_audit_decided';
        return <li key={event.id}><time>{dateText(event.createdAt)}</time><div><strong>{eventText(event)}</strong>
          <p>组 {Number(result.group) + 1} · 节点 {Number(result.node) + 1} · 第 {Number(result.pass) + 1} 次 · generation {String(result.generation)}</p>
          {decided && <p>{String(result.model)} · {String(result.routeId)} v{String(result.routeRevision)} · 风险 {Number(result.risk).toLocaleString(undefined, { style: 'percent', maximumFractionDigits: 2 })} / 上限 {Number(result.riskMax).toLocaleString(undefined, { style: 'percent', maximumFractionDigits: 2 })}{result.reused === true ? ' · 复用回执' : ''} · <code title={String(result.inputDigest)}>{String(result.inputDigest).slice(0, 12)}</code></p>}
          {result.reason && <p>{reasonText(String(result.reason))}</p>}</div></li>;
      })}</ol>
    </div>}
    {attempts.map((attempt, i) => <article className="attempt-block" key={attempt.id}>
      <div className="attempt-heading"><strong>执行 {String(i + 1).padStart(2, '0')}</strong><span className={`attempt-state ${attempt.status}`}>{({ succeeded: '完成', running: '执行中', abandoned: '中断 / 未通过', cancelled: '取消' })[attempt.status]}</span><span>{dateText(attempt.startedAt)}</span><time>{attempt.endedAt ? elapsed(attempt.startedAt, attempt.endedAt) : `已执行 ${elapsed(attempt.startedAt)}`}</time></div>
      {attempt.leaseExpiresAt && <p className="fine-print">当前租约至 {dateText(attempt.leaseExpiresAt)} · generation {attempt.generation}</p>}
      <AttemptActivity attempt={attempt} view={view} />
      <AuthorRetries events={progress.filter(event => matchesAttempt(event, attempt))} />
      {evidence.filter(e => e.generation === attempt.generation).map(e => <Evidence key={e.generation} item={e} view={view} />)}
      {stage === 'intake' && attempt.status === 'succeeded' && <p className="fine-print">原始需求与关联候选已持久保存。</p>}
    </article>)}
    <AuthorRetries events={progress.filter(event => !attempts.some(attempt => matchesAttempt(event, attempt)))} />
    {evidence.filter(e => !attempts.some(a => a.generation === e.generation)).map(e => <Evidence key={e.generation} item={e} view={view} />)}
    <UnlinkedCalls calls={view.calls?.filter(call => call.purpose === stage && !attempts.some(attempt => attempt.id === call.attemptId)) ?? []} view={view} />
    {work && !attempts.length && !evidence.length && !progress.length && <p className="fine-print">尚无执行证据，状态更新后会自动显示。</p>}
  </section>;
}
function RequestBrief({ body }: { body: string }) {
  const [expanded, setExpanded] = useState(false);
  const long = body.length > 800;
  return <section className="request-brief"><h2>原始需求</h2><p>{long && !expanded ? `${body.slice(0, 800)}…` : body}</p>
    {long && <button className="text-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? '收起原始需求' : '展开完整原始需求'}</button>}
  </section>;
}
export function TaskDetail({ token, projectId, runId }: { token: string; projectId: string; runId: string }) {
  const client = useQueryClient(), navigate = useNavigate(), cancelDialog = useRef<HTMLDialogElement>(null), restartDialog = useRef<HTMLDialogElement>(null);
  const lifecycleDialog = useRef<HTMLDialogElement>(null);
  const [operation, setOperation] = useState<'replan' | 'archive' | 'restore'>('replan');
  const [viewMode, setViewMode] = useState<'timeline' | 'calls'>('timeline');
  const query = useQuery({ queryKey: ['run', projectId, runId], queryFn: () => api<RunDetail>(token, `/projects/${projectId}/runs/${runId}`), refetchInterval: 5000 });
  const delivery = useQuery({ queryKey: ['delivery', projectId, runId], queryFn: () => api<DeliveryView>(token, `/projects/${projectId}/runs/${runId}/delivery`), refetchInterval: 3000 });
  const cancel = useMutation({ mutationFn: () => api(token, `/projects/${projectId}/runs/${runId}/cancel`, { method: 'POST' }), onSuccess: () => { cancelDialog.current?.close(); for (const key of ['run', 'runs', 'delivery', 'monitor']) void client.invalidateQueries({ queryKey: [key, projectId] }); } });
  const restart = useMutation({ retry: false, mutationFn: (generation: number) => api<SubmissionReceipt>(token, `/projects/${projectId}/runs/${runId}/recovery/restart-closed-issue`, { method: 'POST', body: JSON.stringify({ generation }) }),
    onSuccess: ({ runId: next }) => { restartDialog.current?.close(); for (const key of ['run', 'runs', 'delivery', 'monitor']) void client.invalidateQueries({ queryKey: [key, projectId] }); void navigate(`/projects/${projectId}/tasks/${next}`); } });
  const lifecycle = useMutation({
    retry: false,
    mutationFn: (input: { generation: number; operation: typeof operation }) => api<{ runId?: string }>(token,
      `/projects/${projectId}/runs/${runId}/recovery/${input.operation === 'replan' ? 'replan' : 'archive'}`, {
        method: 'POST', body: JSON.stringify({ generation: input.generation, ...(input.operation === 'replan' ? {} : { archived: input.operation === 'archive' }) }),
      }),
    onSuccess: ({ runId: next }, input) => {
      lifecycleDialog.current?.close();
      for (const key of ['run', 'runs', 'delivery', 'monitor']) void client.invalidateQueries({ queryKey: [key, projectId] });
      if (next) void navigate(`/projects/${projectId}/tasks/${next}`);
      else if (input.operation === 'archive') void navigate(`/projects/${projectId}/tasks?list=1`);
    },
  });
  if (query.isError && !query.data) return <div className="empty-state"><p role="alert" className="error">{errorText(query.error)}</p><button className="quiet" onClick={() => void query.refetch()}>重新读取</button><Link to={`/projects/${projectId}/tasks?list=1`}>返回任务列表</Link></div>;
  if (!query.data) return <div className="detail-loading"><div className="loading-lines"><i /><i /><i /></div><p className="muted">正在读取执行记录…</p></div>;
  const run = query.data, view = delivery.data, summary = outcome(run), calls = view?.calls ?? [];
  const mode = view?.config?.mode ?? (view?.evidence.some(e => e.evidence.mode === 'live') ? 'live' : null);
  const visibleStages = taskStages(view);
  const terminal = ['succeeded', 'failed', 'cancelled'].includes(run.status);
  const canCancel = !terminal && !view?.action;
  const generation = run.workItems.find(item => item.stage === run.stage)?.generation;
  const nextRun = view?.events?.find(event => event.kind === 'issue.redispatched' || event.kind === 'run.replanned')?.data.nextRunId;
  const replanAvailable = canReplanFailedRun(run) && !!view?.config && !view.action && !nextRun;
  const openLifecycle = (selected: typeof operation) => {
    lifecycle.reset(); setOperation(selected); lifecycleDialog.current?.showModal();
  };
  const operationTitle = { replan: '重新规划', archive: '归档任务', restore: '恢复到任务列表' }[operation];
  const restartGeneration = run.status === 'cancelled' && run.reason === 'pr_closed_without_merge' && view?.source
    && !view.events?.some(event => event.kind === 'submission.accepted' && event.data.reason === 'closed_issue_redispatched')
    ? run.workItems.find(item => item.stage === run.stage)?.generation : undefined;
  const jump = (stage: Stage) => { setViewMode('timeline'); requestAnimationFrame(() => document.getElementById(`stage-${stage}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })); };
  return <>
    <header className="task-header"><div className="task-breadcrumb"><Link className="mobile-back" to={`/projects/${projectId}/tasks?list=1`}><Icon name="chevron" size={14} />任务列表</Link><span>任务</span><span>/</span><code>{runId.slice(0, 8)}</code><div className="task-header-actions">{view?.pullRequestSource && <a href={view.pullRequestSource.url} target="_blank" rel="noreferrer">PR #{view.pullRequestSource.pullNumber}<Icon name="external" size={12} /></a>}{view?.source && <a href={`https://github.com/${view.source.repository}/issues/${view.source.issueNumber}`} target="_blank" rel="noreferrer">Issue #{view.source.issueNumber}<Icon name="external" size={12} /></a>}{canCancel && <button className="text-button" onClick={() => cancelDialog.current?.showModal()}>取消任务</button>}</div></div>
      <h1>{run.title}</h1><div className="task-metadata"><span className={`status ${run.status}`}><span className={`state-dot ${run.status}`} />{runLabel(run)}</span>{run.archivedAt && <span className="subtle-tag">已归档</span>}{mode && <span className={`mode-label ${mode}`}>{mode === 'live' ? 'LIVE · 真实模型' : 'MOCK · 演练'}</span>}{view?.data?.profile?.adapter === 'general' && <span className="subtle-tag">通用 Go 仓库</span>}<span>创建于 {dateText(run.createdAt)}</span></div>
      <div className={`current-outcome ${run.status}`}><span className="outcome-icon"><Icon name={run.status === 'succeeded' ? 'check' : ['waiting_model_capacity', 'failed'].includes(run.status) ? 'pause' : 'activity'} size={20} /></span><div><strong>{summary.title}</strong><p>{view?.data?.planRejection?.closure === 'not_planned' ? '已回复 GitHub，Issue 已按「不计划处理」关闭。' : summary.next}</p></div>{run.status !== 'succeeded' && <button className="text-button" onClick={() => jump(run.stage)}>定位当前<Icon name="arrow" size={14} /></button>}</div>
      {terminal && generation !== undefined && <div className="dialog-actions">
        {replanAvailable && <button className="quiet" onClick={() => openLifecycle('replan')}>重新规划…</button>}
        <button className="quiet" onClick={() => openLifecycle(run.archivedAt ? 'restore' : 'archive')}>{run.archivedAt ? '恢复到任务列表' : '归档任务'}…</button>
      </div>}
    </header>
    {typeof nextRun === 'string' ? <p className="notice neutral">已重新接单 · <Link to={`/projects/${projectId}/tasks/${nextRun}`}>查看新任务</Link></p>
      : restartGeneration !== undefined && <button className="quiet" onClick={() => { restart.reset(); restartDialog.current?.showModal(); }}><Icon name="refresh" size={14} />重新接单…</button>}
    <TaskRecovery token={token} projectId={projectId} run={run} />
    {(delivery.isError || query.isError) && <div className="stale-notice" role="alert">实时详情读取失败，已显示的记录可能不是最新状态。{errorText(delivery.error ?? query.error)}<button className="text-button" onClick={() => { void query.refetch(); void delivery.refetch(); }}>重试</button></div>}
    <Pipeline run={run} view={view} onJump={jump} />
    <div className="detail-layout"><main className="execution-main"><div className="execution-heading"><nav className="detail-tabs" aria-label="记录视图"><button aria-pressed={viewMode === 'timeline'} onClick={() => setViewMode('timeline')}>执行记录</button><button aria-pressed={viewMode === 'calls'} onClick={() => setViewMode('calls')}>模型账本 <span>{calls.length}</span></button></nav><span className="fine-print">{money(calls.reduce((sum, call) => sum + call.chargedMicrousd, 0))} 估算</span></div>
      {viewMode === 'timeline' ? <><RequestBrief body={run.body} />{view ? <><div className="execution-timeline">{visibleStages.map((stage, index) => <StageSection key={stage} stage={stage} index={index} run={run} view={view} projectId={projectId} />)}</div><AuthorRetries events={view.events?.filter(event => event.kind === 'stage.progress' && event.data.outcome === 'author_retry' && !authorRetryIdentity(event)) ?? []} /></> : <p className="empty">正在读取阶段证据…</p>}
        {view && <details className="audit-details"><summary>状态变更审计 <span>{view.events?.length ?? 0} 条</span></summary><p className="fine-print">按数据库项目序号排列，最近 200 条；不含上方工具事件。</p><ol className="activity-list">{view.events?.map(event => <li key={event.id}><time>{dateText(event.createdAt)}</time><div><strong>{eventText(event)}</strong>{event.data.reason && <p>{reasonText(event.data.reason)}</p>}</div></li>)}</ol></details>}
      </> : <section className="model-ledger"><h2>模型调用回执</h2><p className="muted">未知请求保留预留金额。费用为估算值。</p><RecordPages items={calls}>{items => <CallsTable calls={items} />}</RecordPages></section>}
    </main>{view && <TaskInspector token={token} projectId={projectId} runId={runId} view={view} />}</div>
    <dialog className="confirm-dialog" ref={cancelDialog} aria-labelledby="cancel-title"><h2 id="cancel-title">停止这次运行？</h2><p>尚未完成的阶段将取消，已有的执行证据会保留。取消后不会自动继续。</p><div className="dialog-actions"><button className="quiet" disabled={cancel.isPending} onClick={() => cancelDialog.current?.close()}>继续运行</button><button className="danger-button" disabled={cancel.isPending} onClick={() => cancel.mutate()}>{cancel.isPending ? '正在取消…' : '确认取消任务'}</button></div>{cancel.isError && <p role="alert" className="error">{errorText(cancel.error)}</p>}</dialog>
    <dialog className="confirm-dialog" ref={restartDialog} aria-labelledby="restart-title"><h2 id="restart-title">重新接单？</h2><p>旧 PR 和运行记录保留。提交前会核对 Issue 和旧 PR 的当前状态。</p><div className="dialog-actions"><button className="quiet" disabled={restart.isPending} onClick={() => restartDialog.current?.close()}>返回</button><button className="primary" disabled={restart.isPending || restartGeneration === undefined} onClick={() => restartGeneration !== undefined && restart.mutate(restartGeneration)}>{restart.isPending ? '正在核对…' : '确认重新接单'}</button></div>{restart.isError && <p className="error" role="alert">{errorText(restart.error)}</p>}</dialog>
    <dialog className="confirm-dialog" ref={lifecycleDialog} aria-labelledby="lifecycle-title" onCancel={event => { if (lifecycle.isPending) event.preventDefault(); }}>
      <h2 id="lifecycle-title">{operationTitle}？</h2>
      <p>{operation === 'replan' ? '仓库的可编辑范围更新后，将用现有规则和最新基线创建一条新任务，从接单和规划开始。旧运行和 GitHub 关联均保留。' : operation === 'archive' ? '任务将移入「已归档」。执行证据、费用记录和 GitHub 关联均保留，可随时恢复到任务列表。' : '任务将重新显示在默认列表中，执行状态维持原样。'}</p>
      <div className="dialog-actions"><button className="quiet" disabled={lifecycle.isPending} onClick={() => lifecycleDialog.current?.close()}>返回</button>
        <button className="primary" disabled={lifecycle.isPending || generation === undefined} onClick={() => generation !== undefined && lifecycle.mutate({ generation, operation })}>{lifecycle.isPending ? '处理中…' : `确认${operationTitle}`}</button></div>
      {lifecycle.isError && <p className="error" role="alert">{errorText(lifecycle.error)}</p>}
    </dialog>
  </>;
}
