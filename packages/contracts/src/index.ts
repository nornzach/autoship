import type { RepositoryRevision, WorkspaceConfig } from './workspace.js';
import type { ReleaseProposal } from './release.js';
export type { RepositoryRevision, WorkspaceConfig } from './workspace.js';

export type Protocol = 'openai-chat' | 'openai-responses' | 'anthropic-messages';
export const protocols: Protocol[] = ['openai-chat', 'openai-responses', 'anthropic-messages'];

export interface Provider {
  id: string;
  name: string;
  protocol: Protocol;
  baseUrl: string;
  models: string[];
  hasKey: boolean;
  createdAt: string;
}

export const agentIds = ['pi', 'claude-code'] as const;
export type AgentId = typeof agentIds[number];
export const agentLabel: Record<AgentId, string> = { pi: 'pi', 'claude-code': 'Claude Code' };
export type Execution = 'docker' | 'host';
export const workbenchImage = 'autoship/workbench:latest';

export interface AgentStatus {
  id: AgentId;
  name: string;
  protocols: Protocol[];
  host: { installed: boolean; version: string | null; path: string | null; managed: boolean };
  image: { name: string; built: boolean };
  verified: { providerId: string | null; model: string; execution: Execution }[];
}

export interface Job {
  id: string;
  key?: string;
  title: string;
  status: 'running' | 'done' | 'failed';
  log: string;
  startedAt: string;
  finishedAt: string | null;
}

export type ActionKind = 'code' | 'reply' | 'label' | 'close' | 'pr' | 'merge' | 'release';
export const actionLabel: Record<ActionKind, string> = {
  code: '开始编码', reply: '回复', label: '打标签', close: '关闭 issue', pr: '推分支 / 开 PR', merge: '合并 PR', release: '发布版本',
};
export type Autonomy = 'auto' | 'ask' | 'off';
export interface Policy {
  levels: Record<ActionKind, Autonomy>;
  codeTrustedOnly: boolean;
  askOnHighRisk: boolean;
  askBeforeReplyingStrangers: boolean;
}

export interface ModelChoice {
  providerId: string | null;
  model: string;
}

export const stepPoints = ['before_triage', 'after_triage', 'after_work', 'after_verify', 'after_deliver'] as const;
export type StepPoint = typeof stepPoints[number];

export interface FlowStep {
  id: string;
  name: string;
  at: StepPoint;
  instruction: string;
  edit: boolean;
  enabled: boolean;
  agent: AgentId | null;
  model: ModelChoice;
}

export interface StepResult {
  stepId: string;
  name: string;
  at: StepPoint;
  round: number;
  verdict: 'pass' | 'fail';
  summary: string;
  issues: string[];
  edited: boolean;
  inputKey?: string;
  releases?: ReleaseProposal[];
  correction?: { reply: string | null; labels: string[] };
  sessionId: string;
  finishedAt: string;
}

export interface ProjectSettings {
  execution: Execution;
  verifyExecution: Execution;
  image: string;
  coding: { default: AgentId; agents: Record<AgentId, { enabled: boolean; model: ModelChoice }> };
  triage: { agent: AgentId; model: ModelChoice };
  flow: FlowStep[];
  environment: string;
  verifyScript: string;
  workspace?: WorkspaceConfig | null;
  language: string;
  watch: { issues: boolean; pulls: boolean; labels: string[]; since: 'connected' | 'all' };
  mergeMethod: 'squash' | 'merge' | 'rebase';
}

export interface Project {
  id: string;
  name: string;
  repo: string | null;
  localPath: string | null;
  baseBranch: string;
  brief: string;
  rules: string;
  policy: Policy;
  settings: ProjectSettings;
  paused: boolean;
  createdAt: string;
}

export interface ProjectDraft {
  name: string;
  repo: string | null;
  localPath: string | null;
  baseBranch: string;
  brief: string;
}

export type Trust = 'owner' | 'collaborator' | 'other';
export interface Comment {
  id: string;
  author: string;
  trust: Trust;
  body: string;
  at: string;
  mine?: boolean;
  informational?: boolean;
}

export interface Item {
  id: string;
  projectId: string;
  source: 'github' | 'manual' | 'system';
  kind: 'issue' | 'pull_request' | 'message' | 'onboarding' | 'consolidate' | 'acceptance';
  number: number | null;
  title: string;
  body: string;
  author: string;
  trust: Trust;
  url: string | null;
  state: 'open' | 'closed';
  thread: Comment[];
  notes: Comment[];
  createdAt: string;
}

export type DecisionAction =
  | 'implement' | 'reply' | 'label' | 'close' | 'duplicate' | 'merge_pr' | 'release' | 'ignore' | 'ask_owner';
export const decisionActions: DecisionAction[] =
  ['implement', 'reply', 'label', 'close', 'duplicate', 'merge_pr', 'release', 'ignore', 'ask_owner'];
export const decisionLabel: Record<DecisionAction, string> = {
  implement: '动手做', reply: '回复', label: '打标签', close: '关闭', duplicate: '标记重复', merge_pr: '合并 PR', release: '发布已有提交', ignore: '忽略', ask_owner: '问你',
};

export interface Decision {
  action: DecisionAction;
  title: string;
  reason: string;
  worthIt: boolean;
  risk: 'low' | 'medium' | 'high';
  reply: string | null;
  labels: string[];
  duplicateOf: number | null;
  plan: string | null;
  revisionEvidence?: string;
  acceptance?: { steps: string[]; expected: string; command: string }[];
  releases?: ReleaseProposal[];
  verify: string[];
  agent: AgentId | null;
  question: string | null;
  memory: string[];
}

export interface WorkResult {
  summary: string;
  commitMessage: string;
  prTitle: string;
  prBody: string;
  reply: string;
  verify: string[];
  environment: { command: string; reason: string }[];
  releases?: ReleaseProposal[];
  blocked: string | null;
  memory: string[];
}

export type Phase = 'analyze' | 'review' | 'feedback' | 'triage' | 'work' | 'verify' | 'step' | 'deliver' | 'done';
export type RunStatus = 'queued' | 'running' | 'waiting' | 'done' | 'failed' | 'cancelled';

export type ObserverVerdict = 'ok' | 'advise' | 'veto';
export type ObserverCategory = 'progress' | 'waste' | 'security';
export type ObserverTrigger = 'round_cadence' | 'oscillation' | 'repeat_verify' | 'tool_loop' | 'security_signal' | 'long_session';

export interface ObserverReport {
  verdict: ObserverVerdict;
  category: ObserverCategory;
  trigger: ObserverTrigger;
  round: number;
  summary: string;
  advice: string | null;
  evidence: string[];
}

export interface Waiting {
  kind: 'approval' | 'question' | 'plan_input' | 'stuck' | 'blocked' | 'no_changes' | 'step_failed' | 'budget';
  message: string;
  cap?: 'run' | 'daily';
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
}

export interface VerifyResult {
  round: number;
  passed: boolean;
  inputKey?: string;
  execution?: Execution;
  image?: string;
  serviceImages?: Record<string, string>;
  repositories?: { path: string; sha: string }[];
  commands: { command: string; exitCode: number | null; durationMs: number; tail: string }[];
}

export interface DiffStat {
  files: { path: string; added: number; removed: number }[];
  added: number;
  removed: number;
}

export interface Run {
  id: string;
  projectId: string;
  projectName: string;
  itemId: string;
  replayOf: string | null;
  phase: Phase;
  status: RunStatus;
  decision: Decision | null;
  result: WorkResult | null;
  agent: AgentId | null;
  providerId: string | null;
  model: string | null;
  execution: Execution;
  baseSha: string | null;
  headSha: string | null;
  repositories?: RepositoryRevision[] | null;
  branch: string | null;
  round: number;
  verify: VerifyResult | null;
  steps: StepResult[];
  stepQueue: { at: StepPoint; ids: string[]; completed?: string[] } | null;
  diff: DiffStat | null;
  waiting: Waiting | null;
  error: string | null;
  usage: Usage;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface Action {
  id: string;
  runId: string;
  position: number;
  kind: ActionKind;
  status: 'pending' | 'proposed' | 'approved' | 'done' | 'failed' | 'skipped' | 'rejected';
  level: Autonomy;
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: string | null;
}

export interface Session {
  id: string;
  role: 'triage' | 'work' | 'step' | 'analyze' | 'review' | 'reflect';
  agent: AgentId;
  model: string | null;
  execution: Execution;
  status: 'running' | 'done' | 'failed' | 'interrupted';
  error: string | null;
  usage: Usage;
  startedAt: string;
  finishedAt: string | null;
}

export type EventType =
  | 'phase' | 'message' | 'thinking' | 'tool' | 'tool_result' | 'command' | 'file'
  | 'action' | 'note' | 'error' | 'session';

export interface RunEvent {
  seq: number;
  type: EventType;
  sessionId: string | null;
  at: string;
  data: Record<string, unknown>;
}

export interface RunDetail {
  run: Run;
  item: Item;
  actions: Action[];
  sessions: Session[];
  flow: FlowStep[];
  brief: string;
  verification: { execution: Execution; image: string; services: { name: string; image: string }[] };
  replays: { id: string; agent: AgentId | null; model: string | null; status: RunStatus; passed: boolean | null; round: number; usage: Usage; diff: DiffStat | null; elapsedMs: number }[];
}

export interface InboxEntry {
  run: Run;
  item: Pick<Item, 'id' | 'source' | 'kind' | 'number' | 'title' | 'author' | 'url'>;
  pending: Action | null;
}

export interface Memory {
  id: string;
  projectId: string;
  content: string;
  pinned: boolean;
  sourceRunId: string | null;
  createdAt: string;
}

export interface Settings {
  github: { mode: 'gh' | 'token' | 'none'; hasToken: boolean; login: string | null };
  maxConcurrentRuns: number;
  maxRunCostUsd: number | null;
  maxDailyCostUsd: number | null;
  gitAuthor: { name: string; email: string };
  publicUrl: string;
  defaultPublicUrl: string;
}

export type ChannelKind = 'feishu' | 'webhook';

export interface ChannelField {
  key: string;
  label: string;
  type: 'url' | 'text';
  secret: boolean;
  optional?: boolean;
  placeholder: string;
  hint?: string;
}

export const channelKinds: Record<ChannelKind, { label: string; fields: ChannelField[] }> = {
  feishu: {
    label: '飞书机器人',
    fields: [{ key: 'webhook', label: 'Webhook 地址', type: 'url', secret: true, placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/…',
      hint: '群设置 → 群机器人 → 添加机器人 → 自定义机器人，复制 Webhook 地址。不要开启签名校验。' }],
  },
  webhook: {
    label: '通用 Webhook',
    fields: [
      { key: 'url', label: '接收地址', type: 'url', secret: true, placeholder: 'https://example.com/hooks/autoship',
        hint: 'POST JSON：{ title, tone, markdown, link, timestamp }，可用于接入 Slack、Discord、钉钉或自有脚本。' },
      { key: 'secret', label: '签名密钥（可选）', type: 'text', secret: true, optional: true, placeholder: '留空不签名',
        hint: '填写后会附带请求头 X-Autoship-Signature: sha256=<HMAC-SHA256>，便于接收端验签。' },
    ],
  },
};

export type NotifyEvent = 'waiting' | 'failed' | 'done' | 'ignored';
export const notifyEvents: { id: NotifyEvent; label: string; initial: boolean }[] = [
  { id: 'waiting', label: '需要你处理', initial: true },
  { id: 'failed', label: '出错', initial: true },
  { id: 'done', label: '完成', initial: true },
  { id: 'ignored', label: '判断为忽略的条目', initial: false },
];

export interface Channel {
  id: string;
  projectId: string;
  kind: ChannelKind;
  name: string;
  config: Record<string, string>;
  secrets: string[];
  events: NotifyEvent[];
  enabled: boolean;
  createdAt: string;
}

export type LiveEvent =
  | { kind: 'event'; runId: string; event: RunEvent }
  | { kind: 'delta'; runId: string; sessionId: string; text: string }
  | { kind: 'run'; runId: string; projectId: string };

export interface MonitorContainer {
  name: string;
  role: string;
  cpu: number | null;
  memoryBytes: number | null;
  memoryLimitBytes: number | null;
}

export interface MonitorActive {
  run: Run;
  title: string;
  session: { role: Session['role']; label: string | null; agent: AgentId; model: string | null; startedAt: string } | null;
  activity: { text: string; at: string } | null;
  heartbeatAt: string | null;
  phaseStartedAt: string | null;
  containers: MonitorContainer[];
}

export interface MonitorQueued {
  run: Run;
  title: string;
  reason: 'capacity' | 'project_busy' | 'project_paused' | 'onboarding' | 'ci' | 'next';
}

export interface SyncResult { checked: number; created: number; updated: number }

export interface Monitor {
  worker: { id: string; capacity: number; active: number; startedAt: string; pollSeconds: number };
  usage: { todayCostUsd: number; dailyCapUsd: number | null };
  docker: { available: boolean; version: string | null; cpus: number | null; memoryBytes: number | null; limits: { cpus: number; memoryBytes: number } | null };
  sources: (SyncResult & { projectId: string; projectName: string; at: string | null; error: string | null })[];
  active: MonitorActive[];
  queued: MonitorQueued[];
  waiting: number;
  builds: { image: string; projectName: string; startedAt: string }[];
  images: { name: string; sizeBytes: number | null; createdAt: string }[];
}
