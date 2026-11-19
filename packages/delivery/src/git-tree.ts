import { createHash } from 'node:crypto';

type TreeEntry = { path?: string; mode?: string; sha?: string; type?: string };
type TreeChild = { name: string; mode: string; sha: string; type: string; path: string };

export function treeWithReplacements(entries: TreeEntry[], expectedRoot: string, replacements: ReadonlyMap<string, string>): string {
  const directories = new Map<string, TreeChild[]>();
  const seen = new Set<string>();
  for (const { path, mode, sha, type } of entries) {
    if (!path || !mode || !sha || !/^[a-f0-9]{40}$/.test(sha) || !type || seen.has(path)
      || path.split('/').some(part => !part || part === '.' || part === '..' || part.includes('\0'))
      || !(type === 'tree' ? mode === '040000' : type === 'commit' ? mode === '160000' : type === 'blob' && ['100644', '100755', '120000'].includes(mode))) {
      throw new Error('pr_merge_tree_changed');
    }
    seen.add(path);
    const separator = path.lastIndexOf('/');
    const parent = separator < 0 ? '' : path.slice(0, separator);
    const children = directories.get(parent) ?? [];
    children.push({ name: path.slice(separator + 1), mode, sha, type, path });
    directories.set(parent, children);
  }
  const pending = new Set(replacements.keys());
  const processed = new Set<string>();
  const visit = (directory: string, expected: string): string => {
    processed.add(directory);
    const children = directories.get(directory) ?? [];
    children.sort((left, right) => Buffer.compare(
      Buffer.from(left.type === 'tree' ? `${left.name}/` : left.name),
      Buffer.from(right.type === 'tree' ? `${right.name}/` : right.name),
    ));
    const original: Buffer[] = [], modified: Buffer[] = [];
    for (const child of children) {
      const prefix = Buffer.from(`${child.type === 'tree' ? '40000' : child.mode} ${child.name}\0`);
      let next = child.sha;
      if (child.type === 'tree') next = visit(child.path, child.sha);
      else if (replacements.has(child.path)) {
        next = replacements.get(child.path)!;
        if (child.mode !== '100644' || !/^[a-f0-9]{40}$/.test(next)) throw new Error('pr_merge_tree_changed');
        pending.delete(child.path);
      }
      original.push(prefix, Buffer.from(child.sha, 'hex'));
      modified.push(prefix, Buffer.from(next, 'hex'));
    }
    const hash = (parts: Buffer[]) => {
      const body = Buffer.concat(parts);
      return createHash('sha1').update(`tree ${body.length}\0`).update(body).digest('hex');
    };
    if (hash(original) !== expected) throw new Error('pr_merge_tree_changed');
    return hash(modified);
  };
  const result = visit('', expectedRoot);
  if (pending.size || [...directories.keys()].some(path => !processed.has(path))) throw new Error('pr_merge_tree_changed');
  return result;
}
