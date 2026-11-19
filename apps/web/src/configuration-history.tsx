import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ConfigurationHistory, ConfigurationKey } from '../../../packages/contracts/src/configuration.js';
import { api, errorText } from './api.js';
import { Icon } from './icons.js';
import { configurationEqual } from './use-configuration.js';

const fieldLabels: Record<string, string> = {
  intakeConcurrency: '准入并发', deliveryConcurrency: '交付并发', issueSyncSeconds: '同步间隔', stageTimeoutSeconds: '阶段超时', allowedModelOrigins: '模型 Origin',
  images: '镜像', pilot: '试点', verification: '独立验证', labels: '标签', authors: '作者策略', allowedAuthors: '作者白名单', history: '历史导入',
  planning: '方案规划', acceptance: '独立验收', coding: '代码实现', routeId: '模型路线', prompt: '提示词', intake: '需求准入', plan: '方案门控', review: '改动复核',
  actionableMin: '可执行性下限', injectionMax: '注入上限', sensitiveMax: '敏感内容上限', actionablePrompt: '可执行性问题', injectionPrompt: '注入问题', sensitivePrompt: '敏感内容问题',
  mode: '模式', matchesMin: '匹配度下限', dangerousMax: '危险性上限', matchesPrompt: '匹配问题', dangerousPrompt: '危险性问题', maxRepairs: '最大修复次数',
};
function differences(before: unknown, after: unknown, path = ''): { path: string; before: unknown; after: unknown }[] {
  if (configurationEqual(before, after)) return [];
  const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
  if (record(before) || record(after)) {
    const a = record(before) ? before : {}, b = record(after) ? after : {};
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap(key => differences(a[key], b[key], path ? `${path}.${key}` : key));
  }
  return [{ path, before, after }];
}
function display(value: unknown, path: string): string {
  if (value === undefined) return '未设置';
  if (value === null) return path.endsWith('routeId') ? '沿用项目默认（null）' : '未配置（null）';
  if (Array.isArray(value)) return value.length ? value.join('\n') : '空列表';
  if (typeof value === 'object') return JSON.stringify(value, null, 2);
  if (typeof value === 'number' && !Number.isFinite(value)) return '未填写';
  return String(value);
}
export function ConfigurationDiff({ before, after, beforeLabel = '变更前', afterLabel = '变更后' }: { before: unknown; after: unknown; beforeLabel?: string; afterLabel?: string }) {
  const changes = differences(before, after);
  return <div className="configuration-diff">
    {(before === null || after === null) && <p className="field-help">{before === null ? `${beforeLabel}：全局继承。` : ''}{after === null ? `${afterLabel}：恢复全局继承，以当前全局值生效。` : ''}</p>}
    {changes.length ? <><p className="field-help">{changes.length} 处字段差异</p>{changes.map(change => <div className="configuration-diff-row" key={change.path}><strong>{change.path.split('.').map(part => fieldLabels[part] ?? part).join(' / ') || '配置'}</strong><div className="configuration-diff-values"><div><span>{beforeLabel}</span><pre>{display(change.before, change.path)}</pre></div><div><span>{afterLabel}</span><pre>{display(change.after, change.path)}</pre></div></div></div>)}</> : <p className="field-help">没有字段差异。版本或继承关系仍可能不同。</p>}
  </div>;
}
export function configurationTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false });
}

export function ConfigurationHistoryPanel({ token, base, configKey, currentValue, canRestore, disabledReason, onRestore, onClose }: {
  token: string; base: string; configKey: ConfigurationKey; currentValue: unknown; canRestore: boolean; disabledReason: string;
  onRestore: (id: string) => void; onClose: () => void;
}) {
  const query = useQuery({ queryKey: ['configuration-history', base, configKey], queryFn: () => api<{ history: ConfigurationHistory[] }>(token, `${base}/${configKey}/history`) });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    panel.current?.focus({ preventScroll: true });
    if (window.matchMedia('(max-width: 1300px)').matches) panel.current?.scrollIntoView({ block: 'start' });
  }, []);
  const selected = query.data?.history.find(item => item.id === selectedId);
  return <aside ref={panel} tabIndex={-1} className="configuration-history" aria-label="配置修改历史"><header><div><p className="eyebrow">VERSION HISTORY</p><h2>修改历史</h2></div><button className="icon-button" type="button" aria-label="关闭修改历史" onClick={onClose}><Icon name="close" size={18} /></button></header>
    <p className="field-help">{base === '/settings' ? '全局' : '本项目'}作用域 · 恢复会创建新 revision，不改写历史。继承状态下的全局变更请到全局历史查看。</p>
    <button className="configuration-history-refresh text-button" type="button" disabled={query.isFetching} onClick={() => void query.refetch()}><Icon name="refresh" size={14} />{query.isFetching ? '正在读取…' : '刷新历史'}</button>
    {query.isPending && <p className="empty" role="status">正在读取历史记录…</p>}
    {query.error && <p className="error" role="alert">{errorText(query.error)} 不能确认历史为最新。</p>}
    {query.data && !query.data.history.length && <p className="empty">此作用域尚无修改记录。继承或系统初始值不代表已有本作用域历史。</p>}
    <div className="configuration-history-list">{query.data?.history.map(item => <button type="button" className={item.id === selectedId ? 'selected' : ''} key={item.id} aria-pressed={item.id === selectedId} onClick={() => setSelectedId(item.id)}><div><strong>v{item.revision}</strong><time dateTime={item.createdAt}>{configurationTime(item.createdAt)}</time></div><p>{item.reason}</p><small>操作者：{item.actorId ?? '系统 / 未记录账号'}</small></button>)}</div>
    {selected && <section className="configuration-history-detail"><h3>v{selected.revision} 的变更</h3><p className="field-help">记录 ID：{selected.id}</p><ConfigurationDiff before={selected.before} after={selected.after} />
      <details className="configuration-effective"><summary>与当前编辑基线比较</summary><ConfigurationDiff before={currentValue} after={selected.after} beforeLabel="当前基线" afterLabel="恢复目标" /></details>
      <p className="field-help">恢复的是这条记录的「变更后」配置；若为继承记录，将采用恢复时的全局配置，而非历史全局快照。</p>
      <button className="quiet" type="button" disabled={!canRestore || query.isError || query.isFetching} onClick={() => onRestore(selected.id)}>恢复此版本…</button>
      {!canRestore && <p className="field-help">{disabledReason}</p>}
    </section>}
  </aside>;
}
