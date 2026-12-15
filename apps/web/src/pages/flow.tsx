import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Code, Flag, Plus, Send, ShieldCheck, Signpost, Trash, X } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { AgentId, AgentStatus, FlowStep, Project, StepPoint } from '../../../../packages/contracts/src/index.js';
import { api } from '../api.js';
import { pointLabel } from '../format.js';
import { ModelPicker, SaveBar, Textarea, toast } from '../ui.js';

const templates: { name: string; at: StepPoint; instruction: string }[] = [
  { name: '方案评审', at: 'after_triage', instruction: '检查方案是否回应原始需求，拟执行的验证能否发现结果不符合要求。复审时优先核对上次指出的缺口。' },
  { name: '代码审核', at: 'after_verify', instruction: '检查这次改动引入的具体回归或违反项目规则的行为。写出受影响的行为和证据，将可选改进写入摘要。' },
  { name: '需求复核', at: 'after_verify', instruction: '按条目要求的可观察结果验收，结合独立验证记录指出仍未满足的要求。' },
  { name: '数据检查', at: 'after_verify', instruction: '检查改动涉及的数据、配置、迁移、示例和文档是否一致且有效。需要时运行脚本或命令核对真实输出，不要只读代码。' },
  { name: '交付后检查', at: 'after_deliver', instruction: '根据交付动作的真实结果检查回复、链接、标签和关闭状态。遵守已跳过或拒绝的动作，不要求沙箱持有 GitHub 凭据。' },
];

const failure: Record<StepPoint, string> = {
  before_triage: '判断前收集上下文，结论随条目交给判断 agent',
  after_triage: '没通过：按评审意见修订方案，再次评审',
  after_verify: '没通过：把问题交回编码 agent 再改一轮',
  after_work: '没通过：按意见修改；通过后仍会执行独立验收',
  after_deliver: '遗漏的标签或回复按自治策略补正，需要决策时提醒你',
};

const phases: { label: string; hint: string; icon: LucideIcon; slot?: StepPoint }[] = [
  { label: '接入', hint: '接收条目和反馈', icon: Flag, slot: 'before_triage' },
  { label: '判断', hint: '读条目和代码，决定做不做、怎么做、怎么验证', icon: Signpost, slot: 'after_triage' },
  { label: '编码', hint: '在工作区里实现，自己装依赖、跑测试', icon: Code, slot: 'after_work' },
  { label: '验证', hint: '在干净环境里跑 agent 选的命令，没通过就交回编码', icon: ShieldCheck, slot: 'after_verify' },
  { label: '交付', hint: '按自治策略推分支、开 PR、回复、合并、发布', icon: Send, slot: 'after_deliver' },
  { label: '完成', hint: '生成总结、推送通知、导出记录', icon: Flag },
];

function StepCard({ step, agents, onChange, onRemove, onMove }: {
  step: FlowStep; agents: AgentStatus[]; onChange: (step: FlowStep) => void; onRemove: () => void; onMove: (offset: number) => void;
}) {
  const set = (patch: Partial<FlowStep>) => onChange({ ...step, ...patch });
  return <div className={`flow-step ${step.enabled ? '' : 'off'}`}>
    <div className="row wrap">
      <input className="flow-name grow" style={{ minWidth: 160 }} value={step.name} placeholder="节点名称" onChange={event => set({ name: event.target.value })} />
      <label className="check small faint nowrap"><input type="checkbox" checked={step.enabled} onChange={event => set({ enabled: event.target.checked })} />启用</label>
      <div className="actions">
        <button className="ghost icon small" title="上移" aria-label="上移" onClick={() => onMove(-1)}><ArrowUp size={14} /></button>
        <button className="ghost icon small" title="下移" aria-label="下移" onClick={() => onMove(1)}><ArrowDown size={14} /></button>
        <button className="ghost icon small" title="删除" aria-label="删除" onClick={onRemove}><Trash size={14} /></button>
      </div>
    </div>
    <Textarea rows={4} placeholder="写明这个节点要做什么、什么情况算不通过" value={step.instruction} onChange={event => set({ instruction: event.target.value })} />
    <div className="grid-2">
      <select value={step.agent ?? ''} onChange={event => set({ agent: (event.target.value || null) as AgentId | null })}>
        <option value="">用判断的 agent 和模型</option>
        {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
      </select>
      {['after_work', 'after_verify'].includes(step.at) ? <label className="check small"><input type="checkbox" checked={step.edit} onChange={event => set({ edit: event.target.checked })} />允许直接改代码（改动必须经过独立验证）</label> : <span />}
    </div>
    {step.agent && <ModelPicker value={step.model} onChange={model => set({ model })} allowNative protocols={agents.find(agent => agent.id === step.agent)?.protocols} />}
    <p className="faint small">{failure[step.at]}</p>
  </div>;
}

function Slot({ at, empty, onAdd, children }: { at: StepPoint; empty: boolean; onAdd: (step: FlowStep) => void; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const add = (name: string, instruction: string) => {
    onAdd({ id: crypto.randomUUID?.() ?? `step-${Date.now()}-${Math.random().toString(36).slice(2)}`, name, at, instruction, edit: false, enabled: true, agent: null, model: { providerId: null, model: '' } });
    setOpen(false);
  };
  return <div className="flow-slot">
    {children}
    {open ? <div className="flow-menu">
      <span className="faint small" style={{ padding: '0 4px' }}>{pointLabel[at]}插入</span>
      {templates.filter(template => template.at === at).map(template => <button key={template.name} className="small" onClick={() => add(template.name, template.instruction)}>{template.name}</button>)}
      <button className="small" onClick={() => add('', '')}>空白节点</button>
      <button className="ghost icon small" aria-label="取消" onClick={() => setOpen(false)}><X size={14} /></button>
    </div> : <button className="flow-add small" onClick={() => setOpen(true)}><Plus size={14} />插入节点{empty ? `（${pointLabel[at]}）` : ''}</button>}
  </div>;
}

export function FlowTab({ project, onDirty }: { project: Project; onDirty?: (dirty: boolean) => void }) {
  const [flow, setFlow] = useState<FlowStep[]>(project.settings.flow);
  const dirty = JSON.stringify(flow) !== JSON.stringify(project.settings.flow);
  useEffect(() => { if (!dirty) setFlow(project.settings.flow); }, [project.settings.flow]);
  useEffect(() => { onDirty?.(dirty); return () => onDirty?.(false); }, [dirty, onDirty]);
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api<AgentStatus[]>('/agents') }).data ?? [];
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: () => api<Project>(`/projects/${project.id}`, { method: 'PATCH', body: { settings: { flow } } }),
    onSuccess: updated => { queryClient.setQueryData(['project', project.id], updated); setFlow(updated.settings.flow); toast('流程已保存'); },
  });
  const update = (id: string, next: FlowStep) => setFlow(flow.map(step => step.id === id ? next : step));
  const move = (id: string, offset: number) => {
    const at = flow.find(step => step.id === id)!.at;
    const same = flow.filter(step => step.at === at);
    const index = same.findIndex(step => step.id === id), target = index + offset;
    if (target < 0 || target >= same.length) return;
    [same[index], same[target]] = [same[target]!, same[index]!];
    setFlow([...flow.filter(step => step.at !== at), ...same]);
  };
  return <div>
    <p className="muted" style={{ marginBottom: 22, maxWidth: 640 }}>在各阶段之间按需插入、排序或停用 agent，节点可使用独立模型。保存后，进行中的运行从下一个节点读取新配置；已执行的动作不会重做。未配置节点时流程直接继续。</p>
    <div className="flow">
      {phases.map(phase => <div key={phase.label}>
        <div className="flow-phase"><span className="node"><phase.icon size={14} /></span><div className="text"><strong>{phase.label}</strong><span className="faint small">{phase.hint}</span></div></div>
        {phase.slot && <Slot at={phase.slot} empty={!flow.some(step => step.at === phase.slot)} onAdd={step => setFlow([...flow, step])}>
          {flow.filter(step => step.at === phase.slot).map(step => <StepCard key={step.id} step={step} agents={agents}
            onChange={next => update(step.id, next)} onRemove={() => setFlow(flow.filter(entry => entry.id !== step.id))} onMove={offset => move(step.id, offset)} />)}
        </Slot>}
      </div>)}
    </div>
    <SaveBar dirty={dirty} saving={save.isPending} error={save.error}
      onSave={() => save.mutate()} onReset={() => setFlow(project.settings.flow)} />
  </div>;
}
