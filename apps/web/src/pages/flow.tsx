import { useState } from 'react';
import type { ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AgentId, AgentStatus, FlowStep, Project, StepPoint } from '../../../../packages/contracts/src/index.js';
import { api, errorText } from '../api.js';
import { pointLabel } from '../format.js';
import { ModelPicker, useFlash } from '../ui.js';

const templates: { name: string; at: StepPoint; instruction: string }[] = [
  { name: '方案评审', at: 'after_triage', instruction: '评审这次判断：值不值得做、风险评估是否准确、计划是否可行、验证命令能不能真正证明改动正确、回复草稿是否准确得体。' },
  { name: '代码审核', at: 'after_verify', instruction: '像这个项目最严格的维护者一样审查这次改动：正确性、边界情况、错误处理、是否符合项目规则和现有风格、有没有和需求无关的改动。只把确实需要修改的问题列为 issues，个人风格偏好不算。' },
  { name: '需求复核', at: 'after_verify', instruction: '对照条目原文和讨论，逐条确认这次改动完整满足了需求：没有遗漏、没有偏题、没有多做。该有测试却没有，也算问题。' },
  { name: '数据检查', at: 'after_verify', instruction: '检查改动涉及的数据、配置、迁移、示例和文档是否一致且有效。需要时运行脚本或命令核对真实输出，不要只读代码。' },
  { name: '交付后检查', at: 'after_deliver', instruction: '检查交付结果：用 gh 查看 PR 的内容和 CI 状态，确认回复准确、链接有效，没有遗漏该关闭或该标记的条目。' },
];

const failure: Record<StepPoint, string> = {
  after_triage: '没通过就停下来给你看，什么都不做',
  after_verify: '没通过就把问题交回编码 agent 再改一轮',
  after_deliver: '没通过就提醒你（已经交付的不会撤回）',
};

const phases: { label: string; hint: string; slot?: StepPoint }[] = [
  { label: '判断', hint: 'agent 读条目和代码，决定做不做、怎么做、怎么验证', slot: 'after_triage' },
  { label: '编码', hint: '编码 agent 在工作区里实现，自己装依赖、跑测试' },
  { label: '验证', hint: '在干净环境里运行 agent 选的验证命令，没通过就交回编码 agent', slot: 'after_verify' },
  { label: '交付', hint: '按自治策略推分支、开 PR、回复、合并、发布', slot: 'after_deliver' },
  { label: '完成', hint: '生成简报，导出运行记录' },
];

function StepCard({ step, agents, onChange, onRemove, onMove }: {
  step: FlowStep; agents: AgentStatus[]; onChange: (step: FlowStep) => void; onRemove: () => void; onMove: (offset: number) => void;
}) {
  const set = (patch: Partial<FlowStep>) => onChange({ ...step, ...patch });
  return <div className={`card flow-step ${step.enabled ? '' : 'off'}`}>
    <div className="row">
      <input className="flow-name" value={step.name} placeholder="节点名称" onChange={event => set({ name: event.target.value })} />
      <label className="check small-text"><input type="checkbox" checked={step.enabled} onChange={event => set({ enabled: event.target.checked })} />启用</label>
      <button className="ghost icon small" aria-label="上移" onClick={() => onMove(-1)}>↑</button>
      <button className="ghost icon small" aria-label="下移" onClick={() => onMove(1)}>↓</button>
      <button className="ghost icon small" aria-label="删除" onClick={onRemove}>✕</button>
    </div>
    <textarea rows={4} placeholder="写明这个节点要做什么、什么情况算不通过" value={step.instruction} onChange={event => set({ instruction: event.target.value })} />
    {step.at === 'after_verify' && <label className="check small-text"><input type="checkbox" checked={step.edit} onChange={event => set({ edit: event.target.checked })} />
      允许直接修改代码（改了会重新验证）</label>}
    <div className="flow-agent">
      <select value={step.agent ?? ''} onChange={event => set({ agent: (event.target.value || null) as AgentId | null })}>
        <option value="">用判断的 agent 和模型</option>
        {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
      </select>
      {step.agent && <ModelPicker value={step.model} onChange={model => set({ model })} allowNative protocols={agents.find(agent => agent.id === step.agent)?.protocols} />}
    </div>
    <p className="faint small-text">{failure[step.at]}</p>
  </div>;
}

function Slot({ at, empty, onAdd, children }: { at: StepPoint; empty: boolean; onAdd: (step: FlowStep) => void; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const add = (name: string, instruction: string) => {
    onAdd({ id: crypto.randomUUID(), name, at, instruction, edit: false, enabled: true, agent: null, model: { providerId: null, model: '' } });
    setOpen(false);
  };
  return <div className="flow-slot">
    {children}
    {open ? <div className="flow-menu">
      <span className="faint small-text">插入到{pointLabel[at]}：</span>
      {templates.filter(template => template.at === at).map(template => <button key={template.name} className="small" onClick={() => add(template.name, template.instruction)}>{template.name}</button>)}
      <button className="small" onClick={() => add('', '')}>空白节点</button>
      <button className="small ghost" onClick={() => setOpen(false)}>取消</button>
    </div> : <button className="flow-add" onClick={() => setOpen(true)}>＋ 插入节点{empty ? `（${pointLabel[at]}）` : ''}</button>}
  </div>;
}

export function FlowTab({ project }: { project: Project }) {
  const [flow, setFlow] = useState<FlowStep[]>(project.settings.flow);
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api<AgentStatus[]>('/agents') }).data ?? [];
  const queryClient = useQueryClient();
  const [flash, setFlash] = useFlash();
  const save = useMutation({
    mutationFn: () => api<Project>(`/projects/${project.id}`, { method: 'PATCH', body: { settings: { flow } } }),
    onSuccess: updated => { queryClient.setQueryData(['project', project.id], updated); setFlow(updated.settings.flow); setFlash('已保存'); },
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
  const dirty = JSON.stringify(flow) !== JSON.stringify(project.settings.flow);
  return <div className="stack">
    <p className="subtle">主流程是固定的五步。在三个位置可以插入你自己的 agent 节点：写明要求，它会读同样的上下文（条目、判断、改动、验证、交付结果、项目说明和记忆），给出通过或不通过。</p>
    <div className="flow">
      {phases.map(phase => <div key={phase.label}>
        <div className="flow-phase"><span className="flow-dot" /><strong>{phase.label}</strong><span className="faint small-text">{phase.hint}</span></div>
        {phase.slot && <Slot at={phase.slot} empty={!flow.some(step => step.at === phase.slot)} onAdd={step => setFlow([...flow, step])}>
          {flow.filter(step => step.at === phase.slot).map(step => <StepCard key={step.id} step={step} agents={agents}
            onChange={next => update(step.id, next)} onRemove={() => setFlow(flow.filter(entry => entry.id !== step.id))} onMove={offset => move(step.id, offset)} />)}
        </Slot>}
      </div>)}
    </div>
    <div className="form-actions"><button className="primary" disabled={save.isPending || !dirty} onClick={() => save.mutate()}>保存流程</button>
      {flash && <span className="saved">{flash}</span>}{save.error && <span className="error-text">{errorText(save.error)}</span>}
      {dirty && !save.isPending && <span className="faint small-text">有未保存的修改</span>}</div>
  </div>;
}
