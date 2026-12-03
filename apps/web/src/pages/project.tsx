import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleAlert, FlaskConical, Folder, GitBranch, Inbox as InboxIcon, MessageSquare, Pause, Pencil, Pin, PinOff, Play, RefreshCw, Sparkles, Trash } from 'lucide-react';
import type { ActionKind, AgentId, AgentStatus, Autonomy, InboxEntry, Memory, Phase, Policy, Project, ProjectSettings, RunStatus, SyncResult } from '../../../../packages/contracts/src/index.js';
import { api, errorText } from '../api.js';
import { actionLabel, ago, errorBrief, errorNextStep, phaseLabel } from '../format.js';
import { ConfirmModal, Empty, GithubMark, ModelPicker, SaveBar, Segmented, Setting, SettingsGroup, Skeleton, Textarea, toast, useProviders } from '../ui.js';
import { FlowTab } from './flow.js';
import { EntryGroups, InboxSearch, useDebounced } from './inbox.js';
import { NotifyTab } from './notify.js';
import { EnvironmentFields, parseWorkspace } from '../workspace-field.js';

const tabs = [
  { id: '', label: '运行' }, { id: 'brief', label: '说明与规则' }, { id: 'memory', label: '记忆' }, { id: 'flow', label: '流程' },
  { id: 'policy', label: '自治' }, { id: 'notify', label: '通知' }, { id: 'settings', label: '设置' },
];

function useSave(project: Project) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (patch: Partial<Project>) => api<Project>(`/projects/${project.id}`, { method: 'PATCH', body: patch }),
    onSuccess: updated => { queryClient.setQueryData(['project', project.id], updated); void queryClient.invalidateQueries({ queryKey: ['projects'] }); toast('已保存'); },
  });
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function Runs({ project, compose }: { project: Project; compose: () => void }) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'all' | 'needs' | 'active' | 'done'>('all');
  const [limit, setLimit] = useState(200);
  const q = useDebounced(search.trim());
  const params = new URLSearchParams({ projectId: project.id });
  if (q) params.set('q', q);
  if (limit !== 200) params.set('limit', String(limit));
  const entries = useQuery({
    queryKey: q || limit !== 200 ? ['inbox', project.id, q, limit] : ['inbox', project.id],
    queryFn: () => api<InboxEntry[]>(`/inbox?${params.toString()}`),
  });
  if (entries.isPending) return <Skeleton rows={5} />;
  const list = entries.data ?? [];
  if (!list.length && !q) return <Empty icon={InboxIcon} title="还没有运行"><p className="muted">{project.repo ? '新的 issue 和 PR 会自动出现在这里。' : '发一条消息，让它开始第一次运行。'}</p>
    <button className="primary" style={{ marginTop: 4 }} onClick={compose}><MessageSquare size={15} />发消息</button></Empty>;
  const counts = {
    all: list.length,
    needs: list.filter(entry => entry.run.status === 'waiting' || entry.run.status === 'failed').length,
    active: list.filter(entry => entry.run.status === 'queued' || entry.run.status === 'running').length,
    done: list.filter(entry => entry.run.status === 'done' || entry.run.status === 'cancelled').length,
  };
  return <>
    <InboxSearch value={search} onChange={setSearch} filter={filter} onFilter={setFilter} counts={counts} />
    <EntryGroups entries={list} showProject={false} query={q} filter={filter} hasMore={list.length >= limit && limit < 1000}
      onLoadMore={() => setLimit(current => Math.min(current + 200, 1000))} />
  </>;
}

interface OnboardingInfo { id: string; status: RunStatus; phase: Phase; error: string | null; updatedAt: string; finishedAt: string | null }

function Brief({ project, onboarding, onAnalyze, analyzing, onDirty }: {
  project: Project; onboarding: OnboardingInfo | null; onAnalyze: () => void; analyzing: boolean; onDirty?: (dirty: boolean) => void;
}) {
  const [brief, setBrief] = useState(project.brief), [rules, setRules] = useState(project.rules);
  const editedRef = useRef({ brief: false, rules: false });
  useEffect(() => { if (!editedRef.current.brief) setBrief(project.brief); }, [project.brief]);
  useEffect(() => { if (!editedRef.current.rules) setRules(project.rules); }, [project.rules]);
  const dirty = brief !== project.brief || rules !== project.rules;
  useEffect(() => { onDirty?.(dirty); return () => onDirty?.(false); }, [dirty, onDirty]);
  const save = useSave(project);
  return <div className="settings">
    <SettingsGroup title="项目上下文" description="由 agent 从提交历史、维护记录与代码结构中自动提炼，你可以随时补充、修改或重新分析。">
      {onboarding?.status === 'done' && <div className="settings-pad" style={{ paddingBottom: 0 }}>
        <div className="row wrap small muted">
          <Sparkles size={13} className="tone-run" />
          <span>最近一次自动深度分析完成于 {ago(onboarding.finishedAt ?? onboarding.updatedAt)}</span>
          <Link className="link" to={`/runs/${onboarding.id}`}>审查分析过程 →</Link>
          <button className="ghost small" style={{ marginLeft: 'auto' }} disabled={analyzing} onClick={onAnalyze}>重新分析</button>
        </div>
      </div>}
      <Setting stacked label="项目说明" description="定位、核心模块、架构习惯、配置与发布方式。判断、编码和每个节点都会读。">
        <Textarea rows={6} value={brief} onChange={event => { editedRef.current.brief = true; setBrief(event.target.value); }} /></Setting>
      <Setting stacked label="规则" description="必须遵守的约束与边界。比如：不接受新依赖；破坏性 API 变更一律问我。">
        <Textarea rows={4} value={rules} onChange={event => { editedRef.current.rules = true; setRules(event.target.value); }} /></Setting>
    </SettingsGroup>
    <SaveBar dirty={dirty} saving={save.isPending} error={save.error}
      onSave={() => save.mutate({ brief, rules }, { onSuccess: () => { editedRef.current = { brief: false, rules: false }; } })}
      onReset={() => { editedRef.current = { brief: false, rules: false }; setBrief(project.brief); setRules(project.rules); }} />
  </div>;
}

const kinds: { kind: ActionKind; hint: string }[] = [
  { kind: 'reply', hint: '在 issue / PR 下回复' }, { kind: 'label', hint: '打标签、标记重复' }, { kind: 'code', hint: '判断要做之后开始写代码' },
  { kind: 'pr', hint: '验证通过后推分支、开 PR' }, { kind: 'close', hint: '关闭 issue' }, { kind: 'merge', hint: 'CI 通过后合并 PR' }, { kind: 'release', hint: '按 Agent 提议发布' },
];

function PolicyTab({ project, onDirty }: { project: Project; onDirty?: (dirty: boolean) => void }) {
  const [policy, setPolicy] = useState<Policy>(project.policy);
  const dirty = !same(policy, project.policy);
  useEffect(() => { if (!dirty) setPolicy(project.policy); }, [project.policy]);
  useEffect(() => { onDirty?.(dirty); return () => onDirty?.(false); }, [dirty, onDirty]);
  const save = useSave(project);
  const set = (kind: ActionKind, level: Autonomy) => setPolicy({ ...policy, levels: { ...policy.levels, [kind]: level } });
  return <div className="settings">
    <SettingsGroup compact title="对外动作" description="每一类动作自动做、先问你，还是不做；新版本不继承旧版本的批准。">
      {kinds.map(({ kind, hint }) => <Setting key={kind} label={actionLabel[kind]} description={hint}>
        <div><Segmented<Autonomy> value={policy.levels[kind]} onChange={level => set(kind, level)}
          options={[{ value: 'auto', label: '自动' }, { value: 'ask', label: '问我', tone: 'signal' }, { value: 'off', label: '不做', tone: 'muted' }]} /></div>
      </Setting>)}
      <Setting label="高风险时先问我" description="开启时，高风险的编码和交付动作从「自动」改为「问我」。关闭后遵循各动作策略，不影响独立验收。">
        <label className="check"><input type="checkbox" checked={policy.askOnHighRisk} onChange={event => setPolicy({ ...policy, askOnHighRisk: event.target.checked })} />开启</label></Setting>
    </SettingsGroup>
    <SettingsGroup compact title="外部用户">
      <Setting label="外部贡献的编码、合并或直接发版先问我" description="仅信任所有者和协作者的新评论来唤醒任务。外部代码始终在 Docker 内执行。">
        <label className="check"><input type="checkbox" checked={policy.codeTrustedOnly} onChange={event => setPolicy({ ...policy, codeTrustedOnly: event.target.checked })} />开启</label></Setting>
      <Setting label="回复前先给我看" description="给外部用户的回复，发出去之前等你确认。">
        <label className="check"><input type="checkbox" checked={policy.askBeforeReplyingStrangers} onChange={event => setPolicy({ ...policy, askBeforeReplyingStrangers: event.target.checked })} />开启</label></Setting>
    </SettingsGroup>
    <SaveBar dirty={dirty} saving={save.isPending} error={save.error} onSave={() => save.mutate({ policy })} onReset={() => setPolicy(project.policy)} />
  </div>;
}

function MemoryRow({ project, memory, onChange }: { project: Project; memory: Memory; onChange: (list: Memory[]) => void }) {
  const [editing, setEditing] = useState(false), [draft, setDraft] = useState(memory.content);
  const patch = useMutation({ mutationFn: (body: Partial<Memory>) => api<Memory[]>(`/projects/${project.id}/memories/${memory.id}`, { method: 'PATCH', body }),
    onSuccess: (list, body) => { onChange(list); setEditing(false); if (body.pinned !== undefined) toast(body.pinned ? '已设为前置' : '已移出前置'); } });
  const remove = useMutation({ mutationFn: () => api<Memory[]>(`/projects/${project.id}/memories/${memory.id}`, { method: 'DELETE' }), onSuccess: list => { onChange(list); toast('已删除'); } });
  return <div className="item-row" style={{ alignItems: 'flex-start' }}>
    <div className="grow stack tight">
      {editing ? <Textarea rows={3} autoFocus value={draft} onChange={event => setDraft(event.target.value)} /> : <p style={{ whiteSpace: 'pre-wrap' }}>{memory.content}</p>}
      <p className="faint small">{memory.sourceRunId ? <Link className="link" to={`/runs/${memory.sourceRunId}`}>agent 在一次运行里记下</Link> : '你写的'} · {ago(memory.createdAt)}</p>
    </div>
    <div className="actions">{editing ? <><button className="ghost small" onClick={() => { setEditing(false); setDraft(memory.content); }}>取消</button>
      <button className="primary small" disabled={!draft.trim() || patch.isPending} onClick={() => patch.mutate({ content: draft })}>保存</button></>
      : <><button className="ghost icon small" title="编辑" aria-label="编辑" onClick={() => setEditing(true)}><Pencil size={14} /></button>
        <button className="ghost icon small" title={memory.pinned ? '移出前置' : '设为前置'} aria-label={memory.pinned ? '移出前置' : '设为前置'} onClick={() => patch.mutate({ pinned: !memory.pinned })}>{memory.pinned ? <PinOff size={14} /> : <Pin size={14} />}</button>
        <button className="ghost icon small" title="删除" aria-label="删除" onClick={() => remove.mutate()}><Trash size={14} /></button></>}</div>
  </div>;
}

function MemoryTab({ project }: { project: Project }) {
  const queryClient = useQueryClient(), navigate = useNavigate();
  const memories = useQuery({ queryKey: ['memories', project.id], queryFn: () => api<Memory[]>(`/projects/${project.id}/memories`) });
  const [draft, setDraft] = useState('');
  const set = (list: Memory[]) => queryClient.setQueryData(['memories', project.id], list);
  const add = useMutation({ mutationFn: () => api<Memory[]>(`/projects/${project.id}/memories`, { body: { content: draft, pinned: true } }), onSuccess: list => { set(list); setDraft(''); toast('已添加'); } });
  const consolidate = useMutation({
    mutationFn: () => api<{ runId: string; reused: boolean }>(`/projects/${project.id}/memories/consolidate`, { body: {} }),
    onSuccess: ({ runId }) => { toast('已开始整理记忆'); navigate(`/runs/${runId}`); },
    onError: error => toast(errorText(error), true),
  });
  const list = memories.data ?? [];
  const pinned = list.filter(memory => memory.pinned), learned = list.filter(memory => !memory.pinned);
  return <div className="settings">
    <SettingsGroup title="前置记忆" description="你写的准确事实，每份指令都放在最前面。适合写进沙盒后必须知道的：依赖和版本、测试要启动的服务、环境变量、不能跑的命令。">
      <div className="settings-pad stack">
        <Textarea rows={3} placeholder={'比如：集成测试通过 mysql:3306 连接临时数据库\n只能用 pnpm，不要生成 package-lock.json'} value={draft}
          onChange={event => setDraft(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && draft.trim() && !add.isPending) add.mutate(); }} />
        <div className="row"><button className="primary" disabled={!draft.trim() || add.isPending} onClick={() => add.mutate()}>添加</button><span className="faint small"><kbd>⌘</kbd> <kbd>↵</kbd></span>
          {add.error && <span className="error-text">{errorText(add.error)}</span>}</div>
        {pinned.length > 0 && <div className="panel panel-list">{pinned.map(memory => <MemoryRow key={memory.id} project={project} memory={memory} onChange={set} />)}</div>}
      </div>
    </SettingsGroup>
    <SettingsGroup title="agent 学到的" description="从初始化历史分析与每次任务处理中自动沉淀的习惯与约束。确认无误的可以设为前置，累计较多时会自动整理。">
      <div className="settings-pad stack">
        {learned.length >= 2 && <div className="row"><span className="faint small grow">共 {learned.length} 条学到的记忆</span>
          <button className="small" disabled={consolidate.isPending} onClick={() => consolidate.mutate()}><Sparkles size={13} />{consolidate.isPending ? '启动中…' : '由 agent 整理演进'}</button></div>}
        {memories.isPending ? <Skeleton rows={3} /> : learned.length
          ? <div className="panel panel-list">{learned.map(memory => <MemoryRow key={memory.id} project={project} memory={memory} onChange={set} />)}</div>
          : <p className="faint small">还没有学到的记忆。</p>}
      </div>
    </SettingsGroup>
  </div>;
}

const repositoryForm = (project: Project) => ({ name: project.name, source: project.repo ? 'github' as const : 'local' as const,
  repo: project.repo ?? '', localPath: project.localPath ?? '', baseBranch: project.baseBranch });

function SettingsTab({ project, onDirty }: { project: Project; onDirty?: (dirty: boolean) => void }) {
  const initial = repositoryForm(project);
  const drafting = useIsMutating({ mutationKey: ['environment-draft'] }) > 0;
  const [form, setForm] = useState(initial);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const github = form.source === 'github';
  const source = { repo: github ? form.repo.trim() || null : null, localPath: github ? null : form.localPath.trim() || null };
  const [settings, setSettings] = useState<ProjectSettings>(project.settings);
  const [workspaceDraft, setWorkspaceDraft] = useState<string | null>(null);
  const workspaceText = workspaceDraft ?? (project.settings.workspace ? JSON.stringify(project.settings.workspace, null, 2) : '');
  const [touched, setTouched] = useState<Set<keyof ProjectSettings>>(() => new Set());
  const touchedRef = useRef(touched);
  touchedRef.current = touched;
  useEffect(() => {
    setSettings(current => {
      const next = { ...current };
      for (const key of Object.keys(project.settings) as (keyof ProjectSettings)[]) {
        if (!touchedRef.current.has(key)) (next as any)[key] = project.settings[key];
      }
      return next;
    });
  }, [project.settings]);
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api<AgentStatus[]>('/agents') }).data ?? [];
  const providers = useProviders().data ?? [];
  const save = useSave(project);
  const navigate = useNavigate(), queryClient = useQueryClient();
  const remove = useMutation({ mutationFn: () => api(`/projects/${project.id}`, { method: 'DELETE' }), onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['projects'] }); toast('项目已删除'); navigate('/'); } });
  const tryVerify = useMutation({ mutationFn: () => api<{ runId: string }>(`/projects/${project.id}/verify`, { body: {} }),
    onSuccess: ({ runId }) => navigate(`/runs/${runId}`) });
  const patch = (next: Partial<ProjectSettings>) => {
    setSettings(current => ({ ...current, ...next }));
    setTouched(current => new Set([...current, ...(Object.keys(next) as (keyof ProjectSettings)[])]));
  };
  const native = settings.execution === 'host';
  const setAgent = (id: AgentId, entry: Partial<ProjectSettings['coding']['agents'][AgentId]>) =>
    patch({ coding: { ...settings.coding, agents: { ...settings.coding.agents, [id]: { ...settings.coding.agents[id], ...entry } } } });
  const changedSettings = () => {
    const diff: Partial<ProjectSettings> = {};
    for (const key of touched) {
      if (key === 'flow') continue;
      if (!same(settings[key], project.settings[key])) (diff as any)[key] = settings[key];
    }
    return diff;
  };
  const dirty = workspaceDraft !== null || !same(form, initial) || Object.keys(changedSettings()).length > 0;
  useEffect(() => { onDirty?.(dirty); return () => onDirty?.(false); }, [dirty, onDirty]);
  const dockerMissingModel = !native && (!settings.triage.model.providerId || !settings.coding.agents[settings.coding.default]?.model.providerId);
  const firstProvider = providers.find(entry => entry.hasKey && entry.models.length > 0) ?? providers[0];
  const fillDefaultModel = () => {
    if (!firstProvider) return;
    const model = { providerId: firstProvider.id, model: firstProvider.models[0] ?? '' };
    const nextAgents = { ...settings.coding.agents };
    for (const id of Object.keys(nextAgents) as AgentId[]) {
      if (nextAgents[id].enabled && !nextAgents[id].model.providerId) nextAgents[id] = { ...nextAgents[id], model };
    }
    patch({
      ...(settings.triage.model.providerId ? {} : { triage: { ...settings.triage, model } }),
      coding: { ...settings.coding, agents: nextAgents },
    });
  };
  const where = [{ value: 'docker' as const, label: 'Docker 容器' }, { value: 'host' as const, label: '宿主机' }];
  return <div className="settings">
    <SettingsGroup title="仓库">
      <Setting label="名称"><input value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} /></Setting>
      <Setting label="基础分支"><input className="code" value={form.baseBranch} onChange={event => setForm({ ...form, baseBranch: event.target.value })} /></Setting>
      <Setting label="项目来源"><Segmented value={form.source} onChange={source => setForm({ ...form, source })} options={[{ value: 'github', label: 'GitHub 仓库' }, { value: 'local', label: '本地目录' }]} /></Setting>
      {github ? <Setting label="GitHub 仓库" description="从这个仓库拉取条目并交付。"><input className="code" placeholder="owner/repo" value={form.repo} onChange={event => setForm({ ...form, repo: event.target.value })} /></Setting>
        : <Setting label="本地目录" description="从这个目录克隆，并把分支推回这里。"><input className="code" value={form.localPath} onChange={event => setForm({ ...form, localPath: event.target.value })} /></Setting>}
    </SettingsGroup>
    <SettingsGroup title="Agent 与模型">
      <Setting label="Agent 在哪里跑"><div><Segmented value={settings.execution} options={where} onChange={execution => patch({ execution })} /></div></Setting>
      {dockerMissingModel && <div className="settings-pad" style={{ paddingTop: 0, paddingBottom: 0 }}>
        <div className="notice signal"><CircleAlert size={15} /><span className="grow">Docker 模式需要为判断和编码指定模型供应商（不能使用宿主机自带登录）。</span>
          {firstProvider ? <button type="button" className="small" onClick={fillDefaultModel}>填入 {firstProvider.name}</button>
            : <Link className="link nowrap" to="/settings">去接一个模型 →</Link>}</div>
      </div>}
      <Setting label="判断用" description="读条目、看代码，决定怎么处理。流程节点默认也用它。">
        <select value={settings.triage.agent} onChange={event => patch({ triage: { ...settings.triage, agent: event.target.value as AgentId } })}>{agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select>
        <ModelPicker value={settings.triage.model} onChange={model => patch({ triage: { ...settings.triage, model } })} allowNative={native} protocols={agents.find(agent => agent.id === settings.triage.agent)?.protocols} />
      </Setting>
      <Setting label="编码用" description="勾选的都可以被判断选中，默认的那个兜底。">
        {agents.map(agent => { const entry = settings.coding.agents[agent.id]; return <div key={agent.id} className="stack tight">
          <div className="row"><label className="check grow"><input type="checkbox" checked={entry.enabled} onChange={event => setAgent(agent.id, { enabled: event.target.checked })} /><strong>{agent.name}</strong></label>
            <label className="check small faint"><input type="radio" checked={settings.coding.default === agent.id} onChange={() => patch({ coding: { ...settings.coding, default: agent.id } })} />默认</label></div>
          {entry.enabled && <ModelPicker value={entry.model} onChange={model => setAgent(agent.id, { model })} allowNative={native} protocols={agent.protocols} />}
        </div>; })}
      </Setting>
    </SettingsGroup>
    <SettingsGroup title="工作区与验收">
      <EnvironmentFields context={{ project: { name: form.name, baseBranch: form.baseBranch, ...source, brief: project.brief, rules: project.rules }, ...settings.triage, execution: settings.execution }}
        value={workspaceText} onWorkspace={setWorkspaceDraft} settings={settings} onSettings={patch} />
      <Setting label="项目验收" description="仅测试基础分支，不调用模型，不交付。">
        <div className="row wrap"><span className="small faint">{dirty ? '有未保存的修改' : !settings.verifyScript.trim() ? '未配置验收脚本' : ''}</span>
          <button disabled={dirty || drafting || save.isPending || tryVerify.isPending || !settings.verifyScript.trim()} onClick={() => tryVerify.mutate()}><FlaskConical size={15} />{tryVerify.isPending ? '启动中…' : '试跑验收'}</button></div>
        {tryVerify.error && <p className="error-text">{errorText(tryVerify.error)}</p>}
      </Setting>
    </SettingsGroup>
    <SettingsGroup title="交付">
      <Setting label="说明语言" description="判断理由、计划和总结用的语言。"><input value={settings.language} onChange={event => patch({ language: event.target.value })} /></Setting>
      <Setting label="合并方式"><div><Segmented value={settings.mergeMethod} onChange={mergeMethod => patch({ mergeMethod })}
        options={[{ value: 'squash', label: 'Squash' }, { value: 'merge', label: 'Merge' }, { value: 'rebase', label: 'Rebase' }]} /></div></Setting>
    </SettingsGroup>
    {source.repo && <SettingsGroup title="拉取">
      <Setting label="拉取哪些"><div className="row wrap" style={{ gap: 18 }}>
        <label className="check"><input type="checkbox" checked={settings.watch.issues} onChange={event => patch({ watch: { ...settings.watch, issues: event.target.checked } })} />Issues</label>
        <label className="check"><input type="checkbox" checked={settings.watch.pulls} onChange={event => patch({ watch: { ...settings.watch, pulls: event.target.checked } })} />Pull requests</label>
      </div></Setting>
      <Setting label="只看这些标签" description="逗号分隔，留空表示全部。"><input value={settings.watch.labels.join(', ')} onChange={event => patch({ watch: { ...settings.watch, labels: event.target.value.split(',').map(label => label.trim()).filter(Boolean) } })} /></Setting>
      <Setting label="从什么时候开始"><div><Segmented value={settings.watch.since} onChange={since => patch({ watch: { ...settings.watch, since } })}
        options={[{ value: 'connected', label: '接入之后' }, { value: 'all', label: '所有打开的' }]} /></div></Setting>
    </SettingsGroup>}
    <SettingsGroup title="危险操作">
      <Setting label="删除项目" description="删除项目和它的全部运行记录、记忆、通知渠道，不能恢复。仓库本身不受影响。">
        <div><button className="danger" disabled={remove.isPending} onClick={() => setConfirmDelete(true)}><Trash size={14} />删除项目</button></div>
      </Setting>
    </SettingsGroup>
    {confirmDelete && <ConfirmModal title={`删除项目「${project.name}」？`} message="这会删除该项目的全部运行记录、记忆和通知渠道且无法恢复；你的代码仓库本身不受影响。"
      confirmLabel="确认删除" danger busy={remove.isPending} onConfirm={() => remove.mutate()} onClose={() => setConfirmDelete(false)} />}
    <SaveBar dirty={dirty} saving={save.isPending} disabled={drafting} error={save.error}
      onReset={() => { save.reset(); setForm(initial); setSettings(project.settings); setTouched(new Set()); setWorkspaceDraft(null); }}
      onSave={() => {
        const settingsPatch = changedSettings();
        if (workspaceDraft !== null) {
          try { settingsPatch.workspace = parseWorkspace(workspaceDraft); }
          catch (error) { toast(errorText(error), true); return; }
        }
        const body: Record<string, unknown> = {};
        if (form.name !== initial.name) body.name = form.name;
        if (form.source !== initial.source || (github ? form.repo !== initial.repo : form.localPath !== initial.localPath)) Object.assign(body, source);
        if (form.baseBranch !== initial.baseBranch) body.baseBranch = form.baseBranch;
        if (Object.keys(settingsPatch).length) body.settings = settingsPatch;
        save.mutate(body as Partial<Project>, { onSuccess: updated => {
          setForm(repositoryForm(updated)); setSettings(updated.settings); setTouched(new Set()); setWorkspaceDraft(null);
        } });
      }} />
  </div>;
}

export function ProjectPage({ compose }: { compose: () => void }) {
  const { projectId = '', tab = '' } = useParams();
  const queryClient = useQueryClient(), navigate = useNavigate();
  const [tabDirty, setTabDirty] = useState(false);
  const [pendingTab, setPendingTab] = useState<string | null>(null);
  const query = useQuery({ queryKey: ['project', projectId], queryFn: () => api<Project>(`/projects/${projectId}`) });
  const onboardingQuery = useQuery({ queryKey: ['onboarding', projectId], queryFn: () => api<OnboardingInfo | null>(`/projects/${projectId}/onboarding`) });
  const onboarding = onboardingQuery.data ?? null;
  const project = query.data;
  const sync = useMutation({ mutationFn: () => api<SyncResult>(`/projects/${projectId}/sync`, { body: {} }),
    onSuccess: result => { toast(`匹配 ${result.checked} 条，新建 ${result.created} 个运行，${result.updated} 条更新进入处理队列。${!result.checked ? '请检查监听范围、标签和起始时间。' : !result.created && !result.updated ? '没有新的可处理提交或评论。' : ''}`); void queryClient.invalidateQueries({ queryKey: ['inbox'] }); },
    onError: error => toast(errorText(error), true) });
  const analyze = useMutation({
    mutationFn: () => api<{ runId: string; reused: boolean }>(`/projects/${projectId}/onboard`, { body: {} }),
    onSuccess: ({ runId, reused }) => {
      toast(reused ? '已有深度分析正在进行中' : '已启动两轮深度分析');
      void queryClient.invalidateQueries({ queryKey: ['onboarding', projectId] });
      navigate(`/runs/${runId}`);
    },
    onError: error => toast(errorText(error), true),
  });
  const pause = useMutation({ mutationFn: (paused: boolean) => api<Project>(`/projects/${projectId}`, { method: 'PATCH', body: { paused } }),
    onSuccess: updated => { queryClient.setQueryData(['project', projectId], updated); void queryClient.invalidateQueries({ queryKey: ['projects'] }); toast(updated.paused ? '已暂停' : '已恢复'); } });
  if (query.error) return <div className="page"><div className="notice bad">{errorText(query.error)}</div></div>;
  if (!project) return <div className="page"><Skeleton rows={6} /></div>;
  const analyzing = onboarding?.status === 'queued' || onboarding?.status === 'running';
  const failedNext = onboarding?.status === 'failed' ? errorNextStep(onboarding.error, project.id) : null;
  const tabHref = (id: string) => `/projects/${project.id}${id ? `/${id}` : ''}`;
  return <div className="page">
    <header className="page-head">
      <div className="title"><h1>{project.name}</h1>
        <div className="sub">{project.repo ? <a className="row" style={{ gap: 5 }} href={`https://github.com/${project.repo}`} target="_blank" rel="noreferrer"><GithubMark size={13} />{project.repo}</a>
          : <span className="row mono small" style={{ gap: 5 }}><Folder size={13} />{project.localPath}</span>}
          <span className="sep" /><span className="row" style={{ gap: 4 }}><GitBranch size={13} />{project.baseBranch}</span>
          {project.paused && <><span className="sep" /><span className="tone-signal">已暂停</span></>}</div></div>
      <div className="row wrap">
        <button className="ghost" disabled={analyze.isPending || analyzing} onClick={() => analyze.mutate()}><Sparkles size={15} />{analyzing ? '分析中…' : '深度分析'}</button>
        {project.repo && <button className="ghost" disabled={sync.isPending || project.paused} title={project.paused ? '恢复项目后自动拉取' : undefined} onClick={() => sync.mutate()}><RefreshCw size={15} className={sync.isPending ? 'spin' : ''} />拉取</button>}
        <button className="ghost" onClick={() => pause.mutate(!project.paused)}>{project.paused ? <><Play size={15} />恢复</> : <><Pause size={15} />暂停</>}</button>
      </div>
    </header>
    {analyzing && onboarding && <div className="notice" style={{ marginBottom: 18 }}>
      <span className="live-dot" style={{ marginTop: 6 }} />
      <span className="grow">正在自动分析仓库历史与维护习惯（{phaseLabel[onboarding.phase]}），完成后将自动填充项目说明、规则与记忆。</span>
      <Link className="link nowrap" to={`/runs/${onboarding.id}`}>查看过程 →</Link>
    </div>}
    {onboarding?.status === 'failed' && <div className="notice signal" style={{ marginBottom: 18 }}>
      <CircleAlert size={15} />
      <span className="grow">自动初始化分析失败：{errorBrief(onboarding.error)}</span>
      {failedNext && <Link className="link nowrap" to={failedNext.to}>{failedNext.label} →</Link>}
      <Link className="link nowrap" to={`/runs/${onboarding.id}`}>查看与重试 →</Link>
    </div>}
    {!onboardingQuery.isPending && onboarding === null && <div className="notice" style={{ marginBottom: 18 }}>
      <Sparkles size={15} className="tone-run" />
      <span className="grow">尚未对仓库进行自动深度分析。准备好模型和 Agent 后，可一键提炼项目说明、规则与记忆。</span>
      <button className="small primary" disabled={analyze.isPending} onClick={() => analyze.mutate()}>开始深度分析</button>
    </div>}
    <nav className="tabs">{tabs.map(entry => <Link key={entry.id} to={tabHref(entry.id)} className={`tab ${tab === entry.id ? 'active' : ''}`}
      onClick={event => {
        if (tabDirty && entry.id !== tab) { event.preventDefault(); setPendingTab(entry.id); }
      }}>{entry.label}</Link>)}</nav>
    {tab === '' && <Runs project={project} compose={compose} />}
    {tab === 'brief' && <Brief key={project.id} project={project} onboarding={onboarding} onAnalyze={() => analyze.mutate()} analyzing={analyze.isPending || analyzing} onDirty={setTabDirty} />}
    {tab === 'memory' && <MemoryTab project={project} />}
    {tab === 'flow' && <FlowTab key={project.id} project={project} onDirty={setTabDirty} />}
    {tab === 'policy' && <PolicyTab key={project.id} project={project} onDirty={setTabDirty} />}
    {tab === 'notify' && <NotifyTab key={project.id} project={project} />}
    {tab === 'settings' && <SettingsTab key={project.id} project={project} onDirty={setTabDirty} />}
    {pendingTab !== null && <ConfirmModal title="放弃未保存的修改？" message="当前标签页有尚未保存的配置改动，切换后会丢失。"
      confirmLabel="放弃并切换" danger onConfirm={() => { const next = pendingTab; setPendingTab(null); setTabDirty(false); navigate(tabHref(next)); }}
      onClose={() => setPendingTab(null)} />}
  </div>;
}
