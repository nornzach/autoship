import { spawn } from 'node:child_process';

export interface ProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  input?: string;
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
}

export interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

const keep = 512 * 1024;

export function run(command: string, args: string[], options: ProcessOptions = {}): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false, aborted = false;
    const partial = { stdout: '', stderr: '' };
    const feed = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (stream === 'stdout') stdout = (stdout + text).slice(-keep); else stderr = (stderr + text).slice(-keep);
      if (!options.onLine) return;
      partial[stream] += text;
      let index;
      while ((index = partial[stream].indexOf('\n')) >= 0) {
        const line = partial[stream].slice(0, index);
        partial[stream] = partial[stream].slice(index + 1);
        if (line) options.onLine(line, stream);
      }
    };
    child.stdout.on('data', chunk => feed('stdout', chunk));
    child.stderr.on('data', chunk => feed('stderr', chunk));
    const kill = () => { if (child.exitCode === null) child.kill('SIGTERM'); setTimeout(() => child.exitCode === null && child.kill('SIGKILL'), 5000).unref(); };
    const timer = options.timeoutMs ? setTimeout(() => { timedOut = true; kill(); }, options.timeoutMs) : null;
    const onAbort = () => { aborted = true; kill(); };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    child.on('error', reject);
    child.on('close', code => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      for (const stream of ['stdout', 'stderr'] as const) if (partial[stream] && options.onLine) options.onLine(partial[stream], stream);
      resolve({ code, stdout, stderr, timedOut, aborted });
    });
    child.stdin.end(options.input ?? '');
  });
}

export async function output(command: string, args: string[], options: ProcessOptions = {}) {
  const result = await run(command, args, options);
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().split('\n').slice(-6).join('\n');
    throw new Error(`${command} ${args[0] ?? ''} 失败${detail ? `：${detail}` : ''}`);
  }
  return result.stdout.trim();
}

export function tail(text: string, bytes = 8000) {
  return text.length > bytes ? `…${text.slice(-bytes)}` : text;
}
