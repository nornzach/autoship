import path from 'node:path';
import { adapters } from './agents.js';
import { config } from './config.js';
import { output, run } from './process.js';

export const workbenchImage = 'autoship/workbench:latest';
const contextDir = path.resolve('images/workbench');

export async function dockerAvailable() {
  try {
    await output('docker', ['version', '--format', '{{.Server.Version}}'], { timeoutMs: 10_000 });
    return true;
  } catch {
    return false;
  }
}

export async function imageExists(image: string) {
  const result = await run('docker', ['image', 'inspect', '--format', '{{.Id}}', image], { timeoutMs: 15_000 }).catch(() => null);
  return result?.code === 0;
}

export async function buildWorkbench(log: (text: string) => void) {
  const result = await run('docker', ['build', '-t', workbenchImage,
    '--build-arg', `PI_VERSION=${adapters.pi.version}`, '--build-arg', `CLAUDE_CODE_VERSION=${adapters['claude-code'].version}`, contextDir],
  { timeoutMs: 30 * 60_000, onLine: line => log(`${line}\n`) });
  if (result.code !== 0) throw new Error('镜像构建失败，详见日志');
}

export async function removeContainer(name: string) {
  await run('docker', ['rm', '-f', name], { timeoutMs: 30_000 }).catch(() => undefined);
}

export const instanceLabel = `autoship.instance=${config.instance}`;

export async function removeStaleContainers() {
  const result = await run('docker', ['ps', '-aq', '--filter', `label=${instanceLabel}`], { timeoutMs: 15_000 }).catch(() => null);
  const ids = result?.stdout.split('\n').map(id => id.trim()).filter(Boolean) ?? [];
  if (ids.length) await run('docker', ['rm', '-f', ...ids], { timeoutMs: 60_000 });
}

export function containerUrl(url: string) {
  const parsed = new URL(url);
  if (['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) parsed.hostname = 'host.docker.internal';
  return parsed.toString().replace(/\/$/, '');
}
