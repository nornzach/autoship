import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Check, CircleCheck, Inbox as InboxIcon, MessageSquare, PackageCheck, Search, Sparkles, X } from 'lucide-react';
import type { AgentStatus, InboxEntry, Project, Settings } from '../../../../packages/contracts/src/index.js';
import { api, errorText } from '../api.js';
import { ago, decisionLabel, errorBrief, money, runState } from '../format.js';
import { GithubMark, Skeleton, StatusIcon, toast, useProviders } from '../ui.js';

function Setup() {
  const providers = useProviders().data ?? [];
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api<Project[]>('/projects') }).data ?? [];
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api<AgentStatus[]>('/agents') }).data ?? [];
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api<Settings>('/settings') }).data;
  const steps = [
    { done: providers.length > 0, title: '接一个模型', text: '协议、地址和 Key，任意 OpenAI / Anthropic 兼容服务', to: '/settings' },
    { done: agents.some(agent => agent.image.built || agent.host.installed), title: '准备 agent', text: '构建 Docker 工作镜像，或在本机装 pi / Claude Code', to: '/settings/agents' },
    { done: Boolean(settings?.github.login || settings?.github.mode === 'none'), title: '连接 GitHub（本地项目可跳过）', text: settings?.github.login ? `已连接 ${settings.github.login}` : '使用本机 gh 登录或填写 Token，用于监听与交付 GitHub 仓库', to: '/settings/github' },
    { done: projects.length > 0, title: '添加项目', text: 'GitHub 仓库或本地目录', to: '/projects/new' },
  ];
  return <div className="onboard">
    <span className="empty-icon"><InboxIcon size={20} /></span>
    <h2>还没有要处理的事</h2>
    <p className="muted">准备好下面几步，新的 issue、PR 和你发的消息都会出现在这里。</p>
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
  const preview = pending?.kind === 'reply' && typeof pending.payload.text === 'string' && pending.payload.text.trim()
    ? pending.payload.text.trim()
    : pending?.kind === 'code' && run.decision?.plan
      ? run.decision.plan.trim()
      : pending?.kind === 'release' && typeof pending.payload.tag === 'string'
        ? `发布标签：${pending.payload.tag}${pending.payload.repository ? ` · ${pending.payload.repository}` : ''}`
        : null;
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
    {preview && <div className="entry-preview">{preview}</div>}
    {pending && <div className="entry-actions" onClick={event => event.preventDefault()}>
      <button className="small primary" disabled={decide.isPending} onClick={() => decide.mutate('approve')}><Check size={14} />批准</button>
      <button className="small" disabled={decide.isPending} onClick={() => decide.mutate('reject')}><X size={14} />不要</button>
      {pending.kind === 'reply' && <button className="small ghost" onClick={() => navigate(`/runs/${run.id}`)}>改一下再发</button>}
      {decide.error && <span className="error-text">{errorText(decide.error)}</span>}
    </div>}
  </Link>;
}

type StatusFilter = 'all' | 'needs' | 'active' | 'done';

export function EntryGroups({ entries, showProject = true, hasMore = false, onLoadMore, query = '', filter = 'all' }: {
  entries: InboxEntry[]; showProject?: boolean; hasMore?: boolean; onLoadMore?: () => void; query?: string; filter?: StatusFilter;
}) {
  const [all, setAll] = useState(false);
  const needs = entries.filter(entry => entry.run.status === 'waiting' || entry.run.status === 'failed');
  const active = entries.filter(entry => entry.run.status === 'queued' || entry.run.status === 'running');
  const done = entries.filter(entry => entry.run.status === 'done' || entry.run.status === 'cancelled');
  const showNeeds = filter === 'all' || filter === 'needs';
  const showActive = filter === 'all' || filter === 'active';
  const showDone = filter === 'all' || filter === 'done';
  const shownDone = all || Boolean(query) || filter === 'done' ? done : done.slice(0, 12);
  const visibleCount = (showNeeds ? needs.length : 0) + (showActive ? active.length : 0) + (showDone ? done.length : 0);
  const group = (title: string, list: InboxEntry[], tone: 'signal' | 'run' | 'muted') => list.length > 0 && <section className={`group group-${tone}`}>
    <div className="group-title"><span className={`group-dot ${tone}`} />{title}<span className="num">{list.length}</span></div>
    <div className="rows">{list.map(entry => <EntryRow key={entry.run.id} entry={entry} showProject={showProject} />)}</div>
  </section>;
  return <>
    {filter === 'all' && !needs.length && !query && <div className="calm"><CircleCheck size={16} />没有需要你处理的事。</div>}
    {visibleCount === 0 && (query || filter !== 'all') && <p className="faint small" style={{ padding: '12px 4px' }}>
      {query ? `没有找到匹配「${query}」的运行。` : '当前筛选下没有运行记录。'}
    </p>}
    {showNeeds && group('需要你', needs, 'signal')}
    {showActive && group('进行中', active, 'run')}
    {showDone && done.length > 0 && <section className="group group-muted">
      <div className="group-title"><span className="group-dot muted" />已完成<span className="num">{done.length}</span></div>
      <div className="rows">{shownDone.map(entry => <EntryRow key={entry.run.id} entry={entry} showProject={showProject} />)}</div>
      {done.length > shownDone.length && <div className="more-row"><button className="ghost small" onClick={() => setAll(true)}>显示更早的 {done.length - shownDone.length} 条</button></div>}
      {hasMore && onLoadMore && (all || Boolean(query) || filter === 'done' || done.length <= shownDone.length) && <div className="more-row"><button className="ghost small" onClick={onLoadMore}>加载更多历史</button></div>}
    </section>}
  </>;
}

export function InboxSearch({ value, onChange, filter, onFilter, counts }: {
  value: string; onChange: (value: string) => void;
  filter?: StatusFilter; onFilter?: (value: StatusFilter) => void;
  counts?: { all: number; needs: number; active: number; done: number };
}) {
  const pills: { id: StatusFilter; label: string; count?: number }[] = [
    { id: 'all', label: '全部', count: counts?.all },
    { id: 'needs', label: '需要你', count: counts?.needs },
    { id: 'active', label: '进行中', count: counts?.active },
    { id: 'done', label: '已完成', count: counts?.done },
  ];
  return <div className="filter-bar">
    <div className="row" style={{ position: 'relative', flex: '1 1 220px', maxWidth: 340 }}>
      <Search size={14} className="faint" style={{ position: 'absolute', left: 10, pointerEvents: 'none' }} />
      <input style={{ paddingLeft: 30, paddingRight: value ? 28 : 10, width: '100%' }} placeholder="搜索标题、项目或 #编号…"
        value={value} onChange={event => onChange(event.target.value)} />
      {value && <button type="button" className="ghost icon small" aria-label="清空搜索" onClick={() => onChange('')}
        style={{ position: 'absolute', right: 4 }}><X size={13} /></button>}
    </div>
    {onFilter && <div className="filter-pills" role="tablist" aria-label="状态筛选">
      {pills.map(pill => <button key={pill.id} type="button" role="tab" aria-selected={(filter ?? 'all') === pill.id}
        className={`filter-pill ${(filter ?? 'all') === pill.id ? 'on' : ''}`} onClick={() => onFilter(pill.id)}>
        {pill.label}{pill.count !== undefined && pill.count > 0 && <span className="faint">{pill.count}</span>}
      </button>)}
    </div>}
  </div>;
}

export function useDebounced(value: string, ms = 220) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

export function Inbox() {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [limit, setLimit] = useState(200);
  const q = useDebounced(search.trim());
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (limit !== 200) params.set('limit', String(limit));
  const queryStr = params.toString();
  const inbox = useQuery({
    queryKey: q || limit !== 200 ? ['inbox', 'all', q, limit] : ['inbox', 'all'],
    queryFn: () => api<InboxEntry[]>(`/inbox${queryStr ? `?${queryStr}` : ''}`),
  });
  const entries = inbox.data ?? [];
  const needs = entries.filter(entry => entry.run.status === 'waiting' || entry.run.status === 'failed').length;
  const active = entries.filter(entry => entry.run.status === 'queued' || entry.run.status === 'running').length;
  const done = entries.filter(entry => entry.run.status === 'done' || entry.run.status === 'cancelled').length;
  return <div className="page">
    <header className="page-head">
      <div className="title"><h1>收件箱</h1>
        {entries.length > 0 && <div className="sub">{needs ? <span className="tone-signal">{needs} 件需要你</span> : <span>都处理完了</span>}
          {active > 0 && <><span className="sep" /><span>{active} 个进行中</span></>}</div>}</div>
    </header>
    {(entries.length > 0 || search) && <InboxSearch value={search} onChange={setSearch} filter={filter} onFilter={setFilter} counts={{ all: entries.length, needs, active, done }} />}
    {inbox.isPending ? <Skeleton rows={6} /> : (entries.length || q)
      ? <EntryGroups entries={entries} query={q} filter={filter} hasMore={entries.length >= limit && limit < 1000} onLoadMore={() => setLimit(current => Math.min(current + 200, 1000))} />
      : <Setup />}
    {inbox.error && <div className="notice bad">{errorText(inbox.error)}</div>}
  </div>;
}
