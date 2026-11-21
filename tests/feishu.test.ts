import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { feishu } from '../apps/server/src/channels/feishu.js';

test('feishu answers rejections with HTTP 200, so the adapter checks the return code', async () => {
  const replies = [{ code: 0, msg: 'success' }, { code: 19021, msg: 'sign match fail or timestamp is not within one hour from current time' }, { StatusCode: 0 }];
  const received: any[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => { received.push(JSON.parse(body)); response.end(JSON.stringify(replies[received.length - 1])); });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const webhook = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  const notice = { title: 'autoship · calc · 已完成', tone: 'green' as const, markdown: '**done**', link: { label: '打开', url: 'http://127.0.0.1/runs/x' } };
  try {
    await feishu.send({ webhook }, notice);
    await assert.rejects(feishu.send({ webhook }, notice), /签名校验/);
    await feishu.send({ webhook }, notice);
    assert.equal(received[0].msg_type, 'interactive');
    assert.equal(received[0].card.header.title.content, notice.title);
  } finally {
    server.close();
  }
});
