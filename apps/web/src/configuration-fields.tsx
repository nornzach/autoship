import { useState } from 'react';
import { Link } from 'react-router-dom';
import { auditBoundaries, modelOriginProblem, releaseTagPrefixPattern } from '../../../packages/contracts/src/configuration.js';
import type { AuditBoundary, ConfigurationKey, ConfigurationValues, GatesConfiguration, NodeId, RuntimeConfiguration, WorkflowAudit, WorkflowConfiguration } from '../../../packages/contracts/src/configuration.js';
import type { ModelRoute } from '../../../packages/contracts/src/delivery.js';
import { Icon } from './icons.js';
import { NumberControl, Switch } from './controls.js';
import { agentIdPattern, builtinAgents, reservedAgentIds } from '../../../packages/contracts/src/agents.js';

function NumberField({ title, value, min, max, step = 1, unit, onChange }: { title: string; value: number; min: number; max: number; step?: number | 'any'; unit?: string; onChange: (value: number) => void }) {
  return <label className="configuration-field"><span>{title}</span>
    <NumberControl ariaLabel={title} value={value} min={min} max={max} step={step} unit={unit} onChange={onChange} />
    <small>{min}–{max}{step === 1 ? '，整数' : ''}</small></label>;
}

function LimitField({ title, value, fallback, min, max, onChange }: { title: string; value: number | null | undefined; fallback: number; min: number; max: number; onChange: (value: number | null) => void }) {
  const unlimited = value === null;
  return <div className="configuration-field configuration-limit"><span>{title}</span>
    <NumberControl ariaLabel={title} value={value ?? fallback} min={min} max={max} unit="次" unlimited={unlimited} onChange={next => onChange(next)} />
    <div className="limit-foot">
      <Switch checked={unlimited} label="不限次数" onChange={next => onChange(next ? null : value ?? fallback)} />
      <small>{unlimited ? '预算预留与用量回执仍生效' : value === undefined ? `默认 ${fallback} · ${min}–${max}` : `${min}–${max}，整数`}</small>
    </div></div>;
}

function ListField({ title, help, values, onChange, max, pattern, maxLength, placeholder, required = false }: { title: string; help: string; values: string[]; onChange: (values: string[]) => void; max: number; pattern?: string; maxLength: number; placeholder: string; required?: boolean }) {
  return <section className="configuration-list" aria-label={title}><div className="configuration-list-head"><h3>{title}</h3><small>{values.length} / {max}</small></div><p className="field-help">{help}</p>
    {values.map((value, index) => <div className="configuration-list-row" key={index}><input aria-label={`${title} ${index + 1}`} required maxLength={maxLength} {...(pattern ? { pattern } : {})} placeholder={placeholder} value={value} onChange={event => onChange(values.map((item, i) => i === index ? event.target.value : item))} /><button type="button" className="icon-button" title={`移除${title} ${index + 1}`} aria-label={`移除${title} ${index + 1}`} disabled={required && values.length === 1} onClick={() => onChange(values.filter((_, i) => i !== index))}><Icon name="close" size={15} /></button></div>)}
    <button type="button" className="quiet" disabled={values.length >= max} onClick={() => onChange([...values, ''])}><Icon name="plus" size={14} /> 添加{title}</button>
  </section>;
}

function PromptField({ title, value, onChange, question = false }: { title: string; value: string; onChange: (value: string) => void; question?: boolean }) {
  return <label className="configuration-field configuration-prompt"><span>{title}</span><textarea rows={question ? 4 : 10} required maxLength={12000} spellCheck={false} value={value} onChange={event => onChange(event.target.value)} /><small>{value.length.toLocaleString()} / 12,000 · {question ? '仅编辑判断问题，不改硬规则' : '节点任务说明 · 不覆盖安全边界'}</small></label>;
}

function RouteField({ value, routes, role, onChange }: { value: string | null; routes: ModelRoute[]; role: ModelRoute['role']; onChange: (value: string | null) => void }) {
  const available = routes.filter(route => route.role === role), selected = available.find(route => route.id === value);
  return <label className="configuration-field"><span>模型路线 <small>{role === 'decision' ? '决策模型' : '代码模型'}</small></span><select value={value ?? ''} onChange={event => onChange(event.target.value || null)}><option value="">沿用项目默认（null）</option>
    {value && !selected && <option value={value} disabled>{value} · 当前路线不可用</option>}
    {available.map(route => <option key={route.id} value={route.id}>{route.name} · {route.model} · v{route.revision}{route.provider === 'mock' ? ' · Mock' : ''}{route.probeStatus !== 'ready' ? ' · 待探针验证' : ''}</option>)}
  </select><span className="field-help">{value ? '固定使用所选路线' : `留空则用项目默认${role === 'decision' ? '决策' : '代码'}路线`}{selected && selected.probeStatus !== 'ready' && ' · 未通过探针'} <Link to="/connections">管理路线与探针</Link></span></label>;
}

export function RuntimeFields({ value, onChange }: { value: RuntimeConfiguration; onChange: (value: RuntimeConfiguration) => void }) {
  const images: [keyof RuntimeConfiguration['images'], string][] = [['pilot', '试点执行'], ['verification', '独立验证'], ['pi', 'pi CLI'], ['codex', 'Codex'], ['claude-code', 'Claude Code']];
  const agents = value.agents ?? [];
  const setAgents = (next: NonNullable<RuntimeConfiguration['agents']>) => onChange({ ...value, agents: next });
  return <><div className="configuration-field-grid">
    <NumberField title="准入并发" value={value.intakeConcurrency} min={1} max={32} unit="任务" onChange={intakeConcurrency => onChange({ ...value, intakeConcurrency })} />
    <NumberField title="交付并发" value={value.deliveryConcurrency} min={1} max={8} unit="任务" onChange={deliveryConcurrency => onChange({ ...value, deliveryConcurrency })} />
    <NumberField title="Issue 同步间隔" value={value.issueSyncSeconds} min={15} max={3600} unit="秒" onChange={issueSyncSeconds => onChange({ ...value, issueSyncSeconds })} />
    <NumberField title="阶段超时" value={value.stageTimeoutSeconds} min={60} max={1800} unit="秒" onChange={stageTimeoutSeconds => onChange({ ...value, stageTimeoutSeconds })} />
  </div><ListField title="模型 Origin" help="公网端点需 HTTPS；本机、私网与容器网络可用 HTTP · 不含路径与密钥" values={value.allowedModelOrigins} onChange={allowedModelOrigins => onChange({ ...value, allowedModelOrigins })} max={20} maxLength={512} placeholder="https://api.example.com 或 http://127.0.0.1:8080" required />
    <section className="configuration-section"><div className="configuration-section-head"><h3>模型调用限额</h3><p className="field-help">防跑飞护栏 · 可设不限；共享预算预留与用量回执始终生效</p></div><div className="configuration-field-grid">
      <LimitField title="每项任务模型调用上限" value={value.maxRunModelCalls} fallback={32} min={1} max={1024} onChange={maxRunModelCalls => onChange({ ...value, maxRunModelCalls })} />
      {builtinAgents.map(agent => <LimitField key={agent.id} title={`${agent.name} 每次执行调用上限`} value={value.agentCallLimits?.[agent.id]} fallback={agent.maxCalls} min={1} max={128} onChange={maxCalls => onChange({ ...value, agentCallLimits: { ...value.agentCallLimits, [agent.id]: maxCalls } })} />)}
    </div></section>
    <section className="configuration-section"><div className="configuration-section-head"><h3>固定镜像</h3><p className="field-help">sha256: + 64 位小写十六进制 · 留空为未配置</p></div><div className="configuration-field-grid">{images.map(([key, label]) => <label className="configuration-field" key={key}><span>{label}</span><input className="configuration-digest" pattern="sha256:[a-f0-9]{64}" maxLength={71} placeholder="未配置（null）" value={value.images[key] ?? ''} onChange={event => onChange({ ...value, images: { ...value.images, [key]: event.target.value || null } })} spellCheck={false} /></label>)}</div></section>
    <section className="configuration-section"><div className="configuration-section-head"><h3>注册其他 Agent</h3><p className="field-help">镜像须实现容器执行契约（读任务、经模型代理调用、改工作区、输出回执），不支持宿主 shell 命令 · 需预部署并通过组合探针</p></div>
      {agents.map((agent, index) => <section className="configuration-audit-group" key={index} aria-label={`自定义 Agent ${index + 1}`}>
        <div className="audit-group-head"><span className="audit-index">{index + 1}</span><h3>{agent.name || `Agent ${index + 1}`}</h3><div className="configuration-actions"><button type="button" className="icon-button" title={`移除 Agent ${index + 1}`} aria-label={`移除 Agent ${index + 1}`} onClick={() => setAgents(agents.filter((_, i) => i !== index))}><Icon name="close" size={15} /></button></div></div>
        <div className="configuration-field-grid">
          <label className="configuration-field"><span>Agent ID</span><input required pattern="[a-z][a-z0-9\-]{0,47}" maxLength={48} value={agent.id} onChange={event => setAgents(agents.map((item, i) => i === index ? { ...item, id: event.target.value } : item))} placeholder="agent-a" /></label>
          <label className="configuration-field"><span>显示名称</span><input required maxLength={80} value={agent.name} onChange={event => setAgents(agents.map((item, i) => i === index ? { ...item, name: event.target.value } : item))} /></label>
          <label className="configuration-field"><span>固定镜像摘要</span><input pattern="sha256:[a-f0-9]{64}" maxLength={71} value={agent.image ?? ''} placeholder="未配置" spellCheck={false} onChange={event => setAgents(agents.map((item, i) => i === index ? { ...item, image: event.target.value || null } : item))} /></label>
          <label className="configuration-field"><span>模型工具名称（逗号分隔）</span><input required maxLength={1000} value={agent.tools.join(',')} spellCheck={false} onChange={event => setAgents(agents.map((item, i) => i === index ? { ...item, tools: event.target.value.split(',').map(tool => tool.trim()) } : item))} placeholder="read,edit,write" /></label>
          <LimitField title="每次执行模型调用上限" value={agent.maxCalls} fallback={12} min={1} max={128} onChange={maxCalls => setAgents(agents.map((item, i) => i === index ? { ...item, maxCalls } : item))} />
        </div>
      </section>)}
      <button type="button" className="quiet" disabled={agents.length >= 20} onClick={() => setAgents([...agents, { id: '', name: '', image: null, tools: ['read', 'edit', 'write'], maxCalls: 12 }])}><Icon name="plus" size={14} /> 注册 Agent</button>
      <p className="field-help">ID 不可与内置重复 · 工具或镜像变更需重新探针</p>
    </section>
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
  const toggle = (key: 'externalPullRequests' | 'closeUndeliveredIssues' | 'closeDeclinedPullRequests' | 'closeReviewedDrafts', checked: boolean) => {
    const next = { ...value };
    if (checked) next[key] = true; else delete next[key];
    onChange(next);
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
    {project && value.delivery === 'github' && <section className="configuration-section configuration-checks">
      <Switch checked={value.externalPullRequests === true} label="自动交付审查和验证通过的非草稿 PR" onChange={checked => toggle('externalPullRequests', checked)} />
      <Switch checked={value.closeUndeliveredIssues === true} label="自动回复并将无法完整交付的 Issue 按「不计划处理」关闭" onChange={checked => toggle('closeUndeliveredIssues', checked)} />
      <Switch checked={value.closeDeclinedPullRequests === true} label="自动回复并关闭未通过接单分流的 PR" onChange={checked => toggle('closeDeclinedPullRequests', checked)} />
      <Switch checked={value.closeReviewedDrafts === true} label="自动回复并关闭已完成审查的草稿 PR" onChange={checked => toggle('closeReviewedDrafts', checked)} />
      <Switch checked={!!value.release} label="自动发布 GitHub 源码版本" onChange={checked => {
        const next = { ...value };
        if (checked) next.release = { tagPrefix: 'autoship-pr-' }; else delete next.release;
        onChange(next);
      }} />
      {value.release && <label className="configuration-field"><span>Tag 前缀</span><input required pattern={releaseTagPrefixPattern} maxLength={32} value={value.release.tagPrefix} spellCheck={false} onChange={event => onChange({ ...value, release: { tagPrefix: event.target.value } })} /><small>加 PR 编号，如 autoship-pr-42 · 需 CI 与自动合并 · 仅源码版本</small></label>}
    </section>}
    <div className="configuration-segments boundaries" aria-label="审计插入点">{auditBoundaries.map(item => <button key={item} type="button" aria-pressed={boundary === item} onClick={() => setBoundary(item)}>{boundaryNames[item]}<small>{value.audits[item]?.length ?? 0} 组</small></button>)}</div>
    {boundary === 'before_coding' && <p className="field-help">默认校验范围、基线与隔离 · 可加项目语义审计</p>}
    {boundary === 'before_release' && <p className="field-help">发布器强制校验 SHA、合并产物与 CI · 可加项目语义审计</p>}
    {groups.length === 0 && <p className="configuration-audit-empty"><Icon name="shield" size={15} />无附加审计 · 基础门控生效</p>}
    {groups.map((group, index) => <section key={`${boundary}:${index}`} className="configuration-audit-group">
      <div className="audit-group-head"><span className="audit-index">{index + 1}</span><h3>第 {index + 1} 组{group.length > 1 ? ' · 并行' : ''}</h3><div className="configuration-actions">
        <button type="button" className="icon-button" title="组上移" aria-label={`第 ${index + 1} 组上移`} disabled={index === 0} onClick={() => moveGroup(index, -1)}><Icon name="chevron" size={14} style={{ transform: 'rotate(-90deg)' }} /></button>
        <button type="button" className="icon-button" title="组下移" aria-label={`第 ${index + 1} 组下移`} disabled={index === groups.length - 1} onClick={() => moveGroup(index, 1)}><Icon name="chevron" size={14} style={{ transform: 'rotate(90deg)' }} /></button>
        <button type="button" className="icon-button" title="移除组" aria-label={`移除第 ${index + 1} 组`} onClick={() => setGroup(index, [])}><Icon name="close" size={15} /></button>
      </div></div>
      {group.map((audit, node) => {
        const edit = (patch: Partial<WorkflowAudit>) => setGroup(index, group.map((item, position) => position === node ? { ...item, ...patch } : item));
        const label = `第 ${index + 1} 组审计 ${node + 1}`;
        return <div key={node} className="configuration-audit-node" aria-label={label}>
          <div className="audit-node-head"><strong>审计 {node + 1}{group.length > 1 ? ' · 并行' : ''}</strong><button type="button" className="icon-button" title="移除审计" aria-label={`移除${label}`} onClick={() => setGroup(index, group.filter((_, position) => position !== node))}><Icon name="close" size={15} /></button></div>
          <label className="configuration-field"><span>审计名称</span><input aria-label={`${label}名称`} required maxLength={64} value={audit.name} onChange={event => edit({ name: event.target.value })} placeholder="例如：发布说明与变更范围一致" /></label>
          <label className="configuration-field"><span>风险判断问题</span><textarea aria-label={`${label}问题`} rows={3} required maxLength={2000} value={audit.question} onChange={event => edit({ question: event.target.value })} /></label>
          <div className="configuration-field-grid"><NumberField title="风险上限" value={audit.riskMax} min={0} max={1} step="any" onChange={riskMax => edit({ riskMax })} /><NumberField title="审计次数" value={audit.repeats} min={1} max={3} unit="次" onChange={repeats => edit({ repeats })} /></div>
          <RouteField value={routes.some(route => route.id === audit.routeId && route.role === 'decision') ? null : audit.routeId} routes={routes} role="coding" onChange={routeId => edit({ routeId })} />
        </div>;
      })}
      <button type="button" className="quiet" disabled={group.length >= 3} onClick={() => setGroup(index, [...group, newAudit()])}><Icon name="plus" size={14} /> 添加并行审计</button>
    </section>)}
    <button type="button" className="quiet configuration-add-group" disabled={groups.length >= 3} onClick={() => setGroups([...groups, [newAudit()]])}><Icon name="plus" size={14} /> 添加串行组</button>
  </>;
}

const nodes: { id: NodeId; title: string; help: string }[] = [
  { id: 'planning', title: '方案规划', help: '基于全仓上下文提出最小完整方案' },
  { id: 'acceptance', title: '独立验收', help: '编写可观察行为的独立验收' },
  { id: 'coding', title: '代码实现', help: '在授权范围内实现方案' },
];
export function NodeFields({ value, routes, onChange }: { value: ConfigurationValues['ai.nodes']; routes: ModelRoute[]; onChange: (value: ConfigurationValues['ai.nodes']) => void }) {
  const [node, setNode] = useState<NodeId>('planning'), active = nodes.find(item => item.id === node)!;
  return <><div className="configuration-segments" aria-label="选择 AI 节点">{nodes.map(item => <button key={item.id} type="button" aria-pressed={node === item.id} onClick={() => setNode(item.id)}>{item.title}<small>{item.id}</small></button>)}</div>
    <div className="configuration-section-heading"><h3>{active.title}</h3><p>{active.help}</p></div>
    <RouteField value={value[node].routeId} routes={routes} role="coding" onChange={routeId => onChange({ ...value, [node]: { ...value[node], routeId } })} />
    <PromptField title="节点提示词" value={value[node].prompt} onChange={prompt => onChange({ ...value, [node]: { ...value[node], prompt } })} />
    <p className="field-help">三节点整组保存 · 切换保留草稿</p>
  </>;
}

export function GateFields({ value, routes, onChange }: { value: GatesConfiguration; routes: ModelRoute[]; onChange: (value: GatesConfiguration) => void }) {
  return <><p className="field-help">Jev 判断 Issue/PR 标题与正文 · 下方阈值适用于 Issue</p>
    <RouteField value={value.intake.routeId} routes={routes} role="decision" onChange={routeId => onChange({ ...value, intake: { ...value.intake, routeId } })} />
      <div className="configuration-field-grid"><NumberField title="可执行性最低概率" value={value.intake.actionableMin} min={0} max={1} step="any" onChange={actionableMin => onChange({ ...value, intake: { ...value.intake, actionableMin } })} /><NumberField title="注入最高概率" value={value.intake.injectionMax} min={0} max={1} step="any" onChange={injectionMax => onChange({ ...value, intake: { ...value.intake, injectionMax } })} /><NumberField title="敏感内容最高概率" value={value.intake.sensitiveMax} min={0} max={1} step="any" onChange={sensitiveMax => onChange({ ...value, intake: { ...value.intake, sensitiveMax } })} /></div>
      <PromptField question title="可执行性问题" value={value.intake.actionablePrompt} onChange={actionablePrompt => onChange({ ...value, intake: { ...value.intake, actionablePrompt } })} />
      <PromptField question title="注入判断问题" value={value.intake.injectionPrompt} onChange={injectionPrompt => onChange({ ...value, intake: { ...value.intake, injectionPrompt } })} />
      <PromptField question title="敏感内容问题" value={value.intake.sensitivePrompt} onChange={sensitivePrompt => onChange({ ...value, intake: { ...value.intake, sensitivePrompt } })} />
    <section className="configuration-section"><div className="configuration-section-head"><h3>执行失败重试</h3><p className="field-help">0 = 验证失败后不自动修复</p></div><NumberField title="最大修复次数" value={value.maxRepairs} min={0} max={5} unit="次" onChange={maxRepairs => onChange({ ...value, maxRepairs })} /></section>
  </>;
}

export function configurationProblem(key: ConfigurationKey, value: ConfigurationValues[ConfigurationKey], draft = false): string | null {
  const integer = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max;
  const editing = (n: number) => draft && Number.isNaN(n);
  const cap = (n: number | null | undefined, min: number, max: number) => n === null || n === undefined || editing(n) || integer(n, min, max);
  const prompt = (text: string) => !!text.trim() && text.length <= 12000;
  const unique = (items: string[]) => items.length === new Set(items).size;
  if (key === 'runtime') {
    const v = value as RuntimeConfiguration;
    if (!editing(v.intakeConcurrency) && !integer(v.intakeConcurrency, 1, 32) || !editing(v.deliveryConcurrency) && !integer(v.deliveryConcurrency, 1, 8)
      || !editing(v.issueSyncSeconds) && !integer(v.issueSyncSeconds, 15, 3600) || !editing(v.stageTimeoutSeconds) && !integer(v.stageTimeoutSeconds, 60, 1800)) return '并发、同步间隔或超时超出范围';
    if (!cap(v.maxRunModelCalls, 1, 1024) || Object.values(v.agentCallLimits ?? {}).some(limit => !cap(limit, 1, 128))) return '调用上限需为范围内整数或不限';
    if (!v.allowedModelOrigins.length || v.allowedModelOrigins.length > 20 || !unique(v.allowedModelOrigins)) return 'Origin 需 1–20 条且不重复';
    for (const origin of v.allowedModelOrigins) {
      if (draft && !origin.trim()) continue;
      const problem = modelOriginProblem(origin);
      if (problem) return problem;
    }
    const agents = (v.agents ?? []).filter(agent => !draft || (agent.id.trim() && agent.name.trim()));
    if ((v.agents ?? []).length > 20 || !unique(agents.map(agent => agent.id)) || agents.some(agent => !new RegExp(agentIdPattern).test(agent.id)
      || reservedAgentIds.includes(agent.id) || !agent.name.trim() || agent.name.length > 80
      || !cap(agent.maxCalls, 1, 128) || !agent.tools.length || agent.tools.length > 16 || !unique(agent.tools)
      || agent.tools.some(tool => !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(tool)))) return 'Agent ID、名称、工具或上限无效；ID 不可重复或占用内置名';
    if ([...Object.values(v.images), ...(v.agents ?? []).map(agent => agent.image)].some(image => image !== null && !/^sha256:[a-f0-9]{64}$/.test(image))) return '镜像需为空或 sha256: + 64 位小写十六进制';
  } else if (key === 'git.intake') {
    return null;
  } else if (key === 'workflow') {
    const v = value as WorkflowConfiguration;
    if (!editing(v.acceptanceRuns) && !integer(v.acceptanceRuns, 2, 4)) return '独立验收次数需 2–4';
    if (v.release && !new RegExp(releaseTagPrefixPattern).test(v.release.tagPrefix)) return 'Tag 前缀需小写字母/数字开头、连字符结尾';
    for (const boundary of auditBoundaries) {
      const audits = (v.audits[boundary]?.flat() ?? []).filter(audit => !draft || (audit.name.trim() && audit.question.trim()));
      if (!unique(audits.map(audit => audit.name.trim().toLowerCase())) || audits.reduce((count, audit) => count + audit.repeats, 0) > 9) return '审计名称不可重复，总次数 ≤ 9';
      if (audits.some(audit => !audit.name.trim() || !audit.question.trim() || (!editing(audit.repeats) && !integer(audit.repeats, 1, 3)) || !(editing(audit.riskMax) || (audit.riskMax >= 0 && audit.riskMax <= 1)))) return '审计名称、问题、风险上限与次数必填';
    }
  } else if (key === 'ai.nodes') {
    const v = value as ConfigurationValues['ai.nodes'];
    for (const node of nodes) if (!prompt(v[node.id].prompt)) return `${node.title}提示词需 1–12,000 字符`;
  } else {
    const v = value as GatesConfiguration;
    if (!editing(v.maxRepairs) && !integer(v.maxRepairs, 0, 5)) return '最大修复次数需 0–5';
    for (const [id, gate] of [['intake', v.intake], ['plan', v.plan], ['review', v.review]] as const) {
      for (const [field, item] of Object.entries(gate)) {
        if ((field.endsWith('Min') || field.endsWith('Max')) && !(typeof item === 'number' && (editing(item) || (Number.isFinite(item) && item >= 0 && item <= 1)))) return `${id} 阈值需 0–1`;
        if (field.endsWith('Prompt') && !prompt(String(item))) return `${id} 判断问题需 1–12,000 字符`;
      }
    }
  }
  return null;
}