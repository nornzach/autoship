import { useEffect, useRef, useState } from 'react';
import { useBlocker } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ConfigurationEntry, ConfigurationValues, ConfigurationKey, ConfigurationView } from '../../../packages/contracts/src/configuration.js';
import { api, ApiError, errorText } from './api.js';
import { configurationProblem } from './configuration-fields.js';

export type SettingsLeaveGuard = { current: (() => boolean) | null };
export function configurationEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => configurationEqual(item, b[i]));
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
  return Object.keys(left).length === Object.keys(right).length && Object.keys(left).every(key => Object.hasOwn(right, key) && configurationEqual(left[key], right[key]));
}
const versionChanged = (a: ConfigurationEntry, b: ConfigurationEntry) => a.revision !== b.revision || a.globalRevision !== b.globalRevision || a.source !== b.source;
function configurationError(error: unknown): string {
  const messages: Record<string, string> = {
    configuration_secret_not_allowed: '配置与理由不能含密钥',
    configuration_allowlist_required: '白名单至少需一个 GitHub 账号',
    configuration_route_role_mismatch: '路线不存在或角色不匹配',
    invalid_model_origin: 'Origin 需无路径 HTTPS（mock 除外）',
    configuration_scope_not_editable: '此组仅全局可改',
    configuration_history_not_found: '历史记录不可用于恢复',
  };
  return error instanceof ApiError ? messages[error.message] ?? errorText(error) : errorText(error);
}

export function useConfiguration({ token, base, entry, leaveGuard }: { token: string; base: string; entry: ConfigurationEntry; leaveGuard: SettingsLeaveGuard }) {
  const client = useQueryClient();
  // A mounted editor owns an immutable server baseline. Query refetches never replace a draft.
  const [baseline, setBaseline] = useState(() => structuredClone(entry));
  const [value, setValue] = useState<ConfigurationValues[ConfigurationKey]>(() => structuredClone(entry.value));
  const [reason, setReason] = useState(''), [feedback, setFeedback] = useState(''), [problem, setProblem] = useState('');
  const [needsReview, setNeedsReview] = useState(false), [latest, setLatest] = useState<ConfigurationEntry | null>(null);
  const [readError, setReadError] = useState(''), [reading, setReading] = useState(false), [busy, setBusy] = useState(false);
  const inFlight = useRef(false), readInFlight = useRef(false), mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const mutation = useMutation({ mutationKey: ['configuration-write'], retry: false,
    mutationFn: ({ action, historyId }: { action: 'save' | 'inherit' | 'restore'; historyId?: string }) => api(token, `${base}/${entry.key}${action === 'save' ? '' : `/${action}`}`, {
      method: action === 'save' ? 'PUT' : 'POST', body: JSON.stringify({ revision: baseline.revision, globalRevision: baseline.globalRevision, reason: reason.trim(),
        ...(action === 'save' ? { value } : action === 'restore' ? { historyId } : {}) }),
    }),
  });
  const dirty = !configurationEqual(value, baseline.value);
  const remoteChanged = versionChanged(entry, baseline);
  const blocked = needsReview || !!latest || remoteChanged;
  const protectedDraft = dirty || !!reason.trim() || needsReview;
  const canLeave = () => !inFlight.current && (!protectedDraft || window.confirm('有未保存草稿，离开将丢弃。确定？'));
  const blocker = useBlocker(({ currentLocation, nextLocation }) => (busy || protectedDraft) && currentLocation.pathname !== nextLocation.pathname);
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    if (inFlight.current) { blocker.reset(); setProblem('等待服务端回执 · 暂不能离开'); }
    else if (window.confirm('配置未保存，离开将丢弃草稿。确定？')) blocker.proceed();
    else blocker.reset();
  }, [blocker]);
  useEffect(() => {
    leaveGuard.current = canLeave;
    return () => { if (leaveGuard.current === canLeave) leaveGuard.current = null; };
  });
  useEffect(() => {
    if (!protectedDraft && !busy) return;
    const prevent = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', prevent);
    return () => window.removeEventListener('beforeunload', prevent);
  }, [protectedDraft, busy]);

  const read = async () => {
    const view = await api<ConfigurationView>(token, base);
    const current = view.entries.find(item => item.key === entry.key);
    if (!current) throw new Error('configuration_entry_missing');
    if (mounted.current) client.setQueryData(['configuration', base], view);
    return structuredClone(current);
  };
  const accept = (current: ConfigurationEntry, keep: boolean) => {
    setBaseline(structuredClone(current));
    if (!keep) { setValue(structuredClone(current.value)); setReason(''); }
    setLatest(null); setNeedsReview(false); setProblem(''); setReadError(''); mutation.reset();
  };
  const compare = async () => {
    if (inFlight.current || readInFlight.current) return;
    readInFlight.current = true; setReading(true); setReadError('');
    try { const current = await read(); if (mounted.current) setLatest(current); }
    catch (error) { if (mounted.current) setReadError(errorText(error)); }
    finally { readInFlight.current = false; if (mounted.current) setReading(false); }
  };
  const adopt = (keep: boolean) => {
    if (!latest || inFlight.current || readInFlight.current) return;
    if (!window.confirm(keep ? '保留草稿并更新基线（非合并），保存将写入全部字段。确认？' : '采用远端配置并放弃草稿与理由？')) return;
    accept(latest, keep); setFeedback(keep ? '草稿保留 · 基线已更新，需再次保存' : '已采用远端版本');
  };
  const write = async (action: 'save' | 'inherit' | 'restore', historyId?: string) => {
    if (inFlight.current || readInFlight.current || blocked || (base !== '/settings' && entry.key === 'runtime')) return false;
    if (!reason.trim()) { setProblem('请填写修改理由'); return false; }
    if (reason.trim().length > 1000) { setProblem('修改理由 ≤ 1,000 字符'); return false; }
    if (action === 'save') {
      if (!dirty) return false;
      const invalid = configurationProblem(entry.key, value);
      if (invalid) { setProblem(invalid); return false; }
    } else if (dirty) { setProblem('先保存或取消草稿'); return false; }
    if (action === 'restore' && !historyId) return false;
    if (action !== 'save' && !window.confirm(action === 'inherit'
      ? '移除项目覆盖，恢复全局继承（创建新版本）。确定？'
      : '以该历史配置创建新版本，历史不变。确定？')) return false;
    inFlight.current = true; setBusy(true); setProblem(''); setFeedback(''); setReadError('');
    let confirmed = false;
    try {
      await mutation.mutateAsync({ action, ...(historyId ? { historyId } : {}) });
      confirmed = true;
      // Always re-read the authoritative effective configuration; never synthesize a revision or success value.
      const current = await read();
      if (mounted.current) {
        accept(current, false);
        setFeedback(`${action === 'save' ? '配置已保存' : action === 'inherit' ? '已恢复全局继承' : '历史配置已恢复'} · v${current.revision}`);
      }
      for (const key of ['configuration', 'configuration-history', 'execution', 'project-onboarding', 'onboarding', 'models']) void client.invalidateQueries({ queryKey: [key] });
      return true;
    } catch (error) {
      if (mounted.current) {
        const rejected = !confirmed && error instanceof ApiError && [400, 404].includes(error.status);
        setNeedsReview(!rejected);
        setProblem(confirmed ? '写入已确认 · 读取失败，请比较后采用远端'
          : rejected ? `${configurationError(error)} · 草稿保留`
            : error instanceof ApiError && error.status === 409 ? '版本冲突 · 草稿保留，请读取并比较'
              : `${configurationError(error)} · 草稿保留，请核对最新配置`);
      }
      return false;
    } finally { inFlight.current = false; if (mounted.current) setBusy(false); }
  };
  const cancel = () => {
    if (inFlight.current || readInFlight.current || needsReview || latest) return;
    if ((dirty || reason.trim()) && !window.confirm('放弃未保存的修改与理由？')) return;
    setValue(structuredClone(baseline.value)); setReason(''); setProblem(''); setFeedback(''); mutation.reset();
  };
  return { baseline, value, reason, dirty, feedback, problem, blocked, latest, remoteChanged, busy, reading, readError,
    update: (next: ConfigurationValues[ConfigurationKey]) => { if (!inFlight.current && !readInFlight.current) { setValue(next); setFeedback(''); setProblem(configurationProblem(entry.key, next, true) ?? ''); } },
    setReason: (next: string) => { if (!inFlight.current) setReason(next); },
    compare, adopt, write, cancel, needsReview,
  };
}
