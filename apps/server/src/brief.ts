import type { Action, Item, Run } from '../../../packages/contracts/src/index.js';
import { actionLabel, decisionLabel } from '../../../packages/contracts/src/index.js';

const waitingLabel = {
  approval: '等你确认', question: '等你回答', plan_input: '方案缺少新证据', stuck: '卡住了，等你指示', blocked: 'agent 停下了，等你指示', no_changes: '没有改动，等你指示', step_failed: '节点没通过，等你处理', budget: '已达费用上限，等你确认',
} as const;

export function runStateLabel(run: Run) {
  if (run.status === 'done') return run.decision?.action === 'ignore' ? '已忽略' : '已完成';
  if (run.status === 'waiting') return waitingLabel[run.waiting?.kind ?? 'approval'];
  if (run.status === 'failed') return '出错了';
  if (run.status === 'cancelled') return '已停止';
  return '进行中';
}

function delivered(action: Action, item: Item) {
  const target = item.number ? ` #${item.number}` : '';
  const url = typeof action.result?.url === 'string' ? action.result.url : null;
  switch (action.kind) {
    case 'pr': return url ? `开了 PR [#${action.result?.number}](${url})` : `推送了分支 \`${action.result?.branch}\``;
    case 'reply': return url ? `[回复了${target}](${url})` : item.source === 'manual' ? '回复了你' : `回复了${target}`;
    case 'label': return `打了标签 ${(action.payload.labels as string[]).join('、')}`;
    case 'close': return `关闭了${target}`;
    case 'merge': return `合并了 PR${action.result?.number ? ` #${action.result.number}` : ''}`;
    case 'release': {
      if (!url) return `打了 tag \`${action.result?.tag}\``;
      const count = Array.isArray(action.result?.assets) ? action.result.assets.length : 0;
      return `创建了 [${action.result?.tag}](${url})${count ? `，已核对 ${count} 个附件` : ''}`;
    }
    case 'code': return '';
  }
}

function deliveryLine(actions: Action[], item: Item) {
  const visible = actions.filter(action => action.kind !== 'code');
  const parts = [
    ...visible.filter(action => action.status === 'done').map(action => delivered(action, item)),
    ...visible.filter(action => action.status === 'proposed').map(action => `${actionLabel[action.kind]}等你确认`),
    ...visible.filter(action => action.kind === 'release' && ['approved', 'pending'].includes(action.status) && typeof action.result?.message === 'string').map(action => action.result!.message),
    ...visible.filter(action => action.status === 'failed').map(action => `${actionLabel[action.kind]}失败（${action.error}）`),
    ...visible.filter(action => action.status === 'rejected').map(action => `${actionLabel[action.kind]}被你拒绝`),
  ];
  const off = visible.filter(action => action.status === 'skipped' && action.level === 'off').map(action => actionLabel[action.kind]);
  if (off.length) parts.push(`没做 ${off.join('、')}（策略为不做）`);
  return parts.join('；');
}

function elapsed(run: Run) {
  const seconds = Math.max(1, Math.round((new Date(run.finishedAt ?? run.updatedAt).getTime() - new Date(run.createdAt).getTime()) / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor(seconds / 60) % 60} 分`;
}

function tokens(count: number) {
  return count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);
}

function verificationLine(command: string, passed: boolean) {
  const status = passed ? '✓' : '✕';
  return command.includes('\n')
    ? `**验证**　${status}\n\n\`\`\`sh\n${command}\n\`\`\``
    : `**验证**　\`${command}\` ${status}`;
}

export function composeBrief(run: Run, item: Item, actions: Action[]) {
  const title = run.decision?.title ?? item.title;
  const reference = item.source === 'github' ? `${item.kind === 'pull_request' ? 'PR' : 'Issue'} #${item.number} · ` : '';
  const lines: string[] = [];
  if (run.decision) lines.push(`**判断**　${decisionLabel[run.decision.action]}。${run.decision.reason}`);
  else if (run.result?.summary) lines.push(`**结论**　${run.result.summary}`);
  if (run.diff?.files.length) lines.push(`**改动**　${run.result?.summary ?? ''}（${run.diff.files.length} 个文件，+${run.diff.added} −${run.diff.removed}）`);
  if (run.verify) {
    lines.push(run.verify.commands.length
      ? `**验证**　${run.verify.passed ? '通过' : '没通过'}（第 ${run.verify.round} 轮）\n\n${run.verify.commands.map(command => verificationLine(command.command, command.exitCode === 0)).join('\n\n')}`
      : '**验证**　未执行（没有验证命令）');
  }
  const latest = new Map(run.steps.map(step => [step.stepId, step]));
  if (latest.size) lines.push(`**节点**　${[...latest.values()].map(step => `${step.name} ${step.verdict === 'pass' ? '✓' : '✕'} ${step.summary}`).join('；')}`);
  const delivery = deliveryLine(actions, item);
  if (delivery) lines.push(`**交付**　${delivery}`);
  if (run.status === 'waiting' && run.waiting) lines.push(`**需要你**　${run.waiting.message.split('\n')[0]}`);
  if (run.status === 'failed' && run.error) lines.push(`**错误**　${run.error.split('\n')[0]}`);
  const usage = run.usage.inputTokens + run.usage.outputTokens;
  lines.push(`**用时**　${elapsed(run)}${run.round > 1 ? ` · ${run.round} 轮` : ''}${usage ? ` · ${tokens(usage)} tokens` : ''}${run.usage.costUsd ? ` · $${run.usage.costUsd.toFixed(2)}` : ''}`);
  return `**${reference}${title}** — ${runStateLabel(run)}\n\n${lines.map(line => `- ${line}`).join('\n')}\n`;
}
