import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AgentStatus, InboxEntry, Project } from '../../../../packages/contracts/src/index.js';
import { api, errorText } from '../api.js';
import { ago, decisionLabel, money, runState, runTone, sourceLabel } from '../format.js';
import { Dot, Pill, useProviders } from '../ui.js';

type Filter = 'mine' | 'active' | 'done' | 'all';
const filters: { id: Filter; label: string; match: (entry: InboxEntry) => boolean }[] = [
  { id: 'mine', label: '需要你', match: entry => entry.run.status === 'waiting' || entry.run.status === 'failed' },
  { id: 'active', label: '进行中', match: entry => entry.run.status === 'queued' || entry.run.status === 'running' },
  { id: 'done', label: '已完成', match: entry => entry.run.status === 'done' || entry.run.status === 'cancelled' },
  { id: 'all', label: '全部', match: () => true },
];

function Setup({ compose }: { compose: () => void }) {
  const providers = useProviders().data ?? [];
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api<Project[]>('/projects') }).data ?? [];
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api<AgentStatus[]>('/agents') }).data ?? [];
  const agentReady = agents.some(agent => agent.image.built || agent.host.installed);
  const steps = [
    { done: providers.length > 0, title: '添加一个模型', text: '填协议、地址和 Key', to: '/settings/models' },
    { done: agentReady, title: '准备 agent', text: '构建 Docker 工作镜像，或在宿主机安装 pi / Claude Code', to: '/settings/agents' },
    { done: projects.length > 0, title: '添加一个项目', text: 'GitHub 仓库或本地目录，怎么验证由 agent 判断', to: '/projects/new' },
  ];
  const ready = steps.every(step => step.done);
  return <div className="empty">
    <h2>{ready ? '收件箱是空的' : '三步开始'}</h2>
    <p>{ready ? 'GitHub 上的新 issue / PR 会自动出现在这里，你也可以直接发消息。' : '配好以后，新 issue / PR 和你发的消息都会自动判断、处理。'}</p>
    {ready ? <div style={{ marginTop: 18 }}><button className="primary" onClick={compose}>发一条消息</button></div>
      : <div className="setup-steps">{steps.map((step, index) => <Link key={step.title} to={step.to} className={`setup-step ${step.done ? 'done' : ''}`} style={{ color: 'inherit', textDecoration: 'none' }}>
        <span className="num">{step.done ? '✓' : index + 1}</span>
        <span className="grow"><strong>{step.title}</strong><br /><span className="subtle small-text">{step.text}</span></span>
        {!step.done && <span className="faint">→</span>}
      </Link>)}</div>}
  </div>;
}

export function EntryRow({ entry, showProject = true }: { entry: InboxEntry; showProject?: boolean }) {
  const { run, item, pending } = entry;
  const queryClient = useQueryClient(), navigate = useNavigate();
  const decide = useMutation({
    mutationFn: (verdict: 'approve' | 'reject') => api(`/actions/${pending!.id}/${verdict}`, { body: {} }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['inbox'] }),
  });
  const detail = run.status === 'waiting' ? run.waiting?.message
    : run.status === 'failed' ? run.error
    : run.decision ? `${decisionLabel[run.decision.action]} · ${run.decision.reason}` : item.source === 'manual' ? '' : item.author;
  return <Link className="entry" to={`/runs/${run.id}`}>
    <Dot tone={runTone(run)} />
    <div className="entry-title">
      {showProject && <span className="faint" style={{ fontWeight: 500 }}>{run.projectName}</span>}
      <span className="tag">{sourceLabel(item)}</span>
      <span className="ellipsis">{run.decision?.title ?? item.title}</span>
      {run.replayOf && <span className="tag">重放</span>}
    </div>
    <div className="entry-side"><span>{ago(run.updatedAt)}</span>{money(run.usage.costUsd) && <span>{money(run.usage.costUsd)}</span>}</div>
    <div className="entry-meta">
      <Pill tone={runTone(run)}>{runState(run)}</Pill>
      {detail && <span className="ellipsis">{detail}</span>}
    </div>
    {pending && <div className="entry-actions" onClick={event => event.preventDefault()}>
      <button className="small primary" disabled={decide.isPending} onClick={() => decide.mutate('approve')}>批准</button>
      <button className="small" disabled={decide.isPending} onClick={() => decide.mutate('reject')}>不要</button>
      {pending.kind === 'reply' && <button className="small ghost" onClick={() => navigate(`/runs/${run.id}`)}>改一下再发</button>}
      {decide.error && <span className="error-text">{errorText(decide.error)}</span>}
    </div>}
  </Link>;
}

export function Inbox({ compose }: { compose: () => void }) {
  const inbox = useQuery({ queryKey: ['inbox', 'all'], queryFn: () => api<InboxEntry[]>('/inbox') });
  const entries = inbox.data ?? [];
  const [filter, setFilter] = useState<Filter>(() => entries.some(filters[0]!.match) ? 'mine' : 'all');
  const current = filters.find(entry => entry.id === filter)!;
  const shown = entries.filter(current.match);
  return <div className="page">
    <div className="page-head"><h1>收件箱</h1><span className="spacer" /><button onClick={compose}>＋ 发消息</button></div>
    {inbox.isPending ? null : !entries.length ? <div className="card"><Setup compose={compose} /></div> : <>
      <div className="tabs">{filters.map(entry => <a key={entry.id} href="#" className={`tab ${filter === entry.id ? 'active' : ''}`}
        onClick={event => { event.preventDefault(); setFilter(entry.id); }}>{entry.label}<span className="num">{entries.filter(entry.match).length}</span></a>)}</div>
      {shown.length ? <div className="card list">{shown.map(entry => <EntryRow key={entry.run.id} entry={entry} />)}</div>
        : <div className="card empty"><p>{filter === 'mine' ? '没有需要你处理的事。' : '这里还没有内容。'}</p></div>}
    </>}
    {inbox.error && <p className="error-text">{errorText(inbox.error)}</p>}
  </div>;
}
