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
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor(seconds / 60) % 60} 分`;
}

export const tokens = (count: number) => count >= 1000 ? `${(count / 1000).toFixed(count >= 100_000 ? 0 : 1)}k` : String(count);
export const money = (usd: number) => usd ? `$${usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}` : '';

export const levelLabel: Record<Autonomy, string> = { auto: '自动', ask: '问我', off: '不做' };

export const phaseLabel: Record<Phase, string> = {
  analyze: '深度分析', review: '交叉审查', feedback: '判断新反馈', triage: '判断', work: '编码', verify: '验证', step: '节点', deliver: '交付', done: '完成',
};
export const pointLabel: Record<StepPoint, string> = { before_triage: '接入之后', after_triage: '判断之后', after_work: '编码之后', after_verify: '验证通过之后', after_deliver: '交付之后' };

export const waitingLabel = {
  approval: '等你确认', question: '等你回答', plan_input: '方案缺少新证据', stuck: '卡住了', blocked: 'agent 停下了', no_changes: '没有改动', step_failed: '节点没通过', budget: '已达费用上限',
} as const;

export function nextPhase(run: Run) {
  if (run.phase === 'step') return run.stepQueue ? { before_triage: '接入检查', after_triage: '方案检查', after_work: '编码后检查', after_verify: '验收检查', after_deliver: '交付后检查' }[run.stepQueue.at] : '流程检查';
  return run.phase === 'done' ? '收尾' : phaseLabel[run.phase];
}

export function runState(run: Run) {
  if (run.status === 'queued') return `排队 · ${nextPhase(run)}`;
  if (run.status === 'running') {
    if (run.phase === 'work') return `编码中 · 第 ${run.round || 1} 轮`;
    if (run.phase === 'step') return `${nextPhase(run)}中`;
    return `${phaseLabel[run.phase]}中`;
  }
  if (run.status === 'waiting') return waitingLabel[run.waiting?.kind ?? 'approval'];
  if (run.status === 'failed') return '出错了';
  if (run.status === 'cancelled') return '已停止';
  return run.decision?.action === 'ignore' ? '已忽略' : '已完成';
}

export function sourceLabel(item: InboxEntry['item']) {
  if (item.kind === 'onboarding') return '项目分析';
  if (item.kind === 'consolidate') return '记忆整理';
  if (item.kind === 'acceptance') return '项目验收';
  if (item.source === 'manual') return '消息';
  return item.kind === 'pull_request' ? `PR #${item.number}` : `#${item.number}`;
}

const causeLine = /no api key|api key|not logged|\blogin\b|\bauth(?:entication|orization)?\b|\bcredential|\bpermission\b|\bdenied\b|not found|\bfailed\b|\berror\b|exit code|\btimeout\b|ECONN|ENOTFOUND|EACCES|safe\.bareRepository/i;

export function errorBrief(text: string | null | undefined): string {
  if (!text || !text.trim()) return '未知错误';
  const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
  const meaningful = lines.filter(line => !/^warning:/i.test(line));
  const cause = meaningful.find(line => causeLine.test(line)) ?? meaningful[0] ?? lines[0] ?? '未知错误';
  return cause.replace(/^(判断|编码|验证|节点|交付)会话失败：/, '');
}

export function errorNextStep(text: string | null | undefined, projectId?: string): { label: string; to: string } | null {
  if (!text) return null;
  if (/镜像.*不存在|构建工作镜像|宿主机上没有安装|安装到宿主机/i.test(text)) return { label: '去准备 Agent', to: '/settings/agents' };
  if (/需要指定模型供应商|没有选择模型|模型供应商.*已删除|没有填写 API Key|no api key|not logged in|use \/login|api key not found/i.test(text)) {
    return /项目设置|项目选择|项目没有选择/.test(text) && projectId
      ? { label: '去项目设置选模型', to: `/projects/${projectId}/settings` }
      : { label: '去配置模型', to: '/settings' };
  }
  if (/没有可用的 GitHub 凭据|gh auth|github.*token|bad credentials|github.*\b401\b|\b401 unauthorized\b/i.test(text)) return { label: '去配置 GitHub', to: '/settings/github' };
  if (/费用上限|每日上限/i.test(text)) return { label: '调整费用上限', to: '/settings/system' };
  if (/启动 Docker|Docker 不可用|Cannot connect to the Docker daemon/i.test(text)) return { label: '查看运行台状态', to: '/monitor' };
  if (/独立验收脚本|验收环境/i.test(text) && projectId) return { label: '检查项目验收设置', to: `/projects/${projectId}/settings` };
  return null;
}
