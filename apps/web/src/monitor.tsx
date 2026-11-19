import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { stages } from '../../../packages/contracts/src/index.js';
import type { RuntimeHealth } from '../../../packages/contracts/src/index.js';
import type { ExecutionView, GitInboxEntry, MonitorView } from '../../../packages/contracts/src/delivery.js';
import { api, errorText } from './api.js';
import { dateText, elapsed, money, reasonText, stageNames, statusNames } from './task-presenter.js';
import { CallsTable } from './task-detail.js';

const intakeReasons: Record<GitInboxEntry['reason'], string> = {
  task: '已有任务', managed_pr: '由交付任务生成', labels: '不符合标签规则', history: '不在历史接单范围',
  author: '不符合作者规则', permission_unavailable: '无法核验作者权限', invalid_submission: '描述为空或超出接单限制',
  paused: '自动派发暂停', configuration_changed: '派发配置已变更，等待下轮扫描',
};

function GitInboxPanel({ inbox, projectId }: { inbox: MonitorView['gitInbox']; projectId: string }) {
  const issues = inbox?.entries.filter(entry => entry.kind === 'issue').length ?? 0;
  return <section className="panel" aria-labelledby="git-inbox-heading">
    <div className="section-heading"><h2 id="git-inbox-heading">GitHub 待办清单</h2>
      {inbox && <span className="fine-print">最近完整扫描 {dateText(inbox.scannedAt)}</span>}
    </div>
    {inbox ? <>
      <p className="muted">{inbox.repository} · {issues} 个开放 Issue · {inbox.entries.length - issues} 个开放 PR · 不按作者、标签或创建时间筛选</p>
      {inbox.entries.length ? <div className="table-scroll"><table><thead><tr><th>来源</th><th>标题</th><th>当前状态</th></tr></thead><tbody>
        {inbox.entries.slice().sort((a, b) => b.number - a.number).map(entry => <tr key={`${entry.kind}-${entry.number}`}>
          <td><a href={`https://github.com/${inbox.repository}/${entry.kind === 'issue' ? 'issues' : 'pull'}/${entry.number}`} target="_blank" rel="noreferrer">{entry.kind === 'issue' ? 'Issue' : 'PR'} #{entry.number}</a></td>
          <td>{entry.title || '无标题'}{entry.draft && <small> · 草稿</small>}</td>
          <td>{'runId' in entry ? <Link to={`/projects/${projectId}/tasks/${entry.runId}`}>{entry.draft && entry.runStatus === 'succeeded' ? '已审查，等待作者标记就绪'
            : entry.runReason ? reasonText(entry.runReason) : entry.runStatus ? statusNames[entry.runStatus] ?? intakeReasons[entry.reason] : intakeReasons[entry.reason]}</Link> : intakeReasons[entry.reason]}</td>
        </tr>)}
      </tbody></table></div> : <p className="empty">没有开放的 Issue 或 PR。</p>}
    </> : <p className="empty">尚无完整扫描记录。</p>}
  </section>;
}

export function Monitor({ token, projectId }: { token: string; projectId: string }) {
  const monitor = useQuery({ queryKey: ['monitor', projectId], queryFn: () => api<MonitorView>(token, `/projects/${projectId}/monitor`), refetchInterval: 5000 });
  const runtime = useQuery({ queryKey: ['runtime'], queryFn: () => api<RuntimeHealth>(token, '/runtime'), refetchInterval: 5000 });
  const execution = useQuery({ queryKey: ['execution', projectId], queryFn: () => api<ExecutionView>(token, `/projects/${projectId}/execution`), refetchInterval: 5000 });
  const data = monitor.data, config = execution.data?.config, budget = execution.data?.budget;
  const count = (state: string) => data?.counts.find(c => c.status === state)?.count ?? 0;
  const services = [
    { label: 'API', ok: monitor.isError ? false : data ? true : undefined, detail: '监控接口读取' },
    { label: 'MySQL', ok: runtime.isError ? null : runtime.data?.checks.mysql, detail: '业务状态与事件' },
    { label: 'Redis / 队列', ok: runtime.isError ? null : runtime.data?.checks.redis, detail: '任务运输与派发' },
    { label: 'Scheduler', ok: runtime.isError ? null : runtime.data?.checks.scheduler, detail: `最近心跳 ${dateText(data?.services.find(s => s.service === 'scheduler')?.lastSeenAt)}` },
    { label: '执行主机', ok: execution.isError ? null : execution.data?.executor.online, detail: `所选项目主机 · 最近服务心跳 ${dateText(data?.services.find(s => s.service === 'supervisor')?.lastSeenAt)}` },
    { label: 'Git 接单', ok: monitor.isError ? false : data?.sync ? data.sync.status === 'ok' : undefined,
      detail: data?.sync ? data.sync.status === 'ok' ? `最近成功 ${dateText(data.sync.lastOkAt)}` : `同步失败 · ${reasonText(data.sync.reason)}` : '尚未产生同步记录' },
  ];
  return <><header className="page-heading"><div><p className="eyebrow">EXECUTION MONITOR</p><h1>执行监控</h1><p className="muted">队列、执行器和模型请求的当前状态，每 5 秒刷新。</p></div><span className="fine-print">最近采样 {dateText(data?.observedAt)}</span></header>
    {[...new Set([monitor.error, runtime.error, execution.error].filter(Boolean).map(errorText))].map(message => <p className="error" role="alert" key={message}>{message}</p>) }
    {(monitor.isError || runtime.isError || execution.isError) && <div className="notice warning">部分实时数据无法读取。下方已有数值是最近一次成功采样，不能代表当前健康状态。</div>}
    <GitInboxPanel inbox={data?.gitInbox ?? null} projectId={projectId} />
    <div className="service-grid">{services.map(s => <article className="panel service" key={s.label}><span className={`service-dot ${s.ok ? 'healthy' : s.ok === false ? 'down' : ''}`} /><h2>{s.label}</h2><strong>{s.ok ? '正常' : s.ok === false ? '异常 / 离线' : s.ok === null ? '状态未知' : '读取中'}</strong><p className="fine-print">{s.detail}</p></article>)}</div>
    <div className="stats monitor-stats">{[['排队任务', count('queued')], ['执行中', count('running')], ['等待条件', count('waiting_model_capacity')], ['已完成', count('succeeded')], ['失败 / 取消', count('failed') + count('cancelled')]].map(([name, value]) => <div className="stat" key={name}><span>{name}</span><strong>{data ? value : '—'}</strong></div>)}</div>
    <div className="monitor-columns"><section className="panel"><div className="section-heading"><h2>正在执行</h2><span className="tag">{config ? config.enabled ? '自动派发开启' : '新任务派发暂停' : execution.isError ? '配置未知' : execution.isPending ? '读取配置中' : '未配置派发'}</span></div><p className="muted">共享执行槽：{data ? `${data.capacity.activeDelivery} 个有效租约 / ${data.capacity.onlineSupervisors * data.capacity.slotsPerSupervisor} 个在线配置槽` : '读取中'}（不含 intake）</p>
      {data?.active.length ? <div className="active-runs">{data.active.map(a => <Link to={`/projects/${projectId}/tasks/${a.runId}`} key={a.runId}><strong>{a.title}</strong><span>{stageNames[a.stage]} · 已执行 {elapsed(a.startedAt, null, new Date(data.observedAt).getTime())}</span><small>{a.leaseValid ? '执行租约有效' : '租约过期，等待恢复'} · 至 {dateText(a.leaseExpiresAt)}</small></Link>)}</div> : <p className="empty">{data ? '当前没有正在执行的任务。' : '正在读取执行租约…'}</p>}
      <div className="section-heading"><h3>等待原因</h3></div>{data?.waits.map(w => <div className="wait-row" key={w.reason}><span>{reasonText(w.reason)}</span><strong>{w.count} 条</strong></div>)}{data && !data.waits.length && <p className="muted">没有等待条件的任务。</p>}
    </section><section className="panel"><div className="section-heading"><h2>阶段队列</h2><span className="fine-print">当前项目 · MySQL 状态</span></div><div className="table-scroll"><table><thead><tr><th>阶段</th><th>排队</th><th>执行</th><th>等待</th></tr></thead><tbody>{stages.map(stage => <tr key={stage}><td>{stageNames[stage]}</td>{['queued', 'running', 'waiting_model_capacity'].map(status => <td key={status}>{data ? data.stages.find(s => s.stage === stage && s.status === status)?.count ?? 0 : '—'}</td>)}</tr>)}</tbody></table></div></section></div>
    <section className="panel budget-panel"><div><h2>共享试点预算</h2><p className="muted">所有 Live 项目和探针共用，未知请求保留预留金额。</p></div><strong>{budget ? `${money(budget.committedMicrousd)} / ${budget.limitMicrousd === null ? '不限' : `$${(budget.limitMicrousd / 1000000).toFixed(2)}`}` : '尚无预算数据'}</strong><span>{budget ? `${budget.calls} / ${budget.maxCalls ?? '不限'} 次调用` : '—'}</span></section>
    <section className="panel"><div className="section-heading"><h2>最近模型请求</h2><span className="fine-print">当前项目 · 最近 30 次</span></div>{data ? <CallsTable calls={data.calls} projectId={projectId} /> : <p className="empty">正在读取模型回执…</p>}</section>
    <p className="fine-print coverage-note">这里监控持久任务与服务心跳；不展示未采集的主机 CPU、内存或逐条 Agent 终端日志。</p>
  </>;
}
