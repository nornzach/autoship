import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { feishu } from '../apps/server/src/channels/feishu.js';
import { webhook } from '../apps/server/src/channels/webhook.js';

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

test('generic webhook posts structured JSON and signs payload when secret is set', async () => {
  const received: { body: string; signature: string | undefined }[] = [];
  let status = 200;
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      received.push({ body, signature: request.headers['x-autoship-signature'] as string | undefined });
      response.statusCode = status;
      response.end(status === 200 ? 'ok' : 'bad');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  const notice = { title: 'autoship · demo · 需要你', tone: 'amber' as const, markdown: '请确认', link: { label: '打开', url: 'http://127.0.0.1/runs/1' } };
  try {
    await webhook.send({ url, secret: '' }, notice);
    assert.equal(received[0]!.signature, undefined);
    assert.equal(JSON.parse(received[0]!.body).title, notice.title);

    await webhook.send({ url, secret: 'top-secret' }, notice);
    const expected = `sha256=${createHmac('sha256', 'top-secret').update(received[1]!.body).digest('hex')}`;
    assert.equal(received[1]!.signature, expected);

    status = 500;
    await assert.rejects(webhook.send({ url, secret: '' }, notice), /HTTP 500/);
  } finally {
    server.close();
  }
});
