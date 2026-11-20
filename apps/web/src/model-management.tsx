import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { v4 as uuid } from 'uuid';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ModelRoute, ExecutionView } from '../../../packages/contracts/src/delivery.js';
import { modelBudgetAvailable, modelBudgetLimits } from '../../../packages/contracts/src/connections.js';
import type { CredentialKind } from '../../../packages/contracts/src/connections.js';
import { api, ApiError, errorText, setupReasonText } from './api.js';
import { customPresetId, modelPresets, protocolLabel } from './model-presets.js';
import { RouteEditor } from './route-editor.js';
import { CustomRouteFields, customRouteProblem, emptyRouteDraft, routePrice, useAllowedOrigins } from './route-fields.js';
import type { CustomRouteDraft } from './route-fields.js';
import { CheckProgress, checkActive, checkLabels, useBudget, useConnections, useOnboarding, useSetupChecks } from './onboarding.js';
import { NumberControl, Switch } from './controls.js';

function BudgetForm({ token, budget }: { token: string; budget: ExecutionView['budget'] }) {
  const client = useQueryClient();
  const [dollars, setDollars] = useState(String((budget?.limitMicrousd ?? 5000000) / 1000000));
  const [calls, setCalls] = useState(String(budget?.maxCalls ?? 100));
  const [unlimitedAmount, setUnlimitedAmount] = useState(budget?.limitMicrousd === null);
  const [unlimitedCalls, setUnlimitedCalls] = useState(budget?.maxCalls === null);
  const limitMicrousd = unlimitedAmount ? null : Math.round(Number(dollars) * 1000000), maxCalls = unlimitedCalls ? null : Number(calls);
  const minAmount = Math.max(modelBudgetLimits.limitMicrousd.minimum, budget?.committedMicrousd ?? 0), minCalls = Math.max(modelBudgetLimits.maxCalls.minimum, budget?.calls ?? 0);
  const valid = (limitMicrousd === null || (Number.isSafeInteger(limitMicrousd) && limitMicrousd >= minAmount && limitMicrousd <= modelBudgetLimits.limitMicrousd.maximum))
    && (maxCalls === null || (Number.isSafeInteger(maxCalls) && maxCalls >= minCalls && maxCalls <= modelBudgetLimits.maxCalls.maximum));
  const save = useMutation({ mutationFn: () => api(token, '/model-budget', { method: 'PUT', body: JSON.stringify({ limitMicrousd, maxCalls }) }),
    onSuccess: () => { for (const key of ['model-budget', 'execution', 'project-onboarding']) void client.invalidateQueries({ queryKey: [key] }); } });
  const usedPercent = budget?.limitMicrousd ? Math.min(100, Math.round(budget.committedMicrousd / budget.limitMicrousd * 100)) : 0;
  return <form className="budget-form" onSubmit={event => { event.preventDefault(); if (valid && !save.isPending) save.mutate(); }}>
    <div className="budget-grid">
      <div className={`budget-card ${unlimitedAmount ? 'is-unlimited' : ''}`}>
        <div className="budget-card-head"><span>共享预算上限</span><Switch checked={unlimitedAmount} label="不限" disabled={save.isPending} onChange={setUnlimitedAmount} /></div>
        <NumberControl ariaLabel="共享预算上限（USD）" prefix="$" unit="USD" step="any" value={Number(dollars)} min={minAmount / 1000000} max={modelBudgetLimits.limitMicrousd.maximum / 1000000} unlimited={unlimitedAmount} disabled={save.isPending} onChange={next => setDollars(String(next))} />
        <small>{unlimitedAmount ? '不限金额 · 预留与回执仍生效' : `$${minAmount / 1000000}–$${modelBudgetLimits.limitMicrousd.maximum / 1000000}`}</small>
      </div>
      <div className={`budget-card ${unlimitedCalls ? 'is-unlimited' : ''}`}>
        <div className="budget-card-head"><span>调用次数上限</span><Switch checked={unlimitedCalls} label="不限" disabled={save.isPending} onChange={setUnlimitedCalls} /></div>
        <NumberControl ariaLabel="调用次数上限" unit="次" value={Number(calls)} min={minCalls} max={modelBudgetLimits.maxCalls.maximum} unlimited={unlimitedCalls} disabled={save.isPending} onChange={next => setCalls(String(next))} />
        <small>{unlimitedCalls ? '不限次数 · 预留与回执仍生效' : `${minCalls}–${modelBudgetLimits.maxCalls.maximum.toLocaleString()} 次`}</small>
      </div>
    </div>
    {budget && <div className="budget-usage">
      <div className="budget-usage-head"><span>已占用 <strong>${(budget.committedMicrousd / 1000000).toFixed(4)}</strong> · {budget.calls} 次</span><span>含预留 · 未知不退款 · 全局共享</span></div>
      {budget.limitMicrousd !== null && <div className="budget-meter" role="img" aria-label={`预算已占用 ${usedPercent}%`}><i className={usedPercent > 80 ? 'hot' : ''} style={{ width: `${usedPercent}%` }} /></div>}
    </div>}
    {!valid && <p className="error">金额 ${minAmount / 1000000}–$4000 · 次数 {minCalls}–1000000</p>}
    <div className="form-actions"><button className="primary" disabled={!valid || save.isPending}>{save.isPending ? '正在保存…' : '保存预算'}</button>
      {save.error && <p className="error" role="alert">{errorText(save.error)}</p>}{save.isSuccess && <p className="config-feedback" role="status">预算已保存</p>}</div>
  </form>;
}

export function useModelRoutes(token: string) {
  return useQuery({ queryKey: ['models'], queryFn: () => api<{ routes: ModelRoute[] }>(token, '/models'), refetchInterval: 15000 });
}

export function ModelManagement({ token }: { token: string }) {
  const client = useQueryClient(), credentials = useConnections(token), budget = useBudget(token), onboarding = useOnboarding(token), checks = useSetupChecks(token);
  const models = useModelRoutes(token);
  const [params, setParams] = useSearchParams();
  const addForm = useRef<HTMLFormElement>(null);
  const [name, setName] = useState(''), [id, setId] = useState(() => uuid()), [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [editing, setEditing] = useState<ModelRoute | null>(null), [feedback, setFeedback] = useState('');
  const [codingRoute, setCodingRoute] = useState(''), [agentId, setAgentId] = useState(''), [checkId, setCheckId] = useState<string | null>(null);
  const [executorId, setExecutorId] = useState('');
  const origins = useAllowedOrigins(token);
  const [custom, setCustom] = useState<CustomRouteDraft>(emptyRouteDraft);
  const isCustom = params.get('setup') === customPresetId;
  const preset = modelPresets.find(item => item.id === params.get('setup')) ?? modelPresets.find(item => !models.data?.routes.some(route => route.role === item.role && route.provider === item.provider)) ?? modelPresets[0]!;
  // Every coding route (preset or custom) accepts the generic key; legacy `deepseek` keys stay usable.
  const keyKinds: CredentialKind[] = isCustom || preset.role === 'coding' ? ['model_key', 'deepseek'] : [preset.kind];
  const keys = credentials.data?.credentials.filter(item => keyKinds.includes(item.kind)) ?? [];
  const customProblem = isCustom ? customRouteProblem(custom, origins) : null;
  const routeName = isCustom ? (custom.model.trim() || '自定义编码路线') : preset.name;
  const requestedKey = params.get('key');
  const credentialRef = selectedKey ?? (requestedKey ? keys.find(item => item.id === requestedKey)?.id : keys.length === 1 ? keys[0]!.id : '') ?? '';
  useEffect(() => { setSelectedKey(null); setName(''); setId(uuid()); if (params.has('setup')) addForm.current?.focus(); }, [params]);
  const budgetReady = modelBudgetAvailable(budget.data?.budget, modelBudgetLimits.limitMicrousd.minimum) && !budget.isError;
  const refresh = () => { for (const key of ['models', 'connections', 'execution', 'project-onboarding', 'model-budget', 'setup-checks']) void client.invalidateQueries({ queryKey: [key] }); };
  const create = useMutation({ mutationFn: () => api(token, '/models', { method: 'POST', body: JSON.stringify(isCustom
    ? { id, name: name.trim() || routeName, role: 'coding', provider: 'openai', model: custom.model.trim(), endpoint: custom.endpoint.trim(), credentialRef, protocol: custom.protocol, ...routePrice(custom) }
    : { id, name: name.trim() || preset.name, role: preset.role, provider: preset.provider, model: preset.model, endpoint: preset.endpoint, credentialRef }) }),
    onSuccess: () => { setName(''); setId(uuid()); setSelectedKey(null); setCustom(emptyRouteDraft); setFeedback(`${routeName} 已创建 · 待探针`); refresh(); } });
  const save = useMutation({ mutationFn: (route: ModelRoute) => api(token, `/models/${route.id}`, { method: 'PUT', body: JSON.stringify({ revision: route.revision, name: route.name, model: route.model, endpoint: route.endpoint, credentialRef: route.credentialRef,
    ...(route.provider === 'openai' ? { protocol: route.protocol ?? 'openai_chat', inputUsdPerMtok: route.inputUsdPerMtok ?? null, outputUsdPerMtok: route.outputUsdPerMtok ?? null } : {}) }) }),
    onSuccess: () => { setEditing(null); setFeedback('新版本已保存 · 需重新探针'); refresh(); } });
  const probe = useMutation({ mutationFn: (routeId: string) => api<{ ready: boolean; reason: string }>(token, `/models/${routeId}/probe`, { method: 'POST' }),
    onSuccess: (result, routeId) => { const route = models.data?.routes.find(item => item.id === routeId); setFeedback(result.ready ? `${route?.model ?? routeId} 连接已验证${route?.role === 'coding' ? ' · 待组合探针' : ''}` : `未就绪 · ${setupReasonText(result.reason)}`); refresh(); }, onSettled: () => void budget.refetch() });
  const selectedExecutor = onboarding.data?.executors.find(executor => executor.id === executorId);
  const harness = useMutation({ mutationFn: () => api<{ checkId: string }>(token, `/models/${codingRoute}/agents/${agentId}/probe?executorId=${encodeURIComponent(executorId)}`, { method: 'POST' }),
    onSuccess: result => { setCheckId(result.checkId); refresh(); } });
  const activeCombination = checks.data?.checks.some(item => item.routeId === codingRoute && item.agentId === agentId
    && (item.executorId ?? 'primary') === executorId && checkActive(item));
  const reloadRoute = async () => { const result = await models.refetch(); if (result.error) throw result.error; const latest = result.data?.routes.find(route => route.id === editing?.id); if (!latest) throw new ApiError(404, 'route_not_found'); return latest; };
  return <>
    <section className="setup-card" id="section-budget"><div className="section-heading"><div><p className="eyebrow">02 / BUDGET</p><h2>真实调用预算</h2></div><button className="quiet" disabled={budget.isFetching} onClick={() => void budget.refetch()}>刷新额度</button></div>
      {budget.isPending && <p className="muted">正在读取预算…</p>}{budget.error && <p className="error" role="alert">{errorText(budget.error)}</p>}
      {budget.data && <BudgetForm token={token} budget={budget.data.budget} />}
    </section>
    <section className="setup-card" id="section-models"><div className="section-heading"><div><p className="eyebrow">03 / MODEL ROUTES</p><h2>模型路线</h2></div><button className="quiet" disabled={models.isFetching} onClick={() => void models.refetch()}>刷新路线</button></div>
      <p className="muted">决策用 Jev；编码支持 OpenAI Chat / Anthropic Messages / Responses，由控制服务代理（Agent 无上游 Key）· 需连接与组合探针</p>
      {models.error && <p className="error" role="alert">{errorText(models.error)}</p>}{models.isPending && <p className="empty">正在读取路线…</p>}
      {models.data?.routes.length === 0 && <p className="empty">尚无路线 · 需决策与编码各一条</p>}
      <div className="route-list">{models.data?.routes.map(route => <div className="route-row" key={route.id} id={`model-route-${route.id}`} tabIndex={-1}><div><strong>{route.name} <span className="tag">{route.role === 'decision' ? '决策' : '编码'}{route.provider === 'mock' ? ' · Mock' : ''}</span></strong><p className="fine-print">{route.model} · v{route.revision} · {route.probeStatus === 'ready' ? '连接已验证' : '尚未就绪'}</p>{route.provider === 'openai' && <p className="fine-print">{protocolLabel(route.protocol)} · {route.endpoint} · {route.inputUsdPerMtok != null ? `$${route.inputUsdPerMtok} / $${route.outputUsdPerMtok} 每百万 token（输入 / 输出）` : '内置试点单价'}</p>}<p className="fine-print">{route.probeReason ? setupReasonText(route.probeReason) : '尚未探测'} · 凭据 {credentials.data?.credentials.find(item => item.id === route.credentialRef)?.name ?? route.credentialRef ?? '无'}</p></div>
        <div className="route-actions"><button className="quiet" disabled={!!editing || save.isPending || probe.isPending || harness.isPending} onClick={() => { save.reset(); setEditing(route); }}>编辑路线</button><button className="quiet" disabled={probe.isPending || harness.isPending || save.isPending || !!editing || (route.provider !== 'mock' && !budgetReady)} onClick={() => {
          if (route.provider === 'mock' || window.confirm('发起付费请求并占用共享预算，仅验证路线连接。确认？')) { setFeedback(''); probe.mutate(route.id); }
        }}>{probe.isPending && probe.variables === route.id ? '正在探测…' : '连接探针'}</button></div></div>)}</div>
      {!budgetReady && <p className="notice warning">探针需先保存预算（余额 ≥ $0.05 且有调用次数）</p>}
      {probe.error && <p className="error" role="alert">{errorText(probe.error)} 请刷新核对后再重试</p>}
      {editing && <RouteEditor token={token} key={editing.id} route={editing} saving={save.isPending} error={save.error} onSave={draft => save.mutate(draft)} onClose={() => { setEditing(null); save.reset(); }} reload={reloadRoute} clearError={() => save.reset()} />}
      <form className="add-route" ref={addForm} tabIndex={-1} aria-label="添加模型路线" onSubmit={event => { event.preventDefault(); if (!create.isPending && !customProblem && keys.some(item => item.id === credentialRef)) create.mutate(); }}><h3>添加模型路线</h3>
        <fieldset className="form-fields" disabled={create.isPending}><div className="form-grid">
          <label>新路线模型<select value={isCustom ? customPresetId : preset.id} onChange={event => { create.reset(); setParams({ setup: event.target.value }, { replace: true }); }}>{modelPresets.map(item => <option key={item.id} value={item.id}>{item.name} · {item.role === 'decision' ? '决策' : '编码'}</option>)}<option value={customPresetId}>自定义编码模型 · 任意兼容端点</option></select></label>
          <label>{routeName} 的 Key<select required value={credentialRef} onChange={event => setSelectedKey(event.target.value)}><option value="">{keys.length ? '选择已保存的 Key' : isCustom ? '尚未添加模型 API Key' : '尚未添加此类型的 Key'}</option>{keys.map(item => <option key={item.id} value={item.id}>{item.name} · {item.masked}</option>)}</select></label>
          <label>显示名称<input value={name} maxLength={160} placeholder={routeName} onChange={event => setName(event.target.value)} /></label>
          <label>路线 ID<input value={id} required pattern={'[a-z0-9\\-]{1,64}'} maxLength={64} onChange={event => setId(event.target.value)} /><span className="field-help">小写字母/数字/连字符 · 创建后不可改</span></label>
        </div>{isCustom && <CustomRouteFields value={custom} origins={origins} disabled={create.isPending} onChange={setCustom} />}</fieldset>
        {isCustom ? customProblem && (custom.model || custom.endpoint) && <p className="field-help" role="status">{customProblem}</p> : <p className="field-help">{preset.endpoint} · {preset.model}</p>}
        {credentials.error && <p className="error" role="alert">{errorText(credentials.error)}</p>}
        <button className="primary" disabled={create.isPending || !!customProblem || !keys.some(item => item.id === credentialRef) || credentials.isError}>{create.isPending ? '正在创建…' : `创建 ${routeName} 路线`}</button>{create.error && <p className="error" role="alert">{errorText(create.error)} 请刷新核对</p>}
      </form>{feedback && <p className="config-feedback" role="status">{feedback}</p>}
    </section>
    <section className="setup-card" id="section-harness"><div className="section-heading"><div><p className="eyebrow">04 / HARNESS</p><h2>Agent 组合验证</h2></div><button className="quiet" onClick={() => { void onboarding.refetch(); void checks.refetch(); }}>刷新部署与检查</button></div>
      <p className="muted">主机、Agent、路线独立选择 · 探针仅验证当前组合。<Link to="/settings">注册其他 Agent 或配置镜像</Link></p>
      <label>探针执行主机<select value={executorId} disabled={harness.isPending} onChange={event => setExecutorId(event.target.value)}><option value="">选择执行主机</option>{onboarding.data?.executors.filter(item => item.status === 'active').map(item => <option key={item.id} value={item.id}>{item.name}{item.online ? ' · 在线' : ' · 未连接'}</option>)}</select></label>
      {selectedExecutor && !selectedExecutor.online && <p className="notice warning">主机离线 · 启动 worker 后刷新</p>}
      {!onboarding.isPending && (!onboarding.data?.verificationImage || !!agentId && !onboarding.data?.agents.find(agent => agent.id === agentId)?.image) && <p className="notice warning">固定镜像未配置。<Link to="/settings">配置全局运行资源</Link></p>}
      {models.data && !models.data.routes.some(route => route.role === 'coding' && route.provider !== 'mock') && <Link to="/connections?setup=custom" onClick={() => addForm.current?.focus()}>添加编码模型路线</Link>}
      {onboarding.data?.verificationImage && <p className="field-help">验证镜像 <code>{onboarding.data.verificationImage}</code> · 仅 Go 仓库契约</p>}
      {onboarding.error && <p className="error" role="alert">{errorText(onboarding.error)}</p>}
      <div className="form-grid"><label>编码路线<select value={codingRoute} disabled={harness.isPending} onChange={event => setCodingRoute(event.target.value)}><option value="">选择已探测的编码路线</option>{models.data?.routes.filter(route => route.role === 'coding' && route.provider !== 'mock').map(route => <option key={route.id} value={route.id} disabled={route.probeStatus !== 'ready'}>{route.name} · v{route.revision}{route.probeStatus !== 'ready' ? ' · 连接未就绪' : ''}</option>)}</select></label>
        <label>执行用 CLI<select value={agentId} disabled={harness.isPending} onChange={event => setAgentId(event.target.value)}><option value="">选择已部署的 CLI</option>{onboarding.data?.agents.map(agent => <option key={agent.id} value={agent.id} disabled={!agent.image}>{agent.name}{!agent.image ? ' · 缺少镜像' : ''}</option>)}</select></label></div>
      {agentId && <p className="field-help">CLI 镜像：<code>{onboarding.data?.agents.find(agent => agent.id === agentId)?.image ?? '未配置'}</code></p>}
      <div className="form-actions"><button className="primary" title={!budgetReady ? '先保存模型预算' : !selectedExecutor?.online ? '所选执行主机离线' : !codingRoute || !agentId ? '先选择编码路线与 CLI' : undefined} disabled={!codingRoute || !agentId || !budgetReady || !selectedExecutor?.online || !onboarding.data?.verificationImage || !onboarding.data.agents.find(agent => agent.id === agentId)?.image || models.data?.routes.find(route => route.id === codingRoute)?.probeStatus !== 'ready' || harness.isPending || probe.isPending || !!activeCombination || checks.isPending || checks.isError} onClick={() => {
        if (window.confirm('运行真实 Agent CLI 并发起付费调用，占用共享预算。确认？')) harness.mutate();
      }}>{harness.isPending || activeCombination ? '组合验证进行中…' : '运行收费组合探针'}</button></div>
      {harness.error && <p className="error" role="alert">{errorText(harness.error)} 请刷新检查列表核对</p>}
      {checkId && <CheckProgress token={token} id={checkId} />}
      <details className="check-history" open><summary>检查历史与进度</summary>{checks.error && <p className="error" role="alert">{errorText(checks.error)}</p>}{checks.isPending && <p className="empty">正在读取检查记录…</p>}{checks.data?.checks.length === 0 && <p className="empty">尚无检查记录</p>}
        {checks.data?.checks.map(check => <div className="check-history-row" key={check.id}><button className="text-button" onClick={() => setCheckId(check.id)}>{check.kind} · {check.routeId ?? check.projectId ?? '部署'}{check.agentId ? ` / ${check.agentId}` : ''} · {onboarding.data?.executors.find(item => item.id === (check.executorId ?? 'primary'))?.name ?? '未知执行主机'}</button><span className={`status ${check.status}`}>{checkLabels[check.status]}</span><time>{new Date(check.createdAt).toLocaleString('zh-CN')}</time></div>)}
      </details>
    </section>
  </>;
}
