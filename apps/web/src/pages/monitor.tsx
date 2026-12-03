import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, Boxes, CircleAlert, Clock, Cpu, GitPullRequest, Hammer, HeartPulse, Layers, MemoryStick, RefreshCw, Square } from 'lucide-react';
import { agentLabel, type InboxEntry, type Monitor, type MonitorActive, type MonitorQueued, type SyncResult } from '../../../../packages/contracts/src/index.js';
import { api, errorText } from '../api.js';
import { ago, duration, money, nextPhase, phaseLabel } from '../format.js';
import { Badge, ConfirmModal, GithubMark, Skeleton, StatusIcon, toast } from '../ui.js';
import { EntryRow } from './inbox.js';

const agentName = agentLabel;

export const gigabytes = (value: number) => value >= 1024 ** 3 ? `${(value / 1024 ** 3).toFixed(1)} GiB` : `${Math.round(value / 1024 ** 2)} MiB`;

function useNow(interval = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), interval); return () => clearInterval(timer); }, [interval]);
  return now;
}

function LiveDuration({ from }: { from: string | null }) {
  const now = useNow();
  return <>{from ? duration(Math.max(0, now - Date.parse(from))) : '—'}</>;
}

function LiveHeartbeat({ at }: { at: string | null }) {
  const now = useNow();
  const heartbeat = at ? Math.max(0, Math.round((now - Date.parse(at)) / 1000)) : null;
  const stale = heartbeat !== null && heartbeat > 60;
  return <span className={`row ${stale ? 'tone-bad' : ''}`} style={{ gap: 4 }}>
    <HeartPulse size={12} />Worker 续租 {heartbeat === null ? '—' : `${heartbeat} 秒前`}
  </span>;
}

export function useMonitor(enabled = true) {
  return useQuery({ queryKey: ['monitor'], queryFn: () => api<Monitor>('/monitor'), refetchInterval: enabled ? 3000 : false, enabled });
}

function Meter({ value, max, tone }: { value: number; max: number; tone?: 'signal' | 'bad' }) {
  const percent = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  return <span className="meter"><span className={tone ?? (percent > 90 ? 'bad' : percent > 70 ? 'signal' : '')} style={{ width: `${percent}%` }} /></span>;
}

export function Containers({ containers, cpus }: { containers: MonitorActive['containers']; cpus: number | null }) {
  if (!containers.length) return null;
  return <div className="containers">{containers.map(container => <div key={container.name} className="container-row">
    <span className="mono tiny faint ellipsis" title={container.name}>{container.role}</span>
    <span className="usage"><Cpu size={12} />{container.cpu !== null && <Meter value={container.cpu} max={(cpus ?? 1) * 100} />}<span className="tiny">{container.cpu === null ? '—' : `${container.cpu}%`}</span></span>
    <span className="usage"><MemoryStick size={12} />{container.memoryBytes !== null && container.memoryLimitBytes !== null && <Meter value={container.memoryBytes} max={container.memoryLimitBytes} />}<span className="tiny">{container.memoryBytes === null ? '—' : gigabytes(container.memoryBytes)}</span></span>
  </div>)}</div>;
}

function ActiveCard({ entry, cpus, onStop }: { entry: MonitorActive; cpus: number | null; onStop: (entry: MonitorActive) => void }) {
  const { run, session, activity } = entry;
  return <Link to={`/runs/${run.id}`} className="monitor-card">
    <div className="row"><StatusIcon run={run} /><strong className="grow ellipsis">{entry.title}</strong>
      <span className="faint small nowrap">本阶段 <LiveDuration from={entry.phaseStartedAt} /></span>
      <button type="button" className="ghost small" title="停止此次运行" onClick={event => { event.preventDefault(); onStop(entry); }}>
        <Square size={11} fill="currentColor" />停止
      </button></div>
    <div className="monitor-meta">
      <span>{run.projectName}</span><span className="sep" />
      <span>{run.phase === 'step' ? session?.label || nextPhase(run) : `${phaseLabel[run.phase]}${run.phase === 'work' ? ` · 第 ${Math.max(run.round, 1)} 轮` : ''}`}</span>
      {session && <><span className="sep" /><span>{agentName[session.agent]}{session.model ? ` · ${session.model}` : ''}</span></>}
      <span className="sep" /><LiveHeartbeat at={entry.heartbeatAt} />
      <span className="sep" /><span>总历时 <LiveDuration from={run.createdAt} /></span>
    </div>
    {activity && <div className="monitor-activity"><Activity size={13} /><span className="mono ellipsis grow">{activity.text}</span><span className="faint tiny nowrap">上次活动 {ago(activity.at)}</span></div>}
    <Containers containers={entry.containers} cpus={cpus} />
  </Link>;
}

const reasonText = (entry: MonitorQueued, data: Monitor) => entry.reason === 'project_paused' ? '项目已暂停'
  : entry.reason === 'ci' ? '等待 CI，下次复查已安排'
  : entry.reason === 'onboarding' ? '项目初始化后自动继续'
  : entry.reason === 'capacity' ? `并发已满（${data.worker.active}/${data.worker.capacity}）`
  : entry.reason === 'project_busy' ? '同项目有任务在执行，结束后继续' : '等待调度';

export function MonitorPage() {
  const monitor = useMonitor();
  const queryClient = useQueryClient();
  const inbox = useQuery({ queryKey: ['inbox', 'all'], queryFn: () => api<InboxEntry[]>('/inbox') });
  const [stopping, setStopping] = useState<MonitorActive | null>(null);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const cancel = useMutation({
    mutationFn: (runId: string) => api(`/runs/${runId}/cancel`, { body: {} }),
    onSuccess: () => { setStopping(null); toast('已停止运行'); void queryClient.invalidateQueries({ queryKey: ['monitor'] }); void queryClient.invalidateQueries({ queryKey: ['inbox'] }); },
    onError: error => toast(errorText(error), true),
  });
  const syncSource = async (projectId: string, projectName: string) => {
    setSyncingId(projectId);
    try {
      const result = await api<SyncResult>(`/projects/${projectId}/sync`, { body: {} });
      toast(`${projectName}：匹配 ${result.checked} 条，新建 ${result.created}，更新 ${result.updated}`);
      void queryClient.invalidateQueries({ queryKey: ['monitor'] });
      void queryClient.invalidateQueries({ queryKey: ['inbox'] });
    } catch (error) {
      toast(errorText(error), true);
    } finally {
      setSyncingId(null);
    }
  };
  const data = monitor.data;
  const recent = (inbox.data ?? []).filter(entry => !['queued', 'running'].includes(entry.run.status)).slice(0, 8);
  if (monitor.error) return <div className="page"><div className="notice bad"><CircleAlert size={15} />{errorText(monitor.error)}</div></div>;
  if (!data) return <div className="page">
    <span className="sk" style={{ width: 96, height: 22 }} />
    <span className="sk" style={{ width: 340, marginTop: 10 }} />
    <div className="stat-strip" style={{ marginTop: 24 }}>{[0, 1, 2, 3].map(index => <div key={index} className="stat">
      <span className="sk" style={{ width: 56 }} /><span className="sk" style={{ width: 96, height: 18 }} /><span className="sk" style={{ width: 72 }} />
    </div>)}</div>
    <Skeleton rows={4} />
  </div>;
  const costText = data.usage.todayCostUsd > 0 ? money(data.usage.todayCostUsd) : '$0.00';
  return <div className="page">
    <header className="page-head"><div className="title"><h1>运行台</h1>
      <div className="sub"><span>执行中 {data.worker.active}/{data.worker.capacity}</span><span className="sep" /><span>排队 {data.queued.length}</span>
        <span className="sep" /><span className={data.waiting ? 'tone-signal' : ''}>需要你 {data.waiting}</span>
        <span className="sep" />{data.docker.available ? <span>Docker {data.docker.version} · {data.docker.cpus} 核 · {gigabytes(data.docker.memoryBytes ?? 0)}</span> : <span className="tone-bad">Docker 不可用</span>}</div></div>
    </header>
    <div className="stat-strip">
      <div className="stat"><span className="faint small">进程</span><strong className="mono small ellipsis" title={data.worker.id}>{data.worker.id.split(':')[0].split('.')[0]}</strong><span className="faint tiny">启动于 {ago(data.worker.startedAt)}</span></div>
      <div className="stat"><span className="faint small">并发</span><strong>{data.worker.active} / {data.worker.capacity}</strong>
        <span className="caps">{Array.from({ length: data.worker.capacity }, (_, index) => <span key={index} className={index < data.worker.active ? 'on' : ''} />)}</span></div>
      <Link to="/settings/system" className="stat" style={{ textDecoration: 'none', color: 'inherit' }}>
        <span className="faint small">今日费用（UTC）</span>
        <strong className="mono">{costText}{data.usage.dailyCapUsd ? <span className="faint small"> / ${data.usage.dailyCapUsd}</span> : ''}</strong>
        {data.usage.dailyCapUsd ? <Meter value={data.usage.todayCostUsd} max={data.usage.dailyCapUsd} /> : <span className="faint tiny">未设每日上限 · 点击设置</span>}
      </Link>
      <div className="stat"><span className="faint small">工作容器默认上限</span><strong>{data.docker.limits ? `${data.docker.limits.cpus} 核 · ${gigabytes(data.docker.limits.memoryBytes)}` : '—'}</strong><span className="faint tiny">GitHub 每 {data.worker.pollSeconds} 秒拉取（{data.sources.length} 仓）</span></div>
    </div>

    <section className="group">
      <div className="group-title">执行中<span className="num">{data.active.length}</span></div>
      {data.active.length ? <div className="monitor-grid">{data.active.map(entry => <ActiveCard key={entry.run.id} entry={entry} cpus={data.docker.cpus} onStop={setStopping} />)}</div>
        : <p className="faint small" style={{ padding: '0 10px' }}>现在没有任务在执行。</p>}
    </section>

    {data.queued.length > 0 && <section className="group">
      <div className="group-title">排队<span className="num">{data.queued.length}</span></div>
      <div className="rows">{data.queued.map(entry => <Link key={entry.run.id} to={`/runs/${entry.run.id}`} className="entry">
        <span className="entry-icon"><Clock size={16} className="faint" /></span>
        <div className="entry-title"><span className="ellipsis">{entry.title}</span></div>
        <span className="entry-side">{ago(entry.run.updatedAt)}</span>
        <div className="entry-meta"><span>{entry.run.projectName}</span><span>·</span><span>下一步：{nextPhase(entry.run)}</span><span>·</span>
          <span className={entry.reason === 'next' ? '' : 'tone-signal'}>{reasonText(entry, data)}</span></div>
      </Link>)}</div>
    </section>}

    {recent.length > 0 && <section className="group">
      <div className="group-title">最近<span className="num">{recent.length}</span></div>
      <div className="rows">{recent.map(entry => <EntryRow key={entry.run.id} entry={entry} />)}</div>
    </section>}

    <div className="monitor-split">
      <section className="group">
        <div className="group-title">来源</div>
        {data.sources.length ? <div className="rows">{data.sources.map(source => <Link key={source.projectId} to={`/projects/${source.projectId}`} className="entry">
          <span className="entry-icon"><GithubMark size={15} /></span>
          <div className="entry-title"><span className="ellipsis">{source.projectName}</span></div>
          <span className="entry-side row" style={{ gap: 6 }}>
            <span>{source.at ? ago(source.at) : '还没拉取'}</span>
            {source.error !== '项目已暂停' && <button type="button" className="ghost icon small" title="立即拉取" aria-label={`拉取 ${source.projectName}`}
              disabled={syncingId === source.projectId} onClick={event => { event.preventDefault(); void syncSource(source.projectId, source.projectName); }}>
              <RefreshCw size={13} className={syncingId === source.projectId ? 'spin' : ''} />
            </button>}
          </span>
          <div className="entry-meta">{source.error ? <span className="tone-bad ellipsis">{source.error}</span> : <span>{source.at ? `匹配 ${source.checked} · 新建 ${source.created} · 更新 ${source.updated}` : `启动后 ${data.worker.pollSeconds} 秒内拉取`}</span>}</div>
        </Link>)}</div> : <p className="faint small" style={{ padding: '0 10px' }}>没有接入 GitHub 的项目。</p>}
      </section>

      <section className="group">
        <div className="group-title">环境</div>
        {data.builds.map(build => <div key={build.image} className="calm" style={{ marginBottom: 6 }}><Hammer size={15} className="tone-run" /><span className="ellipsis">正在构建 {build.projectName} 的环境 <span className="mono small">{build.image}</span> · <LiveDuration from={build.startedAt} /></span></div>)}
        {data.images.length ? <div className="rows">{data.images.map(image => <div key={image.name} className="entry" style={{ cursor: 'default' }}>
          <span className="entry-icon">{image.name.startsWith('autoship/env-') ? <Layers size={15} className="faint" /> : <Boxes size={15} className="faint" />}</span>
          <div className="entry-title mono small"><span className="ellipsis" title={image.name}>{image.name}</span></div>
          <span className="entry-side">{image.sizeBytes === null ? '—' : gigabytes(image.sizeBytes)}</span>
          <div className="entry-meta">{image.name.startsWith('autoship/env-') ? '项目环境' : '工作镜像'} · 构建于 {ago(image.createdAt)}</div>
        </div>)}</div> : <p className="faint small inline-empty"><Boxes size={14} />还没有镜像。到 <Link className="link" to="/settings/agents">设置 → Agents</Link> 构建工作镜像。</p>}
      </section>
    </div>
    {data.active.length === 0 && data.queued.length === 0 && <p className="faint small row" style={{ gap: 6 }}><GitPullRequest size={13} />新的 issue、PR 和消息进来后会出现在这里。</p>}
    {data.waiting > 0 && <Link className="link small" to="/"><Badge tone="signal">{data.waiting} 件需要你</Badge> 去收件箱处理</Link>}
    {stopping && <ConfirmModal title="停止这次运行？" message={`将终止「${stopping.title}」当前正在执行的容器或进程。已经做出的工作区改动会保留，稍后可以重新处理。`}
      confirmLabel="停止运行" danger busy={cancel.isPending} onConfirm={() => cancel.mutate(stopping.run.id)} onClose={() => setStopping(null)} />}
  </div>;
}
