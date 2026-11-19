import { readFile, writeFile, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
const request = JSON.parse(await readFile('/input/request.json', 'utf8'));
if (!['src/sum.mjs', 'src/greet.mjs'].includes(request.path)) throw new Error('scope_denied');
const dir = await lstat('/workspace/src');
const file = await lstat(`/workspace/${request.path}`);
if (!dir.isDirectory() || dir.isSymbolicLink() || !file.isFile() || file.isSymbolicLink()) throw new Error('symlink_denied');
await writeFile(`/workspace/${request.path}`, request.content, { flag: constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW });
console.log(JSON.stringify({ status: 'patch_applied', path: request.path }));
