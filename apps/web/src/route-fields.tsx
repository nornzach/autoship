import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import type { ConfigurationView } from '../../../packages/contracts/src/configuration.js';
import type { ModelProtocol } from '../../../packages/contracts/src/delivery.js';
import { api } from './api.js';
import { originOf, priceProblem, protocolOptions } from './model-presets.js';

// Form-level (string) state of a coding route's endpoint, shared by "add route" and "edit route".
export interface CustomRouteDraft { model: string; endpoint: string; protocol: ModelProtocol; inputUsd: string; outputUsd: string }

export function useAllowedOrigins(token: string): string[] | undefined {
  const query = useQuery({ queryKey: ['configuration', '/settings'], queryFn: () => api<ConfigurationView>(token, '/settings'), staleTime: 30000 });
  const runtime = query.data?.entries.find(entry => entry.key === 'runtime')?.value as { allowedModelOrigins?: string[] } | undefined;
  return runtime?.allowedModelOrigins;
}

// The verified pilot route keeps its built-in price; every other coding route must carry its own.
export const isPilotRoute = (draft: Pick<CustomRouteDraft, 'model' | 'endpoint'>) =>
  originOf(draft.endpoint) === 'https://api.deepseek.com' && draft.model.trim() === 'deepseek-flash';

export function customRouteProblem(draft: CustomRouteDraft, origins: string[] | undefined): string | null {
  if (!draft.model.trim()) return '缺少模型名称';
  const origin = originOf(draft.endpoint);
  if (!origin) return '公网地址需 HTTPS；本机、私网与容器网络可用 HTTP · 不含用户名、查询或片段';
  if (origins && !origins.includes(origin)) return `${origin} 不在 Origin 允许列表`;
  if (isPilotRoute(draft) && !draft.inputUsd.trim() && !draft.outputUsd.trim()) return null;
  return priceProblem(draft.inputUsd, draft.outputUsd);
}
export const routePrice = (draft: CustomRouteDraft): { inputUsdPerMtok: number | null; outputUsdPerMtok: number | null } =>
  draft.inputUsd.trim() && draft.outputUsd.trim() ? { inputUsdPerMtok: Number(draft.inputUsd), outputUsdPerMtok: Number(draft.outputUsd) } : { inputUsdPerMtok: null, outputUsdPerMtok: null };
export const emptyRouteDraft: CustomRouteDraft = { model: '', endpoint: '', protocol: 'openai_chat', inputUsd: '', outputUsd: '' };
export const routeDraftOf = (route: { model: string; endpoint: string; protocol?: ModelProtocol; inputUsdPerMtok?: number | null; outputUsdPerMtok?: number | null }): CustomRouteDraft => ({
  model: route.model, endpoint: route.endpoint, protocol: route.protocol ?? 'openai_chat',
  inputUsd: route.inputUsdPerMtok == null ? '' : String(route.inputUsdPerMtok), outputUsd: route.outputUsdPerMtok == null ? '' : String(route.outputUsdPerMtok),
});

export function CustomRouteFields({ value, onChange, disabled, origins }: {
  value: CustomRouteDraft; onChange: (next: CustomRouteDraft) => void; disabled?: boolean; origins: string[] | undefined;
}) {
  const protocol = protocolOptions.find(item => item.value === value.protocol)!;
  const origin = originOf(value.endpoint);
  const missingOrigin = !!origin && !!origins && !origins.includes(origin);
  const set = (patch: Partial<CustomRouteDraft>) => onChange({ ...value, ...patch });
  return <>
    <div className="form-grid">
      <label>接口协议<select value={value.protocol} disabled={disabled} onChange={event => set({ protocol: event.target.value as ModelProtocol })}>{protocolOptions.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</select>
        <span className="field-help">{protocol.hint} · 路径 <code>{protocol.path}</code></span></label>
      <label>上游模型名称<input value={value.model} required maxLength={160} disabled={disabled} placeholder="例如：claude-sonnet-4-5 / gpt-4.1 / qwen3-coder" onChange={event => set({ model: event.target.value })} /></label>
      <label>接口地址（Base URL）<input type="url" value={value.endpoint} required maxLength={512} disabled={disabled} placeholder="https://api.example.com/v1" onChange={event => set({ endpoint: event.target.value })} />
        <span className="field-help">仅 Base URL · 公网 HTTPS / 私网 HTTP · Agent 无上游 Key</span></label>
      <label>输入单价（USD / 百万 token）<input type="number" min="0.0001" max="100000" step="any" required={!isPilotRoute(value)} value={value.inputUsd} disabled={disabled} onChange={event => set({ inputUsd: event.target.value })} /></label>
      <label>输出单价（USD / 百万 token）<input type="number" min="0.0001" max="100000" step="any" required={!isPilotRoute(value)} value={value.outputUsd} disabled={disabled} onChange={event => set({ outputUsd: event.target.value })} />
        <span className="field-help">按服务商公开价格填写 · 用于预留与结算</span></label>
    </div>
    {missingOrigin && <p className="notice warning">{origin} 不在 Origin 允许列表 · <Link to="/settings">前往添加</Link></p>}
  </>;
}
