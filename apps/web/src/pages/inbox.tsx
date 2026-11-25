import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Check, CircleCheck, Inbox as InboxIcon, MessageSquare, PackageCheck, Sparkles, X } from 'lucide-react';
import type { AgentStatus, InboxEntry, Project } from '../../../../packages/contracts/src/index.js';
import { api, errorText } from '../api.js';
import { ago, decisionLabel, errorBrief, money, runState } from '../format.js';
import { GithubMark, Skeleton, StatusIcon, toast, useProviders } from '../ui.js';

function Setup() {
  const providers = useProviders().data ?? [];
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api<Project[]>('/projects') }).data ?? [];
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api<AgentStatus[]>('/agents') }).data ?? [];
  const steps = [
    { done: providers.length > 0, title: '接一个模型', text: '协议、地址和 Key，任意 OpenAI / Anthropic 兼容服务', to: '/settings' },
    { done: agents.some(agent => agent.image.built || agent.host.installed), title: '准备 agent', text: '构建 Docker 工作镜像，或在本机装 pi / Claude Code', to: '/settings/agents' },
    { done: projects.length > 0, title: '添加项目', text: 'GitHub 仓库或本地目录', to: '/projects/new' },
  ];
  return <div className="onboard">
    <span className="empty-icon"><InboxIcon size={20} /></span>
    <h2>还没有要处理的事</h2>
    <p className="muted">准备好下面三样，新的 issue、PR 和你发的消息都会出现在这里。</p>
    <div className="checklist">{steps.map((step, index) => <Link key={step.title} to={step.to} className={`check-step ${step.done ? 'done' : ''}`}>
      <span className="num">{step.done ? <Check size={12} strokeWidth={3} /> : index + 1}</span>
      <span className="grow"><strong>{step.title}</strong><br /><span className="faint small">{step.text}</span></span>
      <ArrowRight size={14} className="step-arrow" />
    </Link>)}</div>
  </div>;
}

function Source({ item }: { item: InboxEntry['item'] }) {
  if (item.kind === 'onboarding') return <><Sparkles size={12} />项目分析</>;
  if (item.kind === 'consolidate') return <><Sparkles size={12} />记忆整理</>;
  if (item.kind === 'acceptance') return <><PackageCheck size={12} />项目验收</>;
  if (item.source === 'manual') return <><MessageSquare size={12} />消息</>;
  return <><GithubMark size={12} />{item.kind === 'pull_request' ? `PR #${item.number}` : `#${item.number}`}</>;
}

export function EntryRow({ entry, showProject = true }: { entry: InboxEntry; showProject?: boolean }) {
  const { run, item, pending } = entry;
  const queryClient = useQueryClient(), navigate = useNavigate();
  const decide = useMutation({
    mutationFn: (verdict: 'approve' | 'reject') => api(`/actions/${pending!.id}/${verdict}`, { body: { version: pending!.payload.version } }),
    onSuccess: (_, verdict) => { toast(verdict === 'approve' ? '已批准，继续处理' : '已拒绝'); void queryClient.invalidateQueries({ queryKey: ['inbox'] }); },
  });
  const finished = run.status === 'done' || run.status === 'cancelled';
  const detail = run.status === 'waiting' ? run.waiting?.message.split('\n')[0] : run.status === 'failed' ? errorBrief(run.error) : null;
  return <Link className="entry" to={`/runs/${run.id}`}>
    <span className="entry-icon"><StatusIcon run={run} /></span>
    <div className="entry-title"><span className="ellipsis">{run.decision?.title ?? item.title}</span>{run.replayOf && <span className="badge">重放</span>}</div>
    <span className="entry-side">
      {run.diff && run.diff.files.length > 0 && <span className="diffstat"><span className="add">+{run.diff.added}</span><span className="del">−{run.diff.removed}</span></span>}
      {run.round > 1 && <span className="mono">R{run.round}</span>}
      {run.usage.costUsd >= 0.01 && <span className="mono">{money(run.usage.costUsd)}</span>}
      <span>{ago(run.updatedAt)}</span>
    </span>
    <div className="entry-meta">
      {showProject && <><span>{run.projectName}</span><span>·</span></>}
      <Source item={item} /><span>·</span>
      <span className="ellipsis">{finished && run.decision ? (run.status === 'cancelled' ? '已停止' : decisionLabel[run.decision.action]) : runState(run)}</span>
    </div>
    {detail && <div className={`entry-detail ellipsis ${run.status === 'failed' ? 'bad' : 'signal'}`}>{detail}</div>}
    {pending && <div className="entry-actions" onClick={event => event.preventDefault()}>
      <button className="small primary" disabled={decide.isPending} onClick={() => decide.mutate('approve')}><Check size={14} />批准</button>
      <button className="small" disabled={decide.isPending} onClick={() => decide.mutate('reject')}><X size={14} />不要</button>
      {pending.kind === 'reply' && <button className="small ghost" onClick={() => navigate(`/runs/${run.id}`)}>改一下再发</button>}
      {decide.error && <span className="error-text">{errorText(decide.error)}</span>}
    </div>}
  </Link>;
}

export function EntryGroups({ entries, showProject = true }: { entries: InboxEntry[]; showProject?: boolean }) {
  const [all, setAll] = useState(false);
  const needs = entries.filter(entry => entry.run.status === 'waiting' || entry.run.status === 'failed');
  const active = entries.filter(entry => entry.run.status === 'queued' || entry.run.status === 'running');
  const done = entries.filter(entry => entry.run.status === 'done' || entry.run.status === 'cancelled');
  const shownDone = all ? done : done.slice(0, 12);
  const group = (title: string, list: InboxEntry[], tone: 'signal' | 'run' | 'muted') => list.length > 0 && <section className={`group group-${tone}`}>
    <div className="group-title"><span className={`group-dot ${tone}`} />{title}<span className="num">{list.length}</span></div>
    <div className="rows">{list.map(entry => <EntryRow key={entry.run.id} entry={entry} showProject={showProject} />)}</div>
  </section>;
  return <>
    {!needs.length && <div className="calm"><CircleCheck size={16} />没有需要你处理的事。</div>}
    {group('需要你', needs, 'signal')}
    {group('进行中', active, 'run')}
    {done.length > 0 && <section className="group group-muted">
      <div className="group-title"><span className="group-dot muted" />已完成<span className="num">{done.length}</span></div>
      <div className="rows">{shownDone.map(entry => <EntryRow key={entry.run.id} entry={entry} showProject={showProject} />)}</div>
      {done.length > shownDone.length && <div className="more-row"><button className="ghost small" onClick={() => setAll(true)}>显示更早的 {done.length - shownDone.length} 条</button></div>}
    </section>}
  </>;
}

export function Inbox() {
  const inbox = useQuery({ queryKey: ['inbox', 'all'], queryFn: () => api<InboxEntry[]>('/inbox') });
  const entries = inbox.data ?? [];
  const needs = entries.filter(entry => entry.run.status === 'waiting' || entry.run.status === 'failed').length;
  const active = entries.filter(entry => entry.run.status === 'queued' || entry.run.status === 'running').length;
  return <div className="page">
    <header className="page-head">
      <div className="title"><h1>收件箱</h1>
        {entries.length > 0 && <div className="sub">{needs ? <span className="tone-signal">{needs} 件需要你</span> : <span>都处理完了</span>}
          {active > 0 && <><span className="sep" /><span>{active} 个进行中</span></>}</div>}</div>
    </header>
    {inbox.isPending ? <Skeleton rows={6} /> : entries.length ? <EntryGroups entries={entries} /> : <Setup />}
    {inbox.error && <div className="notice bad">{errorText(inbox.error)}</div>}
  </div>;
}
