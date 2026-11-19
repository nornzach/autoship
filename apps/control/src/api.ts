import { createDatabase } from '../../../packages/store/src/db.js';
import { Store } from '../../../packages/store/src/store.js';
import { createApp } from './app.js';
import { createIntakeQueue } from '../../../packages/queue/src/queue.js';

// API_TOKEN is only the one-time administrator initialization code, never a session.
const setupToken = process.env.API_TOKEN ?? '';
if (setupToken.length < 6) throw new Error('API_TOKEN_must_have_at_least_6_characters');
const port = Number(process.env.API_PORT ?? 4101);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid_api_port');
const pool = createDatabase();
const queue = createIntakeQueue();
const app = createApp(new Store(pool), setupToken, queue);
queue.on('error', () => app.log.warn('queue_unavailable'));
app.addHook('onClose', async () => { await queue.close(); await pool.end(); });
let closing = false;
const close = () => {
  if (closing) return;
  closing = true;
  setTimeout(() => process.exit(1), 10000).unref();
  void app.close().catch(() => { process.exitCode = 1; });
};
process.once('SIGINT', close);
process.once('SIGTERM', close);
try {
  await app.listen({ host: process.env.API_HOST ?? '127.0.0.1', port });
} catch {
  app.log.error('api_start_failed');
  await app.close();
  process.exitCode = 1;
}
