import { Buffer } from 'node:buffer';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, readdir, readlink, realpath, symlink } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { extract, pack, type Header } from 'tar-stream';
import { isRepositorySourcePath } from '../../contracts/src/profile.js';

export type RepositoryFileMode = '100644' | '100755' | '120000';
export interface RepositoryEntry { path: string; mode: RepositoryFileMode; content: Buffer }

type FileItem = { path: string; type: 'file'; mode: '100644' | '100755'; size: number; body: Readable };
type LinkItem = { path: string; type: 'symlink'; target: string };
type Item = FileItem | LinkItem | { path: string; type: 'directory' };
type TreeNode = { type: Item['type']; explicit: boolean; target?: string };

const chunkSize = 64 * 1024;

function fail(code = 'repository_archive_invalid'): never { throw new Error(code); }
function archiveError(error: unknown): Error {
  return error instanceof Error && /^repository_[a-z_]+$/.test(error.message)
    ? error : new Error('repository_archive_invalid', { cause: error });
}
function utf8(buffer: Buffer, code = 'repository_path_invalid'): string {
  const text = buffer.toString('utf8');
  if (!Buffer.from(text).equals(buffer) || text.includes('\0')) fail(code);
  return text;
}
function isGitPart(part: string): boolean { return part.toLowerCase() === '.git'; }
export function validRepositoryPath(value: string): boolean {
  return typeof value === 'string' && isRepositorySourcePath(value) && !path.win32.isAbsolute(value);
}
function checkPath(value: string): void {
  if (!validRepositoryPath(value) || Buffer.from(value).toString('utf8') !== value) fail('repository_path_invalid');
  if (process.platform === 'win32' && /[\\:]/.test(value)) fail('repository_path_invalid');
}
function checkTarget(target: string): void {
  if (!target || target.includes('\0') || Buffer.from(target).toString('utf8') !== target) fail('repository_link_invalid');
  if (path.posix.isAbsolute(target) || path.win32.isAbsolute(target)) fail('repository_link_escape');
  if (process.platform === 'win32' && /[\\:]/.test(target)) fail('repository_link_invalid');
  if (target.split('/').some(isGitPart)) fail('repository_link_escape');
}

class RepositoryTree {
  readonly nodes = new Map<string, TreeNode>();

  add(item: Item): void {
    checkPath(item.path);
    const parts = item.path.split('/');
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/');
      const node = this.nodes.get(parent);
      if (node && node.type !== 'directory') fail('repository_path_conflict');
      if (!node) this.nodes.set(parent, { type: 'directory', explicit: false });
    }
    const previous = this.nodes.get(item.path);
    if (previous) {
      if (previous.type !== item.type) fail('repository_path_conflict');
      if (previous.explicit) fail('repository_path_duplicate');
    }
    if (item.type === 'symlink') checkTarget(item.target);
    this.nodes.set(item.path, {
      type: item.type, explicit: true, ...(item.type === 'symlink' ? { target: item.target } : {}),
    });
  }

  validateLinks(): Map<string, string> {
    const resolved = new Map<string, string>();
    type Frame = { key: string; parts: string[]; index: number; location: string[] };
    const frame = (key: string): Frame => ({
      key, parts: this.nodes.get(key)!.target!.split('/'), index: 0, location: key.split('/').slice(0, -1),
    });
    for (const [name, node] of this.nodes) {
      if (node.type !== 'symlink' || resolved.has(name)) continue;
      const stack = [frame(name)];
      const active = new Set([name]);
      while (stack.length) {
        const current = stack[stack.length - 1]!;
        if (current.index === current.parts.length) {
          const destination = current.location.join('/');
          resolved.set(current.key, destination);
          active.delete(current.key);
          stack.pop();
          if (stack.length) stack[stack.length - 1]!.location = [...current.location];
          continue;
        }
        if (current.location.length && this.nodes.get(current.location.join('/'))?.type !== 'directory') {
          fail('repository_link_invalid');
        }
        const part = current.parts[current.index++]!;
        if (!part || part === '.') continue;
        if (part === '..') {
          if (!current.location.length) fail('repository_link_escape');
          current.location.pop();
          continue;
        }
        const candidate = [...current.location, part].join('/');
        const next = this.nodes.get(candidate);
        if (!next) fail('repository_link_invalid');
        if (next.type !== 'symlink') {
          current.location.push(part);
        } else if (active.has(candidate)) {
          fail('repository_link_cycle');
        } else if (resolved.has(candidate)) {
          const destination = resolved.get(candidate)!;
          current.location = destination ? destination.split('/') : [];
        } else {
          active.add(candidate);
          stack.push(frame(candidate));
        }
      }
    }
    return resolved;
  }
}

function fileMode(header: Header): '100644' | '100755' {
  if (header.mode === 0o644) return '100644';
  if (header.mode === 0o755) return '100755';
  return fail();
}
function contentStream(source: AsyncIterable<unknown>, size: number): { body: Readable; consumed: () => boolean } {
  let complete = false;
  const body = Readable.from((async function* () {
    let read = 0;
    for await (const value of source) {
      if (!(value instanceof Uint8Array)) fail();
      read += value.byteLength;
      if (read > size) fail();
      yield value;
    }
    if (read !== size) fail();
    complete = true;
  })(), { objectMode: false, highWaterMark: chunkSize });
  body.on('error', () => undefined);
  return { body, consumed: () => complete && body.readableEnded };
}
async function drain(source: AsyncIterable<unknown>): Promise<void> {
  for await (const value of source) if (!(value instanceof Uint8Array)) fail();
}

async function* decodeItems(source: AsyncIterable<Uint8Array>): AsyncGenerator<Item> {
  const parser = extract();
  const input = Readable.from(source, { objectMode: false, highWaterMark: chunkSize });
  const tree = new RepositoryTree();
  const feeding = pipeline(input, parser);
  void feeding.catch(() => undefined);
  let current: Readable | undefined;
  try {
    for await (const entry of parser) {
      const header: Header = entry.header;
      if (!Number.isSafeInteger(header.size) || header.size < 0
        || !Number.isSafeInteger(header.mode) || header.mode < 0 || header.mode > 0o7777
        || !Number.isSafeInteger(header.uid) || header.uid < 0
        || !Number.isSafeInteger(header.gid) || header.gid < 0
        || !Number.isFinite(header.mtime?.getTime())) fail();
      if (header.type !== 'symlink' && header.linkname) fail();
      let item: Item;
      if (header.type === 'directory') {
        if (header.size !== 0) fail();
        const name = header.name.endsWith('/') ? header.name.slice(0, -1) : header.name;
        item = { path: name, type: 'directory' };
      } else if (header.type === 'symlink') {
        if (header.size !== 0 || typeof header.linkname !== 'string') fail();
        item = { path: header.name, type: 'symlink', target: header.linkname };
      } else if (header.type === 'file') {
        const content = contentStream(entry, header.size);
        current = content.body;
        item = { path: header.name, type: 'file', mode: fileMode(header), size: header.size, body: current };
        tree.add(item);
        yield item;
        if (!content.consumed()) fail('repository_entry_unread');
        current = undefined;
        continue;
      } else fail();
      tree.add(item);
      await drain(entry);
      yield item;
    }
    await feeding;
    tree.validateLinks();
  } catch (error) {
    throw archiveError(error);
  } finally {
    current?.destroy();
    input.destroy();
    parser.destroy();
  }
}

async function* encodeItems(items: AsyncIterable<Item>): AsyncGenerator<Buffer> {
  const output = pack();
  const tree = new RepositoryTree();
  let wake: (() => void) | undefined;
  let error: unknown;
  let current: Readable | undefined;
  const notify = () => { wake?.(); wake = undefined; };
  output.on('readable', notify);
  output.on('error', reason => { error = reason; notify(); });
  try {
    for await (const item of items) {
      tree.add(item);
      const header: Partial<Header> & { name: string } = { name: item.path, uid: 1000, gid: 1000, mtime: new Date(0), type: item.type };
      if (item.type === 'file') {
        if (!Number.isSafeInteger(item.size) || item.size < 0) fail();
        header.mode = item.mode === '100755' ? 0o755 : 0o644;
        header.size = item.size;
        current = item.body;
      } else {
        header.mode = item.type === 'directory' ? 0o755 : 0o777;
        header.size = 0;
        if (item.type === 'symlink') header.linkname = item.target;
        current = Readable.from([], { objectMode: false });
      }
      let done = false;
      const sink = output.entry(header);
      const writing = pipeline(current, sink).then(
        () => { done = true; notify(); },
        reason => { error = reason; done = true; notify(); },
      );
      while (true) {
        if (error) throw error;
        const chunk: unknown = output.read();
        if (chunk !== null) {
          if (!Buffer.isBuffer(chunk)) fail();
          yield chunk;
          continue;
        }
        if (done) break;
        await new Promise<void>(resolve => { wake = resolve; });
      }
      await writing;
      current = undefined;
    }
    tree.validateLinks();
    output.finalize();
    for await (const chunk of output) {
      if (!Buffer.isBuffer(chunk)) fail();
      yield chunk;
    }
  } catch (reason) {
    throw archiveError(reason);
  } finally {
    current?.destroy();
    output.destroy();
  }
}
function archive(items: AsyncIterable<Item>): Readable {
  return Readable.from(encodeItems(items), { objectMode: false, highWaterMark: chunkSize });
}

export function archiveEntries(entries: AsyncIterable<RepositoryEntry>): Readable {
  return archive((async function* () {
    for await (const entry of entries) {
      checkPath(entry.path);
      if (!Buffer.isBuffer(entry.content)) fail();
      if (entry.mode === '120000') {
        yield { path: entry.path, type: 'symlink', target: utf8(entry.content, 'repository_link_invalid') };
      } else {
        if (entry.mode !== '100644' && entry.mode !== '100755') fail();
        yield {
          path: entry.path, type: 'file', mode: entry.mode, size: entry.content.length,
          body: Readable.from([entry.content], { objectMode: false }),
        };
      }
    }
  })());
}

export async function readArchive(
  source: AsyncIterable<Uint8Array>,
  visit: (entry: { path: string; mode: RepositoryFileMode; size: number }, stream: Readable) => Promise<void>,
): Promise<void> {
  for await (const item of decodeItems(source)) {
    if (item.type === 'directory') continue;
    if (item.type === 'file') {
      await visit({ path: item.path, mode: item.mode, size: item.size }, item.body);
    } else {
      const buffer = Buffer.from(item.target);
      const content = contentStream(Readable.from([buffer], { objectMode: false }), buffer.length);
      try {
        await visit({ path: item.path, mode: '120000', size: buffer.length }, content.body);
        if (!content.consumed()) fail('repository_entry_unread');
      } finally { content.body.destroy(); }
    }
  }
}

function sameNode(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode;
}
function sameFile(left: Stats, right: Stats): boolean {
  return sameNode(left, right) && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}
async function directoryStat(directory: string): Promise<Stats> {
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail('repository_path_invalid');
  return stat;
}
async function checkAncestors(directory: string): Promise<void> {
  const root = path.parse(directory).root;
  let current = root;
  await directoryStat(current);
  for (const part of directory.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    await directoryStat(current);
  }
}
async function prepareDirectory(directory: string): Promise<string> {
  const absolute = path.resolve(directory);
  await checkAncestors(path.dirname(absolute));
  try { await mkdir(absolute, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  await directoryStat(absolute);
  if ((await readdir(absolute)).length) fail('repository_directory_not_empty');
  return realpath(absolute);
}

// Callers must supply credential-free, exclusively held roots; portable Node fs has no openat primitive.
export async function extractArchive(source: AsyncIterable<Uint8Array>, directory: string): Promise<void> {
  try {
    const root = await prepareDirectory(directory);
    const directories = new Map<string, Stats>([['', await directoryStat(root)]]);
    const physicalNames = new Map<string, string>([[root, '']]);
    const links: LinkItem[] = [];
    const ensureDirectory = async (name: string) => {
      let current = '';
      for (const part of ['', ...name.split('/').filter(Boolean)]) {
        current = current ? `${current}/${part}` : part;
        const absolute = path.join(root, current);
        if (!directories.has(current)) {
          await mkdir(absolute, { mode: 0o755 });
          const stat = await directoryStat(absolute);
          const physical = await realpath(absolute);
          if (physicalNames.has(physical) && physicalNames.get(physical) !== current) fail('repository_path_conflict');
          physicalNames.set(physical, current);
          directories.set(current, stat);
        }
        if (!sameNode(directories.get(current)!, await directoryStat(absolute))) fail('repository_path_conflict');
      }
    };
    for await (const item of decodeItems(source)) {
      if (item.type === 'directory') { await ensureDirectory(item.path); continue; }
      await ensureDirectory(path.posix.dirname(item.path) === '.' ? '' : path.posix.dirname(item.path));
      if (item.type === 'symlink') { links.push(item); continue; }
      const mode = item.mode === '100755' ? 0o755 : 0o644;
      const file = await open(path.join(root, item.path), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
      try {
        for await (const chunk of item.body) await file.writeFile(chunk as Uint8Array);
        await file.chmod(mode);
      } finally { await file.close(); }
    }
    for (const link of links) {
      await ensureDirectory(path.posix.dirname(link.path) === '.' ? '' : path.posix.dirname(link.path));
      await symlink(link.target, path.join(root, link.path));
    }
    for (const link of links) {
      const resolved = await realpath(path.join(root, link.path));
      const relative = path.relative(root, resolved);
      if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) fail('repository_link_escape');
    }
  } catch (error) { throw archiveError(error); }
}

async function* directoryItems(directory: string): AsyncGenerator<Item> {
  const root = path.resolve(directory);
  await checkAncestors(root);
  async function* walk(name: string, expected: Stats): AsyncGenerator<Item> {
    const absolute = path.join(root, name);
    if (!sameNode(expected, await directoryStat(absolute))) fail('repository_file_changed');
    const names = (await readdir(absolute, { encoding: 'buffer' })).sort(Buffer.compare);
    for (const buffer of names) {
      if (!sameNode(expected, await directoryStat(absolute))) fail('repository_file_changed');
      const child = name ? `${name}/${utf8(buffer)}` : utf8(buffer);
      checkPath(child);
      const location = path.join(root, child);
      const stat = await lstat(location);
      if (stat.isDirectory()) {
        yield { path: child, type: 'directory' };
        yield* walk(child, stat);
      } else if (stat.isSymbolicLink()) {
        const target = utf8(await readlink(location, { encoding: 'buffer' }), 'repository_link_invalid');
        if (!sameFile(stat, await lstat(location))) fail('repository_file_changed');
        yield { path: child, type: 'symlink', target };
      } else if (stat.isFile()) {
        const body = Readable.from((async function* () {
          const file = await open(location, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            if (!sameFile(stat, await file.stat())) fail('repository_file_changed');
            while (true) {
              const buffer = Buffer.allocUnsafe(chunkSize);
              const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
              if (!bytesRead) break;
              yield buffer.subarray(0, bytesRead);
            }
            if (!sameFile(stat, await file.stat()) || !sameFile(stat, await lstat(location))) fail('repository_file_changed');
          } finally { await file.close(); }
        })(), { objectMode: false, highWaterMark: chunkSize });
        body.on('error', () => undefined);
        yield { path: child, type: 'file', mode: stat.mode & 0o111 ? '100755' : '100644', size: stat.size, body };
      } else fail('repository_node_invalid');
    }
    if (!sameFile(expected, await directoryStat(absolute))) fail('repository_file_changed');
  }
  yield* walk('', await directoryStat(root));
}
export function archiveDirectory(directory: string): Readable { return archive(directoryItems(directory)); }

export async function archiveTextFiles(source: AsyncIterable<Uint8Array>): Promise<Record<string, string>> {
  const files: Record<string, string> = Object.create(null) as Record<string, string>;
  await readArchive(source, async (entry, stream) => {
    if (entry.mode === '120000') { await drain(stream); return; }
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let parts: string[] = [];
    let text = true;
    for await (const chunk of stream) {
      if (!text) continue;
      try {
        const part = decoder.decode(chunk as Uint8Array, { stream: true });
        if (part.includes('\0')) { text = false; parts = []; }
        else parts.push(part);
      } catch { text = false; parts = []; }
    }
    if (text) {
      try { parts.push(decoder.decode()); }
      catch { text = false; }
    }
    if (text) files[entry.path] = parts.join('');
  });
  return files;
}

export function replaceArchiveFiles(source: AsyncIterable<Uint8Array>, files: Readonly<Record<string, string>>): Readable {
  return archive((async function* () {
    const pending = new Map<string, string>();
    for (const [name, text] of Object.entries(files)) {
      checkPath(name);
      if (typeof text !== 'string' || Buffer.from(text).toString('utf8') !== text) fail('repository_text_invalid');
      pending.set(name, text);
    }
    for await (const item of decodeItems(source)) {
      if (!pending.has(item.path)) { yield item; continue; }
      if (item.type === 'symlink') fail('repository_symlink_replace');
      if (item.type !== 'file') fail('repository_path_conflict');
      await drain(item.body);
      const content = Buffer.from(pending.get(item.path)!);
      pending.delete(item.path);
      yield { ...item, size: content.length, body: Readable.from([content], { objectMode: false }) };
    }
    for (const [name, text] of [...pending].sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)))) {
      const content = Buffer.from(text);
      yield { path: name, type: 'file', mode: '100644', size: content.length, body: Readable.from([content], { objectMode: false }) };
    }
  })());
}
