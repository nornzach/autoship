import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode, TextareaHTMLAttributes } from 'react';
import { createPortal } from 'react-dom';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useQuery } from '@tanstack/react-query';
import { Check, CircleAlert, CircleCheck, CircleDashed, CircleMinus, CircleX, Copy, EyeOff, LoaderCircle, X } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { ModelChoice, Provider, Run } from '../../../packages/contracts/src/index.js';
import { api } from './api.js';
import { runState } from './format.js';

export function Markdown({ children }: { children: string }) {
  return <div className="markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{
    a: ({ href, children: label }) => <a href={href} target="_blank" rel="noreferrer">{label}</a>,
  }}>{children}</ReactMarkdown></div>;
}

export const Mark = ({ size = 13 }: { size?: number }) => <span className="mark">
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M5 15l7-8 7 8" /></svg>
</span>;

export const GithubMark = ({ size = 14 }: { size?: number }) => <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
  <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
</svg>;

export type Tone = 'run' | 'signal' | 'bad' | 'ok' | 'muted';

export function runLook(run: Run): { tone: Tone; Icon: LucideIcon; spin?: boolean } {
  if (run.status === 'running') return { tone: 'run', Icon: LoaderCircle, spin: true };
  if (run.status === 'queued') return { tone: 'muted', Icon: CircleDashed };
  if (run.status === 'waiting') return { tone: 'signal', Icon: CircleAlert };
  if (run.status === 'failed') return { tone: 'bad', Icon: CircleX };
  if (run.status === 'cancelled') return { tone: 'muted', Icon: CircleMinus };
  if (run.decision?.action === 'ignore') return { tone: 'muted', Icon: EyeOff };
  return { tone: 'ok', Icon: CircleCheck };
}

export function StatusIcon({ run, size = 16 }: { run: Run; size?: number }) {
  const { tone, Icon, spin } = runLook(run);
  return <Icon size={size} strokeWidth={2.1} className={`tone-${tone} ${spin ? 'spin' : ''}`} />;
}

export function Status({ run }: { run: Run }) {
  const { tone } = runLook(run);
  return <span className={`status tone-${tone}`}><StatusIcon run={run} size={15} />{runState(run)}</span>;
}

export const Badge = ({ tone, children }: { tone?: Tone; children: ReactNode }) => <span className={`badge ${tone ?? ''}`}>{children}</span>;

const modalStack: symbol[] = [];
const focusableSelector = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Modal({ title, onClose, children, footer, large }: { title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; large?: boolean }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const token = Symbol();
    modalStack.push(token);
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    if (dialog && !dialog.contains(document.activeElement)) {
      const target = dialog.querySelector<HTMLElement>('[autofocus]') ?? dialog.querySelector<HTMLElement>(focusableSelector) ?? dialog;
      target.focus();
    }
    const onKey = (event: KeyboardEvent) => {
      if (modalStack[modalStack.length - 1] !== token) return;
      if (event.key === 'Escape') { event.preventDefault(); onCloseRef.current(); return; }
      if (event.key === 'Tab' && dialog) {
        const list = [...dialog.querySelectorAll<HTMLElement>(focusableSelector)].filter(node => node.offsetParent !== null);
        if (!list.length) { event.preventDefault(); dialog.focus(); return; }
        const first = list[0]!, last = list[list.length - 1]!;
        if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      const index = modalStack.indexOf(token);
      if (index >= 0) modalStack.splice(index, 1);
      previous?.focus();
    };
  }, []);
  return createPortal(<div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div ref={dialogRef} tabIndex={-1} className={`modal ${large ? 'large' : ''}`} role="dialog" aria-modal="true">
      <div className="modal-head"><h2>{title}</h2><button className="ghost icon small" onClick={onClose} aria-label="关闭"><X size={16} /></button></div>
      <div className="modal-body">{children}</div>
      {footer && <div className="modal-foot">{footer}</div>}
    </div>
  </div>, document.body);
}

export function ConfirmModal({ title, message, confirmLabel = '确定', danger = false, busy = false, onConfirm, onClose }: {
  title: string; message: ReactNode; confirmLabel?: string; danger?: boolean; busy?: boolean; onConfirm: () => void; onClose: () => void;
}) {
  return <Modal title={title} onClose={onClose} footer={<>
    <button className="ghost" disabled={busy} onClick={onClose}>取消</button>
    <button className={danger ? 'danger' : 'primary'} disabled={busy} autoFocus onClick={onConfirm}>{busy ? '处理中…' : confirmLabel}</button>
  </>}>
    <div className="muted" style={{ lineHeight: 1.6 }}>{message}</div>
  </Modal>;
}

export function Textarea({ rows = 3, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const lineHeight = parseFloat(getComputedStyle(node).lineHeight) || 21;
    node.style.minHeight = `${rows * lineHeight + 22}px`;
    node.style.height = 'auto';
    node.style.height = `${Math.min(Math.max(node.scrollHeight, rows * lineHeight + 22), window.innerHeight * 0.6)}px`;
  }, [rest.value, rows]);
  return <textarea ref={ref} rows={rows} {...rest} />;
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  // 不用 <label>：Field 常包多个控件，label 的激活行为会把任意空白点击转发给第一个
  // 可标记后代——在「模型」里就是第一个 chip 的删除按钮，点一下芯片就少一个模型
  return <div className="field"><span className="label">{label}</span>{children}{hint && <span className="hint">{hint}</span>}</div>;
}

export function Setting({ label, description, stacked, children }: { label: ReactNode; description?: ReactNode; stacked?: boolean; children: ReactNode }) {
  return <div className={stacked ? 'setting stacked' : 'setting'}>
    <div><div className="setting-label">{label}</div>{description && <div className="setting-desc">{description}</div>}</div>
    <div className="setting-control">{children}</div>
  </div>;
}

export function SettingsGroup({ title, description, compact, children }: { title: string; description?: ReactNode; compact?: boolean; children: ReactNode }) {
  return <section className={compact ? 'settings-group compact' : 'settings-group'}>
    <header className="settings-group-head">
      <h2>{title}</h2>
      {description && <p className="group-desc">{description}</p>}
    </header>
    <div className="settings-group-body">{children}</div>
  </section>;
}

export function Segmented<T extends string>({ value, options, onChange }: { value: T; options: { value: T; label: string; tone?: 'signal' | 'muted' }[]; onChange: (value: T) => void }) {
  return <div className="segmented" role="radiogroup">{options.map(option => <button key={option.value} type="button" role="radio" aria-checked={value === option.value}
    className={`${value === option.value ? 'on' : ''} ${option.tone ?? ''}`} onClick={() => onChange(option.value)}>{option.label}</button>)}</div>;
}

export function SaveBar({ dirty, saving, disabled, error, onSave, onReset }: { dirty: boolean; saving: boolean; disabled?: boolean; error?: unknown; onSave: () => void; onReset: () => void }) {
  if (!dirty && !error) return null;
  return <div className="save-bar">
    <span className="grow">{error ? <span className="error">{error instanceof Error ? error.message : String(error)}</span> : '有未保存的修改'}</span>
    <button className="ghost small" disabled={saving} onClick={onReset}>放弃</button>
    <button className="primary small" disabled={saving || disabled} onClick={onSave}>{saving ? '保存中…' : '保存'}</button>
  </div>;
}

export function Empty({ icon: Icon, title, children }: { icon: LucideIcon; title: string; children?: ReactNode }) {
  return <div className="empty"><span className="empty-icon"><Icon size={20} /></span><h2>{title}</h2>{children}</div>;
}

export function Skeleton({ rows = 4 }: { rows?: number }) {
  return <div className="skeleton">{Array.from({ length: rows }, (_, index) => <div key={index} style={{ width: `${88 - (index % 3) * 18}%` }} />)}</div>;
}

export function CopyButton({ text, label = '复制' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return <button className="ghost small" onClick={() => void navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1400); })}>
    {copied ? <Check size={14} /> : <Copy size={14} />}{copied ? '已复制' : label}
  </button>;
}

type ToastItem = { id: number; message: string; bad: boolean };
let toasts: ToastItem[] = [];
const toastListeners = new Set<() => void>();
const emitToasts = () => toastListeners.forEach(listener => listener());

export function toast(message: string, bad = false) {
  const item = { id: Date.now() + Math.random(), message, bad };
  toasts = [...toasts, item];
  emitToasts();
  setTimeout(() => { toasts = toasts.filter(entry => entry.id !== item.id); emitToasts(); }, 2400);
}

export function Toaster() {
  const items = useSyncExternalStore(listener => { toastListeners.add(listener); return () => toastListeners.delete(listener); }, () => toasts);
  return <div className="toaster" aria-live="polite">{items.map(item => <div key={item.id} className={`toast ${item.bad ? 'bad' : ''}`}>
    {item.bad ? <CircleX size={15} /> : <Check size={15} />}{item.message}</div>)}</div>;
}

export function useProviders() {
  return useQuery({ queryKey: ['providers'], queryFn: () => api<Provider[]>('/providers') });
}

export function ModelPicker({ value, onChange, allowNative, protocols }: { value: ModelChoice; onChange: (value: ModelChoice) => void; allowNative?: boolean; protocols?: string[] }) {
  const providers = useProviders().data ?? [];
  const provider = providers.find(entry => entry.id === value.providerId);
  return <div className="grid-2">
    <select value={value.providerId ?? ''} onChange={event => {
      const next = providers.find(entry => entry.id === event.target.value);
      onChange({ providerId: next?.id ?? null, model: next?.models[0] ?? '' });
    }}>
      {allowNative && <option value="">agent 自带登录（仅宿主机）</option>}
      {!allowNative && !value.providerId && <option value="">选择模型供应商</option>}
      {providers.map(entry => <option key={entry.id} value={entry.id}>
        {entry.name}{protocols && !protocols.includes(entry.protocol) ? '（经网关转换）' : ''}
      </option>)}
    </select>
    {provider ? <select value={value.model} onChange={event => onChange({ ...value, model: event.target.value })}>
      {!provider.models.includes(value.model) && <option value={value.model}>{value.model || '选择模型'}</option>}
      {provider.models.map(model => <option key={model} value={model}>{model}</option>)}
    </select> : <input placeholder="模型（留空用 agent 默认）" value={value.model} onChange={event => onChange({ ...value, model: event.target.value })} />}
  </div>;
}
