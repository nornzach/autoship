import { z } from 'zod';
import { agentIds } from './index.js';
import { githubRepository, imageReference, workspaceSchema } from './workspace.js';

export const environmentDraftSchema = z.strictObject({
  workspace: workspaceSchema, image: z.union([z.literal(''), imageReference]),
  environment: z.string().max(20_000), verifyScript: z.string().max(20_000),
});

const message = z.object({ role: z.enum(['user', 'assistant']), content: z.string().trim().min(1) });
export const environmentChatSchema = z.strictObject({
  project: z.object({ name: z.string(), repo: githubRepository.nullable(), localPath: z.string().nullable(), baseBranch: z.string(), brief: z.string(), rules: z.string().optional() }),
  agent: z.enum(agentIds), model: z.object({ providerId: z.string().nullable(), model: z.string() }), execution: z.enum(['docker', 'host']),
  suggestFromRepository: z.boolean().optional(),
  draft: environmentDraftSchema, messages: z.array(message).refine(messages => messages.at(-1)?.role === 'user', '请描述要配置的环境'),
});

export type EnvironmentDraft = z.infer<typeof environmentDraftSchema>;
export type EnvironmentChatRequest = z.infer<typeof environmentChatSchema>;
export type EnvironmentMessage = z.infer<typeof message>;
export interface EnvironmentReply { message: string; draft: EnvironmentDraft }
