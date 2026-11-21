import { copyFile, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { composeBrief } from './brief.js';
import { environmentDockerfile } from './docker.js';
import { eventsAfter } from './events.js';
import { readText, runDir } from './git.js';
import { output } from './process.js';
import { getItem, getProvider, getRun, getSnapshot, listActions, listSessions } from './store.js';

const write = async (file: string, content: string) => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
};
const pretty = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export async function writeBundle(runId: string) {
  const run = await getRun(runId);
  if (!run) throw new Error('运行不存在');
  const [item, snapshot, actions, sessions, events] = await Promise.all([
    getItem(run.itemId), getSnapshot(runId), listActions(runId), listSessions(runId), eventsAfter(runId, 0),
  ]);
  const root = runDir(runId);
  const bundle = path.join(root, 'bundle');
  await rm(bundle, { recursive: true, force: true });
  const { project } = snapshot;
  const provider = run.providerId ? await getProvider(run.providerId) : null;
  const instructions = path.join(root, 'instructions');
  const instruction = await readText(path.join(instructions, 'work-1.md')) ?? await readText(path.join(instructions, 'triage.md')) ?? await readText(path.join(instructions, 'analyze.md'));
  const verify = run.verify?.commands.map(command => command.command) ?? run.decision?.verify ?? [];

  await write(path.join(bundle, 'task', 'instruction.md'), instruction ?? `# ${item?.title}\n\n${item?.body}\n`);
  await write(path.join(bundle, 'task', 'task.json'), pretty({
    format: 'autoship-task/1',
    repository: { github: project.repo, local: project.localPath, baseBranch: project.baseBranch, baseSha: run.baseSha },
    item: item && { source: item.source, kind: item.kind, number: item.number, title: item.title, url: item.url, author: item.author },
    environment: { agent: run.execution, verify: project.settings.verifyExecution, image: project.settings.image },
    agent: { id: run.agent, model: run.model || sessions.filter(session => session.role === 'work').at(-1)?.model || null,
      protocol: provider?.protocol ?? null, baseUrl: provider?.baseUrl ?? null },
    verify,
    flow: project.settings.flow,
    decision: run.decision,
  }));
  await write(path.join(bundle, 'task', 'tests', 'verify.sh'),
    `#!/bin/sh\nset -e\ncd "\${1:-.}"\n${verify.map(command => `${command}\n`).join('') || 'echo "no verify commands"\n'}`);
  if (run.execution === 'docker' || project.settings.verifyExecution === 'docker') {
    const environment = path.join(bundle, 'task', 'environment');
    const setup = project.settings.environment.trim();
    await write(path.join(environment, 'Dockerfile'), setup ? environmentDockerfile(project.settings.image) : `FROM ${project.settings.image}\n`);
    if (setup) await write(path.join(environment, 'setup.sh'), `${setup}\n`);
    await copyFile(path.resolve('images/workbench/Dockerfile'), path.join(environment, 'workbench.Dockerfile')).catch(() => undefined);
  }

  await write(path.join(bundle, 'trajectory', 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n');
  for (const session of sessions) {
    const transcript = path.join(root, 'sessions', session.id, 'transcript.jsonl');
    await mkdir(path.join(bundle, 'trajectory', 'sessions'), { recursive: true });
    await copyFile(transcript, path.join(bundle, 'trajectory', 'sessions', `${session.role}-${session.id}.jsonl`)).catch(() => undefined);
  }
  await write(path.join(bundle, 'trajectory', 'sessions.json'), pretty(sessions));
  for (const file of await readdir(instructions).catch(() => [] as string[])) {
    await mkdir(path.join(bundle, 'trajectory', 'instructions'), { recursive: true });
    await copyFile(path.join(instructions, file), path.join(bundle, 'trajectory', 'instructions', file));
  }

  await write(path.join(bundle, 'result', 'decision.json'), pretty(run.decision));
  await write(path.join(bundle, 'result', 'work.json'), pretty(run.result));
  await write(path.join(bundle, 'result', 'verify.json'), pretty(run.verify));
  await write(path.join(bundle, 'result', 'steps.json'), pretty(run.steps));
  if (item) await write(path.join(bundle, 'result', 'brief.md'), composeBrief(run, item, actions));
  await write(path.join(bundle, 'result', 'actions.json'), pretty(actions));
  await write(path.join(bundle, 'result', 'usage.json'), pretty(run.usage));
  await copyFile(path.join(root, 'diff.patch'), path.join(bundle, 'result', 'diff.patch')).catch(() => undefined);
  const logs = await readdir(path.join(root, 'verify')).catch(() => [] as string[]);
  for (const log of logs) {
    await mkdir(path.join(bundle, 'result', 'verify'), { recursive: true });
    await copyFile(path.join(root, 'verify', log), path.join(bundle, 'result', 'verify', log));
  }
  await write(path.join(bundle, 'README.md'), readme(run.id));
  const archive = path.join(root, 'bundle.tar.gz');
  await output('tar', ['-czf', archive, '-C', root, 'bundle']);
  return archive;
}

const readme = (runId: string) => `# autoship 运行记录 ${runId}

- \`task/instruction.md\`：交给 agent 的完整指令（条目、项目说明、规则、记忆、判断）。
- \`task/task.json\`：仓库与基线提交、执行环境、agent 与模型、验证命令、流程节点。
- \`task/environment/\`：项目环境（Dockerfile 和 setup.sh，基于 workbench.Dockerfile 构建的镜像）。
- \`task/tests/verify.sh\`：独立验证脚本，参数是仓库目录。
- \`trajectory/\`：统一事件流、每个阶段交给 agent 的指令、各 agent 会话的原始输出。
- \`result/\`：判断、改动（diff.patch）、验证日志、节点结论、对外动作、用量和简报。

复现：按 task.json 检出 baseSha，用 instruction.md 驱动任意 agent，然后运行 \`sh task/tests/verify.sh <仓库目录>\` 比较结果。
`;
