import { randomUUID } from 'node:crypto';
import type {
  Action, ActionKind, Autonomy, Channel, ChannelKind, Comment, Decision, InboxEntry, Item, Memory, NotifyEvent, Policy, Project, ProjectDraft,
  ProjectSettings, Provider, Protocol, Run, RunStatus, Session, Usage,
} from '../../../packages/contracts/src/index.js';
import { channelKinds, workbenchImage } from '../../../packages/contracts/src/index.js';
import { exec, iso, json, row, rows, tx } from './db.js';
import type { Row } from './db.js';
import { seal, unseal } from './secrets.js';

export const emptyUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0 });
export const addUsage = (a: Usage, b: Usage): Usage => ({
  inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens, costUsd: Math.round((a.costUsd + b.costUsd) * 1e6) / 1e6,
});

export const defaultPolicy = (): Policy => ({
  levels: { code: 'auto', reply: 'auto', label: 'auto', close: 'ask', pr: 'auto', merge: 'off', release: 'off' },
  codeTrustedOnly: true,
  askOnHighRisk: true,
  askBeforeReplyingStrangers: false,
});

export const defaultSettings = (): ProjectSettings => ({
  execution: 'docker',
  verifyExecution: 'docker',
  image: workbenchImage,
  coding: {
    default: 'pi',
    agents: {
      pi: { enabled: true, model: { providerId: null, model: '' } },
      'claude-code': { enabled: false, model: { providerId: null, model: '' } },
    },
  },
  triage: { agent: 'pi', model: { providerId: null, model: '' } },
  flow: [],
  environment: '',
  verifyScript: '',
  language: '中文',
  watch: { issues: true, pulls: true, labels: [], since: 'connected' },
  mergeMethod: 'squash',
});

export async function getSetting<T>(name: string, fallback: T): Promise<T> {
  const found = await row('SELECT value FROM settings WHERE name = ?', [name]);
  return found ? found.value as T : fallback;
}

export async function setSetting(name: string, value: unknown) {
  await exec('INSERT INTO settings (name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)', [name, json(value)]);
}

const toProvider = (r: Row): Provider => ({
  id: r.id, name: r.name, protocol: r.protocol, baseUrl: r.base_url, models: r.models, hasKey: Boolean(r.api_key), createdAt: iso(r.created_at)!,
});

export async function listProviders() {
  return (await rows('SELECT * FROM providers ORDER BY created_at')).map(toProvider);
}

export async function getProvider(id: string) {
  const found = await row('SELECT * FROM providers WHERE id = ?', [id]);
  if (!found) return null;
  return { ...toProvider(found), apiKey: found.api_key ? unseal(found.api_key) : '' };
}

export interface ProviderInput { name: string; protocol: Protocol; baseUrl: string; models: string[]; apiKey?: string }

export async function saveProvider(id: string | null, input: ProviderInput) {
  const baseUrl = input.baseUrl.trim().replace(/\/+$/, '');
  const models = [...new Set(input.models.map(model => model.trim()).filter(Boolean))];
  if (id) {
    await exec('UPDATE providers SET name = ?, protocol = ?, base_url = ?, models = ? WHERE id = ?', [input.name, input.protocol, baseUrl, json(models), id]);
    if (input.apiKey) await exec('UPDATE providers SET api_key = ? WHERE id = ?', [seal(input.apiKey), id]);
    return id;
  }
  const created = randomUUID();
  await exec('INSERT INTO providers (id, name, protocol, base_url, api_key, models) VALUES (?, ?, ?, ?, ?, ?)',
    [created, input.name, input.protocol, baseUrl, input.apiKey ? seal(input.apiKey) : null, json(models)]);
  return created;
}

export async function deleteProvider(id: string) {
  await exec('DELETE FROM providers WHERE id = ?', [id]);
}

const toProject = (r: Row): Project => {
  const defaults = defaultSettings();
  const raw = r.settings ?? {};
  return {
    id: r.id, name: r.name, repo: r.repo, localPath: r.local_path, baseBranch: r.base_branch, brief: r.brief, rules: r.rules,
    policy: { ...defaultPolicy(), ...r.policy, levels: { ...defaultPolicy().levels, ...r.policy?.levels } },
    settings: {
      ...defaults, ...raw,
      coding: { ...defaults.coding, ...raw.coding, agents: { ...defaults.coding.agents, ...raw.coding?.agents } },
      triage: { ...defaults.triage, ...raw.triage },
      watch: { ...defaults.watch, ...raw.watch },
    },
    paused: Boolean(r.paused), createdAt: iso(r.created_at)!,
  };
};

export async function listProjects() {
  return (await rows('SELECT * FROM projects ORDER BY created_at')).map(toProject);
}

export async function getProject(id: string) {
  const found = await row('SELECT * FROM projects WHERE id = ?', [id]);
  return found ? toProject(found) : null;
}

export async function createProject(draft: ProjectDraft, settings: Partial<ProjectSettings>) {
  const id = randomUUID();
  await exec(`INSERT INTO projects (id, name, repo, local_path, base_branch, brief, rules, policy, settings)
    VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)`, [id, draft.name, draft.repo, draft.localPath, draft.baseBranch, draft.brief,
    json(defaultPolicy()), json({ ...defaultSettings(), ...settings })]);
  return id;
}

export async function updateProject(id: string, patch: Partial<Pick<Project, 'name' | 'repo' | 'localPath' | 'baseBranch' | 'brief' | 'rules' | 'policy' | 'settings' | 'paused'>>, options: { resetCursor?: boolean } = {}) {
  const columns: Record<string, unknown> = {
    name: patch.name, repo: patch.repo, local_path: patch.localPath, base_branch: patch.baseBranch, brief: patch.brief, rules: patch.rules,
    policy: patch.policy && json(patch.policy), settings: patch.settings && json(patch.settings),
    paused: patch.paused === undefined ? undefined : Number(patch.paused),
    ...(options.resetCursor ? { github_cursor: null } : {}),
  };
  const entries = Object.entries(columns).filter(([, value]) => value !== undefined);
  if (!entries.length) return;
  await exec(`UPDATE projects SET ${entries.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ?`, [...entries.map(([, value]) => value), id]);
}

export async function deleteProject(id: string): Promise<string[]> {
  return tx(async conn => {
    const [found] = await conn.query<any[]>('SELECT id FROM runs WHERE project_id = ?', [id]);
    const ids = found.map(entry => entry.id as string);
    const runIds = `SELECT id FROM runs WHERE project_id = ?`;
    await conn.query(`DELETE FROM run_events WHERE run_id IN (${runIds})`, [id]);
    await conn.query(`DELETE FROM actions WHERE run_id IN (${runIds})`, [id]);
    await conn.query(`DELETE FROM sessions WHERE run_id IN (${runIds})`, [id]);
    await conn.query(`DELETE FROM notifications WHERE run_id IN (${runIds})`, [id]);
    for (const table of ['runs', 'items', 'memories', 'channels']) await conn.query(`DELETE FROM ${table} WHERE project_id = ?`, [id]);
    await conn.query('DELETE FROM projects WHERE id = ?', [id]);
    return ids;
  });
}

export const toItem = (r: Row): Item => ({
  id: r.id, projectId: r.project_id, source: r.source, kind: r.kind, number: r.number, title: r.title, body: r.body,
  author: r.author, trust: r.trust, url: r.url, state: r.state, thread: r.thread, notes: r.notes, createdAt: iso(r.created_at)!,
});

export async function getItem(id: string) {
  const found = await row('SELECT * FROM items WHERE id = ?', [id]);
  return found ? toItem(found) : null;
}

export async function createManualItem(projectId: string, text: string, author: string) {
  const id = randomUUID();
  const firstLine = text.trim().split('\n')[0]!.trim();
  const title = firstLine.length > 120 ? `${firstLine.slice(0, 117)}…` : firstLine;
  await exec(`INSERT INTO items (id, project_id, source, kind, title, body, author, trust, thread, notes)
    VALUES (?, ?, 'manual', 'message', ?, ?, ?, 'owner', '[]', '[]')`, [id, projectId, title, text.trim(), author]);
  return id;
}

export async function createSystemItem(projectId: string, kind: Extract<Item['kind'], 'onboarding' | 'consolidate' | 'acceptance'>, title: string, body: string) {
  const id = randomUUID();
  await exec(`INSERT INTO items (id, project_id, source, kind, title, body, author, trust, thread, notes)
    VALUES (?, ?, 'system', ?, ?, ?, 'autoship', 'owner', '[]', '[]')`, [id, projectId, kind, title, body]);
  return id;
}

export async function triggerSystemRun(project: Project, kind: 'onboarding' | 'consolidate', title: string, body = ''): Promise<{ runId: string; reused: boolean }> {
  const existing = await row<{ id: string }>(
    `SELECT r.id FROM runs r JOIN items i ON i.id = r.item_id
     WHERE r.project_id = ? AND i.kind = ? AND r.status IN ('queued', 'running')
     ORDER BY r.created_at DESC LIMIT 1`, [project.id, kind]);
  if (existing) return { runId: existing.id, reused: true };
  const itemId = await createSystemItem(project.id, kind, title, body);
  const runId = await createRun(project, itemId, { phase: 'analyze' });
  return { runId, reused: false };
}

export async function latestOnboardingRun(projectId: string) {
  const found = await row<{ id: string; status: RunStatus; phase: Run['phase']; error: string | null; updated_at: Date; finished_at: Date | null }>(
    `SELECT r.id, r.status, r.phase, r.error, r.updated_at, r.finished_at FROM runs r JOIN items i ON i.id = r.item_id
     WHERE r.project_id = ? AND i.kind = 'onboarding' ORDER BY r.created_at DESC LIMIT 1`, [projectId]);
  if (!found) return null;
  return { id: found.id, status: found.status, phase: found.phase, error: found.error, updatedAt: iso(found.updated_at)!, finishedAt: iso(found.finished_at) };
}

export interface RemoteItem {
  externalId: string; kind: 'issue' | 'pull_request'; number: number; title: string; body: string; author: string;
  trust: Item['trust']; url: string; state: 'open' | 'closed'; thread: Comment[]; updatedAt: string; headSha?: string;
}

interface FeedbackNote extends Comment { headSha?: string; repository?: string; number?: number; delivery?: boolean }
interface FeedbackBatch { phase: Run['phase']; status: RunStatus; waiting: Run['waiting']; error: string | null; finishedAt: string | null; notes: FeedbackNote[] }

export function newFeedback(thread: Comment[], previous: Comment[]) {
  const known = new Set(previous.filter(comment => !comment.informational).map(comment => comment.id));
  return thread.filter(comment => !comment.mine && !comment.informational && !known.has(comment.id));
}

export async function upsertRemoteItem(projectId: string, remote: RemoteItem, ownRun?: Run | null) {
  return tx(async conn => {
    const [[existing]] = await conn.query<Row[]>('SELECT id, thread, remote_head FROM items WHERE project_id = ? AND source = ? AND external_id = ? FOR UPDATE', [projectId, 'github', remote.externalId]);
    const id: string = existing?.id ?? randomUUID();
    await conn.query(`INSERT INTO items (id, project_id, source, kind, external_id, number, title, body, author, trust, url, state, thread, notes, remote_updated_at, remote_head)
      VALUES (?, ?, 'github', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?) ON DUPLICATE KEY UPDATE title=VALUES(title), body=VALUES(body), state=VALUES(state), trust=VALUES(trust), thread=VALUES(thread), remote_updated_at=VALUES(remote_updated_at), remote_head=VALUES(remote_head)`,
    [id, projectId, remote.kind, remote.externalId, remote.number, remote.title, remote.body, remote.author, remote.trust, remote.url, remote.state, json(remote.thread), remote.updatedAt, remote.headSha ?? null]);
    const [[last]] = await conn.query<Row[]>(`SELECT r.id, r.status, r.base_sha, p.policy FROM runs r JOIN projects p ON p.id=r.project_id
      WHERE ${ownRun ? 'r.id = ?' : 'r.item_id = ? AND r.replay_of IS NULL'} ORDER BY r.created_at DESC, r.id DESC LIMIT 1`, [ownRun?.id ?? id]);
    if (!last || remote.state !== 'open' || last.status === 'cancelled') return { id, newRun: !last && !ownRun && remote.state === 'open', updated: false };
    const delivery = Boolean(ownRun);
    const repository = new URL(remote.url).pathname.split('/').slice(1, 3).join('/');
    const notes: FeedbackNote[] = newFeedback(remote.thread, existing?.thread ?? []).filter(note => last.policy?.codeTrustedOnly === false || note.trust !== 'other')
      .map(note => ({ ...note, delivery, body: `${remote.url} · ${note.author}：\n${note.body}` }));
    const observed = existing?.remote_head ?? (delivery ? ownRun?.verify?.repositories?.find(repo => repo.path === (ownRun.repositories?.find(repo => repo.repo === repository)?.path ?? '.'))?.sha : last.base_sha);
    if (remote.headSha && observed && observed !== remote.headSha) notes.push({ id: `head:${remote.externalId}`, author: remote.author, trust: delivery ? 'other' : remote.trust,
      body: `PR #${remote.number} 更新至 ${remote.headSha}`, at: remote.updatedAt, headSha: remote.headSha, number: remote.number, repository, delivery });
    for (const note of notes) await conn.query(`INSERT INTO pr_feedback (run_id, comment_id, note) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE ${note.headSha ? 'note=VALUES(note), consumed=FALSE' : 'comment_id=comment_id'}`,
      [last.id, note.id, json(note)]);
    return { id, newRun: false, updated: Boolean(notes.length) };
  });
}

export async function addNote(itemId: string, body: string) {
  const note: Comment = { id: randomUUID(), author: 'maintainer', trust: 'owner', body: body.trim(), at: new Date().toISOString() };
  await exec(`UPDATE items SET notes = JSON_ARRAY_APPEND(notes, '$', CAST(? AS JSON)) WHERE id = ?`, [json(note), itemId]);
}

export async function noteExternalHead(itemId: string, sha: string) {
  const note: Comment = { id: `external-head:${sha}`, author: 'GitHub', trust: 'other', body: `PR 出现平台未推送的提交 ${sha}；使用 Docker 复验。`, at: new Date().toISOString() };
  await exec(`UPDATE items SET notes=JSON_ARRAY_APPEND(notes, '$', CAST(? AS JSON)) WHERE id=? AND NOT JSON_CONTAINS(notes, JSON_OBJECT('id', ?))`, [json(note), itemId, note.id]);
}

export async function setItemState(itemId: string, state: 'open' | 'closed') {
  await exec('UPDATE items SET state = ? WHERE id = ?', [state, itemId]);
}

const runSelect = `SELECT r.*, p.name AS project_name FROM runs r JOIN projects p ON p.id = r.project_id`;

export const toRun = (r: Row): Run => ({
  id: r.id, projectId: r.project_id, projectName: r.project_name, itemId: r.item_id, replayOf: r.replay_of, phase: r.phase, status: r.status,
  decision: r.decision, result: r.result, agent: r.agent, providerId: r.provider_id, model: r.model, execution: r.execution,
  baseSha: r.base_sha, headSha: r.head_sha, repositories: r.repositories, branch: r.branch, round: r.round, verify: r.verify, steps: r.steps, stepQueue: r.step_queue, diff: r.diff,
  waiting: r.waiting, error: r.error, usage: r.usage_stats, createdAt: iso(r.created_at)!, updatedAt: iso(r.updated_at)!, finishedAt: iso(r.finished_at),
});

export async function getRun(id: string) {
  const found = await row(`${runSelect} WHERE r.id = ?`, [id]);
  return found ? toRun(found) : null;
}

export interface RunSnapshot { project: Project; pinned: string[]; memories: string[] }

async function snapshotOf(project: Project): Promise<RunSnapshot> {
  const memories = await listMemories(project.id);
  return {
    project,
    pinned: memories.filter(memory => memory.pinned).map(memory => memory.content),
    memories: memories.filter(memory => !memory.pinned).map(memory => memory.content),
  };
}

export async function getSnapshot(runId: string) {
  const found = await row('SELECT snapshot FROM runs WHERE id = ?', [runId]);
  return found?.snapshot as RunSnapshot;
}

export async function refreshControls(run: Run) {
  const snapshot = await getSnapshot(run.id);
  if (run.replayOf) return snapshot;
  const live = await getProject(run.projectId);
  if (!live) return snapshot;
  const controls = (project: Project) => [project.policy, project.settings.flow, project.settings.triage, project.settings.coding];
  if (json(controls(live)) !== json(controls(snapshot.project))) {
    snapshot.project.policy = live.policy;
    Object.assign(snapshot.project.settings, { flow: live.settings.flow, triage: live.settings.triage, coding: live.settings.coding });
    await exec('UPDATE runs SET snapshot=? WHERE id=?', [json(snapshot), run.id]);
  }
  return snapshot;
}

export function sameProjectSource(left: Project, right: Project) {
  return left.repo === right.repo && (left.repo !== null || left.localPath === right.localPath);
}

export async function refreshSnapshot(runId: string, projectId: string) {
  const project = await getProject(projectId);
  if (!project) return;
  const previous = await row('SELECT base_sha, snapshot, replay_of FROM runs WHERE id = ?', [runId]);
  if (previous?.replay_of) return;
  if (previous) {
    const original = (previous.snapshot as RunSnapshot).project;
    if (!sameProjectSource(original, project)) return;
    if (previous.base_sha) {
      project.baseBranch = original.baseBranch;
      project.settings.workspace = original.settings.workspace;
    }
  }
  await exec('UPDATE runs SET snapshot = ?, execution = ? WHERE id = ?', [json(await snapshotOf(project)), project.settings.execution, runId]);
}

export async function createRun(project: Project, itemId: string, options: { replayOf?: Run; decision?: Decision; agent?: string; providerId?: string | null; model?: string; phase?: Run['phase'] } = {}) {
  const id = randomUUID();
  const replay = options.replayOf;
  const phase = options.phase ?? (replay ? ['merge_pr', 'release'].includes(options.decision?.action ?? '') ? 'verify' : 'work' : 'triage');
  const snapshot = replay ? await getSnapshot(replay.id) : await snapshotOf(project);
  const revisions = replay?.repositories?.map(({ mergedSha: _, ...entry }) => entry);
  await exec(`INSERT INTO runs (id, project_id, item_id, replay_of, phase, status, decision, agent, provider_id, model, execution, base_sha, repositories, usage_stats, snapshot)
    VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, project.id, itemId, replay?.id ?? null, phase,
    options.decision ? json(options.decision) : null, options.agent ?? null, options.providerId ?? null, options.model ?? null,
    phase === 'verify' ? snapshot.project.settings.verifyExecution : snapshot.project.settings.execution,
    replay?.baseSha ?? null, revisions ? json(revisions) : null, json(emptyUsage()), json(snapshot)]);
  return id;
}

type RunColumns = {
  phase: Run['phase']; status: RunStatus; decision: Decision | null; result: Run['result']; agent: string | null; provider_id: string | null;
  model: string | null; base_sha: string | null; head_sha: string | null; branch: string | null; round: number;
  verify: Run['verify']; steps: Run['steps']; step_queue: Run['stepQueue']; diff: Run['diff']; waiting: Run['waiting']; error: string | null; usage_stats: Usage; finished_at: Date | null;
  lease_owner: string | null; lease_until: Date | null;
  repositories: Run['repositories'];
};
const jsonColumns = new Set(['decision', 'result', 'verify', 'steps', 'step_queue', 'diff', 'waiting', 'usage_stats', 'repositories']);

export async function patchRun(id: string, fields: Partial<RunColumns>) {
  const entries = Object.entries(fields);
  if (!entries.length) return;
  await exec(`UPDATE runs SET ${entries.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ?`,
    [...entries.map(([column, value]) => jsonColumns.has(column) && value !== null ? json(value) : value), id]);
}

export async function patchRunningRun(id: string, fields: Partial<RunColumns>) {
  const entries = Object.entries(fields);
  if (!entries.length) return false;
  const result = await exec(`UPDATE runs SET ${entries.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ? AND status = 'running'`,
    [...entries.map(([column, value]) => jsonColumns.has(column) && value !== null ? json(value) : value), id]);
  return result.affectedRows === 1;
}

export async function appendProjectEnvironment(projectId: string, additions: { command: string; reason: string }[], runId: string) {
  return tx(async conn => {
    const [found] = await conn.query<any[]>('SELECT settings FROM projects WHERE id = ? FOR UPDATE', [projectId]);
    if (!found.length) return null;
    const settings = { ...defaultSettings(), ...(found[0].settings ?? {}) } as ProjectSettings;
    const current = (settings.environment ?? '').trim();
    const fresh = additions.filter(entry => entry.command && !current.includes(entry.command));
    if (!fresh.length) return null;
    const block = fresh.map(entry => `# ${entry.reason || '编码 agent 添加'}（运行 ${runId.slice(0, 8)}）\n${entry.command}`).join('\n\n');
    const environment = [current, block].filter(Boolean).join('\n\n');
    const next = { ...settings, environment };
    await conn.query('UPDATE projects SET settings = ? WHERE id = ?', [json(next), projectId]);
    return { fresh, environment };
  });
}

const toAction = (r: Row): Action => ({
  id: r.id, runId: r.run_id, position: r.position, kind: r.kind, status: r.status, level: r.level, payload: r.payload, result: r.result, error: r.error,
});

export async function listActions(runId: string) {
  return (await rows('SELECT * FROM actions WHERE run_id = ? ORDER BY position', [runId])).map(toAction);
}

export async function getAction(id: string) {
  const found = await row('SELECT * FROM actions WHERE id = ?', [id]);
  return found ? toAction(found) : null;
}

export async function addActions(runId: string, list: { kind: ActionKind; level: Autonomy; requires?: ActionKind; payload: Record<string, unknown> }[]) {
  if (!list.length) return;
  const last = await row('SELECT COALESCE(MAX(position), -1) AS position FROM actions WHERE run_id = ?', [runId]);
  let position = Number(last?.position ?? -1);
  await exec('INSERT INTO actions (id, run_id, position, kind, status, level, requires_kind, payload) VALUES ?',
    [list.map(action => [randomUUID(), runId, ++position, action.kind, 'pending', action.level, action.requires ?? null, json(action.payload)])]);
}

export async function replacePlannedActions(runId: string) {
  await exec(`DELETE FROM actions WHERE run_id = ? AND status IN ('pending', 'proposed', 'approved', 'failed') AND result IS NULL`, [runId]);
}

export async function cancelRun(runId: string) {
  return tx(async conn => {
    const [found] = await conn.query<Row[]>('SELECT project_id, status FROM runs WHERE id = ? FOR UPDATE', [runId]);
    const run = found[0];
    if (!run || ['done', 'cancelled'].includes(run.status)) return null;
    await conn.query(`UPDATE actions SET status = 'rejected', error = '运行已停止' WHERE run_id = ? AND status = 'proposed'`, [runId]);
    await conn.query(`UPDATE runs SET status = 'cancelled', finished_at = NOW(3), lease_owner = NULL, lease_until = NULL WHERE id = ?`, [runId]);
    return { projectId: run.project_id as string };
  });
}

export async function resolveAction(actionId: string, status: 'approved' | 'rejected', payload: Record<string, unknown>, expectedVersion: unknown) {
  return tx(async conn => {
    const [found] = await conn.query<Row[]>(`SELECT a.*, r.project_id, r.status AS run_status, r.waiting
      FROM actions a JOIN runs r ON r.id = a.run_id WHERE a.id = ? FOR UPDATE`, [actionId]);
    const action = found[0];
    if (!action || action.status !== 'proposed' || action.run_status !== 'waiting' || action.waiting?.kind !== 'approval' || action.payload.version !== expectedVersion) return null;
    await conn.query('UPDATE actions SET status = ?, payload = ?, error = NULL WHERE id = ?', [status, json(payload), actionId]);
    await conn.query('UPDATE runs SET status = \'queued\', waiting = NULL WHERE id = ?', [action.run_id]);
    return { runId: action.run_id as string, projectId: action.project_id as string };
  });
}

export async function retryFailedActions(runId: string) {
  await exec(`UPDATE actions SET status = CASE WHEN level = 'ask' THEN 'approved' ELSE 'pending' END, error = NULL,
    result = CASE WHEN kind = 'release' THEN JSON_REMOVE(result, '$.reruns', '$.message') ELSE result END,
    payload = JSON_REMOVE(payload, '$.ciWaitSince', '$.ciNoneSince') WHERE run_id = ? AND status = 'failed'`, [runId]);
}

export async function applyPrFeedback(runId: string, running = false) {
  return tx(async conn => {
    const [runs] = await conn.query<Row[]>('SELECT status, phase, waiting, error, finished_at, feedback FROM runs WHERE id = ? FOR UPDATE', [runId]);
    const run = runs[0];
    if (!run || run.feedback || run.status === 'cancelled' || (run.status === 'running') !== running) return false;
    const [feedback] = await conn.query<Row[]>('SELECT comment_id, note FROM pr_feedback WHERE run_id = ? AND consumed = FALSE ORDER BY comment_id FOR UPDATE', [runId]);
    if (!feedback.length) return false;
    const batch: FeedbackBatch = { status: run.status, phase: run.phase, waiting: run.waiting, error: run.error, finishedAt: iso(run.finished_at), notes: feedback.map(entry => entry.note) };
    await conn.query(`UPDATE runs SET phase='feedback', status='queued', feedback=?, waiting=NULL, error=NULL, finished_at=NULL, lease_until=NULL, lease_owner=NULL WHERE id=?`, [json(batch), runId]);
    await conn.query('UPDATE pr_feedback SET consumed = TRUE WHERE run_id = ? AND consumed = FALSE', [runId]);
    return true;
  });
}

export async function feedbackBatch(runId: string): Promise<FeedbackBatch> {
  return (await row('SELECT feedback FROM runs WHERE id=?', [runId]))!.feedback;
}

export async function finishFeedback(run: Run, batch: FeedbackBatch, phase: 'triage' | 'verify' | null, resetBase = false) {
  return tx(async conn => {
    const [[live]] = await conn.query<Row[]>('SELECT status, phase FROM runs WHERE id=? FOR UPDATE', [run.id]);
    if (live?.status !== 'running' || live.phase !== 'feedback') return;
    if (!phase) {
      await conn.query(`UPDATE runs SET phase=?, status=?, waiting=?, error=?, finished_at=?, feedback=NULL WHERE id=?`, [batch.phase, batch.status === 'running' ? 'queued' : batch.status,
        batch.waiting ? json(batch.waiting) : null, batch.error, batch.finishedAt ? new Date(batch.finishedAt) : null, run.id]);
    } else {
      await conn.query(`UPDATE items SET notes=JSON_MERGE_PRESERVE(notes, CAST(? AS JSON)) WHERE id=?`, [json(batch.notes), run.itemId]);
      await conn.query(`UPDATE runs SET phase=?, status='queued', feedback=NULL, step_queue=NULL, verify=NULL, round=round+1 ${resetBase ? ', base_sha=NULL, repositories=NULL, decision=NULL' : ''} WHERE id=?`, [phase, run.id]);
    }
    await conn.query('UPDATE runs SET lease_owner=NULL, lease_until=NULL WHERE id=?', [run.id]);
  });
}

export async function requiredKind(actionId: string) {
  return (await row('SELECT requires_kind FROM actions WHERE id = ?', [actionId]))?.requires_kind as ActionKind | null;
}

export async function patchAction(id: string, fields: Partial<{ status: Action['status']; level: Autonomy; payload: Record<string, unknown>; result: Record<string, unknown>; error: string | null }>) {
  const entries = Object.entries(fields);
  await exec(`UPDATE actions SET ${entries.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ?`,
    [...entries.map(([column, value]) => ['payload', 'result'].includes(column) ? json(value) : value), id]);
}

const toSession = (r: Row): Session => ({
  id: r.id, role: r.role, agent: r.agent, model: r.model, execution: r.execution, status: r.status, error: r.error, usage: r.usage_stats,
  startedAt: iso(r.started_at)!, finishedAt: iso(r.finished_at),
});

export async function listSessions(runId: string) {
  return (await rows('SELECT * FROM sessions WHERE run_id = ? ORDER BY started_at', [runId])).map(toSession);
}

export async function startSession(runId: string, session: Pick<Session, 'role' | 'agent' | 'model' | 'execution'> & { providerId: string | null }) {
  const id = randomUUID();
  await exec(`INSERT INTO sessions (id, run_id, role, agent, provider_id, model, execution, status, usage_stats) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
    [id, runId, session.role, session.agent, session.providerId, session.model, session.execution, json(emptyUsage())]);
  return id;
}

export async function verifiedCombos() {
  return rows<{ agent: string; provider_id: string | null; model: string | null; execution: string }>(
    `SELECT DISTINCT agent, provider_id, model, execution FROM sessions WHERE status = 'done'`);
}

export async function finishSession(id: string, status: Session['status'], usage: Usage, error: string | null, model: string | null) {
  await exec('UPDATE sessions SET status = ?, usage_stats = ?, error = ?, model = COALESCE(?, model), finished_at = NOW(3) WHERE id = ?', [status, json(usage), error, model, id]);
}

const toMemory = (r: Row): Memory => ({
  id: r.id, projectId: r.project_id, content: r.content, pinned: Boolean(r.pinned), sourceRunId: r.source_run_id, createdAt: iso(r.created_at)!,
});

export async function listMemories(projectId: string) {
  return (await rows('SELECT * FROM memories WHERE project_id = ? ORDER BY created_at', [projectId])).map(toMemory);
}

export async function addMemory(projectId: string, content: string, sourceRunId: string | null, pinned = false) {
  const text = content.trim();
  if (!text) return;
  const duplicate = await row('SELECT id FROM memories WHERE project_id = ? AND content = ?', [projectId, text]);
  if (duplicate) {
    if (pinned) await exec('UPDATE memories SET pinned = 1 WHERE id = ?', [duplicate.id]);
    return;
  }
  await exec('INSERT INTO memories (id, project_id, content, pinned, source_run_id) VALUES (?, ?, ?, ?, ?)', [randomUUID(), projectId, text, Number(pinned), sourceRunId]);
}

export async function updateMemory(projectId: string, id: string, patch: { content?: string; pinned?: boolean }) {
  if (patch.content !== undefined) await exec('UPDATE memories SET content = ? WHERE id = ? AND project_id = ?', [patch.content.trim(), id, projectId]);
  if (patch.pinned !== undefined) await exec('UPDATE memories SET pinned = ? WHERE id = ? AND project_id = ?', [Number(patch.pinned), id, projectId]);
}

export async function deleteMemory(projectId: string, id: string) {
  await exec('DELETE FROM memories WHERE id = ? AND project_id = ?', [id, projectId]);
}

export async function replaceLearnedMemories(projectId: string, items: string[], sourceRunId: string) {
  const cleaned = [...new Set(items.map(item => item.trim()).filter(Boolean))];
  await tx(async conn => {
    const [pinnedRows] = await conn.query<any[]>('SELECT content FROM memories WHERE project_id = ? AND pinned = 1', [projectId]);
    const pinnedSet = new Set(pinnedRows.map(entry => String(entry.content).trim()));
    await conn.query('DELETE FROM memories WHERE project_id = ? AND pinned = 0', [projectId]);
    for (const content of cleaned) {
      if (pinnedSet.has(content)) continue;
      await conn.query('INSERT INTO memories (id, project_id, content, pinned, source_run_id) VALUES (?, ?, ?, 0, ?)', [randomUUID(), projectId, content, sourceRunId]);
    }
  });
}

export async function lastEvolutionAnchor(projectId: string): Promise<{ baseSha: string | null; finishedAt: string } | null> {
  const found = await row<{ base_sha: string | null; finished_at: Date }>(
    `SELECT r.base_sha, r.finished_at FROM runs r JOIN items i ON i.id = r.item_id
     WHERE r.project_id = ? AND i.kind IN ('onboarding', 'consolidate') AND r.status = 'done' AND r.finished_at IS NOT NULL
     ORDER BY r.finished_at DESC LIMIT 1`, [projectId]);
  return found ? { baseSha: found.base_sha, finishedAt: iso(found.finished_at)! } : null;
}

export async function shouldAutoConsolidate(projectId: string, memoryThreshold = 25, runThreshold = 15) {
  const recent = await row<{ id: string }>(
    `SELECT r.id FROM runs r JOIN items i ON i.id = r.item_id
     WHERE r.project_id = ? AND i.kind IN ('consolidate', 'onboarding') AND r.created_at > NOW(3) - INTERVAL 24 HOUR LIMIT 1`, [projectId]);
  if (recent) return false;
  const count = Number((await row<{ count: number }>('SELECT COUNT(*) AS count FROM memories WHERE project_id = ? AND pinned = 0', [projectId]))?.count ?? 0);
  if (count >= memoryThreshold) return true;
  const anchor = await lastEvolutionAnchor(projectId);
  const since = anchor ? new Date(anchor.finishedAt) : new Date(0);
  const completed = Number((await row<{ count: number }>(
    `SELECT COUNT(*) AS count FROM runs r JOIN items i ON i.id = r.item_id
     WHERE r.project_id = ? AND r.replay_of IS NULL AND i.source <> 'system' AND r.status = 'done' AND r.finished_at > ?`, [projectId, since]))?.count ?? 0);
  return completed >= runThreshold;
}

const secretKeys = (kind: ChannelKind) => channelKinds[kind].fields.filter(field => field.secret).map(field => field.key);

function toChannel(r: Row): Channel & { fullConfig: Record<string, string> } {
  const config = JSON.parse(unseal(r.config)) as Record<string, string>;
  const secret = secretKeys(r.kind);
  return {
    id: r.id, projectId: r.project_id, kind: r.kind, name: r.name, events: r.events, enabled: Boolean(r.enabled), createdAt: iso(r.created_at)!,
    config: Object.fromEntries(Object.entries(config).filter(([key]) => !secret.includes(key))),
    secrets: secret.filter(key => config[key]), fullConfig: config,
  };
}

const publicChannel = ({ fullConfig: _, ...channel }: ReturnType<typeof toChannel>): Channel => channel;

export async function listChannels(projectId: string) {
  return (await rows('SELECT * FROM channels WHERE project_id = ? ORDER BY created_at', [projectId])).map(toChannel).map(publicChannel);
}

export async function channelTargets(projectId: string) {
  return (await rows('SELECT * FROM channels WHERE project_id = ? AND enabled = 1 ORDER BY created_at', [projectId])).map(toChannel);
}

export async function getChannel(projectId: string, id: string) {
  const found = await row('SELECT * FROM channels WHERE id = ? AND project_id = ?', [id, projectId]);
  return found ? toChannel(found) : null;
}

export interface ChannelInput { kind: ChannelKind; name: string; config: Record<string, string>; events: NotifyEvent[]; enabled: boolean }

export async function saveChannel(projectId: string, id: string | null, input: ChannelInput) {
  const previous = id ? (await getChannel(projectId, id))?.fullConfig ?? {} : {};
  const config = { ...previous, ...Object.fromEntries(Object.entries(input.config).filter(([key, value]) => value || !secretKeys(input.kind).includes(key))) };
  if (id) {
    await exec('UPDATE channels SET name = ?, config = ?, events = ?, enabled = ? WHERE id = ? AND project_id = ?',
      [input.name, seal(JSON.stringify(config)), json(input.events), Number(input.enabled), id, projectId]);
    return id;
  }
  const created = randomUUID();
  await exec('INSERT INTO channels (id, project_id, kind, name, config, events, enabled) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [created, projectId, input.kind, input.name, seal(JSON.stringify(config)), json(input.events), Number(input.enabled)]);
  return created;
}

export async function deleteChannel(projectId: string, id: string) {
  await exec('DELETE FROM channels WHERE id = ? AND project_id = ?', [id, projectId]);
}

export async function claimNotification(runId: string, channelId: string, key: string) {
  const inserted = await exec(`INSERT IGNORE INTO notifications (id, run_id, channel_id, dedupe_key, status) VALUES (?, ?, ?, ?, 'sending')`,
    [randomUUID(), runId, channelId, key]);
  if (inserted.affectedRows === 1) return true;
  const retried = await exec(`UPDATE notifications SET status = 'sending', error = NULL WHERE run_id = ? AND channel_id = ? AND dedupe_key = ? AND status = 'failed'`,
    [runId, channelId, key]);
  return retried.affectedRows === 1;
}

export async function finishNotification(runId: string, channelId: string, key: string, error: string | null) {
  await exec('UPDATE notifications SET status = ?, error = ? WHERE run_id = ? AND channel_id = ? AND dedupe_key = ?',
    [error ? 'failed' : 'sent', error, runId, channelId, key]);
}

export async function listInbox(filter: { projectId?: string; q?: string; limit?: number } = {}): Promise<InboxEntry[]> {
  const limit = Math.min(Math.max(Number(filter.limit) || 200, 1), 1000);
  const q = filter.q?.trim() ?? '';
  const where = ['r.replay_of IS NULL'];
  const params: unknown[] = [];
  if (filter.projectId) { where.push('r.project_id = ?'); params.push(filter.projectId); }
  if (q) {
    const num = q.replace(/^#/, '');
    const like = `%${q}%`;
    if (/^\d+$/.test(num)) {
      where.push(`(i.number = ? OR i.title LIKE ? OR COALESCE(r.decision->>'$.title', '') LIKE ? OR p.name LIKE ?)`);
      params.push(Number(num), like, like, like);
    } else {
      where.push(`(i.title LIKE ? OR COALESCE(r.decision->>'$.title', '') LIKE ? OR p.name LIKE ?)`);
      params.push(like, like, like);
    }
  }
  params.push(limit);
  const found = await rows(`${runSelect}
    JOIN items i ON i.id = r.item_id
    JOIN (SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY created_at DESC, id DESC) AS pos FROM runs WHERE replay_of IS NULL) ranked WHERE pos = 1) l
    ON l.id = r.id WHERE ${where.join(' AND ')}
    ORDER BY r.updated_at DESC LIMIT ?`, params);
  if (!found.length) return [];
  const runs = found.map(toRun);
  const items = await rows(`SELECT id, source, kind, number, title, author, url FROM items WHERE id IN (?)`, [runs.map(run => run.itemId)]);
  const pending = await rows(`SELECT * FROM actions WHERE run_id IN (?) AND status = 'proposed'`, [runs.map(run => run.id)]);
  return runs.map(run => ({
    run,
    item: items.find(item => item.id === run.itemId) as InboxEntry['item'],
    pending: pending.filter(action => action.run_id === run.id).map(toAction)[0] ?? null,
  }));
}

export async function codingElsewhere(projectId: string, runId: string) {
  return Boolean(await row(`SELECT id FROM runs WHERE project_id = ? AND id <> ? AND status = 'running' AND phase IN ('work', 'verify', 'step') LIMIT 1`, [projectId, runId]));
}

export async function liveRuns() {
  const live = await rows(`SELECT r.*, p.name AS project_name,
    (SELECT e.created_at FROM run_events e WHERE e.run_id = r.id AND e.type = 'phase' AND e.data->>'$.phase' = r.phase ORDER BY e.seq DESC LIMIT 1) AS phase_started
    FROM runs r JOIN projects p ON p.id = r.project_id WHERE r.status IN ('queued', 'running') ORDER BY r.created_at`);
  const runs = live.map(toRun);
  if (!runs.length) return [];
  const runIds = runs.map(run => run.id);
  const [items, sessions, activities, startedEvents] = await Promise.all([
    rows('SELECT id, title, kind FROM items WHERE id IN (?)', [runs.map(run => run.itemId)]),
    rows(`SELECT * FROM sessions WHERE run_id IN (?) AND status = 'running'`, [runIds]),
    rows(`SELECT e.run_id, e.type, e.data, e.created_at FROM run_events e
      JOIN (SELECT run_id, MAX(seq) AS seq FROM run_events WHERE run_id IN (?) AND type IN ('tool', 'command', 'phase', 'message', 'note', 'action') GROUP BY run_id) latest
      ON latest.run_id = e.run_id AND latest.seq = e.seq`, [runIds]),
    rows(`SELECT e.run_id, e.data FROM run_events e
      JOIN (SELECT run_id, MAX(seq) AS seq FROM run_events WHERE run_id IN (?) AND type = 'session' GROUP BY run_id) latest
      ON latest.run_id = e.run_id AND latest.seq = e.seq`, [runIds]),
  ]);
  const byItem = new Map(items.map(item => [item.id, item]));
  const byActivity = new Map(activities.map(entry => [entry.run_id as string, entry]));
  const byStarted = new Map(startedEvents.map(entry => [entry.run_id as string, entry]));
  return runs.map((run, index) => {
    const act = byActivity.get(run.id);
    const start = byStarted.get(run.id);
    return {
      run,
      title: run.decision?.title ?? byItem.get(run.itemId)?.title ?? '',
      kind: byItem.get(run.itemId)?.kind as Item['kind'] | undefined,
      leaseUntil: iso(live[index]!.lease_until), phaseStartedAt: iso(live[index]!.phase_started),
      session: sessions.filter(session => session.run_id === run.id).map(toSession).at(-1) ?? null,
      label: (start?.data?.label as string | undefined) ?? null,
      activity: act ? { type: act.type as string, data: act.data as Record<string, any>, at: iso(act.created_at)! } : null,
    };
  });
}

export async function waitingCount() {
  const found = await row(`SELECT COUNT(*) AS count FROM runs WHERE status IN ('waiting', 'failed') AND replay_of IS NULL
    AND id IN (SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY created_at DESC, id DESC) AS position FROM runs WHERE replay_of IS NULL) latest WHERE position = 1)`);
  return Number(found?.count ?? 0);
}

export async function lastPassedVerify(projectId: string) {
  const found = await row(`SELECT verify FROM runs WHERE project_id = ? AND JSON_EXTRACT(verify, '$.passed') = true
    AND JSON_LENGTH(verify, '$.commands') > 0 ORDER BY updated_at DESC LIMIT 1`, [projectId]);
  return (found?.verify as Run['verify'])?.commands.map(command => command.command) ?? [];
}

export async function recentDecisions(projectId: string, excludeItemId: string) {
  return rows<{ title: string; decision: Decision; number: number | null }>(`SELECT i.title, i.number, r.decision FROM runs r JOIN items i ON i.id = r.item_id
    WHERE r.project_id = ? AND r.item_id <> ? AND r.decision IS NOT NULL AND r.replay_of IS NULL ORDER BY r.created_at DESC LIMIT 15`, [projectId, excludeItemId]);
}

export async function todayCostUsd(): Promise<number> {
  const found = await row<{ total: string | number | null }>(
    `SELECT COALESCE(SUM(CAST(JSON_EXTRACT(usage_stats, '$.costUsd') AS DECIMAL(12, 6))), 0) AS total
     FROM sessions WHERE started_at >= UTC_DATE()`);
  return Number(found?.total ?? 0);
}

export async function findRunForPr(repo: string, prNumber: number): Promise<Run | null> {
  const found = await row(`${runSelect} JOIN actions a ON a.run_id = r.id
    WHERE a.kind = 'pr' AND a.pr_number = ? AND r.replay_of IS NULL
    AND COALESCE(a.payload->>'$.repository', r.snapshot->>'$.project.repo') = ?
    ORDER BY r.created_at DESC LIMIT 1`, [prNumber, repo]);
  return found ? toRun(found) : null;
}

export async function prunableRunIds(olderThanDays = 7, onlyClosedItems = false): Promise<string[]> {
  const found = await rows<{ id: string }>(
    `SELECT r.id FROM runs r JOIN items i ON i.id = r.item_id
     WHERE r.status IN ('done', 'cancelled') AND r.finished_at IS NOT NULL AND r.finished_at < NOW(3) - INTERVAL ? DAY
     ${onlyClosedItems ? `AND i.state = 'closed'` : ''}`, [olderThanDays]);
  return found.map(entry => entry.id);
}
