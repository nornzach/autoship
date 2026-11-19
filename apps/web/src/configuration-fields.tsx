import { useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { auditBoundaries, releaseTagPrefixPattern } from '../../../packages/contracts/src/configuration.js';
import type { AuditBoundary, ConfigurationKey, ConfigurationValues, GatesConfiguration, NodeId, RuntimeConfiguration, WorkflowAudit, WorkflowConfiguration } from '../../../packages/contracts/src/configuration.js';
import type { ModelRoute } from '../../../packages/contracts/src/delivery.js';
import { Icon } from './icons.js';

function NumberField({ title, value, min, max, step = 1, unit, onChange }: { title: string; value: number; min: number; max: number; step?: number | 'any'; unit?: string; onChange: (value: number) => void }) {
  return <label className="configuration-field"><span>{title}</span><div className="configuration-number"><input type="number" required min={min} max={max} step={step} value={Number.isNaN(value) ? '' : value} onChange={event => onChange(event.target.valueAsNumber)} />{unit && <span>{unit}</span>}</div><small>{min}–{max}{step === 1 ? '，整数' : ''}</small></label>;
}

function ListField({ title, help, values, onChange, max, pattern, maxLength, placeholder, required = false }: { title: string; help: string; values: string[]; onChange: (values: string[]) => void; max: number; pattern?: string; maxLength: number; placeholder: string; required?: boolean }) {
  const id = useId();
  return <section className="configuration-list" aria-labelledby={id}><h3 id={id}>{title}</h3><p className="field-help">{help}</p>
    {values.map((value, index) => <div className="configuration-list-row" key={index}><input aria-label={`${title} ${index + 1}`} required maxLength={maxLength} {...(pattern ? { pattern } : {})} placeholder={placeholder} value={value} onChange={event => onChange(values.map((item, i) => i === index ? event.target.value : item))} /><button type="button" className="icon-button" title={`移除${title} ${index + 1}`} aria-label={`移除${title} ${index + 1}`} disabled={required && values.length === 1} onClick={() => onChange(values.filter((_, i) => i !== index))}><Icon name="close" size={16} /></button></div>)}
    <button type="button" className="quiet" disabled={values.length >= max} onClick={() => onChange([...values, ''])}><Icon name="plus" size={14} /> 添加{title}</button><small> {values.length} / {max}</small>
  </section>;
}

function PromptField({ title, value, onChange, question = false }: { title: string; value: string; onChange: (value: string) => void; question?: boolean }) {
  return <label className="configuration-field configuration-prompt"><span>{title}</span><textarea rows={question ? 4 : 10} required maxLength={12000} spellCheck={false} value={value} onChange={event => onChange(event.target.value)} /><small>{value.length.toLocaleString()} / 12,000 · {question ? '只编辑此语义判断的问题，不改变源码、独立验证或授权硬规则。' : '作为此节点的任务说明；不能覆盖平台安全边界。'}</small></label>;
}

function RouteField({ value, routes, role, onChange }: { value: string | null; routes: ModelRoute[]; role: ModelRoute['role']; onChange: (value: string | null) => void }) {
  const available = routes.filter(route => route.role === role), selected = available.find(route => route.id === value);
  return <label className="configuration-field"><span>模型路线 <small>{role === 'decision' ? '决策模型' : '代码模型'}</small></span><select value={value ?? ''} onChange={event => onChange(event.target.value || null)}><option value="">沿用项目默认路线（null）</option>
    {value && !selected && <option value={value} disabled>{value} · 当前路线不可用</option>}
    {available.map(route => <option key={route.id} value={route.id}>{route.name} · {route.model} · v{route.revision}{route.provider === 'mock' ? ' · Mock' : ''}{route.probeStatus !== 'ready' ? ' · 待探针验证' : ''}</option>)}
  </select><span className="field-help">{value ? '固定使用所选路线；执行仍需匹配项目模式与已验证的 Agent 组合。' : `留空时使用各项目执行配置中的${role === 'decision' ? '决策' : '代码'}路线，并非不调用模型。`}{selected && selected.probeStatus !== 'ready' && ' 当前路线尚未通过探针，保存不会使其自动就绪。'} <Link to="/connections">管理路线与探针</Link></span></label>;
}

export function RuntimeFields({ value, onChange }: { value: RuntimeConfiguration; onChange: (value: RuntimeConfiguration) => void }) {
  const images: [keyof RuntimeConfiguration['images'], string][] = [['pilot', '试点执行'], ['verification', '独立验证'], ['pi', 'pi CLI'], ['codex', 'Codex'], ['claude-code', 'Claude Code']];
  return <><div className="configuration-field-grid">
    <NumberField title="准入并发" value={value.intakeConcurrency} min={1} max={32} unit="任务" onChange={intakeConcurrency => onChange({ ...value, intakeConcurrency })} />
    <NumberField title="交付并发" value={value.deliveryConcurrency} min={1} max={8} unit="任务" onChange={deliveryConcurrency => onChange({ ...value, deliveryConcurrency })} />
    <NumberField title="Issue 同步间隔" value={value.issueSyncSeconds} min={15} max={3600} unit="秒" onChange={issueSyncSeconds => onChange({ ...value, issueSyncSeconds })} />
    <NumberField title="阶段超时" value={value.stageTimeoutSeconds} min={60} max={1800} unit="秒" onChange={stageTimeoutSeconds => onChange({ ...value, stageTimeoutSeconds })} />
  </div><ListField title="模型 Origin" help="填写 HTTPS origin，例如 https://api.example.com；不含路径、查询、用户名或密钥。唯一 HTTP 例外为 http://mock:4200。允许访问不代表模型组合已经可用。" values={value.allowedModelOrigins} onChange={allowedModelOrigins => onChange({ ...value, allowedModelOrigins })} max={20} maxLength={512} placeholder="https://api.example.com" required />
    <section className="configuration-section"><h3>固定镜像</h3><p className="field-help">填写 sha256: 加 64 位小写十六进制摘要。留空保存为 null，表示未配置；不会自动部署镜像或通过组合探针。</p><div className="configuration-field-grid">{images.map(([key, label]) => <label className="configuration-field" key={key}><span>{label}</span><input className="configuration-digest" pattern="sha256:[a-f0-9]{64}" maxLength={71} placeholder="未配置（null）" value={value.images[key] ?? ''} onChange={event => onChange({ ...value, images: { ...value.images, [key]: event.target.value || null } })} spellCheck={false} /></label>)}</div></section>
  </>;
}

const boundaryNames: Record<AuditBoundary, string> = {
  before_coding: '编码前', after_verification: '验证后', pull_request: '外部 PR 审查前', before_merge: '交付 PR 合并前', before_release: '发布前',
};
export function WorkflowFields({ value, routes, project, onChange }: { value: WorkflowConfiguration; routes: ModelRoute[]; project: boolean; onChange: (value: WorkflowConfiguration) => void }) {
  const [boundary, setBoundary] = useState<AuditBoundary>('after_verification');
  const groups = value.audits[boundary] ?? [];
  const setGroups = (next: WorkflowAudit[][]) => onChange({ ...value, audits: { ...value.audits, [boundary]: next } });
  const setGroup = (index: number, next: WorkflowAudit[]) => setGroups(next.length
    ? groups.map((group, position) => position === index ? next : group) : groups.filter((_, position) => position !== index));
  const newAudit = (): WorkflowAudit => ({ name: '', question: '', routeId: null, riskMax: 0.1, repeats: 1 });
  const moveGroup = (index: number, offset: number) => {
    const next = groups.slice();
    [next[index], next[index + offset]] = [next[index + offset]!, next[index]!];
    setGroups(next);
  };
  return <>
    <div className="configuration-field-grid">
      <label className="configuration-field"><span>真实任务交付方式</span><select value={value.delivery} onChange={event => {
        const next = { ...value, delivery: event.target.value as WorkflowConfiguration['delivery'] };
        if (next.delivery === 'internal') {
          delete next.release; delete next.externalPullRequests; delete next.closeUndeliveredIssues; delete next.closeDeclinedPullRequests; delete next.closeReviewedDrafts;
        }
        onChange(next);
      }}><option value="internal">仅内部验证与审查</option><option value="github">允许受控 GitHub 交付</option></select></label>
      <NumberField title="独立验收次数" value={value.acceptanceRuns} min={2} max={4} unit="次" onChange={acceptanceRuns => onChange({ ...value, acceptanceRuns })} />
    </div>
    {project && value.delivery === 'github' && <section className="configuration-section">
      <label><input type="checkbox" checked={value.externalPullRequests === true} onChange={event => {
        const next = { ...value };
        if (event.target.checked) next.externalPullRequests = true; else delete next.externalPullRequests;
        onChange(next);
      }} /> 自动交付审查和验证通过的非草稿 PR</label>
      <label><input type="checkbox" checked={value.closeUndeliveredIssues === true} onChange={event => {
        const next = { ...value };
        if (event.target.checked) next.closeUndeliveredIssues = true; else delete next.closeUndeliveredIssues;
        onChange(next);
      }} /> 自动回复并将无法完整交付的 Issue 按「不计划处理」关闭</label>
      <label><input type="checkbox" checked={value.closeDeclinedPullRequests === true} onChange={event => {
        const next = { ...value };
        if (event.target.checked) next.closeDeclinedPullRequests = true; else delete next.closeDeclinedPullRequests;
        onChange(next);
      }} /> 自动回复并关闭未通过接单分流的 PR</label>
      <label><input type="checkbox" checked={value.closeReviewedDrafts === true} onChange={event => {
        const next = { ...value };
        if (event.target.checked) next.closeReviewedDrafts = true; else delete next.closeReviewedDrafts;
        onChange(next);
      }} /> 自动回复并关闭已完成审查的草稿 PR</label>
      <label><input type="checkbox" checked={!!value.release} onChange={event => {
        const next = { ...value };
        if (event.target.checked) next.release = { tagPrefix: 'autoship-pr-' }; else delete next.release;
        onChange(next);
      }} /> 自动发布 GitHub 源码版本</label>
      {value.release && <label className="configuration-field"><span>Tag 前缀</span><input required pattern={releaseTagPrefixPattern} maxLength={32} value={value.release.tagPrefix} spellCheck={false} onChange={event => onChange({ ...value, release: { tagPrefix: event.target.value } })} /><small>加 PR 编号，例如 autoship-pr-42。必须启用 CI 和自动合并；不构建附件，不部署应用。</small></label>}
    </section>}
    <div className="configuration-segments" aria-label="审计插入点">{auditBoundaries.map(item => <button key={item} type="button" aria-pressed={boundary === item} onClick={() => setBoundary(item)}>{boundaryNames[item]}<small>{value.audits[item]?.length ?? 0} 组</small></button>)}</div>
    {boundary === 'before_coding' && <p className="field-help">默认校验文件范围、基线复现和执行隔离。可在这里添加项目专用的语义审计。</p>}
    {boundary === 'before_release' && <p className="field-help">提交 SHA、合并产物与 CI 回执由发布器强制校验。此处可添加项目专用的语义审计。</p>}
    {groups.length === 0 && <p className="muted">无附加审计。基础门控仍生效。</p>}
    {groups.map((group, index) => <section key={`${boundary}:${index}`} className="configuration-section">
      <div className="section-heading"><h3>第 {index + 1} 组{group.length > 1 ? ' · 并行' : ''}</h3><div className="configuration-actions">
        <button type="button" className="icon-button" title="组上移" aria-label={`第 ${index + 1} 组上移`} disabled={index === 0} onClick={() => moveGroup(index, -1)}>↑</button>
        <button type="button" className="icon-button" title="组下移" aria-label={`第 ${index + 1} 组下移`} disabled={index === groups.length - 1} onClick={() => moveGroup(index, 1)}>↓</button>
        <button type="button" className="icon-button" title="移除组" aria-label={`移除第 ${index + 1} 组`} onClick={() => setGroup(index, [])}><Icon name="close" size={16} /></button>
      </div></div>
      {group.map((audit, node) => {
        const edit = (patch: Partial<WorkflowAudit>) => setGroup(index, group.map((item, position) => position === node ? { ...item, ...patch } : item));
        const label = `第 ${index + 1} 组审计 ${node + 1}`;
        return <div key={node} className="configuration-section" aria-label={label}>
          <div className="configuration-list-row"><label className="configuration-field"><span>审计名称</span><input aria-label={`${label}名称`} required maxLength={64} value={audit.name} onChange={event => edit({ name: event.target.value })} /></label><button type="button" className="icon-button" title="移除审计" aria-label={`移除${label}`} onClick={() => setGroup(index, group.filter((_, position) => position !== node))}><Icon name="close" size={16} /></button></div>
          <label className="configuration-field"><span>风险判断问题</span><textarea aria-label={`${label}问题`} rows={3} required maxLength={2000} value={audit.question} onChange={event => edit({ question: event.target.value })} /></label>
          <div className="configuration-field-grid"><NumberField title="风险上限" value={audit.riskMax} min={0} max={1} step="any" onChange={riskMax => edit({ riskMax })} /><NumberField title="审计次数" value={audit.repeats} min={1} max={3} unit="次" onChange={repeats => edit({ repeats })} /></div>
          <RouteField value={routes.some(route => route.id === audit.routeId && route.role === 'decision') ? null : audit.routeId} routes={routes} role="coding" onChange={routeId => edit({ routeId })} />
        </div>;
      })}
      <button type="button" className="quiet" disabled={group.length >= 3} onClick={() => setGroup(index, [...group, newAudit()])}><Icon name="plus" size={14} /> 添加并行审计</button>
    </section>)}
    <button type="button" className="quiet" disabled={groups.length >= 3} onClick={() => setGroups([...groups, [newAudit()]])}><Icon name="plus" size={14} /> 添加串行组</button>
  </>;
}

const nodes: { id: NodeId; title: string; help: string }[] = [
  { id: 'planning', title: '方案规划', help: '理解需求与仓库上下文，提出最小完整方案。' },
  { id: 'acceptance', title: '独立验收', help: '编写基于可观察行为的独立验收，不代替实际运行。' },
  { id: 'coding', title: '代码实现', help: '在授权范围内执行方案，保留无关行为。' },
];
export function NodeFields({ value, routes, onChange }: { value: ConfigurationValues['ai.nodes']; routes: ModelRoute[]; onChange: (value: ConfigurationValues['ai.nodes']) => void }) {
  const [node, setNode] = useState<NodeId>('planning'), active = nodes.find(item => item.id === node)!;
  return <><div className="configuration-segments" aria-label="选择 AI 节点">{nodes.map(item => <button key={item.id} type="button" aria-pressed={node === item.id} onClick={() => setNode(item.id)}>{item.title}<small>{item.id}</small></button>)}</div>
    <div className="configuration-section-heading"><h3>{active.title}</h3><p>{active.help}</p></div>
    <RouteField value={value[node].routeId} routes={routes} role="coding" onChange={routeId => onChange({ ...value, [node]: { ...value[node], routeId } })} />
    <PromptField title="节点提示词" value={value[node].prompt} onChange={prompt => onChange({ ...value, [node]: { ...value[node], prompt } })} />
    <p className="field-help">三个节点作为一组保存。切换节点保留本组草稿，不会自动写入。</p>
  </>;
}

export function GateFields({ value, routes, onChange }: { value: GatesConfiguration; routes: ModelRoute[]; onChange: (value: GatesConfiguration) => void }) {
  return <><p className="field-help">Jev 只在接单时判断 Issue 或 PR 的标题和正文。下方问题和阈值适用于 Issue。</p>
    <RouteField value={value.intake.routeId} routes={routes} role="decision" onChange={routeId => onChange({ ...value, intake: { ...value.intake, routeId } })} />
      <div className="configuration-field-grid"><NumberField title="可执行性最低概率" value={value.intake.actionableMin} min={0} max={1} step="any" onChange={actionableMin => onChange({ ...value, intake: { ...value.intake, actionableMin } })} /><NumberField title="注入最高概率" value={value.intake.injectionMax} min={0} max={1} step="any" onChange={injectionMax => onChange({ ...value, intake: { ...value.intake, injectionMax } })} /><NumberField title="敏感内容最高概率" value={value.intake.sensitiveMax} min={0} max={1} step="any" onChange={sensitiveMax => onChange({ ...value, intake: { ...value.intake, sensitiveMax } })} /></div>
      <PromptField question title="可执行性问题" value={value.intake.actionablePrompt} onChange={actionablePrompt => onChange({ ...value, intake: { ...value.intake, actionablePrompt } })} />
      <PromptField question title="注入判断问题" value={value.intake.injectionPrompt} onChange={injectionPrompt => onChange({ ...value, intake: { ...value.intake, injectionPrompt } })} />
      <PromptField question title="敏感内容问题" value={value.intake.sensitivePrompt} onChange={sensitivePrompt => onChange({ ...value, intake: { ...value.intake, sensitivePrompt } })} />
    <section className="configuration-section"><h3>执行失败重试</h3><NumberField title="最大修复次数" value={value.maxRepairs} min={0} max={5} unit="次" onChange={maxRepairs => onChange({ ...value, maxRepairs })} /><p className="field-help">0 表示验证失败后停止自动修复。</p></section>
  </>;
}

export function configurationProblem(key: ConfigurationKey, value: ConfigurationValues[ConfigurationKey]): string | null {
  const integer = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max;
  const prompt = (text: string) => !!text.trim() && text.length <= 12000;
  const unique = (items: string[]) => items.length === new Set(items).size;
  if (key === 'runtime') {
    const v = value as RuntimeConfiguration;
    if (!integer(v.intakeConcurrency, 1, 32) || !integer(v.deliveryConcurrency, 1, 8) || !integer(v.issueSyncSeconds, 15, 3600) || !integer(v.stageTimeoutSeconds, 60, 1800)) return '请检查并发、同步间隔和超时的整数范围。';
    if (!v.allowedModelOrigins.length || v.allowedModelOrigins.length > 20 || !unique(v.allowedModelOrigins)) return '模型 Origin 需要 1–20 条，且不能重复。';
    for (const origin of v.allowedModelOrigins) {
      if (origin === 'http://mock:4200') continue;
      try { const url = new URL(origin); if (url.protocol !== 'https:' || url.origin !== origin || origin.length > 512 || origin.length < 8) return '模型 Origin 需要 HTTPS（http://mock:4200 除外），且不含路径、凭据或结尾斜线。'; }
      catch { return '请填写有效的 HTTPS 模型 Origin。'; }
    }
    if (Object.values(v.images).some(image => image !== null && !/^sha256:[a-f0-9]{64}$/.test(image))) return '镜像必须为空或为 sha256: 加 64 位小写十六进制摘要。';
  } else if (key === 'git.intake') {
    return null;
  } else if (key === 'workflow') {
    const v = value as WorkflowConfiguration;
    if (!integer(v.acceptanceRuns, 2, 4)) return '独立验收次数需为 2–4 的整数。';
    if (v.release && !new RegExp(releaseTagPrefixPattern).test(v.release.tagPrefix)) return 'Tag 前缀必须以小写字母或数字开头、以连字符结尾。';
    for (const boundary of auditBoundaries) {
      const audits = v.audits[boundary]?.flat() ?? [];
      if (!unique(audits.map(audit => audit.name.trim().toLowerCase())) || audits.reduce((count, audit) => count + audit.repeats, 0) > 9) return '同一插入点的审计名称不能重复，总执行次数不能超过 9 次。';
      if (audits.some(audit => !audit.name.trim() || !audit.question.trim() || !integer(audit.repeats, 1, 3) || !(audit.riskMax >= 0 && audit.riskMax <= 1))) return '审计名称、问题、风险上限和审计次数均为必填。';
    }
  } else if (key === 'ai.nodes') {
    const v = value as ConfigurationValues['ai.nodes'];
    for (const node of nodes) if (!prompt(v[node.id].prompt)) return `${node.title}提示词需为 1–12,000 个字符，不能只有空白。`;
  } else {
    const v = value as GatesConfiguration;
    if (!integer(v.maxRepairs, 0, 5)) return '最大修复次数需为 0–5 的整数。';
    for (const [id, gate] of [['intake', v.intake], ['plan', v.plan], ['review', v.review]] as const) {
      for (const [field, item] of Object.entries(gate)) {
        if ((field.endsWith('Min') || field.endsWith('Max')) && !(typeof item === 'number' && Number.isFinite(item) && item >= 0 && item <= 1)) return `${id} 的概率阈值需在 0–1 之间。`;
        if (field.endsWith('Prompt') && !prompt(String(item))) return `${id} 的判断问题不能为空或超过 12,000 个字符。`;
      }
    }
  }
  return null;
}
