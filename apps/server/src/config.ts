import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const home = path.resolve(process.env.AUTOSHIP_HOME ?? path.join(os.homedir(), '.autoship'));

export const config = {
  home,
  reposDir: path.join(home, 'repos'),
  runsDir: path.join(home, 'runs'),
  agentsDir: path.join(home, 'agents'),
  keyFile: path.join(home, 'secret.key'),
  databaseUrl: process.env.DATABASE_URL ?? 'mysql://root@127.0.0.1:3306/autoship',
  host: process.env.HOST ?? '127.0.0.1',
  port: Number(process.env.PORT ?? 4100),
  webDist: path.resolve(process.env.AUTOSHIP_WEB_DIST ?? 'dist/web'),
  dockerNetwork: process.env.AUTOSHIP_DOCKER_NETWORK?.trim() || null,
  workerId: `${os.hostname()}:${process.pid}`,
  instance: createHash('sha256').update(home).digest('hex').slice(0, 8),
};
