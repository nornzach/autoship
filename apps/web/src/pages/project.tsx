import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ActionKind, AgentId, AgentStatus, Autonomy, InboxEntry, Memory, Policy, Project, ProjectSettings } from '../../../../packages/contracts/src/index.js';
import { api, errorText } from '../api.js';
import { actionLabel, ago, levelLabel } from '../format.js';
import { Field, ModelPicker, useFlash } from '../ui.js';
import { FlowTab } from './flow.js';
import { NotifyTab } from './notify.js';
import { EntryRow } from './inbox.js';

const tabs = [
  { id: '', label: '运行' }, { id: 'brief', label: '说明与规则' }, { id: 'memory', label: '记忆' }, { id: 'flow', label: '流程' }, { id: 'policy', label: '自治' }, { id: 'notify', label: '通知' }, { id: 'settings', label: '设置' },
];

function useSave(project: Project) {
  const queryClient = useQueryClient();
  const [flash, setFlash] = useFlash();
  const save = useMutation({
    mutationFn: (patch: Partial<Project>) => api<Project>(`/projects/${project.id}`, { method: 'PATCH', body: patch }),
    onSuccess: updated => { queryClient.setQueryData(['project', project.id], updated); void queryClient.invalidateQueries({ queryKey: ['projects'] }); setFlash('已保存'); },
  });
  return { save, flash };
}

function Runs({ project }: { project: Project }) {
  const entries = useQuery({ queryKey: ['inbox', project.id], queryFn: () => api<InboxEntry[]>(`/inbox?projectId=${project.id}`) }).data ?? [];
  if (!entries.length) return <div className="card empty"><p>还没有运行。{project.repo ? '新的 issue / PR 会自动出现；' : ''}也可以按 ⌘K 发消息。</p></div>;
  return <div className="card list">{entries.map(entry => <EntryRow key={entry.run.id} entry={entry} showProject={false} />)}</div>;
}

function Brief({ project }: { project: Project }) {
  const [brief, setBrief] = useState(project.brief), [rules, setRules] = useState(project.rules);
  const { save, flash } = useSave(project);
  return <div className="card pad form">
    <Field label="项目说明" hint="背景、目标、用户是谁、不做什么。每次判断和编码都会读。"><textarea rows={12} value={brief} onChange={event => setBrief(event.target.value)} /></Field>
    <Field label="规则" hint="agent 必须遵守的约束，比如：不接受新增依赖；UI 改动必须有截图；破坏性 API 变更一律问我。"><textarea rows={8} value={rules} onChange={event => setRules(event.target.value)} /></Field>
    <div className="form-actions"><button className="primary" disabled={save.isPending} onClick={() => save.mutate({ brief, rules })}>保存</button>{flash && <span className="saved">{flash}</span>}
      {save.error && <span className="error-text">{errorText(save.error)}</span>}</div>
  </div>;
}

const kinds: { kind: ActionKind; hint: string }[] = [
  { kind: 'reply', hint: '回复 issue / PR' }, { kind: 'label', hint: '打标签、标记重复' }, { kind: 'code', hint: '判断要做以后开始写代码' },
  { kind: 'pr', hint: '验证通过后推分支并开 PR' }, { kind: 'close', hint: '关闭 issue' }, { kind: 'merge', hint: 'CI 通过后合并 PR' }, { kind: 'release', hint: '合并后打 tag 发布' },
];

function PolicyTab({ project }: { project: Project }) {
  const [policy, setPolicy] = useState<Policy>(project.policy);
  const { save, flash } = useSave(project);
  const set = (kind: ActionKind, level: Autonomy) => setPolicy({ ...policy, levels: { ...policy.levels, [kind]: level } });
  return <div className="stack">
    <div className="card"><table className="policy"><thead><tr><th>动作</th><th className="choice">自动</th><th className="choice">问我</th><th className="choice">不做</th></tr></thead>
      <tbody>{kinds.map(({ kind, hint }) => <tr key={kind}><td><strong>{actionLabel[kind]}</strong><div className="faint small-text">{hint}</div></td>
        {(['auto', 'ask', 'off'] as Autonomy[]).map(level => <td key={level} className="choice"><input type="radio" aria-label={levelLabel[level]} checked={policy.levels[kind] === level} onChange={() => set(kind, level)} /></td>)}
      </tr>)}</tbody></table></div>
    <div className="card pad stack">
      <label className="check"><input type="checkbox" checked={policy.codeTrustedOnly} onChange={event => setPolicy({ ...policy, codeTrustedOnly: event.target.checked })} />
        <span>外部用户提的条目，开始编码前先问我<div className="faint small-text">仓库所有者和协作者提的照常自动</div></span></label>
      <label className="check"><input type="checkbox" checked={policy.askBeforeReplyingStrangers} onChange={event => setPolicy({ ...policy, askBeforeReplyingStrangers: event.target.checked })} />
        <span>回复外部用户前先给我看</span></label>
      <p className="faint small-text">判断为高风险的条目，「自动」会降为「问我」。</p>
    </div>
    <div className="form-actions"><button className="primary" disabled={save.isPending} onClick={() => save.mutate({ policy })}>保存</button>{flash && <span className="saved">{flash}</span>}</div>
  </div>;
}

function MemoryRow({ project, memory, onChange }: { project: Project; memory: Memory; onChange: (list: Memory[]) => void }) {
  const [editing, setEditing] = useState(false), [draft, setDraft] = useState(memory.content);
  const patch = useMutation({ mutationFn: (body: Partial<Memory>) => api<Memory[]>(`/projects/${project.id}/memories/${memory.id}`, { method: 'PATCH', body }),
    onSuccess: list => { onChange(list); setEditing(false); } });
  const remove = useMutation({ mutationFn: () => api<Memory[]>(`/projects/${project.id}/memories/${memory.id}`, { method: 'DELETE' }), onSuccess: onChange });
  return <div className="provider-row">
    <div className="grow stack tight">
      {editing ? <textarea rows={3} value={draft} onChange={event => setDraft(event.target.value)} /> : <p style={{ whiteSpace: 'pre-wrap' }}>{memory.content}</p>}
      <p className="faint small-text">{memory.sourceRunId ? <Link to={`/runs/${memory.sourceRunId}`}>agent 在一次运行里记下</Link> : '你写的'} · {ago(memory.createdAt)}</p>
    </div>
    {editing ? <><button className="small primary" disabled={!draft.trim()} onClick={() => patch.mutate({ content: draft })}>保存</button><button className="small ghost" onClick={() => setEditing(false)}>取消</button></>
      : <><button className="small ghost" onClick={() => setEditing(true)}>编辑</button>
        <button className="small ghost" onClick={() => patch.mutate({ pinned: !memory.pinned })}>{memory.pinned ? '取消前置' : '设为前置'}</button>
        <button className="small ghost" onClick={() => remove.mutate()}>删除</button></>}
  </div>;
}

function MemoryTab({ project }: { project: Project }) {
  const queryClient = useQueryClient();
  const memories = useQuery({ queryKey: ['memories', project.id], queryFn: () => api<Memory[]>(`/projects/${project.id}/memories`) }).data ?? [];
  const [draft, setDraft] = useState('');
  const set = (list: Memory[]) => queryClient.setQueryData(['memories', project.id], list);
  const add = useMutation({ mutationFn: () => api<Memory[]>(`/projects/${project.id}/memories`, { body: { content: draft, pinned: true } }), onSuccess: list => { set(list); setDraft(''); } });
  const pinned = memories.filter(memory => memory.pinned), learned = memories.filter(memory => !memory.pinned);
  return <div className="stack">
    <div className="card pad stack">
      <div><h2>前置记忆</h2><p className="subtle small-text" style={{ marginTop: 4 }}>你写的准确事实。每次判断、编码、节点都放在指令最前面，优先于其他信息。适合写进沙盒以后必须知道的东西：
        依赖和版本、怎么启动测试需要的服务、要用的环境变量、哪些命令不能跑。</p></div>
      <textarea rows={3} placeholder={'比如：测试需要 MySQL 8，先运行 docker run -d -p 3306:3306 -e MYSQL_ALLOW_EMPTY_PASSWORD=1 mysql:8.4\n只能用 pnpm，不要生成 package-lock.json'} value={draft} onChange={event => setDraft(event.target.value)} />
      <div className="form-actions"><button className="primary" disabled={!draft.trim() || add.isPending} onClick={() => add.mutate()}>添加</button>
        {add.error && <span className="error-text">{errorText(add.error)}</span>}</div>
    </div>
    {pinned.length > 0 && <div className="card list">{pinned.map(memory => <MemoryRow key={memory.id} project={project} memory={memory} onChange={set} />)}</div>}
    <div style={{ marginTop: 8 }}><h2>agent 学到的</h2><p className="subtle small-text" style={{ marginTop: 4 }}>agent 处理条目时记下的约定和偏好，可能过时。确认无误的可以设为前置。</p></div>
    <div className="card list">{learned.map(memory => <MemoryRow key={memory.id} project={project} memory={memory} onChange={set} />)}
      {!learned.length && <div className="empty">还没有。</div>}</div>
  </div>;
}

function SettingsTab({ project }: { project: Project }) {
  const [form, setForm] = useState({ name: project.name, repo: project.repo ?? '', localPath: project.localPath ?? '', baseBranch: project.baseBranch });
  const [settings, setSettings] = useState<ProjectSettings>(project.settings);
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api<AgentStatus[]>('/agents') }).data ?? [];
  const { save, flash } = useSave(project);
  const navigate = useNavigate(), queryClient = useQueryClient();
  const remove = useMutation({ mutationFn: () => api(`/projects/${project.id}`, { method: 'DELETE' }), onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['projects'] }); navigate('/'); } });
  const patch = (next: Partial<ProjectSettings>) => setSettings({ ...settings, ...next });
  const native = settings.execution === 'host';
  const setAgent = (id: AgentId, entry: Partial<ProjectSettings['coding']['agents'][AgentId]>) =>
    patch({ coding: { ...settings.coding, agents: { ...settings.coding.agents, [id]: { ...settings.coding.agents[id], ...entry } } } });
  return <div className="stack">
    <div className="card pad form">
      <h2>仓库</h2>
      <div className="grid-2">
        <Field label="名称"><input value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} /></Field>
        <Field label="基础分支"><input className="code" value={form.baseBranch} onChange={event => setForm({ ...form, baseBranch: event.target.value })} /></Field>
        <Field label="GitHub 仓库" hint="填了就从 GitHub 拉取、交付到 GitHub"><input className="code" placeholder="owner/repo" value={form.repo} onChange={event => setForm({ ...form, repo: event.target.value })} /></Field>
        <Field label="本地目录" hint="没有 GitHub 仓库时，从这里克隆并把分支推回这里"><input className="code" value={form.localPath} onChange={event => setForm({ ...form, localPath: event.target.value })} /></Field>
      </div>
    </div>
    <div className="card pad form">
      <h2>Agent 与模型</h2>
      <div className="grid-2">
        <Field label="Agent 在哪里跑"><select value={settings.execution} onChange={event => patch({ execution: event.target.value as ProjectSettings['execution'] })}>
          <option value="docker">Docker 容器</option><option value="host">宿主机</option></select></Field>
        <Field label="验证在哪里跑" hint="验证命令由 agent 判断，在这里的干净环境里独立运行"><select value={settings.verifyExecution} onChange={event => patch({ verifyExecution: event.target.value as ProjectSettings['execution'] })}>
          <option value="docker">Docker 容器</option><option value="host">宿主机</option></select></Field>
      </div>
      <Field label="镜像" hint="Docker 里用。默认镜像装好了 node、go、python、pi、Claude Code"><input className="code" value={settings.image} onChange={event => patch({ image: event.target.value })} /></Field>
      <Field label="判断用" hint="读条目、看代码、决定怎么处理"><div className="stack tight">
        <select value={settings.triage.agent} onChange={event => patch({ triage: { ...settings.triage, agent: event.target.value as AgentId } })}>{agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select>
        <ModelPicker value={settings.triage.model} onChange={model => patch({ triage: { ...settings.triage, model } })} allowNative={native} protocols={agents.find(agent => agent.id === settings.triage.agent)?.protocols} />
      </div></Field>
      <Field label="编码用" hint="勾选的 agent 都可以被判断时选中；默认的那个兜底"><div className="stack">
        {agents.map(agent => { const entry = settings.coding.agents[agent.id]; return <div key={agent.id} className="stack tight">
          <div className="row"><label className="check grow"><input type="checkbox" checked={entry.enabled} onChange={event => setAgent(agent.id, { enabled: event.target.checked })} /><strong>{agent.name}</strong></label>
            <label className="check small-text"><input type="radio" checked={settings.coding.default === agent.id} onChange={() => patch({ coding: { ...settings.coding, default: agent.id } })} />默认</label></div>
          {entry.enabled && <ModelPicker value={entry.model} onChange={model => setAgent(agent.id, { model })} allowNative={native} protocols={agent.protocols} />}
        </div>; })}
      </div></Field>
    </div>
    <div className="card pad form">
      <h2>交付</h2>
      <div className="grid-2">
        <Field label="说明语言" hint="判断理由、计划、总结用的语言"><input value={settings.language} onChange={event => patch({ language: event.target.value })} /></Field>
        <Field label="合并方式"><select value={settings.mergeMethod} onChange={event => patch({ mergeMethod: event.target.value as ProjectSettings['mergeMethod'] })}>
          <option value="squash">squash</option><option value="merge">merge</option><option value="rebase">rebase</option></select></Field>
        <Field label="发布 tag 前缀"><input className="code" value={settings.tagPrefix} onChange={event => patch({ tagPrefix: event.target.value })} /></Field>
      </div>
    </div>
    {form.repo && <div className="card pad form">
      <h2>拉取</h2>
      <div className="row wrap" style={{ gap: 18 }}>
        <label className="check"><input type="checkbox" checked={settings.watch.issues} onChange={event => patch({ watch: { ...settings.watch, issues: event.target.checked } })} />Issues</label>
        <label className="check"><input type="checkbox" checked={settings.watch.pulls} onChange={event => patch({ watch: { ...settings.watch, pulls: event.target.checked } })} />Pull requests</label>
      </div>
      <div className="grid-2">
        <Field label="只看这些标签" hint="留空表示全部"><input value={settings.watch.labels.join(', ')} onChange={event => patch({ watch: { ...settings.watch, labels: event.target.value.split(',').map(label => label.trim()).filter(Boolean) } })} /></Field>
        <Field label="从什么时候开始"><select value={settings.watch.since} onChange={event => patch({ watch: { ...settings.watch, since: event.target.value as 'connected' | 'all' } })}>
          <option value="connected">接入之后有动静的</option><option value="all">所有打开的</option></select></Field>
      </div>
    </div>}
    <div className="form-actions"><button className="primary" disabled={save.isPending} onClick={() => save.mutate({ name: form.name, repo: form.repo || null, localPath: form.localPath || null, baseBranch: form.baseBranch, settings })}>保存</button>
      {flash && <span className="saved">{flash}</span>}{save.error && <span className="error-text">{errorText(save.error)}</span>}
      <span className="spacer grow" /><button className="danger" onClick={() => { if (confirm(`删除项目「${project.name}」和它的全部运行记录？`)) remove.mutate(); }}>删除项目</button></div>
  </div>;
}

export function ProjectPage() {
  const { projectId = '', tab = '' } = useParams();
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ['project', projectId], queryFn: () => api<Project>(`/projects/${projectId}`) });
  const project = query.data;
  const [syncNote, setSyncNote] = useFlash();
  const sync = useMutation({ mutationFn: () => api<{ created: number }>(`/projects/${projectId}/sync`, { body: {} }), onSuccess: result => { setSyncNote(result.created ? `新增 ${result.created} 条` : '没有新内容'); void queryClient.invalidateQueries({ queryKey: ['inbox'] }); } });
  const pause = useMutation({ mutationFn: (paused: boolean) => api<Project>(`/projects/${projectId}`, { method: 'PATCH', body: { paused } }), onSuccess: updated => { queryClient.setQueryData(['project', projectId], updated); void queryClient.invalidateQueries({ queryKey: ['projects'] }); } });
  if (query.error) return <div className="page"><p className="error-text">{errorText(query.error)}</p></div>;
  if (!project) return null;
  return <div className="page">
    <div className="page-head">
      <div className="grow"><h1>{project.name}</h1><p className="faint mono small-text" style={{ marginTop: 2 }}>{project.repo ? <a href={`https://github.com/${project.repo}`} target="_blank" rel="noreferrer">{project.repo}</a> : project.localPath} · {project.baseBranch}</p></div>
      {syncNote && <span className="saved">{syncNote}</span>}
      {project.repo && <button disabled={sync.isPending} onClick={() => sync.mutate()}>{sync.isPending ? '拉取中…' : '立即拉取'}</button>}
      <button onClick={() => pause.mutate(!project.paused)}>{project.paused ? '恢复' : '暂停'}</button>
    </div>
    {sync.error && <p className="error-text" style={{ marginBottom: 12 }}>{errorText(sync.error)}</p>}
    {project.paused && <div className="banner amber" style={{ marginBottom: 16 }}>已暂停：不拉取新条目。已经在跑的运行不受影响。</div>}
    <div className="tabs">{tabs.map(entry => <Link key={entry.id} to={`/projects/${project.id}${entry.id ? `/${entry.id}` : ''}`} className={`tab ${tab === entry.id ? 'active' : ''}`}>{entry.label}</Link>)}</div>
    {tab === '' && <Runs project={project} />}
    {tab === 'brief' && <Brief key={project.id} project={project} />}
    {tab === 'policy' && <PolicyTab key={project.id} project={project} />}
    {tab === 'memory' && <MemoryTab project={project} />}
    {tab === 'flow' && <FlowTab key={project.id} project={project} />}
    {tab === 'notify' && <NotifyTab key={project.id} project={project} />}
    {tab === 'settings' && <SettingsTab key={project.id} project={project} />}
  </div>;
}
