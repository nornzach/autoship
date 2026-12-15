import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Boxes, Check, CircleAlert, KeyRound, Pencil, Plus, Trash, X } from 'lucide-react';
import type { AgentStatus, Job, Protocol, Provider, Settings } from '../../../../packages/contracts/src/index.js';
import { api, errorText } from '../api.js';
import { Badge, ConfirmModal, Empty, Field, GithubMark, Modal, SaveBar, Setting, SettingsGroup, Skeleton, toast, useProviders } from '../ui.js';

const tabs = [{ id: '', label: '模型' }, { id: 'agents', label: 'Agents' }, { id: 'github', label: 'GitHub' }, { id: 'system', label: '系统' }];

const protocolInfo: Record<Protocol, { label: string; placeholder: string }> = {
  'openai-chat': { label: 'OpenAI Chat', placeholder: 'https://api.deepseek.com/v1' },
  'openai-responses': { label: 'OpenAI Responses', placeholder: 'https://api.openai.com/v1' },
  'anthropic-messages': { label: 'Anthropic Messages', placeholder: 'https://api.anthropic.com' },
};

function ProviderForm({ provider, onClose }: { provider: Provider | null; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({ name: provider?.name ?? '', protocol: provider?.protocol ?? 'openai-chat' as Protocol, baseUrl: provider?.baseUrl ?? '', apiKey: '', models: provider?.models ?? [] as string[] });
  const [model, setModel] = useState('');
  const save = useMutation({
    mutationFn: () => api<Provider>(provider ? `/providers/${provider.id}` : '/providers', { method: provider ? 'PATCH' : 'POST', body: form }),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['providers'] }); toast('已保存'); onClose(); },
  });
  const fetchModels = useMutation({
    mutationFn: () => api<string[]>('/providers/preview-models', { body: { id: provider?.id ?? null, protocol: form.protocol, baseUrl: form.baseUrl, apiKey: form.apiKey } }),
    onSuccess: list => { setForm(current => ({ ...current, models: [...new Set([...current.models, ...list])] })); toast(`拿到 ${list.length} 个模型`); },
  });
  const add = () => { if (model.trim()) { setForm({ ...form, models: [...new Set([...form.models, model.trim()])] }); setModel(''); } };
  return <Modal title={provider ? `编辑 ${provider.name}` : '接一个模型'} onClose={onClose} footer={<>
    <button className="ghost" onClick={onClose}>取消</button>
    <button className="primary" disabled={save.isPending || !form.name.trim() || !form.baseUrl.trim()} onClick={() => save.mutate()}>保存</button>
  </>}>
    <div className="form">
      <div className="grid-2">
        <Field label="名称"><input placeholder="DeepSeek" value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} /></Field>
        <Field label="协议"><select value={form.protocol} onChange={event => setForm({ ...form, protocol: event.target.value as Protocol })}>
          {(Object.keys(protocolInfo) as Protocol[]).map(protocol => <option key={protocol} value={protocol}>{protocolInfo[protocol].label}</option>)}</select></Field>
      </div>
      <Field label="Base URL" hint={form.protocol === 'anthropic-messages' ? '不带 /v1，比如 https://api.deepseek.com/anthropic' : '带 /v1，请求发到 {Base URL}/chat/completions 或 /responses'}>
        <input className="code" placeholder={protocolInfo[form.protocol].placeholder} value={form.baseUrl} onChange={event => setForm({ ...form, baseUrl: event.target.value })} />
      </Field>
      <Field label="API Key" hint={provider?.hasKey ? '已保存，留空不改' : '加密存在本机数据库里'}>
        <input type="password" autoComplete="off" placeholder={provider?.hasKey ? '••••••••' : 'sk-…'} value={form.apiKey} onChange={event => setForm({ ...form, apiKey: event.target.value })} />
      </Field>
      <Field label="模型">
        <div className="stack tight">
          {form.models.length > 0 && <div className="chips">{form.models.map(entry => <span key={entry} className="chip">{entry}
            <button aria-label={`移除 ${entry}`} onClick={() => setForm({ ...form, models: form.models.filter(other => other !== entry) })}><X size={12} /></button></span>)}</div>}
          <div className="row wrap">
            <input className="code grow" style={{ minWidth: 180 }} placeholder="模型 ID，回车添加" value={model} onChange={event => setModel(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); add(); } }} />
            <button onClick={add}>添加</button>
            <button disabled={fetchModels.isPending || !form.baseUrl.trim() || !(form.apiKey.trim() || provider?.hasKey)} onClick={() => fetchModels.mutate()}>{fetchModels.isPending ? '获取中…' : '从供应商获取'}</button>
          </div>
        </div>
      </Field>
      {(save.error || fetchModels.error) && <p className="error-text">{errorText(save.error ?? fetchModels.error)}</p>}
    </div>
  </Modal>;
}

function Models() {
  const providers = useProviders();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<Provider | null | 'new'>(null);
  const [removing, setRemoving] = useState<Provider | null>(null);
  const [testing, setTesting] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, { ok: boolean; message: string }>>({});
  const test = async (provider: Provider) => {
    setTesting(provider.id);
    const result = await api<{ ok: boolean; message: string }>(`/providers/${provider.id}/test`, { body: {} }).catch(error => ({ ok: false, message: errorText(error) }));
    setResults(current => ({ ...current, [provider.id]: result }));
    setTesting(null);
  };
  const remove = useMutation({ mutationFn: (id: string) => api(`/providers/${id}`, { method: 'DELETE' }), onSuccess: () => { setRemoving(null); toast('已删除'); void queryClient.invalidateQueries({ queryKey: ['providers'] }); } });
  const list = providers.data ?? [];
  return <div className="stack">
    <div className="row wrap" style={{ alignItems: 'flex-start' }}><p className="muted grow">任意 OpenAI / Anthropic 兼容的服务。agent 原生不支持的协议，autoship 在中间转换。</p>
      {list.length > 0 && <button onClick={() => setEditing('new')}><Plus size={15} />接一个模型</button>}</div>
    {providers.isPending ? <Skeleton rows={3} /> : list.length ? <div className="panel panel-list">{list.map(provider => { const result = results[provider.id]; return <div key={provider.id} className="item-row" style={{ alignItems: 'flex-start' }}>
      <KeyRound size={16} className="faint" style={{ marginTop: 2 }} />
      <div className="grow stack tight">
        <div className="row wrap"><strong>{provider.name}</strong><Badge>{protocolInfo[provider.protocol].label}</Badge>{!provider.hasKey && <Badge tone="signal">没填 Key</Badge>}</div>
        <span className="faint mono small ellipsis">{provider.baseUrl}</span>
        <span className="small muted">{provider.models.join(' · ') || '还没有模型'}</span>
        {result && <span className={`small row ${result.ok ? 'ok-text' : 'error-text'}`} style={{ gap: 4 }}>{result.ok ? <Check size={13} /> : <X size={13} />}{result.ok ? '连通 · ' : ''}{result.message}</span>}
      </div>
      <div className="actions">
        <button className="small" disabled={testing === provider.id || !provider.models.length} onClick={() => void test(provider)}>{testing === provider.id ? '测试中…' : '测试'}</button>
        <button className="ghost icon small" title="编辑" aria-label="编辑" onClick={() => setEditing(provider)}><Pencil size={14} /></button>
        <button className="ghost icon small" title="删除" aria-label="删除" onClick={() => setRemoving(provider)}><Trash size={14} /></button>
      </div>
    </div>; })}</div> : <Empty icon={KeyRound} title="还没有接模型"><button className="primary" style={{ marginTop: 4 }} onClick={() => setEditing('new')}><Plus size={15} />接一个模型</button></Empty>}
    {editing && <ProviderForm provider={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
    {removing && <ConfirmModal title={`删除「${removing.name}」？`} message="已选用该供应商的项目需要重新选择模型。" confirmLabel="删除" danger busy={remove.isPending}
      onConfirm={() => remove.mutate(removing.id)} onClose={() => setRemoving(null)} />}
  </div>;
}

function Agents() {
  const queryClient = useQueryClient();
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api<AgentStatus[]>('/agents') });
  const jobsQuery = useQuery({
    queryKey: ['jobs'],
    queryFn: () => api<Job[]>('/jobs'),
    refetchInterval: query => query.state.data?.some(job => job.status === 'running') ? 1500 : false,
  });
  const providers = useProviders().data ?? [];
  const prevRunning = useRef(false);
  const jobs = jobsQuery.data ?? [];
  const runningKeys = new Set(jobs.filter(job => job.status === 'running').map(job => job.key));
  useEffect(() => {
    const nowRunning = runningKeys.size > 0;
    if (prevRunning.current && !nowRunning) void queryClient.invalidateQueries({ queryKey: ['agents'] });
    prevRunning.current = nowRunning;
  }, [runningKeys.size]);
  const start = useMutation({
    mutationFn: (path: string) => api<Job>(path, { body: {} }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['jobs'] }),
  });
  const list = agents.data ?? [];
  const image = list[0]?.image;
  if (agents.isPending) return <Skeleton rows={4} />;
  return <div className="settings">
    <SettingsGroup compact title="Docker 工作镜像">
      <Setting label={<span className="row"><Boxes size={15} />{image?.name}</span>} description="node 24、go、python、ripgrep 和下面的 agent。每个会话一个容器，只挂载这次运行的仓库副本。">
        <div className="row wrap">{image && <Badge tone={image.built ? 'ok' : 'signal'}>{image.built ? '已构建' : '未构建'}</Badge>}
          <button className="small" disabled={start.isPending || runningKeys.has('image:workbench')} onClick={() => start.mutate('/agents/image')}>
            {runningKeys.has('image:workbench') ? '构建中…' : image?.built ? '重新构建' : '构建'}</button></div>
      </Setting>
    </SettingsGroup>
    <SettingsGroup compact title="Agents">
      {list.map(agent => <Setting key={agent.id} label={agent.name} description={<>原生协议：{agent.protocols.join('、')}{agent.host.path && <><br /><span className="mono">{agent.host.path}</span>{!agent.host.managed && '（系统已有）'}</>}</>}>
        <div className="row wrap"><Badge tone={agent.host.installed ? 'ok' : 'muted'}>{agent.host.installed ? `宿主机 ${agent.host.version ?? ''}` : '宿主机未安装'}</Badge>
          <button className="small" disabled={start.isPending || runningKeys.has(`install:${agent.id}`)} onClick={() => start.mutate(`/agents/${agent.id}/install`)}>
            {runningKeys.has(`install:${agent.id}`) ? '安装中…' : agent.host.installed ? '重新安装' : '安装到宿主机'}</button></div>
        {agent.verified.length > 0 && <p className="small muted">已跑通：{agent.verified.map(combo => `${combo.providerId ? providers.find(provider => provider.id === combo.providerId)?.name ?? '已删除' : '自带登录'} · ${combo.model || '默认'} · ${combo.execution === 'docker' ? 'Docker' : '宿主机'}`).join('；')}</p>}
      </Setting>)}
    </SettingsGroup>
    {jobs.map(job => <div key={job.id} className="stack tight" style={{ marginTop: 18 }}>
      <div className="row small"><strong className="grow">{job.title}</strong>
        <Badge tone={job.status === 'running' ? 'run' : job.status === 'done' ? 'ok' : 'bad'}>{{ running: '进行中', done: '完成', failed: '失败' }[job.status]}</Badge></div>
      <pre className="log">{job.log.slice(-8000) || '…'}</pre>
    </div>)}
    {start.error && <p className="error-text">{errorText(start.error)}</p>}
  </div>;
}

function Github() {
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api<Settings>('/settings') }).data;
  const [mode, setMode] = useState<Settings['github']['mode']>('gh'), [token, setToken] = useState('');
  useEffect(() => { if (settings) setMode(settings.github.mode); }, [settings?.github.mode]);
  const save = useMutation({ mutationFn: () => api<Settings>('/settings', { method: 'PATCH', body: { github: { mode, token } } }),
    onSuccess: result => { queryClient.setQueryData(['settings'], result); setToken(''); toast('已保存'); } });
  if (!settings) return <Skeleton rows={4} />;
  const choices: { value: Settings['github']['mode']; title: string; text: string }[] = [
    { value: 'gh', title: '用本机 gh 的登录', text: '在运行 autoship 的机器上执行过 gh auth login 就行' },
    { value: 'token', title: '用 Token', text: '需要 repo 读写、issues、pull requests 权限' },
    { value: 'none', title: '不用 GitHub', text: '只处理本地目录项目' },
  ];
  return <div className="settings">
    <SettingsGroup title="GitHub 凭据">
      <Setting label="连接状态" description="autoship 使用此凭据读取 GitHub 仓库、issue 和 PR，并按项目自治策略执行推送、评论和合并。">
        <div>{settings.github.login ? <span className="status tone-ok"><GithubMark size={14} />已连接 {settings.github.login}</span> : <span className="status tone-signal"><CircleAlert size={15} />未连接</span>}</div>
      </Setting>
      <Setting label="凭据来源">
        {choices.map(choice => <label key={choice.value} className={`choice ${mode === choice.value ? 'on' : ''}`}><input type="radio" checked={mode === choice.value} onChange={() => setMode(choice.value)} />
          <span><strong>{choice.title}</strong><br /><span className="faint small">{choice.text}</span></span></label>)}
        {mode === 'token' && <input type="password" autoComplete="off" placeholder={settings.github.hasToken ? '已保存，留空不改' : 'ghp_…'} value={token} onChange={event => setToken(event.target.value)} />}
      </Setting>
    </SettingsGroup>
    <SaveBar dirty={mode !== settings.github.mode || !!token} saving={save.isPending} error={save.error} onSave={() => save.mutate()} onReset={() => { setMode(settings.github.mode); setToken(''); }} />
  </div>;
}

function PasswordGroup() {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const change = useMutation({
    mutationFn: () => api('/settings/password', { body: { currentPassword, newPassword } }),
    onSuccess: () => { setCurrentPassword(''); setNewPassword(''); setConfirm(''); toast('密码已更新，其他设备需重新登录'); },
  });
  const mismatch = Boolean(confirm && confirm !== newPassword);
  const canSubmit = Boolean(currentPassword && newPassword.length >= 8 && newPassword === confirm && !change.isPending);
  return <SettingsGroup title="访问密码" description="修改后会保持当前登录，并让其他设备上的登录失效。">
    <Setting label="当前密码"><input type="password" autoComplete="current-password" value={currentPassword} onChange={event => setCurrentPassword(event.target.value)} /></Setting>
    <Setting label="新密码" description="至少 8 位。"><input type="password" autoComplete="new-password" value={newPassword} onChange={event => setNewPassword(event.target.value)} /></Setting>
    <Setting label="确认新密码">
      <div className="stack tight">
        <input type="password" autoComplete="new-password" value={confirm} onChange={event => setConfirm(event.target.value)} />
        {mismatch && <span className="error-text small">两次输入的新密码不一致</span>}
        {change.error && <span className="error-text small">{errorText(change.error)}</span>}
        <div><button className="small" disabled={!canSubmit} onClick={() => change.mutate()}>{change.isPending ? '保存中…' : '更新密码'}</button></div>
      </div>
    </Setting>
  </SettingsGroup>;
}

function System() {
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api<Settings>('/settings') }).data;
  const pick = (s: Settings) => ({
    maxConcurrentRuns: s.maxConcurrentRuns, maxRunCostUsd: s.maxRunCostUsd, maxDailyCostUsd: s.maxDailyCostUsd,
    gitAuthor: s.gitAuthor, publicUrl: s.publicUrl,
  });
  const [form, setForm] = useState<ReturnType<typeof pick> | null>(null);
  const [capDraft, setCapDraft] = useState<{ run?: string; daily?: string }>({});
  const initial = settings ? pick(settings) : null;
  useEffect(() => { if (initial && !form) setForm(initial); }, [settings]);
  const save = useMutation({
    mutationFn: (payload: ReturnType<typeof pick>) => api<Settings>('/settings', { method: 'PATCH', body: payload }),
    onSuccess: result => { queryClient.setQueryData(['settings'], result); setForm(pick(result)); setCapDraft({}); toast('已保存'); },
  });
  if (!form || !initial) return <Skeleton rows={4} />;
  const parseCap = (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const num = Number(trimmed);
    return Number.isFinite(num) && num > 0 ? num : null;
  };
  const commitCap = (field: 'maxRunCostUsd' | 'maxDailyCostUsd', key: 'run' | 'daily', raw: string) => {
    setForm({ ...form, [field]: parseCap(raw) });
    setCapDraft(draft => ({ ...draft, [key]: undefined }));
  };
  const effectiveForm = {
    ...form,
    maxRunCostUsd: capDraft.run !== undefined ? parseCap(capDraft.run) : form.maxRunCostUsd,
    maxDailyCostUsd: capDraft.daily !== undefined ? parseCap(capDraft.daily) : form.maxDailyCostUsd,
  };
  return <div className="settings">
    <SettingsGroup title="运行">
      <Setting label="同时运行的任务数" description="判断可以并行；同一个项目同一时间只有一个任务在编码或验证。">
        <input type="number" min={1} max={20} style={{ width: 120 }} value={form.maxConcurrentRuns} onChange={event => setForm({ ...form, maxConcurrentRuns: Number(event.target.value) })} /></Setting>
      <Setting label="单次运行费用上限（USD）" description="超过后在下一阶段暂停等你确认，留空表示不限制。费用按 agent 自报统计；自定义模型若 CLI 不计价则费用为 0，上限不会触发。">
        <input type="number" min={0} step="0.5" placeholder="不限" style={{ width: 120 }} value={capDraft.run ?? form.maxRunCostUsd?.toString() ?? ''}
          onChange={event => setCapDraft(draft => ({ ...draft, run: event.target.value }))}
          onBlur={event => commitCap('maxRunCostUsd', 'run', event.target.value)} /></Setting>
      <Setting label="每日总费用上限（USD）" description="按当日 UTC 统计所有会话费用，留空表示不限制。同样依赖 agent 自报费用。">
        <input type="number" min={0} step="1" placeholder="不限" style={{ width: 120 }} value={capDraft.daily ?? form.maxDailyCostUsd?.toString() ?? ''}
          onChange={event => setCapDraft(draft => ({ ...draft, daily: event.target.value }))}
          onBlur={event => commitCap('maxDailyCostUsd', 'daily', event.target.value)} /></Setting>
      <Setting label="访问地址" description="通知里「打开这次运行」用这个地址。想在手机上点开，就填局域网或公网能访问的地址。">
        <input className="code" placeholder={settings?.defaultPublicUrl} value={form.publicUrl} onChange={event => setForm({ ...form, publicUrl: event.target.value })} /></Setting>
    </SettingsGroup>
    <SettingsGroup title="提交">
      <Setting label="作者"><input value={form.gitAuthor.name} onChange={event => setForm({ ...form, gitAuthor: { ...form.gitAuthor, name: event.target.value } })} /></Setting>
      <Setting label="邮箱"><input value={form.gitAuthor.email} onChange={event => setForm({ ...form, gitAuthor: { ...form.gitAuthor, email: event.target.value } })} /></Setting>
    </SettingsGroup>
    <PasswordGroup />
    <SaveBar dirty={JSON.stringify(effectiveForm) !== JSON.stringify(initial)} saving={save.isPending} error={save.error} onSave={() => save.mutate(effectiveForm)} onReset={() => { setForm(initial); setCapDraft({}); }} />
  </div>;
}

export function SettingsPage() {
  const { tab = '' } = useParams();
  const current = tab === 'models' ? '' : tab;
  return <div className="page">
    <header className="page-head"><div className="title"><h1>设置</h1></div></header>
    <nav className="tabs">{tabs.map(entry => <Link key={entry.id} to={`/settings${entry.id ? `/${entry.id}` : ''}`} className={`tab ${current === entry.id ? 'active' : ''}`}>{entry.label}</Link>)}</nav>
    {current === '' && <Models />}
    {current === 'agents' && <Agents />}
    {current === 'github' && <Github />}
    {current === 'system' && <System />}
  </div>;
}
