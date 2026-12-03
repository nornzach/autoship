import { createHmac } from 'node:crypto';
import type { ChannelAdapter } from './index.js';

export const webhook: ChannelAdapter = {
  async send(config, notice) {
    const body = JSON.stringify({
      title: notice.title,
      tone: notice.tone,
      markdown: notice.markdown,
      link: notice.link,
      timestamp: new Date().toISOString(),
    });
    const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'autoship' };
    if (config.secret) {
      const signature = createHmac('sha256', config.secret).update(body).digest('hex');
      headers['x-autoship-signature'] = `sha256=${signature}`;
    }
    const response = await fetch(config.url!, { method: 'POST', redirect: 'error', headers, body, signal: AbortSignal.timeout(15_000) });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Webhook 返回 HTTP ${response.status}${detail ? `：${detail.slice(0, 200)}` : ''}`);
    }
  },
};
