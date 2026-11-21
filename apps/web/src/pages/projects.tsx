import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AgentId, AgentStatus, Execution, ModelChoice, Project, ProjectDraft } from '../../../../packages/contracts/src/index.js';
import { api, errorText } from '../api.js';
import { Field, ModelPicker } from '../ui.js';

export function Projects() {
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api<Project[]>('/projects') }).data ?? [];
  return <div className="page">
    <div className="page-head"><h1>项目</h1><span className="spacer" /><Link to="/projects/new"><button className="primary">添加项目</button></Link></div>
    <div className="card list">{projects.map(project => <Link key={project.id} to={`/projects/${project.id}`} className="entry">
      <span className={`dot ${project.paused ? 'gray' : 'green'}`} />
      <div className="entry-title">{project.name}</div>
      <div className="entry-side">{project.paused ? '已暂停' : ''}</div>
      <div className="entry-meta mono">{project.repo ?? project.localPath} · {project.baseBranch}</div>
    </Link>)}
    {!projects.length && <div className="empty">还没有项目。</div>}</div>
  </div>;
}

export function NewProject() {
  const [source, setSource] = useState<'github' | 'local'>('github');
  const [input, setInput] = useState('');
  const [draft, setDraft] = useState<ProjectDraft | null>(null);
  const [execution, setExecution] = useState<Execution>('docker');
  const [agent, setAgent] = useState<AgentId>('pi');
  const [model, setModel] = useState<ModelChoice>({ providerId: null, model: '' });
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api<AgentStatus[]>('/agents') }).data ?? [];
  const navigate = useNavigate(), queryClient = useQueryClient();
  const detect = useMutation({
    mutationFn: () => api<ProjectDraft>('/projects/detect', { body: source === 'github' ? { repo: input } : { localPath: input } }),
    onSuccess: setDraft,
  });
  const create = useMutation({
    mutationFn: () => api<Project>('/projects', { body: { ...draft, settings: {
      execution,
      coding: { default: agent, agents: { [agent]: { enabled: true, model } } },
      triage: { agent, model },
    } } }),
    onSuccess: project => { void queryClient.invalidateQueries({ queryKey: ['projects'] }); navigate(`/projects/${project.id}`); },
  });
  const status = agents.find(entry => entry.id === agent);
  const agentReady = execution === 'docker' ? status?.image.built : status?.host.installed;
  return <div className="page" style={{ maxWidth: 760 }}>
    <div className="page-head"><h1>添加项目</h1></div>
    <div className="card pad form">
      <Field label="代码从哪里来">
        <div className="row">
          <div className="segmented">
            <button className={source === 'github' ? 'on' : ''} onClick={() => { setSource('github'); setDraft(null); }}>GitHub 仓库</button>
            <button className={source === 'local' ? 'on' : ''} onClick={() => { setSource('local'); setDraft(null); }}>本地目录</button>
          </div>
        </div>
      </Field>
      <div className="row">
        <input className="code" autoFocus placeholder={source === 'github' ? 'owner/repo' : '/Users/you/code/project'} value={input}
          onChange={event => setInput(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && input.trim()) detect.mutate(); }} />
        <button className="primary" disabled={!input.trim() || detect.isPending} onClick={() => detect.mutate()}>{detect.isPending ? '识别中…' : '识别'}</button>
      </div>
      {detect.error && <p className="error-text">{errorText(detect.error)}</p>}
      {draft && <>
        <hr style={{ margin: 0 }} />
        <div className="grid-2">
          <Field label="项目名称"><input value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} /></Field>
          <Field label="基础分支"><input className="code" value={draft.baseBranch} onChange={event => setDraft({ ...draft, baseBranch: event.target.value })} /></Field>
        </div>
        <Field label="仓库" hint={draft.repo ? '交付到 GitHub：推分支、开 PR、评论 issue' : '交付到本地仓库：推分支到这个目录'}>
          <input className="code" readOnly value={draft.repo ? `github.com/${draft.repo}` : draft.localPath ?? ''} />
        </Field>
        <Field label="项目说明" hint="背景、目标、约束。已自动读入仓库里的 AGENTS.md / CLAUDE.md / README，可以改。">
          <textarea rows={8} value={draft.brief} onChange={event => setDraft({ ...draft, brief: event.target.value })} />
        </Field>
        <hr style={{ margin: 0 }} />
        <div className="grid-2">
          <Field label="执行环境">
            <select value={execution} onChange={event => setExecution(event.target.value as Execution)}>
              <option value="docker">Docker 容器</option><option value="host">宿主机</option>
            </select>
          </Field>
          <Field label="Agent">
            <select value={agent} onChange={event => setAgent(event.target.value as AgentId)}>
              {agents.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
            </select>
          </Field>
        </div>
        <Field label="模型" hint={execution === 'docker' ? 'Docker 里必须指定模型供应商' : '宿主机模式可以用 agent 自己的登录'}>
          <ModelPicker value={model} onChange={setModel} allowNative={execution === 'host'} protocols={status?.protocols} />
        </Field>
        {status && !agentReady && <div className="banner amber"><div className="grow">{execution === 'docker' ? 'Docker 工作镜像还没构建。' : `宿主机上还没装 ${status.name}。`}
          <Link to="/settings/agents"> 去准备 →</Link> 不准备也能先建项目。</div></div>}
        {create.error && <p className="error-text">{errorText(create.error)}</p>}
        <div className="form-actions"><button className="primary" disabled={create.isPending || !draft.name.trim()} onClick={() => create.mutate()}>创建项目</button>
          <span className="faint small-text">默认：回复、打标签、编码、开 PR 自动；关闭问你；合并和发布不做。创建后可以改。</span></div>
      </>}
    </div>
  </div>;
}
