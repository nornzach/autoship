import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, lstat, readFile, readlink, realpath, rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { ArtifactRef } from '../../contracts/src/artifact.js';
import path from 'node:path';
import { tmpdir } from 'node:os';
import type { Pool } from 'mysql2/promise';
import { readCredential } from '../../store/src/credentials.js';
import { readArtifact, writeArtifact } from '../../store/src/artifact-store.js';
import { archiveEntries, replaceArchiveFiles, validRepositoryPath, type RepositoryEntry, type RepositoryFileMode } from './repository-archive.js';
import { digest } from './models.js';

export async function repositoryOverlay(pool: Pool, source: ArtifactRef, files: Readonly<Record<string, string>>,
  projectId: string, signal: AbortSignal): Promise<ArtifactRef> {
  const archive = replaceArchiveFiles(readArtifact(pool, source, { signal }), files);
  return writeArtifact(pool, archive, { projectId, signal });
}

export async function withRepositoryArchive<T>(pool: Pool, source: ArtifactRef, signal: AbortSignal,
  operation: (filename: string) => Promise<T>): Promise<T> {
  const root = process.env.AUTOSHIP_REPOSITORY_TMP ?? path.join(tmpdir(), 'autoship-repositories');
  await mkdir(root, { recursive: true, mode: 0o700 });
  if ((await lstat(root)).isSymbolicLink()) throw new Error('repository_path_invalid');
  const directory = await mkdtemp(path.join(await realpath(root), 'artifact-'));
  try {
    const filename = path.join(directory, 'source.tar');
    await pipeline(readArtifact(pool, source, { signal }), createWriteStream(filename, { flags: 'wx', mode: 0o600 }), { signal });
    signal.throwIfAborted();
    return await operation(filename);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

function gitEnvironment(token?: string): NodeJS.ProcessEnv {
  const configuration: [string, string][] = [
    ['core.hooksPath', '/dev/null'], ['core.autocrlf', 'false'], ['core.symlinks', 'true'],
    ['protocol.allow', 'never'], ['protocol.https.allow', 'always'], ['http.followRedirects', 'false'],
  ];
  if (token) configuration.push(['http.https://github.com/.extraheader', `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`]);
  return { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8',
    HOME: '/nonexistent', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_LFS_SKIP_SMUDGE: '1', GIT_CONFIG_COUNT: String(configuration.length),
    ...Object.fromEntries(configuration.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])),
  };
}

async function* gitOutput(directory: string, args: string[], signal: AbortSignal, env = gitEnvironment()): AsyncGenerator<Buffer> {
  signal.throwIfAborted();
  const child = spawn('git', ['-C', directory, ...args], { env, signal, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.resume();
  const completed = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('repository_git_operation_failed')));
  });
  void completed.catch(() => undefined);
  try {
    for await (const chunk of child.stdout) { signal.throwIfAborted(); yield Buffer.from(chunk); }
    await completed;
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
  }
}

async function gitText(directory: string, args: string[], signal: AbortSignal, env = gitEnvironment()): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of gitOutput(directory, args, signal, env)) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function* trackedFiles(directory: string, signal: AbortSignal, prefix = ''): AsyncGenerator<{ path: string; directory: string; relative: string; mode: RepositoryFileMode; sha: string }> {
  let pending = Buffer.alloc(0);
  for await (const chunk of gitOutput(directory, ['ls-files', '--stage', '-z'], signal)) {
    pending = Buffer.concat([pending, chunk]);
    for (let end; (end = pending.indexOf(0)) !== -1;) {
      const raw = pending.subarray(0, end); pending = pending.subarray(end + 1);
      const tab = raw.indexOf(9), metadata = raw.subarray(0, tab).toString('ascii');
      const match = /^(100644|100755|120000|160000) ([a-f0-9]{40}) 0$/.exec(metadata);
      const pathBytes = raw.subarray(tab + 1), relative = pathBytes.toString('utf8');
      if (tab < 0 || !match || !Buffer.from(relative).equals(pathBytes) || !validRepositoryPath(relative)) throw new Error('repository_checkout_invalid');
      const file = prefix + relative;
      if (!validRepositoryPath(file)) throw new Error('repository_path_invalid');
      if (match[1] === '160000') {
        const module = path.join(directory, relative);
        if ((await lstat(module)).isSymbolicLink() || await gitText(module, ['rev-parse', 'HEAD'], signal) !== match[2]) throw new Error('repository_submodule_incomplete');
        yield* trackedFiles(module, signal, `${file}/`);
      } else yield { path: file, directory, relative, mode: match[1] as RepositoryFileMode, sha: match[2]! };
    }
  }
  if (pending.length) throw new Error('repository_checkout_invalid');
}

export async function snapshotCheckout(pool: Pool, directory: string, projectId: string | null, signal: AbortSignal) {
  const baseSha = await gitText(directory, ['rev-parse', 'HEAD'], signal);
  const baseTree = await gitText(directory, ['rev-parse', 'HEAD^{tree}'], signal);
  if (!/^[a-f0-9]{40}$/.test(baseSha) || !/^[a-f0-9]{40}$/.test(baseTree)) throw new Error('repository_revision_invalid');
  const files: Record<string, string> = Object.create(null), blobShas: Record<string, string> = Object.create(null);
  const fileModes: Record<string, RepositoryFileMode> = Object.create(null);
  const entries: [string, string][] = [];
  let totalBytes = 0;
  async function* source(): AsyncGenerator<RepositoryEntry> {
    for await (const file of trackedFiles(directory, signal)) {
      signal.throwIfAborted();
      const filename = path.join(file.directory, file.relative), stat = await lstat(filename);
      if (file.mode === '120000' ? !stat.isSymbolicLink() : !stat.isFile() || stat.isSymbolicLink()) throw new Error('repository_checkout_incomplete');
      const content = file.mode === '120000' ? Buffer.from(await readlink(filename)) : await readFile(filename);
      const blob = createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
      if (blob !== file.sha) {
        const pointer = await gitText(file.directory, ['cat-file', 'blob', file.sha], signal);
        const lfs = /^version https:\/\/git-lfs.github.com\/spec\/v1\noid sha256:([a-f0-9]{64})\nsize ([0-9]+)\n?$/.exec(pointer);
        if (!lfs || Number(lfs[2]) !== content.length || createHash('sha256').update(content).digest('hex') !== lfs[1]) throw new Error('repository_checkout_incomplete');
      } else if (file.mode !== '120000' && content.subarray(0, 128).toString().startsWith('version https://git-lfs.github.com/spec/v1\n')) {
        throw new Error('repository_lfs_incomplete');
      }
      const text = content.toString('utf8');
      if (file.mode !== '120000' && !content.includes(0) && Buffer.from(text).equals(content)) files[file.path] = text;
      blobShas[file.path] = file.sha; fileModes[file.path] = file.mode;
      entries.push([file.path, file.sha]); totalBytes += content.length;
      yield { path: file.path, mode: file.mode, content };
    }
  }
  const artifact = await writeArtifact(pool, archiveEntries(source()), { projectId, signal });
  return { baseSha, baseTree, files, blobShas, fileModes, artifact,
    meta: { files: entries.length, totalBytes, digest: digest(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) } };
}

export async function checkoutRepositorySnapshot(pool: Pool, credentialId: string, repository: string, revision: string,
  projectId: string | null, signal: AbortSignal) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || !/^[a-f0-9]{40}$/.test(revision)) throw new Error('repository_revision_invalid');
  const token = (await readCredential(pool, credentialId, 'github')).trim();
  if (!token) throw new Error('github_credential_missing');
  const root = process.env.AUTOSHIP_REPOSITORY_TMP ?? path.join(tmpdir(), 'autoship-repositories');
  await mkdir(root, { recursive: true, mode: 0o700 });
  if ((await lstat(root)).isSymbolicLink()) throw new Error('repository_path_invalid');
  const directory = await mkdtemp(path.join(root, 'checkout-'));
  const env = gitEnvironment(token);
  try {
    await gitText(directory, ['init', '--quiet'], signal, env);
    await gitText(directory, ['remote', 'add', 'origin', `https://github.com/${repository}.git`], signal, env);
    await gitText(directory, ['fetch', '--quiet', '--no-tags', '--depth=1', 'origin', revision], signal, env);
    await gitText(directory, ['checkout', '--quiet', '--detach', revision], signal, env);
    await gitText(directory, ['submodule', 'update', '--init', '--recursive', '--checkout', '--depth', '1'], signal, env);
    await gitText(directory, ['lfs', 'pull', '--include=', '--exclude='], signal, env);
    await gitText(directory, ['submodule', 'foreach', '--quiet', '--recursive', 'git lfs pull --include= --exclude='], signal, env);
    const snapshot = await snapshotCheckout(pool, directory, projectId, signal);
    if (snapshot.baseSha !== revision) throw new Error('repository_revision_changed');
    return snapshot;
  } finally { await rm(directory, { recursive: true, force: true }); }
}
