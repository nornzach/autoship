import { z } from 'zod';

export const absoluteLocalPath = (value: string) => /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(value);
export const githubRepository = z.string().trim().transform(value => value.replace(/^(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)/i, '').replace(/\/+$/, '').replace(/\.git$/, ''))
  .pipe(z.string().regex(/^(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}$)[\w.-]+$/, '请填写 GitHub 仓库 owner/repo 或仓库克隆地址'));
export const repositoryFile = z.string().refine(value => !absoluteLocalPath(value) && !/[:\\\x00-\x1f\x7f]/.test(value)
  && value.split('/').every(part => !['', '.', '..', '.git', '.autoship'].includes(part.toLowerCase().replace(/[ .]+$/, ''))), '需要工作区内的相对路径');
export const repositoryDirectory = z.union([z.literal('.'), repositoryFile]);
export const gitRef = z.string().refine(value => value !== '@' && !value.startsWith('-') && !value.endsWith('.') && !/[\x00-\x20\x7f~^:?*\[\\]/.test(value)
  && !value.includes('..') && !value.includes('@{') && value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock')), '请填写分支、标签或提交 SHA');
export const imageReference = z.string().trim().regex(/^[a-zA-Z0-9\[][a-zA-Z0-9._/:@\[\]-]*$/, '请填写单个 Docker 镜像名、标签或摘要');
const repository = z.strictObject({
  path: repositoryDirectory, repo: githubRepository.optional(), localPath: z.string().refine(absoluteLocalPath, '请填写服务端的绝对路径').optional(),
  baseBranch: gitRef.optional(), ref: gitRef.optional(), writable: z.boolean().default(false),
}).refine(entry => Boolean(entry.repo) !== Boolean(entry.localPath), '填写 repo 或绝对 localPath，二选一');

const service = z.strictObject({
  image: imageReference, command: z.array(z.string()).optional(), environment: z.record(z.string(), z.string()).optional(),
  healthcheck: z.strictObject({ test: z.tuple([z.enum(['CMD', 'CMD-SHELL'])], z.string()).refine(test => test.length > 1),
    interval: z.string().optional(), timeout: z.string().optional(), retries: z.int().positive().optional(), start_period: z.string().optional() }).optional(),
  memoryMiB: z.int().positive().default(512), cpus: z.number().positive().optional(),
});

export const workspaceSchema = z.strictObject({
  primary: repositoryDirectory.default('.'), repositories: z.array(repository).default([]),
  pins: z.array(z.strictObject({ consumer: repositoryDirectory, dependency: repositoryDirectory, file: repositoryFile, key: z.string().min(1) })).default([]),
  services: z.record(z.string().regex(/^[a-zA-Z0-9._-]+$/, '请填写有效的 Compose 服务名'), service).default({}),
}).superRefine((config, ctx) => {
  const paths = [config.primary, ...config.repositories.map(entry => entry.path)];
  const invalid = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (new Set(paths.map(value => value.normalize('NFC').toLowerCase())).size !== paths.length) invalid('仓库目录不能重复');
  const sources = new Map<string, string>();
  for (const pin of config.pins) {
    if (![pin.consumer, pin.dependency].every(value => paths.includes(value))) invalid('pin 两端必须是已配置的仓库目录');
    if (sources.has(pin.dependency)) invalid('同一仓库不能有两个版本来源');
    sources.set(pin.dependency, pin.consumer);
  }
  for (const start of sources.keys()) {
    const seen = new Set<string>();
    for (let next: string | undefined = start; next !== undefined; next = sources.get(next)) {
      if (seen.has(next)) { invalid('版本引用不能循环'); break; }
      seen.add(next);
    }
  }
});

export type WorkspaceConfig = z.infer<typeof workspaceSchema>;
export interface RepositoryRevision {
  path: string;
  repo: string | null;
  localPath: string | null;
  baseBranch: string;
  writable: boolean;
  baseSha: string;
  mergedSha?: string;
}
