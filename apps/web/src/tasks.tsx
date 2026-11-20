import { useEffect, useRef, useState } from 'react';
import { Link, Navigate, matchPath, useLocation, useMatch, useNavigate, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import type { RunSummary } from '../../../packages/contracts/src/index.js';
import { api, errorText } from './api.js';
import { composeReturnTo } from './compose.js';
import { TaskDetail } from './task-detail.js';
import { outcome, stageNames, relativeTime, runLabel } from './task-presenter.js';
import { Icon, Mark } from './icons.js';

export function Tasks({ token, projectId }: { token: string; projectId: string }) {
  const { runId } = useParams(), navigate = useNavigate(), location = useLocation();
  const composing = !!useMatch('/projects/:projectId/new');
  const background = composing ? composeReturnTo(projectId, location.state) : `${location.pathname}${location.search}`;
  const [pathname, searchParams = ''] = background.split('?');
  const backgroundRunId = matchPath('/projects/:projectId/tasks/:runId?', pathname!)?.params.runId;
  const listOnly = new URLSearchParams(searchParams).get('list') === '1';
  const [search, setSearch] = useState(''), [filter, setFilter] = useState('all');
  const input = useRef<HTMLInputElement>(null), workspace = useRef<HTMLDivElement>(null);
  const archived = filter === 'archived';
  const query = useQuery({ queryKey: ['runs', projectId, archived], queryFn: () => api<{ runs: RunSummary[] }>(token, `/projects/${projectId}/runs${archived ? '?archived=1' : ''}`), refetchInterval: 5000 });
  const runs = query.data?.runs ?? [];
  const counts: Record<string, number | null> = archived
    ? { all: null, active: null, attention: null, done: null, archived: runs.length }
    : {
      all: runs.length,
      active: runs.filter(run => ['queued', 'running'].includes(run.status)).length,
      attention: runs.filter(run => ['waiting_model_capacity', 'failed'].includes(run.status)).length,
      done: runs.filter(run => ['succeeded', 'cancelled'].includes(run.status)).length,
      archived: null,
    };
  const filtered = runs.filter(run => (!search || `${run.title} ${run.id}`.toLowerCase().includes(search.toLowerCase())) &&
    (filter === 'all' || archived || (filter === 'active' ? ['queued', 'running'].includes(run.status) : filter === 'attention' ? ['waiting_model_capacity', 'failed'].includes(run.status) : ['succeeded', 'cancelled'].includes(run.status))));
  const preferred = runs.find(run => run.status === 'running') ?? runs.find(run => run.status === 'queued') ?? runs[0];
  const selectedId = runId ?? backgroundRunId ?? (listOnly ? undefined : preferred?.id);
  const openCompose = () => navigate(`/projects/${projectId}/new`, { state: { returnTo: `${location.pathname}${location.search}` } });

  useEffect(() => { if (workspace.current) workspace.current.scrollTop = 0; }, [selectedId]);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (!composing && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); input.current?.focus(); }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [composing]);

  if (!runId && preferred && !composing && !listOnly) return <Navigate to={`/projects/${projectId}/tasks/${preferred.id}`} replace />;
  return <div className={`workbench ${selectedId ? 'has-selection' : ''}`}>
    <aside className="task-inbox" aria-label="任务列表">
      <div className="inbox-heading"><div><p className="eyebrow">WORKSPACE</p><h1>任务</h1></div><button className="icon-button primary-icon" title="新建需求" aria-label="新建需求" onClick={openCompose}><Icon name="plus" /></button></div>
      <div className="inbox-search"><Icon name="search" size={16} /><input ref={input} type="search" aria-label="搜索任务" placeholder="搜索任务…" value={search} onChange={event => setSearch(event.target.value)} onKeyDown={event => { if (event.key === 'Escape' && search) { event.stopPropagation(); setSearch(''); } }} /><kbd>⌘ K</kbd></div>
      <div className="inbox-filters" aria-label="筛选任务">{[['all', '全部'], ['active', '进行中'], ['attention', '需关注'], ['done', '已结案'], ['archived', '已归档']].map(([id, label]) => <button key={id} aria-pressed={filter === id} onClick={() => setFilter(id!)}>{label}{counts[id!] != null && <span>{counts[id!]}</span>}</button>)}</div>
      <div className="inbox-list">
        {query.isError && <div className="inline-error" role="alert">{errorText(query.error)}<button className="text-button" onClick={() => void query.refetch()}>重新读取</button></div>}
        {query.isPending && <div className="loading-lines" aria-label="正在读取任务"><i /><i /><i /></div>}
        {filtered.map(run => <Link key={run.id} className={`inbox-item ${selectedId === run.id ? 'selected' : ''}`} aria-current={selectedId === run.id ? 'page' : undefined} to={`/projects/${projectId}/tasks/${run.id}`}>
          <div className="inbox-meta"><span className={`state-dot ${run.status}`} /><span>{runLabel(run)}</span><time title={new Date(run.updatedAt).toLocaleString('zh-CN')}>{relativeTime(run.updatedAt)}</time></div>
          <h2 title={run.title}>{run.title}</h2><p>{run.status === 'running' || run.status === 'queued' ? stageNames[run.stage] : outcome(run).title}</p>
          <div className="inbox-item-bottom"><code>{run.id.slice(0, 8)}</code><Icon name="chevron" size={13} /></div>
        </Link>)}
        {query.data && !filtered.length && <div className="empty-state compact"><Icon name="search" size={24} /><strong>{runs.length ? '没有匹配的任务' : archived ? '暂无归档任务' : '暂无任务'}</strong><p>{runs.length ? '换个关键词或状态' : archived ? '归档任务显示在这里' : '提交需求或等待 GitHub Issue'}</p>{runs.length > 0 && <button className="text-button" onClick={() => { setSearch(''); setFilter('all'); }}>清除筛选</button>}</div>}
      </div>
      <div className="inbox-footer"><span>最近 100 条 · {filtered.length} 条匹配</span><button className="text-button" onClick={openCompose}><Icon name="plus" size={13} />新需求</button></div>
    </aside>
    <div className="task-workspace" ref={workspace}>{selectedId ? <TaskDetail key={`${projectId}-${selectedId}`} token={token} projectId={projectId} runId={selectedId} /> : <div className="workspace-empty"><div className="empty-mark"><Mark /></div><p className="eyebrow">WORKSPACE</p><h2>未选择任务</h2><p>从左侧选择任务，或创建新需求。</p><button className="primary" onClick={openCompose}>新建需求 <Icon name="arrow" size={16} /></button></div>}</div>
  </div>;
}
