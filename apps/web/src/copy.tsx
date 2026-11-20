import { useEffect, useRef, useState } from 'react';
import { Icon } from './icons.js';

export function CopyChip({ value, label }: { value: string; label?: string }) {
  const [state, setState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = async () => {
    try { await navigator.clipboard.writeText(value); setState('ok'); }
    catch { setState('fail'); }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState('idle'), 1600);
  };
  return <button type="button" className={`copy-chip ${state}`} title={state === 'fail' ? '复制失败，请手动选择' : value}
    aria-label={`复制 ${value}`} onClick={() => void copy()}>
    <code>{label ?? value}</code><Icon name={state === 'ok' ? 'check' : state === 'fail' ? 'close' : 'copy'} size={11} />
  </button>;
}