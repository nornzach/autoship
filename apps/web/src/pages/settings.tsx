import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AgentStatus, Job, Protocol, Provider, Settings } from '../../../../packages/contracts/src/index.js';
import { api, errorText } from '../api.js';
import { Field, Modal, Pill, useFlash, useProviders } from '../ui.js';

const tabs = [{ id: '', label: '模型' }, { id: 'agents', label: 'Agents' }, { id: 'github', label: 'GitHub' }, { id: 'system', label: '系统' }];

const protocolInfo: Record<Protocol, { label: string; placeholder: string }> = {
  'openai-chat': { label: 'OpenAI Chat Completions', placeholder: 'https://api.deepseek.com/v1' },
  'openai-responses': { label: 'OpenAI Responses', placeholder: 'https://api.openai.com/v1' },
  'anthropic-messages': { label: 'Anthropic Messages', placeholder: 'https://api.anthropic.com' },
};

function ProviderForm({ provider, onClose }: { provider: Provider | null; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({ name: provider?.name ?? '', protocol: provider?.protocol ?? 'openai-chat' as Protocol, baseUrl: provider?.baseUrl ?? '', apiKey: '', models: provider?.models ?? [] as string[] });
  const [model, setModel] = useState('');
  const [saved, setSaved] = useState<Provider | null>(provider);
  const save = useMutation({
    mutationFn: () => api<Provider>(saved ? `/providers/${saved.id}` : '/providers', { method: saved ? 'PATCH' : 'POST', body: form }),
    onSuccess: result => { setSaved(result); setForm({ ...form, apiKey: '' }); void queryClient.invalidateQueries({ queryKey: ['providers'] }); },
  });
  const fetchModels = useMutation({
    mutationFn: async () => { const current = await save.mutateAsync(); return api<string[]>(`/providers/${current.id}/remote-models`); },
    onSuccess: list => setForm(current => ({ ...current, models: [...new Set([...current.models, ...list])] })),
  });
  const add = () => { if (model.trim()) { setForm({ ...form, models: [...new Set([...form.models, model.trim()])] }); setModel(''); } };
  return <Modal title={provider ? `编辑 ${provider.name}` : '添加模型供应商'} onClose={onClose} footer={<>
    <button onClick={onClose}>{saved ? '完成' : '取消'}</button>
    <button className="primary" disabled={save.isPending || !form.name || !form.baseUrl} onClick={() => save.mutate(undefined, { onSuccess: onClose })}>保存</button>
  </>}>
    <div className="form">
      <div className="grid-2">
        <Field label="名称"><input placeholder="DeepSeek" value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} /></Field>
        <Field label="协议"><select value={form.protocol} onChange={event => setForm({ ...form, protocol: event.target.value as Protocol })}>
          {(Object.keys(protocolInfo) as Protocol[]).map(protocol => <option key={protocol} value={protocol}>{protocolInfo[protocol].label}</option>)}</select></Field>
      </div>
      <Field label="Base URL" hint={form.protocol === 'anthropic-messages' ? '不带 /v1，比如 https://api.deepseek.com/anthropic' : '带 /v1，请求会发到 {Base URL}/chat/completions 或 /responses'}>
        <input className="code" placeholder={protocolInfo[form.protocol].placeholder} value={form.baseUrl} onChange={event => setForm({ ...form, baseUrl: event.target.value })} />
      </Field>
      <Field label="API Key" hint={saved?.hasKey ? '已保存；留空保持不变' : '只存在本机数据库里（加密）'}>
        <input type="password" autoComplete="off" placeholder={saved?.hasKey ? '••••••••' : 'sk-…'} value={form.apiKey} onChange={event => setForm({ ...form, apiKey: event.target.value })} />
      </Field>
      <Field label="模型">
        <div className="stack tight">
          {form.models.length > 0 && <div className="chips">{form.models.map(entry => <span key={entry} className="chip">{entry}<button onClick={() => setForm({ ...form, models: form.models.filter(other => other !== entry) })}>✕</button></span>)}</div>}
          <div className="row">
            <input className="code" placeholder="模型 ID，回车添加" value={model} onChange={event => setModel(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); add(); } }} />
            <button onClick={add}>添加</button>
            <button disabled={fetchModels.isPending || !form.baseUrl || !(form.apiKey || saved?.hasKey)} onClick={() => fetchModels.mutate()}>{fetchModels.isPending ? '获取中…' : '从供应商获取'}</button>
          </div>
        </div>
      </Field>
      {(save.error || fetchModels.error) && <p className="error-text">{errorText(save.error ?? fetchModels.error)}</p>}
    </div>
  </Modal>;
}

function Models() {
  const providers = useProviders().data ?? [];
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<Provider | null | 'new'>(null);
  const [results, setResults] = useState<Record<string, { ok: boolean; message: string } | 'running'>>({});
  const test = async (provider: Provider) => {
    setResults(current => ({ ...current, [provider.id]: 'running' }));
    const result = await api<{ ok: boolean; message: string }>(`/providers/${provider.id}/test`, { body: {} }).catch(error => ({ ok: false, message: errorText(error) }));
    setResults(current => ({ ...current, [provider.id]: result }));
  };
  const remove = useMutation({ mutationFn: (id: string) => api(`/providers/${id}`, { method: 'DELETE' }), onSuccess: () => queryClient.invalidateQueries({ queryKey: ['providers'] }) });
  return <div className="stack">
    <div className="row"><p className="subtle grow">任意 OpenAI / Anthropic 兼容的服务都行。agent 原生不支持的协议，autoship 会在中间转换。</p><button className="primary" onClick={() => setEditing('new')}>添加</button></div>
    <div className="card list">{providers.map(provider => { const result = results[provider.id]; return <div key={provider.id} className="provider-row">
      <div className="grow stack tight">
        <div className="row"><strong>{provider.name}</strong><span className="tag">{protocolInfo[provider.protocol].label}</span>{!provider.hasKey && <Pill tone="amber">没填 Key</Pill>}</div>
        <span className="faint mono small-text ellipsis">{provider.baseUrl}</span>
        <span className="small-text subtle">{provider.models.join(' · ') || '还没有模型'}</span>
        {result && result !== 'running' && <span className={result.ok ? 'saved' : 'error-text'}>{result.ok ? '✓ 连通 · ' : '✕ '}{result.message}</span>}
      </div>
      <button className="small" disabled={result === 'running' || !provider.models.length} onClick={() => void test(provider)}>{result === 'running' ? '测试中…' : '测试'}</button>
      <button className="small" onClick={() => setEditing(provider)}>编辑</button>
      <button className="small ghost danger" onClick={() => { if (confirm(`删除 ${provider.name}？`)) remove.mutate(provider.id); }}>删除</button>
    </div>; })}
    {!providers.length && <div className="empty">还没有模型供应商。</div>}</div>
    {editing && <ProviderForm provider={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
  </div>;
}

function JobLog({ jobId, onDone }: { jobId: string; onDone: () => void }) {
  const job = useQuery({ queryKey: ['job', jobId], queryFn: () => api<Job>(`/jobs/${jobId}`), refetchInterval: query => query.state.data?.status === 'running' ? 1500 : false });
  useEffect(() => { if (job.data && job.data.status !== 'running') onDone(); }, [job.data?.status]);
  if (!job.data) return null;
  return <div className="stack tight"><div className="row small-text"><strong>{job.data.title}</strong>
    <Pill tone={job.data.status === 'running' ? 'blue' : job.data.status === 'done' ? 'green' : 'red'}>{{ running: '进行中', done: '完成', failed: '失败' }[job.data.status]}</Pill></div>
    <pre className="log">{job.data.log.slice(-8000) || '…'}</pre></div>;
}

function Agents() {
  const queryClient = useQueryClient();
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api<AgentStatus[]>('/agents') });
  const providers = useProviders().data ?? [];
  const [job, setJob] = useState<string | null>(null);
  const start = useMutation({ mutationFn: (path: string) => api<Job>(path, { body: {} }), onSuccess: created => setJob(created.id) });
  const list = agents.data ?? [];
  const image = list[0]?.image;
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['agents'] });
  return <div className="stack">
    <div className="card pad stack tight">
      <div className="row"><h2 className="grow">Docker 工作镜像</h2>{image && <Pill tone={image.built ? 'green' : 'amber'}>{image.built ? '已构建' : '未构建'}</Pill>}
        <button disabled={start.isPending || !!job} onClick={() => start.mutate('/agents/image')}>{image?.built ? '重新构建' : '构建'}</button></div>
      <p className="subtle small-text"><code>{image?.name}</code>：node 24、go、python、ripgrep，以及下面的 agent。每个会话一个容器，只挂载本次运行的仓库副本。</p>
    </div>
    {list.map(agent => <div key={agent.id} className="card pad stack tight">
      <div className="row"><h2 className="grow">{agent.name}</h2>
        <Pill tone={agent.host.installed ? 'green' : 'gray'}>{agent.host.installed ? `宿主机 ${agent.host.version ?? ''}` : '宿主机未安装'}</Pill>
        <button disabled={start.isPending || !!job} onClick={() => start.mutate(`/agents/${agent.id}/install`)}>{agent.host.managed ? '重新安装' : '安装到宿主机'}</button></div>
      <p className="subtle small-text">原生协议：{agent.protocols.join('、')}{agent.host.path && <> · <code>{agent.host.path}</code>{!agent.host.managed && '（系统已有）'}</>}</p>
      {agent.verified.length > 0 && <p className="small-text">已跑通：{agent.verified.map(combo => `${combo.providerId ? providers.find(provider => provider.id === combo.providerId)?.name ?? '已删除' : '自带登录'} · ${combo.model || '默认'} · ${combo.execution === 'docker' ? 'Docker' : '宿主机'}`).join('；')}</p>}
    </div>)}
    {job && <div className="card pad"><JobLog jobId={job} onDone={() => { void refresh(); setTimeout(() => setJob(null), 8000); }} /></div>}
    {start.error && <p className="error-text">{errorText(start.error)}</p>}
  </div>;
}

function Github() {
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api<Settings>('/settings') }).data;
  const [mode, setMode] = useState<Settings['github']['mode']>('gh'), [token, setToken] = useState('');
  const [flash, setFlash] = useFlash();
  useEffect(() => { if (settings) setMode(settings.github.mode); }, [settings?.github.mode]);
  const save = useMutation({ mutationFn: () => api<Settings>('/settings', { method: 'PATCH', body: { github: { mode, token } } }),
    onSuccess: result => { queryClient.setQueryData(['settings'], result); setToken(''); setFlash('已保存'); } });
  if (!settings) return null;
  return <div className="card pad form">
    <div className="row"><h2 className="grow">GitHub 凭据</h2>{settings.github.login ? <Pill tone="green">已连接 {settings.github.login}</Pill> : <Pill tone="amber">未连接</Pill>}</div>
    <div className="stack tight">
      <label className="check"><input type="radio" checked={mode === 'gh'} onChange={() => setMode('gh')} /><span>用本机 <code>gh</code> 的登录<div className="faint small-text">在运行 autoship 的机器上执行过 <code>gh auth login</code> 就行</div></span></label>
      <label className="check"><input type="radio" checked={mode === 'token'} onChange={() => setMode('token')} /><span>用 Token<div className="faint small-text">需要 repo 读写、issues、pull requests 权限</div></span></label>
      <label className="check"><input type="radio" checked={mode === 'none'} onChange={() => setMode('none')} /><span>不用 GitHub<div className="faint small-text">只处理本地目录项目</div></span></label>
    </div>
    {mode === 'token' && <Field label="Token" hint={settings.github.hasToken ? '已保存；留空保持不变' : undefined}><input type="password" autoComplete="off" value={token} onChange={event => setToken(event.target.value)} /></Field>}
    <p className="faint small-text">这个凭据也会交给 agent（环境变量 GH_TOKEN），方便它查 issue、读其他仓库。推送、开 PR、评论由 autoship 按自治策略执行。</p>
    <div className="form-actions"><button className="primary" disabled={save.isPending} onClick={() => save.mutate()}>保存</button>{flash && <span className="saved">{flash}</span>}{save.error && <span className="error-text">{errorText(save.error)}</span>}</div>
  </div>;
}

function System() {
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api<Settings>('/settings') }).data;
  const [form, setForm] = useState<Pick<Settings, 'maxConcurrentRuns' | 'gitAuthor' | 'publicUrl'> | null>(null);
  const [flash, setFlash] = useFlash();
  useEffect(() => { if (settings && !form) setForm({ maxConcurrentRuns: settings.maxConcurrentRuns, gitAuthor: settings.gitAuthor, publicUrl: settings.publicUrl }); }, [settings]);
  const save = useMutation({ mutationFn: () => api<Settings>('/settings', { method: 'PATCH', body: form }), onSuccess: result => { queryClient.setQueryData(['settings'], result); setFlash('已保存'); } });
  if (!form) return null;
  return <div className="card pad form">
    <Field label="同时运行的任务数" hint="判断可以并行；同一个项目同一时间只有一个任务在编码或验证"><input type="number" min={1} max={20} value={form.maxConcurrentRuns} onChange={event => setForm({ ...form, maxConcurrentRuns: Number(event.target.value) })} /></Field>
    <div className="grid-2">
      <Field label="提交作者"><input value={form.gitAuthor.name} onChange={event => setForm({ ...form, gitAuthor: { ...form.gitAuthor, name: event.target.value } })} /></Field>
      <Field label="提交邮箱"><input value={form.gitAuthor.email} onChange={event => setForm({ ...form, gitAuthor: { ...form.gitAuthor, email: event.target.value } })} /></Field>
    </div>
    <Field label="访问地址" hint="通知里「打开这次运行」的链接用这个地址。手机上要能打开，就填局域网或公网能访问到的地址。">
      <input className="code" placeholder={settings?.defaultPublicUrl} value={form.publicUrl} onChange={event => setForm({ ...form, publicUrl: event.target.value })} /></Field>
    <div className="form-actions"><button className="primary" disabled={save.isPending} onClick={() => save.mutate()}>保存</button>{flash && <span className="saved">{flash}</span>}
      {save.error && <span className="error-text">{errorText(save.error)}</span>}</div>
  </div>;
}

export function SettingsPage() {
  const { tab = '' } = useParams();
  const current = tab === 'models' ? '' : tab;
  return <div className="page" style={{ maxWidth: 860 }}>
    <div className="page-head"><h1>设置</h1></div>
    <div className="tabs">{tabs.map(entry => <Link key={entry.id} to={`/settings${entry.id ? `/${entry.id}` : ''}`} className={`tab ${current === entry.id ? 'active' : ''}`}>{entry.label}</Link>)}</div>
    {current === '' && <Models />}
    {current === 'agents' && <Agents />}
    {current === 'github' && <Github />}
    {current === 'system' && <System />}
  </div>;
}
