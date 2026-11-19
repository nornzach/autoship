import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { v4 as uuid } from 'uuid';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Project } from '../../../packages/contracts/src/index.js';
import type { ModelRoute } from '../../../packages/contracts/src/delivery.js';
import type { RepositoryProfile } from '../../../packages/contracts/src/profile.js';
import type { ExecutorView } from '../../../packages/contracts/src/delivery.js';
import type { ProjectCreationReceipt, RepositoryInspection, RepositoryInspectionBlocker, RepositoryInspectionInput, RepositoryToolchain } from '../../../packages/contracts/src/onboarding.js';
import { api, errorText } from './api.js';
import { useConnections, useOnboarding } from './onboarding.js';
import { ProfileFields, profileProblem } from './profile-fields.js';

const toolchainNames: Record<RepositoryToolchain, string> = { go: 'Go', node: 'Node.js', python: 'Python', rust: 'Rust',
  jvm: 'JVM', dotnet: '.NET', ruby: 'Ruby', php: 'PHP' };
const blockers: Record<RepositoryInspectionBlocker, string> = {
  repository_toolchain_unknown: '此分支没有可识别的工程清单，尚不能生成执行规则。',
  repository_toolchain_unsupported: '已识别工具链，但尚未接通对应的编码和独立验证适配器，不能创建可执行项目。',
  repository_toolchain_mixed: '此分支包含多个工具链。当前执行器不能对混合工程做完整回归，暂不能接入。',
  repository_go_workspace_unsupported: '当前 Go 验证器要求根目录只有一个 Go 模块，不支持嵌套模块或 go.work。',
  verification_image_not_ready: '已识别 Go，但部署没有配置固定的 Go 验证镜像，暂不能生成执行规则。',
};

export function ProjectWizard({ token }: { token: string }) {
  const navigate = useNavigate(), client = useQueryClient(), connections = useConnections(token), onboarding = useOnboarding(token);
  const [step, setStep] = useState(1), [name, setName] = useState(''), [credentialId, setCredentialId] = useState(''), [repository, setRepository] = useState(''), [repositoryFilter, setRepositoryFilter] = useState(''), [branch, setBranch] = useState('');
  const models = useQuery({ queryKey: ['models'], queryFn: () => api<{ routes: ModelRoute[] }>(token, '/models') });
  const executors = useQuery({ queryKey: ['executors'], queryFn: () => api<{ executors: ExecutorView[] }>(token, '/executors') });
  const githubCredentials = connections.data?.credentials.filter(credential => credential.kind === 'github') ?? [];
  const selectedCredential = githubCredentials.find(credential => credential.id === credentialId);
  const repositories = useQuery({ queryKey: ['repositories', credentialId], queryFn: () => api<{ repositories: {
    fullName: string; name: string; private: boolean; defaultBranch: string; description: string | null; linked: boolean;
    linkedProject: { id: string; name: string } | null;
  }[] }>(token, `/repositories?credentialId=${encodeURIComponent(credentialId)}`), enabled: selectedCredential?.status === 'ready' });
  const matchingRepositories = repositories.data?.repositories.filter(item =>
    item.fullName.toLowerCase().includes(repositoryFilter.trim().toLowerCase())) ?? [];
  const selectedRepository = repositories.data?.repositories.find(item => item.fullName === repository);
  const visibleRepositories = selectedRepository && !matchingRepositories.some(item => item.fullName === selectedRepository.fullName)
    ? [selectedRepository, ...matchingRepositories] : matchingRepositories;
  const [inspection, setInspection] = useState<RepositoryInspection | null>(null), [profile, setProfile] = useState<RepositoryProfile | null>(null);
  const [decisionRoute, setDecisionRoute] = useState(''), [codingRoute, setCodingRoute] = useState(''), [agentId, setAgentId] = useState(''), [executorId, setExecutorId] = useState('primary');
  const [validation, setValidation] = useState('');
  const identity = useRef<{ payload: string; key: string } | null>(null), creating = useRef(false);
  const inspect = useMutation({ mutationFn: (input: RepositoryInspectionInput) => api<RepositoryInspection>(token, '/repositories/inspect', { method: 'POST', body: JSON.stringify(input) }),
    onSuccess: result => { setInspection(result); setProfile(result.setup.status === 'available' ? result.setup.profile : null); setValidation(''); setStep(2); } });
  const create = useMutation({ mutationKey: ['project-create'], mutationFn: (request: { payload: string; key: string }) => api<ProjectCreationReceipt>(token, '/projects', { method: 'POST', headers: { 'idempotency-key': request.key }, body: request.payload }),
    onSuccess: result => {
      client.setQueryData<{ projects: Project[] }>(['projects'], current => ({ projects: [...(current?.projects ?? []).filter(project => project.id !== result.project.id), result.project] }));
      void client.invalidateQueries({ queryKey: ['projects'] }); navigate(`/projects/${result.project.id}/settings`, { replace: true });
    } });
  useEffect(() => {
    if (!create.isPending && !inspect.isPending) return;
    const prevent = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', prevent); return () => window.removeEventListener('beforeunload', prevent);
  }, [create.isPending, inspect.isPending]);
  const invalidateInspection = () => { setInspection(null); setProfile(null); inspect.reset(); setValidation(''); };
  const submit = async () => {
    if (!profile || !inspection || creating.current) return;
    const problem = profileProblem(profile);
    if (problem) { setValidation(problem); return; }
    const payload = JSON.stringify({ name: name.trim(), profile, githubCredentialId: credentialId, decisionRoute, codingRoute, agentId, executorId });
    if (!identity.current || identity.current.payload !== payload) identity.current = { payload, key: uuid() };
    creating.current = true;
    try { await create.mutateAsync(identity.current); } catch { /* Retain draft and the same idempotency key after unknown receipts. */ }
    finally { creating.current = false; }
  };
  const options = (role: ModelRoute['role']) => models.data?.routes.filter(route => route.role === role && route.provider !== 'mock').map(route => <option key={route.id} value={route.id}>{route.name} · v{route.revision}{route.probeStatus === 'ready' ? ' · 连接已验证' : ' · 待验证'}</option>);
  const busy = inspect.isPending || create.isPending;
  return <div className="management-content"><header className="page-heading"><div><p className="eyebrow">NEW PROJECT</p><h1>接入一个项目</h1><p className="muted">先选择 GitHub 账号，再从该账号可访问的仓库中选择一个。项目创建后默认暂停。</p></div><Link to="/projects" onClick={event => { if (busy) event.preventDefault(); }}>返回项目管理</Link></header>
    <ol className="wizard-steps" aria-label="创建步骤">{['连接仓库', '检查结果', '选择执行方式'].map((label, index) => <li key={label} aria-current={step === index + 1 ? 'step' : undefined} className={step === index + 1 ? 'current' : step > index + 1 ? 'complete' : ''}><span>{index + 1}</span>{label}</li>)}</ol>
    <section className="setup-card">
      {step === 1 && <form onSubmit={event => { event.preventDefault(); if (busy) return; setValidation(''); inspect.mutate({ credentialId, repository: repository.trim(), ...(branch.trim() ? { branch: branch.trim() } : {}) }); }}>
        <h2>选择 GitHub 仓库</h2><p className="field-help">选择凭据后会读取该 GitHub 账号有权限的仓库。这里创建的是 AutoShip 项目绑定，不会在 GitHub 新建仓库、Issue 或 PR。</p>
        <fieldset className="form-fields" disabled={busy}><div className="form-grid">
          <label>项目名称<input value={name} onChange={event => setName(event.target.value)} required maxLength={160} placeholder="例如：订单服务" /></label>
          <label>GitHub 账号 / Token<select value={credentialId} required onChange={event => {
            setCredentialId(event.target.value); setRepository(''); setRepositoryFilter(''); setBranch(''); invalidateInspection();
          }}><option value="">选择已保存的 GitHub Token</option>{githubCredentials.map(credential => {
            const login = typeof credential.metadata?.login === 'string' ? credential.metadata.login : '账号待验证';
            const status = credential.status === 'ready' ? '已验证' : credential.status === 'unavailable' ? '不可用' : '待验证';
            return <option key={credential.id} value={credential.id}>{credential.name} · {login} · {credential.masked} · {status}</option>;
          })}</select></label>
          <label>筛选仓库<input type="search" value={repositoryFilter} disabled={!repositories.data} onChange={event => setRepositoryFilter(event.target.value)} placeholder="输入仓库名筛选列表" /></label>
          <label>GitHub 仓库<select required value={repository} disabled={repositories.isPending || !repositories.data?.repositories.length}
            onChange={event => {
              const previous = repositories.data?.repositories.find(item => item.fullName === repository);
              const selected = repositories.data?.repositories.find(item => item.fullName === event.target.value);
              setRepository(event.target.value); setBranch(selected?.defaultBranch ?? '');
              setName(current => !current || current === previous?.name ? selected?.name ?? current : current);
              invalidateInspection();
            }}>
            <option value="">{!selectedCredential ? githubCredentials.length ? '先选择 GitHub Token' : '先添加 GitHub Token' : selectedCredential.status !== 'ready' ? '先验证 GitHub Token' : repositories.isPending ? '正在读取该账号的仓库…' : repositories.data?.repositories.length ? '选择仓库' : '暂无可选仓库'}</option>
            {visibleRepositories.map(item => <option key={item.fullName} value={item.fullName}>{item.fullName} · {item.private ? '私有' : '公开'} · {item.defaultBranch}{item.linkedProject ? ` · 已接入：${item.linkedProject.name}` : ''}</option>)}
          </select></label>
          <label>基线分支（可选）<input maxLength={128} placeholder="留空读取仓库默认分支" value={branch} onChange={event => { setBranch(event.target.value); invalidateInspection(); }} /></label>
        </div></fieldset>
        {!githubCredentials.length && <p className="notice warning">还没有 GitHub Token。先到<Link to="/connections">连接管理</Link>添加并验证。</p>}
        {selectedCredential && selectedCredential.status !== 'ready' && <p className="notice warning">所选 Token 尚未通过验证。先到<Link to="/connections">连接管理</Link>验证该连接，再刷新本页。</p>}
        {repositories.error && <p className="error" role="alert">{errorText(repositories.error)} <button className="text-button" type="button" onClick={() => void repositories.refetch()}>重新读取仓库</button></p>}
        {repositories.data?.repositories.length === 0 && <p className="notice neutral">该 GitHub 账号没有可访问的仓库。确认选择了正确账号，并检查 Token 的仓库读取权限及组织授权。</p>}
        {selectedRepository?.linkedProject && <p className="notice neutral">该仓库已接入 AutoShip 项目“{selectedRepository.linkedProject.name}”。<Link to={`/projects/${selectedRepository.linkedProject.id}/tasks`}>打开项目</Link> · <Link to={`/projects/${selectedRepository.linkedProject.id}/settings`}>项目设置</Link></p>}
        {selectedRepository?.linked && !selectedRepository.linkedProject && <p className="notice neutral">该仓库已经绑定 AutoShip 项目，请返回项目管理查看。</p>}
        {selectedCredential?.status === 'ready' && repositories.data && repositories.data.repositories.length > 0 && matchingRepositories.length === 0 && <p className="field-help">没有匹配的仓库。清空筛选条件，或先在 GitHub 授权此 Token 访问目标仓库。</p>}
        {selectedCredential && <p className="field-help">切换 GitHub Token 会重新读取对应账号的仓库。仓库已接入时可直接打开现有项目，不会重复创建。</p>}
        {selectedCredential?.status === 'ready' && <button className="quiet" type="button" disabled={repositories.isFetching} onClick={() => void repositories.refetch()}>{repositories.isFetching ? '正在读取仓库…' : '刷新仓库列表'}</button>}
        {connections.error && <p className="error" role="alert">{errorText(connections.error)} <button className="text-button" type="button" onClick={() => void connections.refetch()}>重新读取连接</button></p>}
        <button className="primary" disabled={busy || !name.trim() || !selectedRepository || selectedRepository.linked || selectedRepository.linkedProject !== null || !selectedCredential || selectedCredential.status !== 'ready'}>{inspect.isPending ? '正在识别仓库工具链…' : '检查所选仓库'}</button>
        {inspect.error && <p className="error" role="alert">{errorText(inspect.error)}</p>}
      </form>}
      {step === 2 && inspection && <>
        <h2>仓库检查结果</h2>
        <dl className="setup-facts"><div><dt>仓库</dt><dd>{inspection.repository} · {inspection.baseBranch} · <code>{inspection.baseSha.slice(0, 12)}</code></dd></div>
          <div><dt>GitHub 账号</dt><dd>{inspection.account.login}</dd></div>
          {inspection.toolchains.length ? inspection.toolchains.map(toolchain => <div key={toolchain.kind}><dt>{toolchainNames[toolchain.kind]}</dt><dd>{toolchain.manifests.map(path => <div key={path}><code>{path}</code></div>)}</dd></div>) : <div><dt>工具链</dt><dd>未识别</dd></div>}
        </dl>
        {inspection.setup.status === 'blocked' && <><p className="notice warning" role="status">{blockers[inspection.setup.reason]}</p>
          <div className="form-actions"><button className="quiet" type="button" onClick={() => setStep(1)}>返回选择仓库</button>{inspection.setup.reason === 'verification_image_not_ready' && <Link to="/settings">全局运行设置</Link>}</div></>}
        {profile && <form onSubmit={event => { event.preventDefault(); const problem = profileProblem(profile); setValidation(problem ?? ''); if (!problem) { setStep(3); void onboarding.refetch(); } }}>
          <dl className="setup-facts"><div><dt>Go 模块</dt><dd><code>{profile.sourcePolicy.module}</code></dd></div><div><dt>验收目录</dt><dd><code>{profile.verification.acceptance.packageDir}</code></dd></div><div><dt>文件选择</dt><dd>每个任务自动定位</dd></div><div><dt>CI / 自动合并</dt><dd>{profile.ci ? '已配置 CI' : '不要求 CI'} · {profile.integration.merge === 'auto' ? '自动合并开启' : '自动合并关闭'}</dd></div></dl>
          <details><summary>高级仓库规则</summary><ProfileFields profile={profile} onChange={setProfile} /></details>
          {validation && <p className="error" role="alert">{validation}</p>}
          <div className="form-actions"><button className="quiet" type="button" onClick={() => { setStep(1); setValidation(''); }}>上一步</button><button className="primary">继续选择执行方式</button></div>
        </form>}
      </>}
      {step === 3 && profile && <form onSubmit={event => { event.preventDefault(); void submit(); }}>
        <h2>选择执行方式</h2><p className="notice neutral">允许以未就绪路线创建暂停项目。完成预算、路线 / Agent 探针及仓库基线检查后，在项目设置中启用。</p>
        <fieldset className="form-fields" disabled={create.isPending}><div className="form-grid">
          <label>决策路线<select required value={decisionRoute} onChange={event => setDecisionRoute(event.target.value)}><option value="">选择 TypeSafe 决策路线</option>{options('decision')}</select></label>
          <label>编码路线<select required value={codingRoute} onChange={event => setCodingRoute(event.target.value)}><option value="">选择编码路线</option>{options('coding')}</select></label>
          <label>执行主机<select required value={executorId} onChange={event => setExecutorId(event.target.value)}>{(onboarding.data?.executors ?? executors.data?.executors ?? []).filter(item => item.status === 'active').map(item => <option key={item.id} value={item.id}>{item.name}{item.online ? ' · 在线' : ' · 未连接'}</option>)}</select></label>
          <label>执行 Agent<select required value={agentId} onChange={event => setAgentId(event.target.value)}><option value="">选择 Agent</option>{onboarding.data?.agents.map(agent => <option key={agent.id} value={agent.id}>{agent.id}{!agent.image ? ' · 镜像待部署' : ' · 需组合验证'}</option>)}</select></label>
        </div></fieldset>
        <p className="field-help">缺少路线或预算？<Link to="/connections" target="_blank" rel="noreferrer">在新标签页配置连接</Link>（新页面需登录）。当前向导保留草稿；完成后点击刷新。</p><button type="button" className="quiet" disabled={busy} onClick={() => { void models.refetch(); void onboarding.refetch(); }}>刷新可选路线与 Agent</button>
        {(models.error || onboarding.error) && <p className="error" role="alert">{errorText(models.error ?? onboarding.error)}</p>}
        <dl className="setup-facts"><div><dt>项目</dt><dd>{name}</dd></div><div><dt>仓库</dt><dd>{profile.repository} · {profile.baseBranch}</dd></div><div><dt>执行主机</dt><dd>{(onboarding.data?.executors ?? executors.data?.executors ?? []).find(item => item.id === executorId)?.name ?? executorId}</dd></div><div><dt>文件选择</dt><dd>每个任务自动定位</dd></div><div><dt>自动合并</dt><dd>{profile.integration.merge === 'auto' ? '门控与 CI 均通过后合并' : '关闭'}</dd></div><div><dt>创建后的状态</dt><dd>暂停新任务派发，等待接入就绪检查</dd></div></dl>
        {validation && <p className="error" role="alert">{validation}</p>}{create.error && <p className="error" role="alert">{errorText(create.error)} 草稿已保留；相同内容重试使用同一提交编号，不会重复创建项目。</p>}
        {create.isPending && <p className="notice neutral" role="status">正在检查并保存项目，请勿关闭页面或切换位置。</p>}
        <div className="form-actions"><button className="quiet" type="button" disabled={busy} onClick={() => setStep(2)}>上一步</button><button className="primary" disabled={busy || !decisionRoute || !codingRoute || !agentId || !executorId || models.isError || onboarding.isError}>{create.isPending ? '正在创建…' : '创建暂停项目'}</button></div>
      </form>}
    </section>
  </div>;
}
