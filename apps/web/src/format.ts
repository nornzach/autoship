import type { Autonomy, InboxEntry, Phase, Run, StepPoint } from '../../../packages/contracts/src/index.js';
export { actionLabel, decisionLabel } from '../../../packages/contracts/src/index.js';

export function ago(iso: string | null) {
  if (!iso) return '';
  const seconds = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 45) return '刚刚';
  if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} 小时前`;
  if (seconds < 86400 * 30) return `${Math.round(seconds / 86400)} 天前`;
  return new Date(iso).toLocaleDateString();
}

export function duration(ms: number) {
  if (ms < 1000) return `${ms} ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

export const tokens = (count: number) => count >= 1000 ? `${(count / 1000).toFixed(count >= 100_000 ? 0 : 1)}k` : String(count);
export const money = (usd: number) => usd ? `$${usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}` : '';

export const levelLabel: Record<Autonomy, string> = { auto: '自动', ask: '问我', off: '不做' };

export const phaseLabel: Record<Phase, string> = { triage: '判断', work: '编码', verify: '验证', step: '节点', deliver: '交付', done: '完成' };
export const pointLabel: Record<StepPoint, string> = { after_triage: '判断之后', after_verify: '验证通过之后', after_deliver: '交付之后' };

export const waitingLabel = {
  approval: '等你确认', question: '等你回答', stuck: '卡住了', blocked: 'agent 停下了', no_changes: '没有改动', step_failed: '节点没通过',
} as const;

export type Tone = 'blue' | 'amber' | 'green' | 'red' | 'gray';

export function runTone(run: Run): Tone {
  if (run.status === 'running' || run.status === 'queued') return 'blue';
  if (run.status === 'waiting') return 'amber';
  if (run.status === 'failed') return 'red';
  if (run.status === 'done' && run.decision?.action !== 'ignore') return 'green';
  return 'gray';
}

export function runState(run: Run) {
  if (run.status === 'queued') return run.phase === 'triage' && !run.decision ? '排队中' : `等待${phaseLabel[run.phase]}`;
  if (run.status === 'running') {
    if (run.phase === 'work') return `编码中 · 第 ${run.round || 1} 轮`;
    if (run.phase === 'step') return '节点运行中';
    return `${phaseLabel[run.phase]}中`;
  }
  if (run.status === 'waiting') return waitingLabel[run.waiting?.kind ?? 'approval'];
  if (run.status === 'failed') return '出错了';
  if (run.status === 'cancelled') return '已停止';
  return run.decision?.action === 'ignore' ? '已忽略' : '已完成';
}

export function sourceLabel(item: InboxEntry['item']) {
  if (item.source === 'manual') return '消息';
  return item.kind === 'pull_request' ? `PR #${item.number}` : `#${item.number}`;
}
