import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, CircleAlert, Folder, FolderGit2, GitBranch, Plus } from 'lucide-react';
import type { AgentId, AgentStatus, Execution, ModelChoice, Project, ProjectDraft } from '../../../../packages/contracts/src/index.js';
import { api, errorText } from '../api.js';
import { errorNextStep } from '../format.js';
import { Empty, GithubMark, ModelPicker, Segmented, Setting, SettingsGroup, Textarea, toast, useProviders } from '../ui.js';
import { EnvironmentFields, parseWorkspace } from '../workspace-field.js';

export function Projects() {
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api<Project[]>('/projects') }).data ?? [];
  return <div className="page">
    <header className="page-head"><div className="title"><h1>项目</h1></div><Link to="/projects/new"><button className="primary"><Plus size={15} />添加项目</button></Link></header>
    {projects.length ? <div className="rows">{projects.map(project => <Link key={project.id} to={`/projects/${project.id}`} className="entry">
      <span className="entry-icon">{project.repo ? <GithubMark size={16} /> : <Folder size={16} className="faint" />}</span>
      <div className="entry-title">{project.name}{project.paused && <span className="badge signal">已暂停</span>}</div>
      <span className="entry-side" />
      <div className="entry-meta"><span className="mono ellipsis">{project.repo ?? project.localPath}</span><span>·</span><GitBranch size={12} />{project.baseBranch}</div>
    </Link>)}</div> : <Empty icon={FolderGit2} title="还没有项目"><p className="muted">接入一个 GitHub 仓库或本地目录，让 autoship 开始值班。</p>
      <Link to="/projects/new"><button className="primary" style={{ marginTop: 6 }}><Plus size={15} />添加项目</button></Link></Empty>}
  </div>;
}

export function NewProject() {
  const [source, setSource] = useState<'github' | 'local'>('github');
  const [input, setInput] = useState('');
  const [draft, setDraft] = useState<ProjectDraft | null>(null);
  const [execution, setExecution] = useState<Execution>('docker');
  const [agent, setAgent] = useState<AgentId>('pi');
  const [model, setModel] = useState<ModelChoice>({ providerId: null, model: '' });
  const [workspace, setWorkspace] = useState('');
  const [verification, setVerification] = useState(emptyVerification);
  const touched = useRef({ execution: false, model: false });
  const drafting = useIsMutating({ mutationKey: ['environment-draft'] }) > 0;
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api<AgentStatus[]>('/agents') }).data ?? [];
  const providers = useProviders().data ?? [];
  const navigate = useNavigate(), queryClient = useQueryClient();

  // 智能预选：如果宿主机已装 agent 而 Docker 镜像未构建，默认选宿主机；自动填入第一个已配置的模型供应商
  useEffect(() => {
    if (touched.current.execution || !agents.length) return;
    const current = agents.find(entry => entry.id === agent) ?? agents[0];
    if (current && !current.image.built && current.host.installed) setExecution('host');
  }, [agents, agent]);

  useEffect(() => {
    if (touched.current.model || model.providerId || !providers.length) return;
    const first = providers.find(entry => entry.hasKey && entry.models.length > 0) ?? providers[0];
    if (first) setModel({ providerId: first.id, model: first.models[0] ?? '' });
  }, [providers, model.providerId]);

  const detect = useMutation({
    mutationFn: () => api<ProjectDraft>('/projects/detect', { body: source === 'github' ? { repo: input } : { localPath: input } }),
    onSuccess: next => { if (!draft || next.repo !== draft.repo || next.localPath !== draft.localPath) { setWorkspace(''); setVerification(emptyVerification); } setDraft(next); },
  });
  const create = useMutation({
    mutationFn: async () => {
      return api<Project & { onboardingRunId?: string | null }>('/projects', { body: { ...draft, settings: {
        ...verification, execution, workspace: parseWorkspace(workspace),
        coding: { default: agent, agents: { [agent]: { enabled: true, model } } }, triage: { agent, model },
      } } });
    },
    onSuccess: project => {
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      toast(project.onboardingRunId ? '项目已创建，正在后台自动深度分析仓库历史…' : '项目已创建，准备好模型和 Agent 后可随时发起深度分析');
      navigate(`/projects/${project.id}`);
    },
  });
  const status = agents.find(entry => entry.id === agent);
  const agentReady = execution === 'docker' ? status?.image.built : status?.host.installed;
  const missingDockerModel = execution === 'docker' && (!model.providerId || !model.model);
  const detectNext = detect.error ? errorNextStep(errorText(detect.error)) : null;
  const readyToAnalyze = Boolean(agentReady && !missingDockerModel);
  return <div className="page">
    <header className="page-head"><div className="title"><h1>添加项目</h1><div className="sub">告诉它代码在哪里。怎么验证、怎么改，由 agent 自己判断。</div></div></header>
    <div className="stack">
      <fieldset className="source-picker stack" disabled={detect.isPending}>
        <Segmented value={source} onChange={next => { setSource(next); setDraft(null); }} options={[{ value: 'github', label: 'GitHub 仓库' }, { value: 'local', label: '本地目录' }]} />
        <div className="row">
          <input className="code" autoFocus placeholder={source === 'github' ? 'owner/repo' : '/Users/you/code/project'} value={input}
            onChange={event => { setInput(event.target.value); setDraft(null); }} onKeyDown={event => { if (event.key === 'Enter' && input.trim() && !detect.isPending) detect.mutate(); }} />
          <button className="primary" disabled={!input.trim() || detect.isPending} onClick={() => detect.mutate()}>{detect.isPending ? '识别中…' : <>识别<ArrowRight size={14} /></>}</button>
        </div>
      </fieldset>
      {detect.error && <div className="notice bad"><CircleAlert size={15} /><span className="grow">{errorText(detect.error)}</span>
        {detectNext && <Link className="link nowrap" to={detectNext.to}>{detectNext.label} →</Link>}</div>}
    </div>
    {draft && <div className="settings" style={{ marginTop: 22, animation: 'enter .24s var(--ease) both' }}>
      <SettingsGroup title="项目">
        <Setting label="名称"><input value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} /></Setting>
        <Setting label="基础分支"><input className="code" required placeholder="填写要跟踪的本地分支" value={draft.baseBranch} onChange={event => setDraft({ ...draft, baseBranch: event.target.value })} /></Setting>
        <Setting label="交付到" description={draft.repo ? '推分支、开 PR、评论 issue。' : '把分支推回这个目录。'}>
          <input className="code" readOnly value={draft.repo ? `github.com/${draft.repo}` : draft.localPath ?? ''} /></Setting>
        <Setting stacked label="项目说明" description="背景、目标、约束。已读入仓库里的 AGENTS.md / CLAUDE.md / README，可以改。">
          <Textarea rows={5} value={draft.brief} onChange={event => setDraft({ ...draft, brief: event.target.value })} /></Setting>
      </SettingsGroup>
      <SettingsGroup title="Agent">
        <Setting label="在哪里跑"><div><Segmented value={execution} onChange={next => { touched.current.execution = true; setExecution(next); }} options={[{ value: 'docker', label: 'Docker 容器' }, { value: 'host', label: '宿主机' }]} /></div></Setting>
        <Setting label="用哪个 agent"><select value={agent} onChange={event => setAgent(event.target.value as AgentId)}>{agents.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}</select></Setting>
        <Setting label="模型" description={execution === 'docker' ? 'Docker 里需要指定模型供应商。' : '宿主机可以用 agent 自己的登录。'}>
          <ModelPicker value={model} onChange={next => { touched.current.model = true; setModel(next); }} allowNative={execution === 'host'} protocols={status?.protocols} />
          {missingDockerModel && <div className="notice signal"><CircleAlert size={15} /><span className="grow">{providers.length ? 'Docker 模式需要选择一个模型供应商和模型。' : '还没有配置模型供应商。'}
            {!providers.length && <Link className="link" to="/settings"> 去接一个模型</Link>}，不选也能先建项目。</span></div>}
          {status && !agentReady && <div className="notice signal"><CircleAlert size={15} /><span className="grow">{execution === 'docker' ? 'Docker 工作镜像还没构建。' : `宿主机上还没装 ${status.name}。`}
            <Link className="link" to="/settings/agents"> 去准备</Link>，不准备也能先建项目。</span></div>}
        </Setting>
      </SettingsGroup>
      <SettingsGroup title="工作区与验收">
        <EnvironmentFields context={{ project: draft, agent, model, execution }} value={workspace} onWorkspace={setWorkspace} settings={verification} onSettings={patch => setVerification(current => ({ ...current, ...patch }))} />
      </SettingsGroup>
      <div className="row wrap">
        <button className="primary" disabled={create.isPending || drafting || !draft.name.trim() || !draft.baseBranch.trim()} onClick={() => create.mutate()}>{create.isPending ? '创建中…' : '创建项目'}</button>
        <span className="faint small">{readyToAnalyze ? '创建后自动启动两轮 agent 历史分析与交叉审查，生成项目说明、规则与记忆。' : '创建后可先去准备好模型或 Agent，再在项目页点「深度分析」。'}</span>
      </div>
      {create.error && <p className="error-text" style={{ marginTop: 10 }}>{errorText(create.error)}</p>}
    </div>}
  </div>;
}

const emptyVerification = { verifyExecution: 'docker' as Execution, image: '', environment: '', verifyScript: '' };
