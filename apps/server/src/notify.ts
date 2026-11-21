import { createHash } from 'node:crypto';
import type { NotifyEvent, Project, Run } from '../../../packages/contracts/src/index.js';
import { composeBrief, runStateLabel } from './brief.js';
import { channelAdapters } from './channels/index.js';
import type { Notice } from './channels/index.js';
import { config } from './config.js';
import { record } from './events.js';
import { channelTargets, claimNotification, finishNotification, getItem, getSetting, listActions, getRun } from './store.js';
import type { getChannel } from './store.js';

export const defaultPublicUrl = () => `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${config.port}`;
const publicUrl = async () => (await getSetting('publicUrl', '')) || defaultPublicUrl();

const tones: Record<NotifyEvent, Notice['tone']> = { waiting: 'amber', failed: 'red', done: 'green', ignored: 'gray' };

function eventOf(run: Run): NotifyEvent | null {
  if (run.status === 'waiting') return 'waiting';
  if (run.status === 'failed') return 'failed';
  if (run.status === 'done') return run.decision?.action === 'ignore' ? 'ignored' : 'done';
  return null;
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export async function notifyRun(runId: string) {
  try {
    const run = await getRun(runId);
    const event = run && !run.replayOf ? eventOf(run) : null;
    if (!run || !event) return;
    const channels = (await channelTargets(run.projectId)).filter(channel => channel.events.includes(event));
    if (!channels.length) return;
    const [item, actions] = await Promise.all([getItem(run.itemId), listActions(runId)]);
    if (!item) return;
    const notice: Notice = {
      title: `autoship · ${run.projectName} · ${runStateLabel(run)}`, tone: tones[event], markdown: composeBrief(run, item, actions),
      link: { label: '打开这次运行', url: `${await publicUrl()}/runs/${run.id}` },
    };
    const key = createHash('sha256').update([run.status, run.waiting?.kind, run.waiting?.message, run.error, run.round].join('\n')).digest('hex');
    for (const channel of channels) {
      if (!await claimNotification(runId, channel.id, key)) continue;
      const error = await channelAdapters[channel.kind].send(channel.fullConfig, notice).then(() => null, errorText);
      await finishNotification(runId, channel.id, key, error);
      await record(runId, 'note', { kind: 'notify', ok: !error, message: error ? `推送到「${channel.name}」失败：${error}` : `已推送到「${channel.name}」` });
    }
  } catch (error) {
    console.error('notify', error);
  }
}

export async function sendTest(project: Project, channel: NonNullable<Awaited<ReturnType<typeof getChannel>>>) {
  await channelAdapters[channel.kind].send(channel.fullConfig, {
    title: `autoship · ${project.name} · 测试`, tone: 'green',
    markdown: `「${channel.name}」配置好了。${project.name} 的运行停下来时（需要你处理、出错、完成），会把简报推送到这里。`,
    link: { label: '打开项目', url: `${await publicUrl()}/projects/${project.id}` },
  });
}
