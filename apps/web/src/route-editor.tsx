import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import type { ModelRoute } from '../../../packages/contracts/src/delivery.js';
import { errorText, isConfigurationConflict } from './api.js';
import { useConnections } from './onboarding.js';
import { customPresetId, modelPresets } from './model-presets.js';
import { CustomRouteFields, customRouteProblem, routeDraftOf, routePrice, useAllowedOrigins } from './route-fields.js';
import type { CustomRouteDraft } from './route-fields.js';

export function RouteEditor({ token, route, saving, error, onSave, onClose, reload, clearError }: {
  token: string; route: ModelRoute; saving: boolean; error: unknown;
  onSave: (draft: ModelRoute) => void; onClose: () => void; reload: () => Promise<ModelRoute>; clearError: () => void;
}) {
  const [draft, setDraft] = useState(route);
  const connections = useConnections(token);
  const origins = useAllowedOrigins(token);
  // Coding routes (provider openai) are free-form; the Jev decision route stays preset-bound.
  const freeForm = draft.provider === 'openai';
  const fields = routeDraftOf(draft);
  const setFields = (next: CustomRouteDraft) => setDraft({ ...draft, model: next.model, endpoint: next.endpoint, protocol: next.protocol, ...routePrice(next) });
  const fieldsProblem = freeForm ? customRouteProblem({ ...fields, endpoint: draft.endpoint }, origins) : null;
  const presets = modelPresets.filter(preset => preset.provider === draft.provider && preset.role === draft.role);
  const preset = presets.find(item => item.model === draft.model && item.endpoint === draft.endpoint);
  const credentials = connections.data?.credentials.filter(item => (draft.provider === 'typesafe' ? ['typesafe'] : ['model_key', 'deepseek']).includes(item.kind)) ?? [];
  const valid = draft.provider === 'mock' || ((freeForm ? !fieldsProblem : !!preset) && !connections.isError && credentials.some(item => item.id === draft.credentialRef));
  const current = useMutation({ mutationFn: reload });
  const conflict = isConfigurationConflict(error);
  const busy = saving || current.isPending;
  const adopt = (keepDraft: boolean) => {
    if (!current.data) return;
    const latest = current.data;
    setDraft(keepDraft ? { ...latest, name: draft.name, model: draft.model, endpoint: draft.endpoint, credentialRef: draft.credentialRef,
      ...(freeForm ? { protocol: draft.protocol, inputUsdPerMtok: draft.inputUsdPerMtok ?? null, outputUsdPerMtok: draft.outputUsdPerMtok ?? null } : {}) } : latest);
    clearError();
    current.reset();
  };

  return <form className="route-editor" onSubmit={event => { event.preventDefault(); if (!busy && valid && !conflict && !current.data) onSave(draft); }} aria-busy={busy}>
    <h3>配置 {route.name}</h3><p className="fine-print">编辑基于路线 v{draft.revision}，不会随后台刷新覆盖草稿。</p>
    <label>显示名称<input value={draft.name} disabled={busy} maxLength={160} onChange={event => setDraft({ ...draft, name: event.target.value })} required /></label>
    {draft.provider === 'mock' ? <p className="notice neutral">Mock 演练路线 · {draft.model} · {draft.endpoint}。不用于真实项目。</p> : <>
      <p>{draft.role === 'decision' ? '决策路线 · TypeSafe' : '编码路线 · 自定义兼容端点'}。路线类型不可更改。{!busy && <Link to={`/connections?setup=${draft.role === 'decision' ? customPresetId : 'jev'}`} onClick={event => {
        const changed = draft.name !== route.name || draft.model !== route.model || draft.endpoint !== route.endpoint || draft.credentialRef !== route.credentialRef
          || draft.protocol !== route.protocol || draft.inputUsdPerMtok !== route.inputUsdPerMtok || draft.outputUsdPerMtok !== route.outputUsdPerMtok;
        if (changed && !window.confirm('当前路线有未保存更改。前往添加其他路线会放弃这些更改，继续？')) { event.preventDefault(); return; }
        onClose();
      }}>{draft.role === 'decision' ? '添加编码模型路线' : '添加 Jev 决策路线'}</Link>}</p>
      {freeForm ? <>
        <CustomRouteFields value={fields} origins={origins} disabled={busy} onChange={setFields} />
        {fieldsProblem && <p className="field-help" role="status">{fieldsProblem}</p>}
      </> : <>{preset && presets.length === 1 ? <p className="field-help">模型：{preset.name}</p> : <label>已适配模型预设<select required value={preset?.id ?? ''} disabled={busy} onChange={event => { const selected = presets.find(item => item.id === event.target.value); if (selected) setDraft({ ...draft, model: selected.model, endpoint: selected.endpoint }); }}><option value="" disabled>请选择当前支持的预设</option>{presets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
      <p className="field-help">{draft.model} · {draft.endpoint}</p></>}
      <label>{freeForm ? '通用模型 API Key' : '同类模型 Key'}<select required value={draft.credentialRef ?? ''} disabled={busy || connections.isPending} onChange={event => setDraft({ ...draft, credentialRef: event.target.value || null })}><option value="">选择已保存的连接</option>{draft.credentialRef && !credentials.some(item => item.id === draft.credentialRef) && <option value={draft.credentialRef} disabled>{draft.credentialRef} · 旧引用，请选择新连接</option>}{credentials.map(item => <option key={item.id} value={item.id}>{item.name} · {item.masked}</option>)}</select></label>
      <p className="field-help">新 Key 请先在连接管理中保存。修改路线将创建新版本，不改写历史快照；需重新运行连接与 Agent 探针。</p>
      {connections.error && <p className="error" role="alert">{errorText(connections.error)}</p>}
    </>}
    {!!error && <p className="error" role="alert">{errorText(error)}</p>}
    {conflict && <p className="notice warning">这份草稿的版本已过期。先读取当前路线，再选择保留草稿或采用远端内容；不会自动覆盖或重试保存。</p>}
    {(conflict || current.isError || current.data) && <div className="route-conflict">
      <button className="quiet" type="button" disabled={busy} onClick={() => current.mutate()}>{current.isPending ? '正在读取…' : '重新读取当前路线'}</button>
      {current.isError && <p className="error" role="alert">{errorText(current.error)}</p>}
      {current.data && <>
        <h3>远端当前路线 v{current.data.revision}</h3>
        <dl><div><dt>名称</dt><dd>{current.data.name}</dd></div><div><dt>模型</dt><dd>{current.data.model}</dd></div><div><dt>地址</dt><dd>{current.data.endpoint}</dd></div>{current.data.provider === 'openai' && <div><dt>协议 / 单价</dt><dd>{current.data.protocol ?? 'openai_chat'} · {current.data.inputUsdPerMtok != null ? `$${current.data.inputUsdPerMtok} / $${current.data.outputUsdPerMtok}` : '内置试点单价'}</dd></div>}<div><dt>凭据引用</dt><dd>{current.data.credentialRef ?? '无凭据'}</dd></div></dl>
        <p className="fine-print">保留草稿会更新它的版本基准；仍需确认“保存路线”才会写入。</p>
        <div className="route-conflict-actions"><button className="quiet" type="button" disabled={busy} onClick={() => adopt(true)}>保留草稿，使用当前版本</button><button className="quiet" type="button" disabled={busy} onClick={() => adopt(false)}>采用当前路线，放弃草稿</button></div>
      </>}
    </div>}
    <button className="primary" disabled={busy || !valid || conflict || !!current.data}>{saving ? '正在保存…' : '保存路线'}</button><button className="quiet" type="button" disabled={busy} onClick={onClose}>取消编辑</button>
  </form>;
}
