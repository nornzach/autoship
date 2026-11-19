import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { ModelRoute } from '../../../packages/contracts/src/delivery.js';
import { errorText, isConfigurationConflict, setupReasonText } from './api.js';
import { useConnections } from './onboarding.js';
import { RouteEditor } from './route-editor.js';
import { useExecution } from './use-execution.js';

export function ExecutionPanel({ token, projectId }: { token: string; projectId: string }) {
  const { models, execution, selection, probe, save, feedback, reloadRoute, reloadSelection, readiness, budget } = useExecution(token, projectId);
  const connections = useConnections(token);
  const githubConnections = connections.data?.credentials.filter(connection => connection.kind === 'github') ?? [];
  const canEnable = readiness.data?.ready === true && !readiness.isError;
  const sharedBudget = budget.data?.budget;
  const budgetReady = !!sharedBudget && (sharedBudget.limitMicrousd === null || sharedBudget.limitMicrousd > sharedBudget.committedMicrousd)
    && (sharedBudget.maxCalls === null || sharedBudget.maxCalls > sharedBudget.calls) && !budget.isError;
  const [editing, setEditing] = useState<ModelRoute | null>(null);
  const config = execution.data?.config, executor = execution.data?.executor;
  const agents = execution.data?.agents ?? [];
  const selectedAgent = agents.find(agent => agent.id === config?.agentId);
  const available = (role: ModelRoute['role']) => models.data?.routes.filter(route => route.role === role).map(route => {
    const ready = route.probeStatus === 'ready' && (config?.mode === 'live' ? route.provider !== 'mock' : route.provider === 'mock');
    return <option key={route.id} value={route.id} disabled={!ready}>{route.name}{!ready ? ' · 不可用于当前模式或尚未就绪' : ''}</option>;
  });
  const error = execution.error ?? models.error ?? connections.error;
  const closeEditor = () => { setEditing(null); save.reset(); };

  return <section className="panel execution-panel">
    <div className="section-heading"><div><p className="eyebrow">EXECUTION</p><h2>Git、模型与 Agent</h2></div><span className={`status ${executor?.online ? 'succeeded' : 'waiting_model_capacity'}`}>{executor?.online ? '执行服务器在线' : '执行服务器未就绪'}</span></div>
    <div className="executor-summary"><strong>{executor?.name ?? '正在读取执行器…'}</strong><span>{executor?.concurrency ?? 0} 个执行槽 · 独立验证容器</span>{config && <span className="tag">{config.mode === 'live' ? '真实模型' : 'Mock 演练'} · {executor?.adapter === 'general' ? '仓库契约适配器' : '试点契约适配器'}</span>}</div>
    {config ? <>
      <div className="config-grid">
        <label>GitHub 连接<select aria-label="GitHub 连接" value={config.githubCredentialId ?? ''} disabled={selection.isPending || !connections.data || connections.isError}
          onChange={event => selection.mutate({ githubCredentialId: event.target.value, enabled: false })}>
          <option value="" disabled>未绑定已保存连接（历史配置保留）</option>
          {config.githubCredentialId && !githubConnections.some(connection => connection.id === config.githubCredentialId) && <option value={config.githubCredentialId} disabled>当前连接不可用，请重新选择</option>}
          {githubConnections.map(connection => <option key={connection.id} value={connection.id}>{connection.name} · {connection.masked}</option>)}
        </select><span className="field-help">更换后自动暂停新任务派发；须重新检查仓库基线，通过后再启用。{!githubConnections.length && '请先到连接管理添加 GitHub 连接。'}</span></label>
        <label>决策模型<select aria-label="决策模型" value={config.decisionRoute} disabled={selection.isPending || !models.data} onChange={event => selection.mutate({ decisionRoute: event.target.value })}>{available('decision')}</select></label>
        <label>代码模型<select aria-label="代码模型" value={config.codingRoute} disabled={selection.isPending || !models.data} onChange={event => selection.mutate({ codingRoute: event.target.value })}>{available('coding')}</select></label>
        <label>自动备用路线<select aria-label="自动备用路线" value={config.fallbackRoute ?? ''} disabled={selection.isPending || !models.data} onChange={event => selection.mutate({ fallbackRoute: event.target.value || null })}><option value="">不使用备用</option>{available('coding')}</select></label>
        <label>执行主机<select aria-label="执行主机" value={config.executorId} disabled={selection.isPending || !execution.data?.executors.length} onChange={event => selection.mutate({ executorId: event.target.value })}>
          {!execution.data?.executors.some(item => item.id === config.executorId) && <option value={config.executorId} disabled>原执行主机已撤销</option>}
          {execution.data?.executors.filter(item => item.status === 'active').map(item => <option key={item.id} value={item.id}>{item.name}{item.online ? ' · 在线' : ' · 未连接'}</option>)}
        </select><span className="field-help">切换主机会暂停新任务；Agent 与独立验证都在所选主机执行。源码按任务快照传入，工作目录位于该主机的工作区根目录。</span></label>
        <label>执行 Agent<select aria-label="执行 Agent" value={config.agentId} disabled={selection.isPending || !agents.length} onChange={event => selection.mutate({ agentId: event.target.value })}>
          {!selectedAgent && <option value={config.agentId} disabled>{config.agentId} · 未返回本项目就绪信息</option>}
          {agents.map(agent => <option key={agent.id} value={agent.id} disabled={agent.status !== 'ready'}>{agent.name}{agent.status !== 'ready' ? ` · ${agent.reason}` : ' · 可用'}</option>)}
        </select><span className="agent-selection-note fine-print">{selectedAgent?.reason ?? '等待本项目的 Agent 组合验证结果。'}</span></label>
      </div>
      <div className="config-footer"><span className="fine-print">配置 v{config.revision} · 选择即保存 · 已开始任务保留原配置</span><button className="quiet" disabled={selection.isPending || (!config.enabled && !canEnable)} onClick={() => selection.mutate({ enabled: !config.enabled })}>{config.enabled ? '暂停新任务派发' : '启用自动派发'}</button></div>
      {!canEnable && <p className="notice warning">项目尚未满足就绪条件（或检查状态未能读取）。请查看上方接入检查中的缺口；仍可暂停新任务派发。</p>}
      {selection.error && <div className="inline-error" role="alert">{errorText(selection.error)}{isConfigurationConflict(selection.error) && <button className="text-button" disabled={execution.isFetching} onClick={() => void reloadSelection()}>{execution.isFetching ? '正在读取…' : '重新读取当前项目配置'}</button>}</div>}
      <p className="fine-print">当前仓库：<a href={`https://github.com/${config.repository}`} target="_blank" rel="noreferrer">{config.repository}</a>。{executor?.adapter === 'general'
        ? '按仓库契约确定源码范围、验收与 CI 条件；不代表任意仓库或需求都可执行。'
        : config.mode === 'live' ? '试点适配器仅覆盖加法修复与问候语空白处理，其他需求等待扩展契约。' : 'Mock 试点需求以 [sum] 或 [greet] 开头；演练证据不代表真实模型或生产交付。'}</p>
      <details className="agent-availability"><summary>本项目的 Agent 就绪条件</summary><p className="fine-print">依据当前模式、代码/备用路线与已验证的 CLI、镜像、路线版本组合判断。</p><ul>{agents.map(agent => <li key={agent.id}><strong>{agent.name} · {agent.status === 'ready' ? '可用' : '未就绪'}</strong><p>{agent.reason}</p></li>)}</ul></details>
    </> : <p className="muted">{execution.isPending ? '正在读取项目配置…' : execution.isError ? '项目配置读取失败。' : '此项目尚未配置远端执行。'}</p>}
    {execution.data?.budget && <p className="fine-print">共享预算 ${(execution.data.budget.committedMicrousd / 1000000).toFixed(4)} / {execution.data.budget.limitMicrousd === null ? '不限' : `$${(execution.data.budget.limitMicrousd / 1000000).toFixed(2)}`} · {execution.data.budget.calls} / {execution.data.budget.maxCalls ?? '不限'} 次调用（保守估算含未知预留）</p>}
    <details className="route-details" open><summary>路线管理与连接探针</summary><div className="route-list">{models.data?.routes.map(route => <div className="route-row" key={route.id}>
      <div><strong>{route.name}</strong><p className="fine-print">{route.model} · {route.provider} · v{route.revision} · {route.probeReason ? setupReasonText(route.probeReason) : '尚未运行探针'}</p></div>
      <div className="route-actions"><button className="quiet" disabled={save.isPending || !!editing} onClick={() => { save.reset(); setEditing(route); }}>配置</button><button className="quiet" disabled={probe.isPending || save.isPending || !!editing || (route.provider !== 'mock' && !budgetReady)} onClick={() => {
        if (route.provider === 'mock' || window.confirm('此操作会发起真实模型请求并占用共享预算。确认运行路线连接探针？此探针不等于 Agent CLI、镜像与路线版本的组合验证。')) probe.mutate(route.id);
      }}>{probe.isPending && probe.variables === route.id ? '正在探测…' : '运行探针'}</button></div>
    </div>)}</div><p className="fine-print">路线连接成功不等于 Agent 组合可用。模型密钥仅在远端可信服务中使用，Agent 选项以上方本项目的就绪结果为准。</p></details>
    <p className="fine-print"><Link to="/connections">添加 Git / 模型连接、配置预算与运行 Agent 组合探针</Link>。{!budgetReady && '真实探针尚无可用预算，请先保存预算。'}</p>
    {probe.error && <p className="error" role="alert">{errorText(probe.error)}</p>}
    {editing && <RouteEditor token={token} key={editing.id} route={editing} saving={save.isPending} error={save.error} onSave={draft => save.mutate(draft, { onSuccess: closeEditor })} onClose={closeEditor} reload={() => reloadRoute(editing.id)} clearError={() => save.reset()} />}
    {feedback && <p className="config-feedback" role="status">{feedback}</p>}
    {error && <div className="inline-error" role="alert">{errorText(error)}<button className="text-button" disabled={execution.isFetching || models.isFetching || connections.isFetching} onClick={() => { void execution.refetch(); void models.refetch(); void connections.refetch(); }}>重新读取</button></div>}
  </section>;
}
