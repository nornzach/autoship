import { spawn } from 'node:child_process';

export interface ProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  input?: string;
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
  fullStdout?: boolean;
}

export interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  idleTimedOut: boolean;
  aborted: boolean;
}

const keep = 512 * 1024;

export function run(command: string, args: string[], options: ProcessOptions = {}): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    options.signal?.throwIfAborted();
    const group = process.platform !== 'win32' && Boolean(options.signal || options.timeoutMs || options.idleTimeoutMs);
    const child = spawn(command, args, { cwd: options.cwd, env: options.env ?? process.env, detached: group, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false, idleTimedOut = false, aborted = false;
    const partial = { stdout: '', stderr: '' };
    let force: NodeJS.Timeout | undefined;
    let idleTimer: NodeJS.Timeout | null = null;
    const kill = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      if (group) {
        try { process.kill(-child.pid, signal); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      } else child.kill(signal);
    };
    const stop = () => {
      if (force) return;
      kill('SIGTERM');
      force = setTimeout(() => kill('SIGKILL'), 5000).unref();
    };
    const resetIdle = () => {
      if (!options.idleTimeoutMs || timedOut || aborted) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => { timedOut = true; idleTimedOut = true; stop(); }, options.idleTimeoutMs).unref();
    };
    const feed = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
      resetIdle();
      const text = chunk.toString('utf8');
      if (stream === 'stdout') stdout = options.fullStdout ? stdout + text : (stdout + text).slice(-keep); else stderr = (stderr + text).slice(-keep);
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
    const timer = options.timeoutMs ? setTimeout(() => { timedOut = true; stop(); }, options.timeoutMs).unref() : null;
    resetIdle();
    const onAbort = () => { aborted = true; stop(); };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    child.on('error', reject);
    child.on('close', code => {
      if (timer) clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      if (force) {
        clearTimeout(force);
        if (group) kill('SIGKILL');
      }
      options.signal?.removeEventListener('abort', onAbort);
      for (const stream of ['stdout', 'stderr'] as const) if (partial[stream] && options.onLine) options.onLine(partial[stream], stream);
      resolve({ code, stdout, stderr, timedOut, idleTimedOut, aborted });
    });
    child.stdin.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE' && error.code !== 'ECONNRESET') reject(error); });
    child.stdin.end(options.input ?? '');
  });
}

export async function output(command: string, args: string[], options: ProcessOptions = {}) {
  const result = await run(command, args, options);
  options.signal?.throwIfAborted();
  if (result.timedOut) throw new Error(result.idleTimedOut ? `${command} ${args[0] ?? ''} 长时间无输出，已中止` : `${command} ${args[0] ?? ''} 超时`);
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().split('\n').slice(-6).join('\n');
    throw new Error(`${command} ${args[0] ?? ''} 失败${detail ? `：${detail}` : ''}`);
  }
  return options.fullStdout ? result.stdout : result.stdout.trim();
}

export function tail(text: string, bytes = 8000) {
  return text.length > bytes ? `…${text.slice(-bytes)}` : text;
}
