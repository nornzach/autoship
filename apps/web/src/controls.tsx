export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (next: boolean) => void; label: string; disabled?: boolean | undefined }) {
  return <label className={`switch ${checked ? 'on' : ''}`}>
    <input type="checkbox" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} />
    <i aria-hidden="true" />
    <span>{label}</span>
  </label>;
}

export function NumberControl({ value, min, max, step = 1, unit, prefix, disabled, unlimited, onChange, ariaLabel }: {
  value: number; min: number; max: number; step?: number | 'any' | undefined; unit?: string | undefined; prefix?: string | undefined; disabled?: boolean | undefined; unlimited?: boolean | undefined;
  onChange: (value: number) => void; ariaLabel: string;
}) {
  const increment = step === 'any' ? 0.1 : step;
  const bump = (direction: 1 | -1) => {
    const next = (Number.isNaN(value) ? min : value) + direction * increment;
    onChange(Math.round(Math.min(max, Math.max(min, next)) * 10000) / 10000);
  };
  return <div className={`configuration-number ${unlimited ? 'is-unlimited' : ''}`}>
    <button type="button" className="step" tabIndex={-1} aria-label={`${ariaLabel}减少`} disabled={disabled || unlimited || value <= min} onClick={() => bump(-1)}>−</button>
    {prefix && <span className="unit prefix">{prefix}</span>}
    <input type="number" aria-label={ariaLabel} required={!unlimited} min={min} max={max} step={step} disabled={disabled || unlimited}
      value={unlimited || Number.isNaN(value) ? '' : value} onChange={event => onChange(event.target.valueAsNumber)} />
    {unit && <span className="unit">{unlimited ? '不限' : unit}</span>}
    <button type="button" className="step" tabIndex={-1} aria-label={`${ariaLabel}增加`} disabled={disabled || unlimited || value >= max} onClick={() => bump(1)}>+</button>
  </div>;
}