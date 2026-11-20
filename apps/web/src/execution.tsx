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
    return <option key={route.id} value={route.id} disabled={!ready}>{route.name}{!ready ? ' · 不可用' : ''}</option>;
  });
  const error = execution.error ?? models.error ?? connections.error;
  const closeEditor = () => { setEditing(null); save.reset(); };

  return <section className="panel execution-panel">
    <div className="section-heading"><div><p className="eyebrow">EXECUTION</p><h2>Git、模型与 Agent</h2></div><span className={`status ${executor?.online ? 'succeeded' : 'waiting_model_capacity'}`}>{executor?.online ? '主机在线' : '主机未就绪'}</span></div>
    <div className="executor-summary"><strong>{executor?.name ?? '读取中…'}</strong><span>{executor?.concurrency ?? 0} 执行槽 · 隔离验证</span>{config && <span className="tag">{config.mode === 'live' ? '真实模型' : 'Mock 演练'} · {executor?.adapter === 'general' ? '通用契约' : '试点契约'}</span>}</div>
    {config ? <>
      <div className="config-grid">
        <label>GitHub 连接<select aria-label="GitHub 连接" value={config.githubCredentialId ?? ''} disabled={selection.isPending || !connections.data || connections.isError}
          onChange={event => selection.mutate({ githubCredentialId: event.target.value, enabled: false })}>
          <option value="" disabled>未绑定连接</option>
          {config.githubCredentialId && !githubConnections.some(connection => connection.id === config.githubCredentialId) && <option value={config.githubCredentialId} disabled>连接不可用</option>}
          {githubConnections.map(connection => <option key={connection.id} value={connection.id}>{connection.name} · {connection.masked}</option>)}
        </select><span className="field-help">更换后暂停派发 · 需重过基线检查{!githubConnections.length && ' · 请先添加 GitHub 连接'}</span></label>
        <label>决策模型<select aria-label="决策模型" value={config.decisionRoute} disabled={selection.isPending || !models.data} onChange={event => selection.mutate({ decisionRoute: event.target.value })}>{available('decision')}</select></label>
        <label>代码模型<select aria-label="代码模型" value={config.codingRoute} disabled={selection.isPending || !models.data} onChange={event => selection.mutate({ codingRoute: event.target.value })}>{available('coding')}</select></label>
        <label>自动备用路线<select aria-label="自动备用路线" value={config.fallbackRoute ?? ''} disabled={selection.isPending || !models.data} onChange={event => selection.mutate({ fallbackRoute: event.target.value || null })}><option value="">不使用备用</option>{available('coding')}</select></label>
        <label>执行主机<select aria-label="执行主机" value={config.executorId} disabled={selection.isPending || !execution.data?.executors.length} onChange={event => selection.mutate({ executorId: event.target.value })}>
          {!execution.data?.executors.some(item => item.id === config.executorId) && <option value={config.executorId} disabled>原执行主机已撤销</option>}
          {execution.data?.executors.filter(item => item.status === 'active').map(item => <option key={item.id} value={item.id}>{item.name}{item.online ? ' · 在线' : ' · 未连接'}</option>)}
        </select><span className="field-help">切换后暂停派发 · Agent 与验证在所选主机执行</span></label>
        <label>执行 Agent<select aria-label="执行 Agent" value={config.agentId} disabled={selection.isPending || !agents.length} onChange={event => selection.mutate({ agentId: event.target.value })}>
          {!selectedAgent && <option value={config.agentId} disabled>{config.agentId} · 就绪信息缺失</option>}
          {agents.map(agent => <option key={agent.id} value={agent.id} disabled={agent.status !== 'ready'}>{agent.name}{agent.status !== 'ready' ? ` · ${agent.reason}` : ' · 可用'}</option>)}
        </select><span className="agent-selection-note fine-print">{selectedAgent?.reason ?? '待组合探针'}</span></label>
      </div>
      <div className="config-footer"><span className="fine-print">配置 v{config.revision} · 选择即保存</span><button className="quiet" disabled={selection.isPending || (!config.enabled && !canEnable)} onClick={() => selection.mutate({ enabled: !config.enabled })}>{config.enabled ? '暂停新任务派发' : '启用自动派发'}</button></div>
      {!canEnable && <p className="notice warning">项目未就绪 · 见上方接入检查</p>}
      {selection.error && <div className="inline-error" role="alert">{errorText(selection.error)}{isConfigurationConflict(selection.error) && <button className="text-button" disabled={execution.isFetching} onClick={() => void reloadSelection()}>{execution.isFetching ? '正在读取…' : '重新读取当前项目配置'}</button>}</div>}
      <p className="fine-print">当前仓库：<a href={`https://github.com/${config.repository}`} target="_blank" rel="noreferrer">{config.repository}</a> · {executor?.adapter === 'general'
        ? '全量仓库 · 按契约验收与 CI'
        : config.mode === 'live' ? '试点契约仅覆盖 sum / greet' : 'Mock 需求以 [sum] / [greet] 开头 · 演练非真实交付'}</p>
      <details className="agent-availability"><summary>本项目的 Agent 就绪条件</summary><p className="fine-print">按模式、路线与已验证 CLI/镜像组合判断</p><ul>{agents.map(agent => <li key={agent.id}><strong>{agent.name} · {agent.status === 'ready' ? '可用' : '未就绪'}</strong><p>{agent.reason}</p></li>)}</ul></details>
    </> : <p className="muted">{execution.isPending ? '正在读取项目配置…' : execution.isError ? '配置读取失败' : '尚未配置执行'}</p>}
    {execution.data?.budget && <p className="fine-print">共享预算 ${(execution.data.budget.committedMicrousd / 1000000).toFixed(4)} / {execution.data.budget.limitMicrousd === null ? '不限' : `$${(execution.data.budget.limitMicrousd / 1000000).toFixed(2)}`} · {execution.data.budget.calls} / {execution.data.budget.maxCalls ?? '不限'} 次 · 含未知预留</p>}
    <details className="route-details" open><summary>路线管理与连接探针</summary><div className="route-list">{models.data?.routes.map(route => <div className="route-row" key={route.id}>
      <div><strong>{route.name}</strong><p className="fine-print">{route.model} · {route.provider} · v{route.revision} · {route.probeReason ? setupReasonText(route.probeReason) : '未探测'}</p></div>
      <div className="route-actions"><button className="quiet" disabled={save.isPending || !!editing} onClick={() => { save.reset(); setEditing(route); }}>配置</button><button className="quiet" disabled={probe.isPending || save.isPending || !!editing || (route.provider !== 'mock' && !budgetReady)} onClick={() => {
        if (route.provider === 'mock' || window.confirm('发起付费请求并占用共享预算，仅验证路线连接。确认？')) probe.mutate(route.id);
      }}>{probe.isPending && probe.variables === route.id ? '正在探测…' : '运行探针'}</button></div>
    </div>)}</div><p className="fine-print">连接探针不等于组合可用 · Agent 以本项目就绪结果为准</p></details>
    <p className="fine-print"><Link to="/connections">管理连接、预算与组合探针</Link>{!budgetReady && ' · 探针需先保存预算'}</p>
    {probe.error && <p className="error" role="alert">{errorText(probe.error)}</p>}
    {editing && <RouteEditor token={token} key={editing.id} route={editing} saving={save.isPending} error={save.error} onSave={draft => save.mutate(draft, { onSuccess: closeEditor })} onClose={closeEditor} reload={() => reloadRoute(editing.id)} clearError={() => save.reset()} />}
    {feedback && <p className="config-feedback" role="status">{feedback}</p>}
    {error && <div className="inline-error" role="alert">{errorText(error)}<button className="text-button" disabled={execution.isFetching || models.isFetching || connections.isFetching} onClick={() => { void execution.refetch(); void models.refetch(); void connections.refetch(); }}>重新读取</button></div>}
  </section>;
}
