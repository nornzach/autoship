import { execFile } from 'node:child_process';
export async function command(program: string, args: string[], options: { signal?: AbortSignal; timeout?: number } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(program, args, { encoding: 'utf8', timeout: options.timeout ?? 60000, maxBuffer: 262144,
      env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' },
      ...(options.signal ? { signal: options.signal } : {}),
    }, (error, stdout, stderr) => error ? reject(new Error(`command_failed_${program}`, { cause: { code: error.code, stdout, stderr, output: (stdout + stderr).slice(-4000) } })) : resolve(stdout));
  });
}
