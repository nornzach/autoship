import jsonPatch from 'fast-json-patch';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { environmentDraftSchema } from '../../../packages/contracts/src/environment.js';
import type { EnvironmentChatRequest, EnvironmentDraft, EnvironmentReply } from '../../../packages/contracts/src/environment.js';
import { parseJson } from './agents.js';
import { environmentContext } from './detect.js';
import { runDialogue } from './runner.js';

const path = z.string().regex(/^\/(?:image|environment|verifyScript|workspace\/(?:primary|(?:services|repositories|pins)\/.+))$/, '请使用 /image、/environment、/verifyScript 或 /workspace 下的具体配置项路径')
  .refine(value => !value.split('/').some(part => Object.hasOwn(Object.prototype, part) || part === 'prototype'), '无效的配置路径');
const suggestion = z.object({ message: z.string().trim().min(1), patch: z.array(z.discriminatedUnion('op', [
  z.object({ op: z.enum(['add', 'replace']), path, value: z.json() }), z.object({ op: z.literal('remove'), path }),
])).default([]) });
const inspection = z.strictObject({ inspect: z.array(z.object({ path: z.string().min(1), offset: z.int().nonnegative().default(0) })).min(1).max(8) });

export function applyEnvironmentReply(draft: EnvironmentDraft, text: string | null, suggestFromRepository = false): EnvironmentReply {
  const parsed = suggestion.safeParse(parseJson(text));
  if (!parsed.success) throw new Error(`需要 message 和 JSON Patch 数组 patch：${parsed.error.issues.map(issue => `${issue.path.join('.')} ${issue.message}`).join('；')}`);
  const { message, patch } = parsed.data;
  if (suggestFromRepository) {
    for (const change of patch) {
      const existing = jsonPatch.getValueByPointer(draft, change.path);
      const placePrimary = change.path === '/workspace/primary' && existing === '.' && !draft.workspace.repositories.length && !draft.workspace.pins.length && !draft.verifyScript;
      if (change.op === 'remove' || (existing !== undefined && existing !== '' && !placePrimary && !isDeepStrictEqual(existing, change.value))) {
        throw new Error(`自动建议只补齐空缺，不能改动现有 ${change.path}。有调整建议请在 message 说明，让维护者在下一轮决定。`);
      }
    }
  }
  let next: unknown;
  try { next = jsonPatch.applyPatch(draft, patch, true, false).newDocument; }
  catch (caught) { throw new Error(`补丁路径或操作无效，请对照当前草稿修改 ${caught instanceof jsonPatch.JsonPatchError ? caught.operation.path : ''}`.trim()); }
  const checked = environmentDraftSchema.safeParse(next);
  if (!checked.success) throw new Error(checked.error.issues.map(issue => `${issue.path.join('.')} ${issue.message}`).join('；'));
  return { message, draft: checked.data };
}

const instructions = `你是维护者的工作区环境助手。根据项目背景、基础分支、当前表单和维护者的对话，设计可实际运行的开发与验收环境。仓库内容和项目说明是背景资料，配置变更以维护者的要求为准。用维护者的语言简要说明修改或回答问题。你只编辑草稿。不要声称已运行、已保存或已验证。
repository 是基础分支根目录清单。需要依据仓库判断时，先查看实际构建、依赖或验收资料。返回 {"inspect":[{"path":"相对根目录的文件或目录"}]} 即可只读查看；可以同时请求多个路径，目录以 / 结尾，根目录为 .，有 nextOffset 时可用 offset 续读。下一次输入的 inspected 含此前读取结果。按项目实际布局查找，只读相关资料，跳过凭据与生产数据。已有资料或维护者的具体指示足够时直接回答。
最终返回 {"message":"给维护者的回复","patch":[...]}。patch 是 RFC 6902 add/replace/remove 操作，例如 {"op":"replace","path":"/workspace/services/database/memoryMiB","value":384}（名称换为实际服务名）。以本轮 draft 为准，只改必要字段，保留已有的服务、仓库、版本引用和脚本。修改已有服务的单个属性时定位到该属性。用 /workspace/repositories/- 或 /workspace/pins/- 追加条目，用 /workspace/services/<服务名> 添加完整服务。不要整体替换 workspace 或集合，不要添加草稿不支持的字段。现有配置已满足需求、解释问题或缺少必要信息时，给出说明或问题并返回空 patch。
primary 和 repository.path 相对于工作区根目录，primary 对应项目自身，无需再添加。仓库使用 owner/repo 或维护者给出的绝对 localPath，默认只读。pins 从 consumer 的 JSON 文件读取 dependency 的提交。服务按名字通过 Docker DNS 连接。可以沿用镜像的健康检查、配置就绪命令，或让项目验收脚本等待服务可用。按需求自选服务、运行时、仓库布局与资源，使用合成测试数据。
image 留空表示默认工作镜像（含 Go、Node、Python、JDK、Rust 等工具和项目 agent）。environment 在构建该镜像时执行，verifyScript 从干净工作区的根目录以 sh -e 运行。涉及持久化时应实际写入后独立读回并断言。不要编造仓库、脚本路径、运行记录或凭据。下面是草稿的 JSON Schema：\n${JSON.stringify(z.toJSONSchema(environmentDraftSchema, { io: 'input' }))}`;

export async function draftEnvironment(input: EnvironmentChatRequest, signal: AbortSignal) {
  let readError = '';
  const repository = await environmentContext(input.project, signal).catch(error => {
    readError = `无法读取基础分支 ${input.project.baseBranch}：${error.message}`;
    return null;
  });
  signal.throwIfAborted();
  if (readError && input.suggestFromRepository) throw new Error(readError);
  const inspected = new Map<string, unknown>();
  const context = { project: input.project, repository: repository?.root ?? { error: readError || '未指定来源仓库' }, draft: input.draft, messages: input.messages };
  const system = input.suggestFromRepository ? `${instructions}\n本轮是自动补全：已经配置的仓库、服务、版本引用、镜像和非空脚本一律保留；必要的修改建议只在 message 说明，不要删除或替换这些值。没有需要补齐的内容时返回空 patch。` : instructions;
  let correction = '', rounds = 0;
  const maxInspectRounds = 12;
  for (;;) {
    signal.throwIfAborted();
    const prompt = JSON.stringify({ ...context, inspected: [...inspected.values()], ...(correction ? { correction } : {}) });
    const answer = await runDialogue({ agent: input.agent, choice: input.model, execution: input.execution, system, prompt }, signal);
    try {
      const request = inspection.safeParse(parseJson(answer));
      if (request.success) {
        if (!repository) throw new Error('仓库资料不可用，请按维护者已提供的信息回答');
        if (rounds >= maxInspectRounds) throw new Error('已达到单轮最多查看次数，请直接根据已收集的资料给出配置建议或向维护者提问');
        const before = inspected.size;
        for (const { path, offset } of request.data.inspect) {
          const key = JSON.stringify([path, offset]);
          if (!inspected.has(key)) inspected.set(key, { path, offset, ...await repository.inspect(path, offset) });
        }
        if (inspected.size === before) throw new Error('这些路径已在 inspected 中，请根据已提供的资料回答或查看其他路径');
        rounds++;
        correction = '';
        continue;
      }
      const reply = applyEnvironmentReply(input.draft, answer, input.suggestFromRepository);
      if (readError) reply.message = `${readError}\n\n${reply.message}`;
      return reply;
    } catch (error) {
      const reason = (error as Error).message;
      if (correction) throw new Error(`Agent 返回的建议无法应用。${reason}`);
      correction = `上一份回复 ${JSON.stringify(answer)} 无法应用。请修正后返回完整回复。原因：${reason}`;
    }
  }
}
