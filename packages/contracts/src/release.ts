import { z } from 'zod';
import { gitRef, repositoryDirectory } from './workspace.js';

const filename = z.string().min(1).regex(/^[^/\\\x00-\x1f\x7f]+$/);

export const releaseProposalSchema = z.strictObject({
  path: repositoryDirectory,
  tag: gitRef,
  github: z.strictObject({
    release: z.strictObject({ create: z.boolean().optional(), notes: z.string().optional(), assets: z.array(filename).optional() }).optional(),
    workflows: z.array(z.strictObject({
      workflow: z.union([filename.regex(/\.ya?ml$/), z.int().positive()]),
      event: z.string().regex(/^[a-z][a-z0-9_]*$/),
      ref: gitRef.optional(),
      runId: z.int().positive().optional(),
      dispatch: z.strictObject({
        inputs: z.record(z.string(), z.union([z.string(), z.boolean(), z.number()])).optional(),
        runName: z.string().min(1).optional(),
      }).optional(),
      retries: z.int().nonnegative().optional(),
      startWithinSeconds: z.int().positive().optional(),
    }).refine(check => !check.dispatch || check.event === 'workflow_dispatch' && !check.runId,
      '主动触发须选择 workflow_dispatch；已有运行请只填写 runId')).optional(),
  }).optional(),
}).refine(proposal => proposal.github?.workflows?.every(check => !check.dispatch || !check.ref || check.ref === proposal.tag) !== false,
  '主动触发的工作流须使用本次验收的发布标签');

export const releaseProposalsSchema = z.array(releaseProposalSchema).refine(proposals =>
  new Set(proposals.map(proposal => `${proposal.path}\0${proposal.tag}`)).size === proposals.length, '同一仓库的同一标签只能提议一次');

export type ReleaseProposal = z.infer<typeof releaseProposalSchema>;
