import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { pack, type Header } from 'tar-stream';
import {
  archiveDirectory, archiveEntries, extractArchive, readArchive, replaceArchiveFiles,
  type RepositoryEntry,
} from '../packages/delivery/src/repository-archive.js';

interface Fingerprint {
  path: string;
  mode: string;
  size: number;
  sha256: string;
  target?: string;
}

const binary = Buffer.from([0x00, 0xff, 0xfe, 0xc3, 0x28, 0x80, 0x61, 0x7f, 0x0d, 0x0a, 0x42]);
const sha256 = (content: Uint8Array) => createHash('sha256').update(content).digest('hex');
const byPath = (left: Fingerprint, right: Fingerprint) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path));

async function temporaryRoot(t: TestContext): Promise<string> {
  // macOS aliases /var to /private/var; the archive checks every physical ancestor.
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'autoship-repository-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function writeSource(root: string, name: string, content: string | Buffer, mode = 0o644): Promise<void> {
  const location = path.join(root, name);
  await mkdir(path.dirname(location), { recursive: true });
  await writeFile(location, content);
  await chmod(location, mode);
}

async function digestStream(source: AsyncIterable<Uint8Array>): Promise<{ size: number; sha256: string }> {
  const hash = createHash('sha256');
  let size = 0;
  // Always reach EOF, including the final next() of generator-backed bodies.
  for await (const chunk of source) {
    size += chunk.byteLength;
    hash.update(chunk);
  }
  return { size, sha256: hash.digest('hex') };
}

async function filesystemManifest(root: string, signal: AbortSignal): Promise<Fingerprint[]> {
  const entries: Fingerprint[] = [];
  async function walk(directory: string): Promise<void> {
    for (const name of await readdir(path.join(root, directory))) {
      const relative = directory ? `${directory}/${name}` : name;
      const location = path.join(root, relative);
      const stat = await lstat(location);
      if (stat.isDirectory()) {
        await walk(relative);
      } else if (stat.isSymbolicLink()) {
        const content = await readlink(location, { encoding: 'buffer' });
        entries.push({ path: relative, mode: '120000', size: content.length, sha256: sha256(content), target: content.toString('utf8') });
      } else {
        assert.ok(stat.isFile(), `unexpected filesystem node: ${relative}`);
        const digest = await digestStream(createReadStream(location, { signal }));
        assert.equal(digest.size, stat.size, relative);
        entries.push({ path: relative, mode: (stat.mode & 0o177777).toString(8), ...digest });
      }
    }
  }
  await walk('');
  return entries.sort(byPath);
}

async function archiveManifest(archive: string, signal: AbortSignal): Promise<Fingerprint[]> {
  const entries: Fingerprint[] = [];
  const input = createReadStream(archive, { signal });
  try {
    await readArchive(input, async (entry, body) => {
      if (entry.mode === '120000') {
        const content = await buffer(body);
        assert.equal(content.length, entry.size, entry.path);
        entries.push({ ...entry, sha256: sha256(content), target: content.toString('utf8') });
      } else {
        const digest = await digestStream(body);
        assert.equal(digest.size, entry.size, entry.path);
        entries.push({ ...entry, ...digest });
      }
    });
  } finally { input.destroy(); }
  return entries.sort(byPath);
}

async function unpack(archive: string, destination: string, signal: AbortSignal): Promise<void> {
  const input = createReadStream(archive, { signal });
  try { await extractArchive(input, destination); }
  finally { input.destroy(); }
}

test('whole-repository round-trip and replacement preserve 2105+ files, >32 MiB binary, modes and links', { timeout: 120_000 }, async t => {
  const root = await temporaryRoot(t);
  const source = path.join(root, 'source');
  const archive = path.join(root, 'source.tar');
  const extracted = path.join(root, 'extracted');
  const replaced = path.join(root, 'replaced.tar');
  const replacementRoot = path.join(root, 'replacement');
  const ordinaryPath = 'src/message.txt';
  const largePath = 'web/静态 资源/深层/large payload.bin';
  const largeSize = 33 * 1024 * 1024 + 17;
  const fillerCount = 2105;

  for (let i = 0; i < fillerCount; i++) {
    await writeSource(source, `vendor/generated/file-${String(i).padStart(4, '0')}.txt`, `vendor file ${i}\n`);
  }
  await writeSource(source, ordinaryPath, 'before\n');
  await writeSource(source, '.github/workflows/check.yml', 'name: repository check\non: push\n');
  await writeSource(source, 'vendor/第三方库/嵌套 资源/payload.bin', binary);
  await writeSource(source, 'web/静态 资源/深层/样式 文件.css', '/* 完整资源 */\nbody { color: green; }\n');
  await writeSource(source, 'bin/run checks.sh', '#!/bin/sh\nexit 0\n', 0o755);
  await writeSource(source, largePath, Buffer.alloc(largeSize, binary));
  await mkdir(path.join(source, 'links'));
  await symlink('../vendor/第三方库/嵌套 资源/payload.bin', path.join(source, 'links/内部 资源'));
  await symlink('./run checks.sh', path.join(source, 'bin/current'));
  await symlink('../web/静态 资源', path.join(source, 'links/resource directory'));

  const before = await filesystemManifest(source, t.signal);
  assert.equal(before.filter(entry => entry.mode !== '120000').length, fillerCount + 6);
  assert.equal(before.filter(entry => entry.mode === '120000').length, 3);
  assert.equal(before.find(entry => entry.path === largePath)?.size, largeSize);
  assert.ok(largeSize > 32 * 1024 * 1024);
  assert.equal(before.find(entry => entry.path === 'bin/run checks.sh')?.mode, '100755');
  assert.ok(binary.includes(0));
  assert.throws(() => new TextDecoder('utf-8', { fatal: true }).decode(binary), TypeError);

  await pipeline(archiveDirectory(source), createWriteStream(archive), { signal: t.signal });
  assert.deepEqual(await archiveManifest(archive, t.signal), before);
  await unpack(archive, extracted, t.signal);
  assert.deepEqual(await filesystemManifest(extracted, t.signal), before);

  const changedText = 'after: 仅此一个普通文件更新\n';
  const input = createReadStream(archive, { signal: t.signal });
  try {
    await pipeline(replaceArchiveFiles(input, { [ordinaryPath]: changedText }), createWriteStream(replaced), { signal: t.signal });
  } finally { input.destroy(); }
  const expected = before.map(entry => entry.path === ordinaryPath
    ? { ...entry, size: Buffer.byteLength(changedText), sha256: sha256(Buffer.from(changedText)) }
    : entry);
  assert.deepEqual(await archiveManifest(replaced, t.signal), expected);
  await unpack(replaced, replacementRoot, t.signal);
  const after = await filesystemManifest(replacementRoot, t.signal);
  assert.deepEqual(after, expected);
  assert.deepEqual(after.filter((entry, index) => entry.sha256 !== before[index]!.sha256).map(entry => entry.path), [ordinaryPath]);
  assert.equal(await readFile(path.join(replacementRoot, ordinaryPath), 'utf8'), changedText);
  assert.deepEqual(await filesystemManifest(source, t.signal), before, 'archiving must not mutate the source tree');
});

test('archiveEntries fully consumes its source and preserves binary, executable and forward relative links', { timeout: 30_000 }, async t => {
  const root = await temporaryRoot(t);
  const archive = path.join(root, 'entries.tar');
  const destination = path.join(root, 'extracted');
  const entries: RepositoryEntry[] = [
    { path: 'links/内部 link', mode: '120000', content: Buffer.from('../vendor/嵌套 资源/data.bin') },
    { path: 'vendor/嵌套 资源/data.bin', mode: '100644', content: Buffer.concat([binary, Buffer.alloc(128 * 1024 + 3, binary)]) },
    { path: 'bin/run checks.sh', mode: '100755', content: Buffer.from('#!/bin/sh\nexit 0\n') },
    { path: '.github/workflows/check.yml', mode: '100644', content: Buffer.from('name: check\n') },
    { path: 'empty file.txt', mode: '100644', content: Buffer.alloc(0) },
  ];
  let exhausted = false;
  async function* source(): AsyncGenerator<RepositoryEntry> {
    for (const entry of entries) yield entry;
    exhausted = true;
  }
  await pipeline(archiveEntries(source()), createWriteStream(archive), { signal: t.signal });
  assert.equal(exhausted, true, 'the entry generator must run past its last yield');
  const expected = entries.map(entry => ({
    path: entry.path, mode: entry.mode, size: entry.content.length, sha256: sha256(entry.content),
    ...(entry.mode === '120000' ? { target: entry.content.toString('utf8') } : {}),
  })).sort(byPath);
  assert.deepEqual(await archiveManifest(archive, t.signal), expected);
  await unpack(archive, destination, t.signal);
  assert.deepEqual(await filesystemManifest(destination, t.signal), expected);
});

interface TarEntry { header: Partial<Header> & { name: string }; content?: Buffer }

async function writeTar(archive: string, entries: readonly TarEntry[], signal: AbortSignal): Promise<void> {
  const output = pack();
  // Drain concurrently with entry callbacks, so a payload above the high-water
  // mark cannot deadlock the producer. Only tar-stream's public API is used.
  const writing = pipeline(output, createWriteStream(archive), { signal });
  const producing = (async () => {
    try {
      for (const { header, content = Buffer.alloc(0) } of entries) {
        await new Promise<void>((resolve, reject) => {
          output.entry({ mode: 0o644, uid: 1000, gid: 1000, mtime: new Date(0), type: 'file', ...header }, content,
            error => error ? reject(error) : resolve());
        });
      }
      output.finalize();
    } catch (error) {
      output.destroy(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  })();
  try { await Promise.all([writing, producing]); }
  finally { output.destroy(); }
}

const hostileArchives: { name: string; entries: TarEntry[]; error: string }[] = [
  {
    name: 'parent traversal', error: 'repository_path_invalid',
    entries: [{ header: { name: '../outside/sentinel.txt' }, content: binary }],
  },
  {
    name: 'nested parent traversal', error: 'repository_path_invalid',
    entries: [{ header: { name: 'nested/../../outside/sentinel.txt' }, content: binary }],
  },
  {
    name: 'relative symlink escape', error: 'repository_link_escape',
    entries: [{ header: { name: 'escape', type: 'symlink', linkname: '../outside' } }],
  },
  {
    name: 'escape through an internal symlink chain', error: 'repository_link_escape',
    entries: [
      { header: { name: 'dir/up', type: 'symlink', linkname: '..' } },
      { header: { name: 'escape', type: 'symlink', linkname: 'dir/up/../outside' } },
    ],
  },
  {
    name: 'symlink used as a parent directory', error: 'repository_path_conflict',
    entries: [
      { header: { name: 'assets/original.bin' }, content: binary },
      { header: { name: 'alias', type: 'symlink', linkname: 'assets' } },
      { header: { name: 'alias/injected.txt' }, content: Buffer.from('must not be written') },
    ],
  },
  {
    name: 'file used as a parent directory', error: 'repository_path_conflict',
    entries: [
      { header: { name: 'parent' }, content: binary },
      { header: { name: 'parent/child.txt' }, content: Buffer.from('must not be written') },
    ],
  },
  {
    name: 'file replacing an implicit parent directory', error: 'repository_path_conflict',
    entries: [
      { header: { name: 'parent/child.txt' }, content: binary },
      { header: { name: 'parent' }, content: Buffer.from('must not replace the directory') },
    ],
  },
];

for (const scenario of hostileArchives) {
  test(`real tar rejects ${scenario.name}`, { timeout: 15_000 }, async t => {
    const root = await temporaryRoot(t);
    const archive = path.join(root, 'hostile.tar');
    const outside = path.join(root, 'outside');
    const destination = path.join(root, 'extracted');
    await writeSource(outside, 'sentinel.txt', 'outside content must not change\n');
    const outsideBefore = await filesystemManifest(outside, t.signal);
    // Materialize the entire tar before either rejecting reader sees it. A
    // validator failure must not leave a lazy producer waiting on consumption.
    await writeTar(archive, scenario.entries, t.signal);
    const expected = new RegExp(`^Error: ${scenario.error}$`);
    await assert.rejects(archiveManifest(archive, t.signal), expected);
    await assert.rejects(unpack(archive, destination, t.signal), expected);
    assert.deepEqual(await filesystemManifest(outside, t.signal), outsideBefore);
    const partial = await filesystemManifest(destination, t.signal);
    assert.ok(partial.every(entry => entry.mode !== '120000'), 'rejected archive must not materialize symlinks');
    assert.ok(partial.every(entry => entry.path !== 'assets/injected.txt' && entry.path !== 'alias/injected.txt'));
  });
}
