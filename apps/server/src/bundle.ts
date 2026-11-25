import { copyFile, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { executionProject, verifyCommands } from './acceptance.js';
import { composeBrief } from './brief.js';
import { config } from './config.js';
import { environmentDockerfile } from './docker.js';
import { eventsAfter } from './events.js';
import { readText, runDir } from './git.js';
import { output } from './process.js';
import { serviceCompose } from './services.js';
import { getItem, getProvider, getRun, getSnapshot, listActions, listSessions } from './store.js';
import { revisions } from './workspace.js';

const write = async (file: string, content: string) => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
};
const pretty = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export async function writeBundle(runId: string) {
  const run = await getRun(runId);
  if (!run) throw new Error('运行不存在');
  const [item, snapshot, actions, sessions, events] = await Promise.all([
    getItem(run.itemId), getSnapshot(runId), listActions(runId), listSessions(runId), eventsAfter(runId, 0),
  ]);
  const root = runDir(runId);
  const bundle = path.join(root, 'bundle');
  await rm(bundle, { recursive: true, force: true });
  const project = item ? executionProject(snapshot.project, item) : snapshot.project;
  const execution = run.verify?.execution ?? project.settings.verifyExecution;
  const provider = run.providerId ? await getProvider(run.providerId) : null;
  const instructions = path.join(root, 'instructions');
  const instruction = await readText(path.join(instructions, 'work-1.md')) ?? await readText(path.join(instructions, 'triage.md')) ?? await readText(path.join(instructions, 'analyze.md'));
  const verify = verifyCommands(run, project.settings.verifyScript);

  await write(path.join(bundle, 'task', 'instruction.md'), instruction ?? `# ${item?.title}\n\n${item?.body}\n`);
  await write(path.join(bundle, 'task', 'task.json'), pretty({
    format: 'autoship-task/1',
    repository: { github: project.repo, local: project.localPath, baseBranch: project.baseBranch, baseSha: run.baseSha },
    ...(run.repositories ? { repositories: run.repositories, workspace: project.settings.workspace } : {}),
    item: item && { source: item.source, kind: item.kind, number: item.number, title: item.title, url: item.url, author: item.author },
    environment: { agent: sessions.findLast(session => session.role === 'work')?.execution ?? project.settings.execution, verify: execution, image: run.verify?.image ?? project.settings.image },
    testedRepositories: run.verify?.repositories ?? null,
    agent: { id: run.agent, model: run.model || sessions.filter(session => session.role === 'work').at(-1)?.model || null,
      protocol: provider?.protocol ?? null, baseUrl: provider?.baseUrl ?? null },
    verify,
    flow: project.settings.flow,
    decision: run.decision,
  }));
  const services = project.settings.workspace?.services;
  const container = execution === 'docker';
  const stack = services && Object.keys(services).length > 0;
  const entries = revisions(project, run).sort((left, right) => left.path.length - right.path.length);
  const script = ['#!/bin/sh', 'set -eu', 'source=$(cd "${1:-.}" && pwd -P)', 'tmp=$(mktemp -d)', 'root="$tmp/workspace"',
    'cleanup() { rm -rf "$tmp"; }', 'trap cleanup EXIT', "trap 'exit 1' HUP INT TERM", 'mkdir "$root"'];
  for (const entry of entries) {
    const sha = run.verify?.repositories?.find(repo => repo.path === entry.path)?.sha;
    const relative = shellQuote(entry.path);
    script.push(`src="$source"/${relative}; dest="$root"/${relative}`,
      '[ "$(cd "$src" && pwd -P)" = "$(git -C "$src" rev-parse --show-toplevel)" ] || { echo "缺少仓库: $src" >&2; exit 1; }');
    if (entry.path !== '.') {
      for (let dir = entry.path; dir !== '.'; dir = path.posix.dirname(dir)) script.push(`test ! -L "$root"/${shellQuote(dir)}`);
      script.push('mkdir -p "$(dirname "$dest")"');
    }
    script.push('git clone -q --no-hardlinks --no-checkout -- "$src" "$dest"',
      `git -C "$dest" -c core.hooksPath=/dev/null checkout -q --detach ${sha ? shellQuote(sha) : 'HEAD'}`, 'git -C "$dest" remote remove origin');
  }
  if (container) {
    script.push('envdir=$(cd "$(dirname "$0")/../environment" && pwd)', `image=${shellQuote(project.settings.image)}`);
    if (run.verify?.image?.startsWith('sha256:')) script.push(`tested=${shellQuote(run.verify.image)}`, 'if docker image inspect "$tested" >/dev/null 2>&1; then image="$tested"; else',
      ...(project.settings.environment.trim() ? [`image=autoship/replay-${runId}`, 'docker build -t "$image" "$envdir"'] : ['docker image inspect "$image" >/dev/null 2>&1 || docker pull "$image"']),
      'if [ "$(docker image inspect --format \'{{.Id}}\' "$image")" != "$tested" ]; then echo "本次重放使用重建的镜像，不是原实测镜像 $tested" >&2; fi', 'fi');
    else if (project.settings.environment.trim()) script.push(`image=autoship/replay-${runId}`, 'docker build -t "$image" "$envdir"');
    if (stack) script.push('group="autoship-replay-$$"', 'compose() { docker compose -p "$group" -f "$envdir/services.compose.json" "$@"; }',
      'cleanup() { compose down --volumes --remove-orphans || :; rm -rf "$tmp"; }', 'compose up --wait');
    script.push(stack ? 'set -- --network "${group}_default"' : 'set --',
      `if [ -n "\${AUTOSHIP_DOCKER_NETWORK:-}" ]; then set -- "$@" --network "$AUTOSHIP_DOCKER_NETWORK";${config.dockerNetwork && !stack ? ' else set -- --network none;' : ''} fi`);
  }
  if (container) for (const entry of entries) {
    const metadata = path.posix.join(entry.path, '.git');
    script.push(`set -- "$@" -v "$root"/${shellQuote(metadata)}:${shellQuote(`/workspace/${metadata}:ro`)}`);
  }
  for (const command of verify) script.push(container ? `docker run --rm --security-opt no-new-privileges -v "$root:/workspace" "$@" -w /workspace --entrypoint sh "$image" -ec ${shellQuote(command)}` : `(cd "$root" && sh -ec ${shellQuote(command)})`);
  await write(path.join(bundle, 'task', 'tests', 'verify.sh'), script.join('\n') + '\n');
  if (project.settings.execution === 'docker' || container) {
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
  const images = await readText(path.join(root, 'service-images.json'));
  if (images) await write(path.join(bundle, 'task', 'environment', 'service-images.json'), images);
  if (stack) await write(path.join(bundle, 'task', 'environment', 'services.compose.json'), serviceCompose(services!, images ? JSON.parse(images) : {}));
  for (const file of await readdir(path.join(root, 'services')).catch(() => [] as string[])) {
    if (!file.endsWith('.log')) continue;
    const target = path.join(bundle, 'result/services', file);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(path.join(root, 'services', file), target);
  }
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

复验：运行 \`sh task/tests/verify.sh <工作区根目录>\`。源目录只提供 Git 对象（多仓按 task.json 中的 path 放置）；脚本在临时检出中使用实测提交，不读取未提交修改，也不把原目录挂进容器。旧记录缺 SHA 时使用传入仓库的 HEAD，不据此认定旧版本通过。服务随脚本启动并回收。要用其他 agent 重做任务，请从 task.json 中的基线和 instruction.md 开始。
`;
