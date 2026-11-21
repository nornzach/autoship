import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useQuery } from '@tanstack/react-query';
import type { ModelChoice, Provider } from '../../../packages/contracts/src/index.js';
import { api } from './api.js';
import type { Tone } from './format.js';

export function Markdown({ children }: { children: string }) {
  return <div className="markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{
    a: ({ href, children: label }) => <a href={href} target="_blank" rel="noreferrer">{label}</a>,
  }}>{children}</ReactMarkdown></div>;
}

export const Dot = ({ tone }: { tone: Tone }) => <span className={`dot ${tone}`} />;
export const Pill = ({ tone, children }: { tone?: Tone | 'accent'; children: ReactNode }) => <span className={`pill ${tone ?? ''}`}>{children}</span>;

export function Modal({ title, onClose, children, footer, large }: { title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; large?: boolean }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className={`modal ${large ? 'large' : ''}`} role="dialog" aria-modal="true">
      <div className="modal-head"><h2 className="grow">{title}</h2><button className="ghost icon" onClick={onClose} aria-label="关闭">✕</button></div>
      <div className="modal-body">{children}</div>
      {footer && <div className="modal-foot">{footer}</div>}
    </div>
  </div>;
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return <label className="field"><span className="label">{label}</span>{children}{hint && <span className="hint">{hint}</span>}</label>;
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

export function useFlash() {
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(''), 2500);
    return () => clearTimeout(timer);
  }, [message]);
  return [message, setMessage] as const;
}
