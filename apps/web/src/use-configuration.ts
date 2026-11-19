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
    configuration_secret_not_allowed: '配置与修改理由不能包含密钥、Token 或密码。请使用连接管理保存凭据。',
    configuration_allowlist_required: '白名单作者策略至少需要一个有效 GitHub 账号。',
    configuration_route_role_mismatch: '模型路线不存在或角色不匹配，请刷新路线并重新选择。',
    invalid_model_origin: '模型 Origin 必须是无路径的 HTTPS 地址；仅 http://mock:4200 允许 HTTP。',
    configuration_scope_not_editable: '当前作用域不允许修改此组配置，请前往全局设置。',
    configuration_history_not_found: '此历史记录不可用于恢复，请重新读取当前作用域的历史。',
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
  const canLeave = () => !inFlight.current && (!protectedDraft || window.confirm('有未保存的配置草稿或尚未核对的操作。离开将丢弃本页草稿，确定离开？'));
  const blocker = useBlocker(({ currentLocation, nextLocation }) => (busy || protectedDraft) && currentLocation.pathname !== nextLocation.pathname);
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    if (inFlight.current) { blocker.reset(); setProblem('正在等待服务端回执，暂不能离开配置页。'); }
    else if (window.confirm('配置尚未保存或操作尚未核对。离开将丢弃本页草稿，确定离开？')) blocker.proceed();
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
    if (!window.confirm(keep ? '将保留整组草稿并以刚读取的版本为新基线。这不是合并：再次保存将写入草稿中的所有字段。确认已核对差异？' : '采用刚读取的远端配置并放弃本组草稿及修改理由？')) return;
    accept(latest, keep); setFeedback(keep ? '已保留草稿并更新编辑基线；尚未写入，请复查后手动保存。' : '已采用读取到的远端版本。');
  };
  const write = async (action: 'save' | 'inherit' | 'restore', historyId?: string) => {
    if (inFlight.current || readInFlight.current || blocked || (base !== '/settings' && entry.key === 'runtime')) return false;
    if (!reason.trim()) { setProblem('请在底部填写非空的修改理由，保存、继承和恢复都会记录到历史。'); return false; }
    if (reason.trim().length > 1000) { setProblem('修改理由不能超过 1,000 个字符。'); return false; }
    if (action === 'save') {
      if (!dirty) return false;
      const invalid = configurationProblem(entry.key, value);
      if (invalid) { setProblem(invalid); return false; }
    } else if (dirty) { setProblem('请先保存或取消当前草稿，再执行继承或历史恢复。'); return false; }
    if (action === 'restore' && !historyId) return false;
    if (action !== 'save' && !window.confirm(action === 'inherit'
      ? '将移除本项目的整组覆盖，恢复全局继承。此操作会创建新版本、保留旧历史，后续全局变更将作用于本项目。确定继续？'
      : '将以选中历史记录的变更后配置创建一个新版本，不修改或删除任何历史记录。确定恢复？')) return false;
    inFlight.current = true; setBusy(true); setProblem(''); setFeedback(''); setReadError('');
    let confirmed = false;
    try {
      await mutation.mutateAsync({ action, ...(historyId ? { historyId } : {}) });
      confirmed = true;
      // Always re-read the authoritative effective configuration; never synthesize a revision or success value.
      const current = await read();
      if (mounted.current) {
        accept(current, false);
        setFeedback(`${action === 'save' ? '配置已保存' : action === 'inherit' ? '已恢复全局继承' : '历史配置已恢复为新版本'}，当前作用域 v${current.revision}。历史任务保留原配置与实际回执。`);
      }
      for (const key of ['configuration', 'configuration-history', 'execution', 'project-onboarding', 'onboarding', 'models']) void client.invalidateQueries({ queryKey: [key] });
      return true;
    } catch (error) {
      if (mounted.current) {
        const rejected = !confirmed && error instanceof ApiError && [400, 404].includes(error.status);
        setNeedsReview(!rejected);
        setProblem(confirmed ? '服务端已确认写入，但最新配置读取失败。草稿已保留；请读取并比较后采用远端，勿重复提交。'
          : rejected ? `${configurationError(error)} 草稿已保留，修正后可再次保存。`
            : error instanceof ApiError && error.status === 409 ? '版本冲突，未自动重试。草稿和原版本均已保留，请读取最新配置并比较。'
              : `${configurationError(error)} 草稿已保留，请先读取最新配置核对操作结果。`);
      }
      return false;
    } finally { inFlight.current = false; if (mounted.current) setBusy(false); }
  };
  const cancel = () => {
    if (inFlight.current || readInFlight.current || needsReview || latest) return;
    if ((dirty || reason.trim()) && !window.confirm('放弃本组尚未保存的修改和理由？')) return;
    setValue(structuredClone(baseline.value)); setReason(''); setProblem(''); setFeedback(''); mutation.reset();
  };
  return { baseline, value, reason, dirty, feedback, problem, blocked, latest, remoteChanged, busy, reading, readError,
    update: (next: ConfigurationValues[ConfigurationKey]) => { if (!inFlight.current && !readInFlight.current) { setValue(next); setFeedback(''); setProblem(''); } },
    setReason: (next: string) => { if (!inFlight.current) setReason(next); },
    compare, adopt, write, cancel, needsReview,
  };
}
