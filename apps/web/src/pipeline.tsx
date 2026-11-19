import type { RunDetail, Stage } from '../../../packages/contracts/src/index.js';
import type { DeliveryView } from '../../../packages/contracts/src/delivery.js';
import { Icon } from './icons.js';
import { elapsed, money, stageNames, taskStages } from './task-presenter.js';

type IconName = Parameters<typeof Icon>[0]['name'];
const stageIcon: Record<Stage, IconName> = { intake: 'inbox', pr_review: 'eye', relations: 'sparkle', planning: 'file', coding: 'code', verification: 'beaker', publishing: 'branch', observing: 'eye' };
const stageActor: Record<Stage, string> = { intake: '受理服务', pr_review: '审查模型', relations: 'Jev 决策', planning: '方案 + 验收', coding: '编码 Agent', verification: '独立验证器', publishing: '受控发布器', observing: 'GitHub 观测器' };
const stateLabel: Record<string, string> = { succeeded: '完成', queued: '排队', running: '运行中', waiting_model_capacity: '等待', failed: '受阻', cancelled: '取消', pending: '未开始', skipped: '跳过' };

function nodeIcon(state: string, stage: Stage): IconName {
  if (state === 'succeeded') return 'check';
  if (state === 'running') return 'loader';
  if (state === 'waiting_model_capacity') return 'pause';
  if (state === 'failed' || state === 'cancelled') return 'close';
  if (state === 'queued') return 'clock';
  return stageIcon[stage];
}

export function Pipeline({ run, view, onJump }: { run: RunDetail; view?: DeliveryView | undefined; onJump: (stage: Stage) => void }) {
  const workflowStages = taskStages(view);
  const declined = run.status === 'succeeded' && ['issue_plan_declined', 'issue_unverified_declined', 'issue_contract_preserved'].includes(run.reason ?? '');
  const stateOf = (stage: Stage) => run.workItems.find(w => w.stage === stage)?.status
    ?? (declined && workflowStages.indexOf(stage) > workflowStages.indexOf(run.stage) ? 'skipped' : 'pending');
  const states = workflowStages.map(stateOf);
  const done = states.filter(state => state === 'succeeded').length;
  const applicable = workflowStages.length - states.filter(state => state === 'skipped').length;
  const terminal = ['succeeded', 'failed', 'cancelled'].includes(run.status);
  const calls = view?.calls ?? [];
  const spend = calls.reduce((sum, call) => sum + call.chargedMicrousd, 0);
  const repairs = new Set((view?.evidence ?? []).filter(e => e.evidence.outcome === 'repair_scheduled').map(e => e.stage));
  const exceptions = new Set((view?.evidence ?? []).filter(e => e.evidence.outcome === 'operator_semantic_exception').map(e => e.stage));
  const startedAt = (view?.attempts ?? []).map(a => a.startedAt).sort()[0] ?? run.createdAt;
  const connector = (index: number) => {
    const here = states[index], next = states[index + 1];
    if (here === 'succeeded' && next === 'succeeded') return 'done';
    if (here === 'succeeded' && (next === 'running' || next === 'queued')) return 'flow';
    if (here === 'succeeded') return 'ready';
    return 'idle';
  };
  return <section className={`pipeline ${run.status}`} aria-label="执行管线">
    <div className="pipeline-summary">
      <div className="pipeline-progress">
          <span className="pipeline-fraction"><strong>{done}</strong> / {applicable} 阶段</span>
          <span className="pipeline-track" role="progressbar" aria-valuenow={done} aria-valuemin={0} aria-valuemax={applicable}><i style={{ width: `${(done / applicable) * 100}%` }} /></span>
      </div>
      <div className="pipeline-meta">
        <span className={`pipeline-live ${terminal ? 'idle' : 'active'}`}><i />{terminal ? '管线已结束' : `当前 · ${stageNames[run.stage]}`}</span>
        <span title="自首次执行起的墙钟时间">{elapsed(startedAt, terminal ? run.updatedAt : undefined)}</span>
        {calls.length > 0 && <span title="真实模型调用费用估算">{money(spend)} · {calls.length} 次调用</span>}
      </div>
    </div>
    <ol className="pipeline-rail">
      {workflowStages.map((stage, index) => {
        const state = states[index] ?? 'pending';
        const current = stage === run.stage && !terminal;
        return <li className={`pipeline-step ${state} ${current ? 'current' : ''}`} key={stage}>
          {index > 0 && <span className={`pipeline-connector ${connector(index - 1)}`} aria-hidden="true"><i /></span>}
          <button className="pipeline-node" onClick={() => onJump(stage)} aria-current={current ? 'step' : undefined}
            title={`${stageNames[stage]} · ${stateLabel[state] ?? state} · ${stageActor[stage]}`}>
            <span className="pipeline-node-circle">
              <Icon name={nodeIcon(state, stage)} size={15} />
              {repairs.has(stage) && <span className="pipeline-badge repair" title="已安排有界修复"><Icon name="refresh" size={9} /></span>}
              {exceptions.has(stage) && <span className="pipeline-badge exception" title="人工语义例外"><Icon name="shield" size={9} /></span>}
            </span>
            <span className="pipeline-node-label">{stageNames[stage]}</span>
            <span className="pipeline-node-state">{stateLabel[state] ?? state}</span>
          </button>
        </li>;
      })}
    </ol>
  </section>;
}
