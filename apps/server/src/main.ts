import { access } from 'node:fs/promises';
import path from 'node:path';
import cookie from '@fastify/cookie';
import staticFiles from '@fastify/static';
import Fastify from 'fastify';
import { registerApi } from './api.js';
import { config } from './config.js';
import { connect } from './db.js';
import { dockerAvailable, removeStaleContainers } from './docker.js';
import { activeRuns, stopRun, waitAllRuns } from './flow.js';
import { registerGateway } from './gateway.js';
import { loadKey } from './secrets.js';
import { startWorker, stopWorker } from './worker.js';

await loadKey();
await connect();

// 单进程承载 API 与执行：后台异步失败记日志，不连带全站退出
process.on('unhandledRejection', reason => {
  console.error('未处理的异步错误（服务继续运行）：', reason);
});

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'warn' }, bodyLimit: 20 * 1024 * 1024 });
await app.register(cookie);
registerGateway(app);
registerApi(app);

const hasWeb = await access(path.join(config.webDist, 'index.html')).then(() => true, () => false);
if (hasWeb) {
  await app.register(staticFiles, { root: config.webDist });
  app.setNotFoundHandler((request, reply) => request.url.startsWith('/api/') || request.url.startsWith('/gateway/')
    ? reply.code(404).send({ error: '接口不存在' })
    : reply.sendFile('index.html'));
}

await app.listen({ host: config.host, port: config.port });
await startWorker();
console.log(`autoship 已启动：http://${config.host}:${config.port}（数据目录 ${config.home}）`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    stopWorker();
    for (const runId of activeRuns()) stopRun(runId);
    const force = setTimeout(() => process.exit(0), 10_000);
    force.unref();
    void (async () => {
      await waitAllRuns(8000);
      if (await dockerAvailable().catch(() => false)) await removeStaleContainers().catch(() => undefined);
      process.exit(0);
    })();
  });
}
