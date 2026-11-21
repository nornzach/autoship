import type { ChannelAdapter } from './index.js';

const templates = { green: 'green', amber: 'orange', red: 'red', gray: 'grey' } as const;

const hints: Record<number, string> = {
  19021: '这个机器人开启了签名校验，autoship 不签名：在机器人设置里关掉签名校验',
  19024: '这个机器人设置了自定义关键词：去掉关键词，或者把关键词设成 autoship',
};

export const feishu: ChannelAdapter = {
  async send(config, notice) {
    const card = {
      config: { wide_screen_mode: true },
      header: { template: templates[notice.tone], title: { tag: 'plain_text', content: notice.title } },
      elements: [
        { tag: 'markdown', content: notice.markdown.slice(0, 8000) },
        ...(notice.link ? [{ tag: 'action', actions: [{ tag: 'button', type: 'primary', text: { tag: 'plain_text', content: notice.link.label }, url: notice.link.url }] }] : []),
      ],
    };
    const response = await fetch(config.webhook!, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ msg_type: 'interactive', card }), signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`飞书返回 HTTP ${response.status}：${text.slice(0, 200)}`);
    let payload: { code?: number; msg?: string; StatusCode?: number; StatusMessage?: string } = {};
    try { payload = JSON.parse(text); } catch { throw new Error(`飞书返回的不是 JSON：${text.slice(0, 200)}`); }
    const code = payload.code ?? payload.StatusCode;
    if (code !== 0) throw new Error(hints[code ?? -1] ?? `飞书拒绝了消息（${code ?? '没有返回码'}）：${payload.msg ?? payload.StatusMessage ?? text.slice(0, 200)}`);
  },
};
