import type { ChannelKind } from '../../../../packages/contracts/src/index.js';
import { feishu } from './feishu.js';
import { webhook } from './webhook.js';

export interface Notice {
  title: string;
  tone: 'green' | 'amber' | 'red' | 'gray';
  markdown: string;
  link: { label: string; url: string } | null;
}

export interface ChannelAdapter {
  send(config: Record<string, string>, notice: Notice): Promise<void>;
}

export const channelAdapters: Record<ChannelKind, ChannelAdapter> = { feishu, webhook };
