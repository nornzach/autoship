import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CredentialKind, CredentialView } from '../../../packages/contracts/src/connections.js';
import type { ExecutorView } from '../../../packages/contracts/src/delivery.js';
import { api, errorText, setupReasonText } from './api.js';
import { ModelManagement, useModelRoutes } from './model-management.js';
import { customPresetId } from './model-presets.js';
import { useConnections } from './onboarding.js';
import { SetupGuide } from './setup-guide.js';

function ExecutorManager({ token }: { token: string }) {
  const client = useQueryClient();
  const executors = useQuery({ queryKey: ['executors'], queryFn: () => api<{ executors: ExecutorView[] }>(token, '/executors') });
  const [name, setName] = useState(''), [workspaceRoot, setWorkspaceRoot] = useState(''), [apiUrl, setApiUrl] = useState(window.location.origin);
  const [created, setCreated] = useState<{ executor: ExecutorView; token: string } | null>(null), [copied, setCopied] = useState(false);
  const create = useMutation({ mutationFn: () => api<{ executor: ExecutorView; token: string }>(token, '/executors', { method: 'POST', body: JSON.stringify({ name: name.trim(), workspaceRoot: workspaceRoot.trim() }) }),
    onSuccess: result => { setCreated(result); setName(''); setWorkspaceRoot(''); void client.invalidateQueries({ queryKey: ['executors'] }); void client.invalidateQueries({ queryKey: ['onboarding'] }); } });
  const revoke = useMutation({ mutationFn: (id: string) => api(token, `/executors/${id}`, { method: 'DELETE' }),
    onSuccess: () => { void client.invalidateQueries({ queryKey: ['executors'] }); void client.invalidateQueries({ queryKey: ['execution'] }); void client.invalidateQueries({ queryKey: ['project-onboarding'] }); } });
  const env = created ? `AUTOSHIP_EXECUTOR_ID=${created.executor.id}\nAUTOSHIP_EXECUTOR_TOKEN=${created.token}\nAUTOSHIP_EXECUTOR_API_URL=${apiUrl.trim()}\nWORKSPACE_ROOT=${created.executor.workspaceRoot ?? workspaceRoot}` : '';
  return <section className="setup-card" id="section-executors"><div className="section-heading"><div><p className="eyebrow">EXECUTION HOSTS</p><h2>执行主机</h2></div><button className="quiet" disabled={executors.isFetching} onClick={() => void executors.refetch()}>刷新状态</button></div>
    <p className="muted">在本机或远端主机运行 executor worker。项目源码按冻结快照发送到所选主机；Agent 与独立验证在该主机的隔离容器内执行。控制数据库、模型密钥和 GitHub 凭据不会下发。</p>
    {executors.error && <p className="error" role="alert">{errorText(executors.error)}</p>}
    <div className="executor-list">{executors.data?.executors.map(executor => <article className="credential-row" key={executor.id}><div className="section-heading"><strong>{executor.name}</strong><span className={`status ${executor.status !== 'active' ? 'failed' : executor.online ? 'succeeded' : 'queued'}`}>{executor.status !== 'active' ? '已撤销' : executor.online ? '在线' : '未连接'}</span></div>
      <p>工作区根目录：<code>{executor.workspaceRoot ?? '尚未上报'}</code></p><p className="field-help">最近心跳：{executor.lastSeenAt ? new Date(executor.lastSeenAt).toLocaleString('zh-CN') : '尚无'}</p>
      {executor.id !== 'primary' && executor.status === 'active' && <button className="quiet" disabled={revoke.isPending} onClick={() => { if (window.confirm(`撤销 ${executor.name}？绑定项目将暂停，新任务不会派发。`)) revoke.mutate(executor.id); }}>撤销主机</button>}
    </article>)}</div>
    <form className="credential-form" onSubmit={event => { event.preventDefault(); if (!create.isPending && !created) create.mutate(); }}><h3>注册执行主机</h3><fieldset className="form-fields" disabled={create.isPending || !!created}>
      <label>主机名称<input required maxLength={160} value={name} onChange={event => setName(event.target.value)} placeholder="例如：我的 MacBook" /></label>
      <label>该主机上的工作区根目录<input required maxLength={1024} value={workspaceRoot} onChange={event => setWorkspaceRoot(event.target.value)} placeholder="例如：/Users/me/autoship-workspaces" /></label>
      <label>控制 API 地址<input required type="url" value={apiUrl} onChange={event => setApiUrl(event.target.value)} placeholder="该主机可访问的 AutoShip API 地址" /></label>
    </fieldset>
      <p className="field-help">API 地址必须能从执行主机访问。远端主机填写控制服务可达的 Tailnet/HTTPS 地址，不要填 127.0.0.1；SSH 隧道 localhost 只适用于同一台电脑运行 worker。</p>
      <button className="primary" disabled={create.isPending || !name.trim() || !workspaceRoot.trim() || !/^https?:\/\//.test(apiUrl.trim())}>{create.isPending ? '正在注册…' : '注册执行主机'}</button>
      {create.error && <p className="error" role="alert">{errorText(create.error)}</p>}
    </form>
    {created && <div className="executor-token" role="status"><div className="section-heading"><strong>一次性执行凭据</strong><button className="quiet" onClick={() => { setCreated(null); setCopied(false); }}>关闭</button></div>
      <p className="notice warning">Token 仅显示这一次。保存到执行主机的 `.env.executor`，限制文件权限为 0600；不要提交或贴入日志。</p>
      <label>`.env.executor` 内容<textarea readOnly rows={4} value={env} /></label>
      <button className="quiet" onClick={() => { void navigator.clipboard.writeText(env).then(() => setCopied(true)); }}>{copied ? '已复制凭据' : '复制凭据'}</button>
      <pre className="log-excerpt">chmod 600 .env.executor && npm ci --ignore-scripts && npm run build:server && npm run start:executor</pre>
      <p className="field-help">主机需有 Node.js 22.18+、Docker Engine 和与项目 profile 匹配的固定执行镜像；先把当前源码同步到该主机并准备镜像。</p>
    </div>}
  </section>;
}

const credentialNames: Record<CredentialKind, string> = { github: 'GitHub Token', typesafe: 'TypeSafe Key', model_key: '通用模型 API Key（OpenAI / Anthropic / Responses 兼容）', deepseek: 'DeepSeek Key（旧类型）' };
// deepseek is kept so older credentials remain usable; new model keys should use model_key.
const creatableKinds = (['github', 'typesafe', 'model_key'] as const);

export function Connections({ token }: { token: string }) {
  return <div className="management-content"><header className="page-heading"><div><p className="eyebrow">CONNECTIONS</p><h1>连接管理</h1><p className="muted">先保存凭据，再配置路线与预算，最后验证真实的执行组合。</p></div></header>
    <SetupGuide token={token} /><CredentialManager token={token} /><ExecutorManager token={token} /><ModelManagement token={token} />
  </div>;
}
function CredentialManager({ token }: { token: string }) {
  const query = useConnections(token), models = useModelRoutes(token), client = useQueryClient();
  const [name, setName] = useState(''), [kind, setKind] = useState<CredentialKind>('github'), [secret, setSecret] = useState('');
  const [feedback, setFeedback] = useState('');
  const create = useMutation({ mutationFn: () => api<{ credential: CredentialView }>(token, '/connections', { method: 'POST', body: JSON.stringify({ name: name.trim(), kind, secret: secret.trim() }) }),
    onSuccess: () => { setSecret(''); setName(''); setFeedback('连接已保存。GitHub 需验证 Token；模型 Key 需通过所选路线探针验证。'); void client.invalidateQueries({ queryKey: ['connections'] }); } });
  const check = useMutation({ mutationFn: (id: string) => api(token, `/connections/${id}/check`, { method: 'POST' }),
    onSuccess: () => { void client.invalidateQueries({ queryKey: ['connections'] }); void client.invalidateQueries({ queryKey: ['project-onboarding'] }); } });
  return <section className="setup-card" id="section-credentials"><div className="section-heading"><div><p className="eyebrow">01 / CREDENTIALS</p><h2>Git 与模型凭据</h2></div><button className="quiet" disabled={query.isFetching} onClick={() => void query.refetch()}>刷新连接</button></div>
    <p className="muted">Secret 只提交至已授权后端，不在浏览器持久保存或回显。替换密钥请新增连接，再显式选择；不会自动改变历史配置。</p>
    <div className="credential-layout"><div>
      {query.isPending && <p className="empty">正在读取连接…</p>}
      {query.isError && <p className="error" role="alert">{errorText(query.error)}</p>}
      {query.data?.credentials.length === 0 && <div className="empty-state compact"><strong>尚未添加连接</strong><p>添加一个 GitHub Token 和所需模型 Key，开始接入项目。</p></div>}
      {query.data?.credentials.map(credential => <article className="credential-row" key={credential.id}><div className="section-heading"><strong>{credential.name}</strong><span className={`status ${credential.status === 'ready' ? 'succeeded' : credential.status === 'unavailable' ? 'failed' : 'queued'}`}>{{ not_checked: '未验证', ready: '已验证', unavailable: '不可用' }[credential.status]}</span></div>
        <p>{credentialNames[credential.kind]} · <code>{credential.masked}</code></p><p className="field-help">{credential.reason ? setupReasonText(credential.reason) : credential.kind === 'github' ? '等待 Token 检查' : '通过下方模型路线运行连接探针'}</p>
        {typeof credential.metadata?.login === 'string' && <p className="field-help">GitHub 账号：{credential.metadata.login}</p>}
        <p className="field-help">创建于 {new Date(credential.createdAt).toLocaleString('zh-CN')}{credential.verifiedAt && ` · 验证于 ${new Date(credential.verifiedAt).toLocaleString('zh-CN')}`}</p>
        {credential.kind === 'github' ? <button className="quiet" disabled={check.isPending} onClick={() => check.mutate(credential.id)}>{check.isPending && check.variables === credential.id ? '正在验证…' : '验证 GitHub Token'}</button> : <div className="route-actions">
          {models.data?.routes.filter(route => route.credentialRef === credential.id).map(route => <button className="quiet" key={route.id} onClick={() => document.getElementById(`model-route-${route.id}`)?.focus()}>查看连接探针：{route.name} · v{route.revision}</button>)}
          {models.data && !models.data.routes.some(route => route.credentialRef === credential.id) && <Link to={`/connections?setup=${credential.kind === 'typesafe' ? 'jev' : credential.kind === 'deepseek' ? 'deepseek' : customPresetId}&key=${encodeURIComponent(credential.id)}`} onClick={() => document.querySelector<HTMLFormElement>('form.add-route')?.focus()}>{credential.kind === 'typesafe' ? '配置 Jev 决策路线' : credential.kind === 'deepseek' ? '配置 DeepSeek 编码路线' : '配置编码模型路线'}</Link>}
        </div>}
      </article>)}
      {check.error && <p className="error" role="alert">{errorText(check.error)}</p>}
    </div><form className="credential-form" onSubmit={event => { event.preventDefault(); if (!create.isPending) { setFeedback(''); create.mutate(); } }}>
      <h3>添加新连接</h3><fieldset className="form-fields" disabled={create.isPending}>
        <label>连接名称<input value={name} onChange={event => setName(event.target.value)} placeholder="例如：团队 GitHub" maxLength={160} required /></label>
        <label>连接类型<select value={kind} onChange={event => { setKind(event.target.value as CredentialKind); setSecret(''); }}>{creatableKinds.map(value => <option key={value} value={value}>{credentialNames[value]}</option>)}</select></label>
        <label>{credentialNames[kind]}<input type="password" autoComplete="off" spellCheck={false} value={secret} onChange={event => setSecret(event.target.value)} maxLength={8192} required /></label>
      </fieldset>
      <p className="field-help">{kind === 'github' ? '仅支持 GitHub Token，不支持 SSH 私钥或网站登录密码。Token 需有目标仓库的读取权限；自动交付还需对应写权限。' : 'Key 本身保存成功不代表模型或 Agent 可用。请继续创建对应路线，并运行连接探针与 Agent 组合探针。'}</p>
      <button className="primary" disabled={create.isPending || !name.trim() || !secret.trim()}>{create.isPending ? '正在保存…' : '保存新连接'}</button>
      {create.error && <p className="error" role="alert">{errorText(create.error)} 请先刷新连接列表核对回执。</p>}
      {feedback && <p className="config-feedback" role="status">{feedback}</p>}
    </form></div>
  </section>;
}
