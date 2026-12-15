import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Archive, ArrowDown, ArrowUp, Bell, BellOff, Bot, Boxes, Check, ChevronRight, CircleAlert, CircleMinus, CircleX, Code, Columns2, CornerDownRight, Download, Eye, FileDiff, FileText, Globe,
  GitMerge, GitPullRequest, Hourglass, Info, ListChecks, MessageSquare, PackageCheck, PenLine, Repeat, RotateCcw, RotateCw, Search, ShieldAlert,
  ShieldCheck, Signpost, Sparkles, Square, Tag, Terminal, Wrench, X,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { agentLabel, type Action, type ActionKind, type AgentId, type AgentStatus, type ModelChoice, type Phase, type RunDetail, type RunEvent, type StepPoint } from '../../../../packages/contracts/src/index.js';
import { api, errorText } from '../api.js';
import { actionLabel, ago, decisionLabel, duration, errorBrief, errorNextStep, money, phaseLabel, pointLabel, tokens, waitingLabel } from '../format.js';
import { useRunEvents } from '../live.js';
import { Badge, ConfirmModal, CopyButton, GithubMark, Markdown, Modal, ModelPicker, Skeleton, Status, Textarea, toast, useProviders } from '../ui.js';
import { Containers, useMonitor } from './monitor.js';

const agentName = agentLabel;
const after: Partial<Record<Phase, StepPoint>> = { triage: 'after_triage', work: 'after_work', verify: 'after_verify', deliver: 'after_deliver' };

function Rail({ detail }: { detail: RunDetail }) {
  const { run, item, flow } = detail;
  const skipsCode = run.decision && run.decision.action !== 'implement';
  const skipsVerify = skipsCode && run.decision?.action !== 'merge_pr' && run.decision?.action !== 'release';
  const nodes: { key: string; label: string; phase: Phase; stepId?: string }[] = [];
  if (item.kind === 'onboarding') {
    nodes.push({ key: 'analyze', label: '深度分析', phase: 'analyze' }, { key: 'review', label: '交叉审查', phase: 'review' }, { key: 'done', label: '完成', phase: 'done' });
  } else if (item.kind === 'consolidate') {
    nodes.push({ key: 'analyze', label: '整理记忆', phase: 'analyze' }, { key: 'done', label: '完成', phase: 'done' });
  } else if (item.kind === 'acceptance') {
    nodes.push({ key: 'verify', label: '验收', phase: 'verify' }, { key: 'done', label: '完成', phase: 'done' });
  } else {
    if (run.phase === 'feedback') nodes.push({ key: 'feedback', label: phaseLabel.feedback, phase: 'feedback' });
    if (!run.replayOf) for (const step of flow.filter(entry => entry.enabled && entry.at === 'before_triage')) nodes.push({ key: step.id, label: step.name, phase: 'step', stepId: step.id });
    for (const phase of ['triage', 'work', 'verify', 'deliver', 'done'] as Phase[]) {
      if (phase === 'work' && skipsCode || phase === 'verify' && skipsVerify) continue;
      nodes.push({ key: phase, label: phase === 'work' && run.round > 1 ? `编码 · 第 ${run.round} 轮` : phaseLabel[phase], phase });
      const point = after[phase];
      if (point && !run.replayOf) {
        for (const step of flow.filter(entry => entry.enabled && entry.at === point)) nodes.push({ key: step.id, label: step.name, phase: 'step', stepId: step.id });
      }
    }
  }
  const index = run.phase === 'step' && run.stepQueue
    ? nodes.findIndex(node => node.stepId === run.stepQueue!.ids[0])
    : nodes.findIndex(node => node.phase === run.phase && !node.stepId);
  const state = run.status === 'waiting' ? 'waiting' : run.status === 'failed' ? 'failed' : run.status === 'running' ? '' : 'idle';
  return <div className="rail">{nodes.map((node, position) => {
    const finished = position < index || run.status === 'done';
    const current = position === index && run.status !== 'done';
    const failedNode = node.stepId && [...run.steps].reverse().find(result => result.stepId === node.stepId)?.verdict === 'fail';
    return <span key={node.key} className="row" style={{ gap: 0 }}>
      {position > 0 && <span className={`rail-line ${finished || current ? 'done' : ''}`} />}
      <span className={`rail-step ${finished ? 'done' : ''} ${current ? `current ${state}` : ''} ${node.stepId ? 'node' : ''} ${failedNode && !finished ? 'bad-node' : ''}`}>
        <span className="rail-dot">{finished ? <Check size={9} strokeWidth={3.5} /> : current && state === 'failed' ? <X size={9} strokeWidth={3.5} /> : null}</span>{node.label}</span>
    </span>;
  })}</div>;
}

const relative = (value: string) => value.replace(/(^|\s)\S*\/runs\/[0-9a-f-]{36}\/repo\/?/g, '$1').replace(/(^|\s)\/workspace\/?/g, '$1') || '.';

function toolArgument(name: string, input: any): string {
  if (!input || typeof input !== 'object') return String(input ?? '');
  const value = input.command ?? input.path ?? input.file_path ?? input.pattern ?? input.url ?? input.description ?? input.query;
  if (typeof value === 'string') return relative(value);
  if (name.toLowerCase().includes('todo') && Array.isArray(input.todos)) return `${input.todos.length} 项待办`;
  return JSON.stringify(input).slice(0, 200);
}

function toolIcon(name: string): LucideIcon {
  const lower = name.toLowerCase();
  if (/bash|shell|exec|command/.test(lower)) return Terminal;
  if (/edit|write|patch/.test(lower)) return PenLine;
  if (/read|view|cat/.test(lower)) return FileText;
  if (/grep|glob|find|search|ls/.test(lower)) return Search;
  if (lower.includes('todo')) return ListChecks;
  if (/web|fetch|url/.test(lower)) return Globe;
  if (/task|agent/.test(lower)) return Bot;
  return Wrench;
}

const actionIcon: Record<ActionKind, LucideIcon> = { code: Code, reply: MessageSquare, label: Tag, close: Archive, pr: GitPullRequest, merge: GitMerge, release: PackageCheck };

function splitVerdict(text: string): { prose: string; json: string } | null {
  const end = text.lastIndexOf('}');
  if (end < 0 || text.slice(end + 1).replace(/`/g, '').trim()) return null;
  for (const match of text.matchAll(/(^|\n)[ \t]*\{/g)) {
    const start = match.index + match[0].indexOf('{');
    try {
      JSON.parse(text.slice(start, end + 1));
      return { prose: text.slice(0, start).replace(/```(json)?\s*$/, '').trim(), json: text.slice(start, end + 1) };
    } catch { continue; }
  }
  return null;
}

function ToolRow({ event, result }: { event: RunEvent; result?: RunEvent }) {
  const name = String(event.data.name);
  const Icon = toolIcon(name);
  const output = result ? String(result.data.output ?? '') : '';
  const input = event.data.input as any;
  const edit = input?.oldText !== undefined ? `- ${input.oldText}\n+ ${input.newText}` : input?.old_string !== undefined ? `- ${input.old_string}\n+ ${input.new_string}` : '';
  const body = [edit, output].filter(Boolean).join('\n\n');
  return <details className="t-tool">
    <summary><Icon size={14} className="tool-icon" /><span className="tool-name">{name}</span><span className="tool-arg">{toolArgument(name, input)}</span>
      <span className="tool-state">{!result ? <span className="live-dot" /> : result.data.ok ? null : <CircleX size={13} className="tone-bad" />}</span></summary>
    {body && <pre>{body}</pre>}
  </details>;
}

function CommandRow({ event, final, active }: { event: RunEvent; final?: RunEvent; active: boolean }) {
  const data = (final ?? event).data;
  const done = data.exitCode !== undefined;
  return <details className="t-tool">
    <summary>{data.purpose === 'environment' ? <Boxes size={14} className="tool-icon" /> : <Terminal size={14} className="tool-icon" />}
      <span className="tool-name">{data.purpose === 'environment' ? '环境' : '验证'}</span><span className="tool-arg">{String(data.command)}</span>
      <span className="tool-state">{!done ? (active ? <span className="live-dot" /> : '无结束记录') : <>
        <span>{duration(Number(data.durationMs))}</span>
        {data.interrupted ? '已中止' : data.exitCode === 0 ? <Check size={13} className="tone-ok" /> : <span className="tone-bad">{data.exitCode === null ? '无退出码' : `退出码 ${data.exitCode}`}</span>}
      </>}</span></summary>
    {done && <pre>{String(data.tail || '（无输出）')}</pre>}
  </details>;
}

function Note({ icon: Icon, tone, children }: { icon: LucideIcon; tone?: 'ok' | 'bad' | 'signal'; children: ReactNode }) {
  return <div className={`t-note ${tone ?? ''}`}><Icon size={14} /><div className="grow">{children}</div></div>;
}

function NoteRow({ event }: { event: RunEvent }) {
  const data = event.data as Record<string, any>;
  switch (data.kind) {
    case 'decision': return <Note icon={Signpost}><strong>判断：{decisionLabel[data.decision.action as keyof typeof decisionLabel]}</strong><Markdown>{data.decision.reason}</Markdown></Note>;
    case 'diff': return <Note icon={FileDiff}>改动 {data.diff.files.length} 个文件 <span className="diffstat"><span className="add">+{data.diff.added}</span><span className="del">−{data.diff.removed}</span></span></Note>;
    case 'step': return <Note icon={data.verdict === 'pass' ? ShieldCheck : ShieldAlert} tone={data.verdict === 'pass' ? 'ok' : 'bad'}>
      <strong>{data.name}{data.verdict === 'pass' ? ' 通过' : ' 没通过'}{data.edited ? '（改了代码）' : ''}</strong><Markdown>{data.summary}</Markdown>
      {data.issues?.length > 0 && <ul>{data.issues.map((issue: string, index: number) => <li key={index}><Markdown>{issue}</Markdown></li>)}</ul>}
    </Note>;
    case 'observer': {
      const verdict = String(data.verdict ?? 'ok');
      const label = verdict === 'veto' ? (data.category === 'security' ? '观察者安全叫停' : '观察者叫停') : verdict === 'advise' ? '观察者建议' : '观察者巡检正常';
      const tone = verdict === 'veto' ? 'bad' : verdict === 'advise' ? 'signal' : undefined;
      return <Note icon={verdict === 'veto' ? ShieldAlert : Eye} tone={tone}>
        <strong>{label}</strong><Markdown>{String(data.summary ?? '')}</Markdown>
        {verdict === 'advise' && data.advice && data.advice !== data.summary && <Markdown>{`建议：${String(data.advice)}`}</Markdown>}
        {Array.isArray(data.evidence) && data.evidence.length > 0 && <ul>{data.evidence.map((item: string, index: number) => <li key={index}>{item}</li>)}</ul>}
      </Note>;
    }
    case 'waiting': return <Note icon={CircleAlert} tone="signal"><Markdown>{data.message}</Markdown></Note>;
    case 'notify': return <Note icon={data.ok ? Bell : BellOff} tone={data.ok ? undefined : 'bad'}>{data.message}</Note>;
    case 'retry': return <Note icon={RotateCcw}>{data.message}</Note>;
    case 'sync': return <Note icon={GitMerge} tone={data.conflicts?.length ? 'signal' : undefined}>{data.message}</Note>;
    case 'environment': return <Note icon={Boxes}>{data.message}</Note>;
    case 'recovered': return <Note icon={RotateCw}>{data.message}</Note>;
    case 'ci': case 'queued': return <Note icon={Hourglass}>{data.message}</Note>;
    case 'cancelled': case 'verify_skipped': return <Note icon={CircleMinus}>{data.message}</Note>;
    default: return <Note icon={Info}>{data.message}</Note>;
  }
}

function Timeline({ events, streaming, running }: { events: RunEvent[]; streaming: { sessionId: string; text: string } | null; running: boolean }) {
  const results = useMemo(() => new Map(events.filter(event => event.type === 'tool_result').map(event => [String(event.data.id), event])), [events]);
  const sessions = useMemo(() => new Map(events.filter(event => event.type === 'session' && event.data.state === 'started').map(event => [event.sessionId, event.data])), [events]);
  const { commandFinals, activeCommands } = useMemo(() => {
    const pending = new Map<string, number>(), commandFinals = new Map<number, RunEvent>();
    for (const event of events) {
      if (event.type === 'phase') pending.clear();
      if (event.type !== 'command') continue;
      const key = String(event.data.command);
      if (event.data.state === 'running') pending.set(key, event.seq);
      else if (pending.has(key)) {
        commandFinals.set(pending.get(key)!, event);
        pending.delete(key);
      }
    }
    return { commandFinals, activeCommands: new Set(pending.values()) };
  }, [events]);
  const consumed = new Set([...commandFinals.values()].map(event => event.seq));
  const who = (sessionId: string | null) => {
    const session = sessions.get(sessionId);
    if (!session) return null;
    const role = String(session.label ?? { triage: '判断', work: '编码', step: '节点', analyze: '深度分析', review: '交叉审查', reflect: '反思沉淀' }[String(session.role)] ?? '');
    return <div className="who"><Bot size={12} />{agentName[session.agent as AgentId] ?? String(session.agent)} · {role}</div>;
  };
  interface PhaseGroup { key: string; label: string | null; isNode: boolean; time: string | null; items: ReactNode[] }
  const groups: PhaseGroup[] = [];
  const pushItem = (node: ReactNode) => {
    if (!groups.length) groups.push({ key: 'init', label: null, isNode: false, time: null, items: [] });
    groups[groups.length - 1]!.items.push(node);
  };
  for (const event of events) {
    const data = event.data as Record<string, any>;
    const time = new Date(event.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    if (event.type === 'phase') {
      const label = data.phase === 'done' ? '完成' : data.phase === 'step' ? String(data.step) : `${phaseLabel[data.phase as Phase]}${data.phase === 'work' && data.round > 1 ? ` · 第 ${data.round} 轮` : ''}`;
      groups.push({ key: String(event.seq), label, isNode: data.phase === 'step', time, items: [] });
    } else if (event.type === 'session') {
      pushItem(data.state === 'started'
        ? <div key={event.seq} className="t-meta"><Bot size={12} />{agentName[data.agent as AgentId] ?? data.agent} · {data.model} · {data.execution === 'docker' ? 'Docker' : '宿主机'}</div>
        : <div key={event.seq} className={`t-meta ${data.error ? 'tone-bad' : ''}`}><CornerDownRight size={12} />
          {data.state === 'done' ? '结束' : data.state === 'interrupted' ? '中断' : '失败'}{data.model ? ` · ${data.model}` : ''}
          {data.usage ? ` · ${tokens(data.usage.inputTokens + data.usage.outputTokens)} tokens` : ''}{data.usage?.costUsd ? ` · ${money(data.usage.costUsd)}` : ''}{data.error ? ` · ${errorBrief(String(data.error))}` : ''}</div>);
    } else if (event.type === 'message') {
      const verdict = ['triage', 'step', 'analyze', 'review', 'reflect'].includes(String(sessions.get(event.sessionId)?.role)) ? splitVerdict(String(data.text)) : null;
      if (verdict?.prose || !verdict) pushItem(<div key={event.seq} className="t-message">{who(event.sessionId)}<Markdown>{verdict ? verdict.prose : String(data.text)}</Markdown></div>);
      if (verdict) pushItem(<details key={`${event.seq}-json`} className="t-thinking"><summary><ChevronRight size={12} />结论 JSON</summary><pre className="log">{verdict.json}</pre></details>);
    } else if (event.type === 'thinking') {
      pushItem(<details key={event.seq} className="t-thinking"><summary><ChevronRight size={12} />思考</summary><div>{String(data.text)}</div></details>);
    } else if (event.type === 'tool') {
      pushItem(<ToolRow key={event.seq} event={event} result={results.get(String(data.id))} />);
    } else if (event.type === 'command' && !consumed.has(event.seq)) {
      pushItem(<CommandRow key={event.seq} event={event} final={commandFinals.get(event.seq)} active={running && activeCommands.has(event.seq)} />);
    } else if (event.type === 'note') {
      pushItem(<NoteRow key={event.seq} event={event} />);
    } else if (event.type === 'action') {
      const group = groups.at(-1);
      if (data.kind === 'code' && group?.label === phaseLabel.deliver) group.label = '开始编码';
      const Icon = actionIcon[data.kind as ActionKind] ?? Info;
      const tone = data.status === 'failed' || data.status === 'rejected' ? 'bad' : data.status === 'proposed' ? 'signal' : data.status === 'done' ? 'ok' : undefined;
      if (data.kind === 'reply' && data.status === 'done' && data.result?.text) {
        pushItem(<div key={event.seq}><Note icon={Icon} tone="ok">{data.result.url ? <>已回复 · <a className="link" href={data.result.url} target="_blank" rel="noreferrer">在 GitHub 查看</a></> : '已回复你'}</Note>
          <div className="t-quote"><Markdown>{String(data.result.text)}</Markdown></div></div>);
      } else {
        const prefix = { done: '', failed: '失败：', proposed: '等你确认：', skipped: '跳过：', approved: '已批准：', rejected: '已拒绝：' }[String(data.status)] ?? '';
        pushItem(<Note key={event.seq} icon={Icon} tone={tone}>{prefix}{String(data.summary)}
          {data.result?.url && <> · <a className="link" href={data.result.url} target="_blank" rel="noreferrer">{String(data.result.url).replace('https://github.com/', '')}</a></>}
          {data.error && <span className="tone-bad"> · {data.error}</span>}</Note>);
      }
    } else if (event.type === 'error') {
      pushItem(<Note key={event.seq} icon={CircleX} tone="bad"><span title={String(data.message)}>{errorBrief(String(data.message))}</span></Note>);
    }
  }
  if (streaming) pushItem(<div key="streaming" className="t-message">{who(streaming.sessionId)}<div className="markdown caret" style={{ whiteSpace: 'pre-wrap' }}>{streaming.text}</div></div>);
  else if (running) pushItem(<div key="working" className="working"><span className="live-dot" />处理中</div>);
  return <div className="timeline">{groups.length ? groups.map((group, index) => {
    if (!group.label) return <div key={group.key}>{group.items}</div>;
    const isLast = index === groups.length - 1;
    const collapsible = group.items.length > 0;
    const defaultOpen = isLast || group.items.length <= 4;
    if (!collapsible) return <div key={group.key} className={`t-phase ${group.isNode ? 'node' : ''}`}>{group.label}<span className="line" /><time>{group.time}</time></div>;
    return <details key={group.key} className="t-group" open={defaultOpen}>
      <summary className={`t-phase ${group.isNode ? 'node' : ''}`}>
        <ChevronRight size={13} className="t-chevron" />
        <span>{group.label}</span>
        <span className="t-count">{group.items.length} 条</span>
        <span className="line" />
        <time>{group.time}</time>
      </summary>
      <div className="t-group-body">{group.items}</div>
    </details>;
  }) : <p className="faint small">等待开始…</p>}</div>;
}

function Attention({ detail }: { detail: RunDetail }) {
  const { run, item, actions } = detail;
  const queryClient = useQueryClient(), navigate = useNavigate();
  const pending = actions.find(action => action.status === 'proposed');
  const [text, setText] = useState(() => String(pending?.payload.text ?? ''));
  const [message, setMessage] = useState('');
  useEffect(() => setText(String(pending?.payload.text ?? '')), [pending?.id]);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['run', run.id] });
  const decide = useMutation({
    mutationFn: (verdict: 'approve' | 'reject') => api(`/actions/${pending!.id}/${verdict}`, { body: { version: pending!.payload.version, ...(pending?.kind === 'reply' ? { text } : {}) } }),
    onSuccess: (_, verdict) => { toast(verdict === 'approve' ? '已批准，继续处理' : '已拒绝'); void refresh(); },
  });
  const retry = useMutation({ mutationFn: (options: { phase?: 'verify'; skip?: boolean }) => api<{ runId: string }>(`/runs/${run.id}/retry`, { body: { message, ...options } }),
    onSuccess: ({ runId }) => { setMessage(''); if (runId !== run.id) navigate(`/runs/${runId}`); else void refresh(); } });
  const cancel = useMutation({ mutationFn: () => api(`/runs/${run.id}/cancel`, { body: {} }), onSuccess: () => { setConfirmGiveUp(false); void refresh(); } });
  const [confirmGiveUp, setConfirmGiveUp] = useState(false);
  const busy = retry.isPending || cancel.isPending;
  const error = decide.error ?? retry.error ?? cancel.error;
  const errorLine = error && <p className="error-text">{errorText(error)}</p>;
  if (run.status === 'failed') {
    const next = errorNextStep(run.error, run.projectId);
    return <div className="attention bad">
      <div className="attention-title"><CircleX size={17} />出错了</div>
      <p className="attention-brief">{errorBrief(run.error)}</p>
      {item.kind === 'acceptance' ? <Link className="link small" to={`/projects/${run.projectId}/settings`}>检查验收配置 →</Link>
        : next && <Link className="link small" to={next.to}>{next.label} →</Link>}
      <details className="raw-log"><summary><ChevronRight size={12} />查看原始日志</summary><pre className="log">{run.error}</pre></details>
      {item.kind !== 'acceptance' && <Textarea rows={2} placeholder="可选：补充一句说明，重试时交给 agent" value={message} onChange={event => setMessage(event.target.value)} />}
      <div className="row"><button className="primary" disabled={busy} onClick={() => retry.mutate({})}><RotateCcw size={14} />{item.kind === 'acceptance' ? '按当前配置重跑' : '重试'}</button>
        <button className="ghost" disabled={busy} onClick={() => setConfirmGiveUp(true)}>放弃</button></div>
      {errorLine}
      {confirmGiveUp && <ConfirmModal title="放弃这次运行？" message="将把本次运行标记为已停止，不再继续尝试。" confirmLabel="确认放弃" danger busy={cancel.isPending}
        onConfirm={() => cancel.mutate()} onClose={() => setConfirmGiveUp(false)} />}
    </div>;
  }
  if (run.status !== 'waiting') return null;
  if (run.waiting?.kind === 'approval' && pending) return <div className="attention">
    <div className="attention-title"><CircleAlert size={17} />等你确认：{run.waiting.message}</div>
    {pending.kind === 'reply' && <Textarea rows={6} value={text} onChange={event => setText(event.target.value)} />}
    {pending.kind === 'code' && run.decision?.plan && <Markdown>{run.decision.plan}</Markdown>}
    {pending.kind === 'release' && <details><summary>查看发布提案</summary><pre className="log">{JSON.stringify(pending.payload.publication, null, 2)}</pre></details>}
    <div className="row"><button className="primary" disabled={decide.isPending} onClick={() => decide.mutate('approve')}><Check size={14} />{pending.kind === 'reply' ? '发送' : '批准'}</button>
      <button disabled={decide.isPending} onClick={() => decide.mutate('reject')}><X size={14} />不要</button></div>
    {errorLine}
  </div>;
  const kind = run.waiting?.kind ?? 'question';
  const question = kind === 'question', stepFailed = kind === 'step_failed' || kind === 'plan_input', budget = kind === 'budget';
  const dailyCap = budget && run.waiting?.cap === 'daily';
  const placeholder = question ? '回答它，会带着你的回答重新判断' : stepFailed ? '可选：补充说明，重新跑这个节点' : dailyCap ? '每日上限需到「设置 → 系统」调整后才能继续' : budget ? '可选：补充说明后继续运行' : '可选：告诉 agent 该怎么改，再来一轮';
  return <div className="attention">
    <div className="attention-title"><CircleAlert size={17} />{question ? '它在问你' : waitingLabel[kind]}</div>
    <Markdown>{run.waiting?.message ?? ''}</Markdown>
    {budget && <Link className={dailyCap ? 'link' : 'link small'} to="/settings/system">{dailyCap ? '去「设置 → 系统」提高每日上限 →' : '去调整费用上限 →'}</Link>}
    <Textarea rows={3} placeholder={placeholder} value={message} onChange={event => setMessage(event.target.value)} />
    <div className="row wrap">{!dailyCap && <button className="primary" disabled={busy || question && !message.trim()} onClick={() => retry.mutate({})}>
      {question ? '回答并继续' : stepFailed ? '重新检查' : budget ? '继续运行' : '再来一轮'}</button>}
      {kind === 'stuck' && run.verify && !run.verify.passed && <button disabled={busy} onClick={() => retry.mutate({ phase: 'verify' })}>只重新验证</button>}
      {stepFailed && <button disabled={busy} onClick={() => retry.mutate({ skip: true })}>忽略，继续</button>}
      <button className="ghost" disabled={busy} onClick={() => setConfirmGiveUp(true)}>结束</button></div>
    {errorLine}
    {confirmGiveUp && <ConfirmModal title="结束这次运行？" message="将把本次运行标记为已停止，工作区中已做的改动仍会保留。" confirmLabel="确认结束" danger busy={cancel.isPending}
      onConfirm={() => cancel.mutate()} onClose={() => setConfirmGiveUp(false)} />}
  </div>;
}

interface PatchSection { title: string; added: number; removed: number; lines: string[] }

function splitPatch(patch: string): PatchSection[] {
  if (!patch) return [];
  const sections: PatchSection[] = [];
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const match = line.match(/^diff --git a\/(.+) b\/(.+)$/);
      sections.push({ title: match ? match[2]! : line.slice(11), added: 0, removed: 0, lines: [line] });
      continue;
    }
    if (!sections.length) sections.push({ title: '补丁', added: 0, removed: 0, lines: [] });
    const current = sections.at(-1)!;
    current.lines.push(line);
    if (line.startsWith('+') && !line.startsWith('+++')) current.added++;
    else if (line.startsWith('-') && !line.startsWith('---')) current.removed++;
  }
  return sections;
}

function PatchFile({ section, defaultOpen }: { section: PatchSection; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return <div className="d-section">
    <button type="button" className="d-file" onClick={() => setOpen(value => !value)}>
      <ChevronRight size={13} className={`d-chevron ${open ? 'open' : ''}`} />
      <span className="ellipsis grow">{section.title}</span>
      <span className="diffstat"><span className="add">+{section.added}</span><span className="del">−{section.removed}</span></span>
      {!open && section.lines.length > 400 && <span className="faint tiny">{section.lines.length} 行</span>}
    </button>
    {open && <div className="d-lines">{section.lines.slice(1).map((line, index) => <div key={index} className={
      line.startsWith('@@') ? 'd-hunk' : line.startsWith('+') && !line.startsWith('+++') ? 'd-add' : line.startsWith('-') && !line.startsWith('---') ? 'd-del' : ''}>{line || ' '}</div>)}</div>}
  </div>;
}

function PatchView({ patch, maxHeight }: { patch: string; maxHeight?: number }) {
  const sections = useMemo(() => splitPatch(patch), [patch]);
  const totalLines = useMemo(() => sections.reduce((sum, section) => sum + section.lines.length, 0), [sections]);
  if (!sections.length) return <p className="faint small">这次运行没有改动文件。</p>;
  return <div className="diff" style={maxHeight ? { maxHeight } : undefined}>
    {sections.map((section, index) => <PatchFile key={`${section.title}-${index}`} section={section}
      defaultOpen={section.lines.length <= 400 && (totalLines <= 2500 || index < 8)} />)}
  </div>;
}

function DiffModal({ runId, onClose }: { runId: string; onClose: () => void }) {
  const patch = useQuery({ queryKey: ['diff', runId], queryFn: () => api<string>(`/runs/${runId}/diff`) });
  return <Modal title="改动" large onClose={onClose}>
    {patch.isPending ? <Skeleton rows={8} /> : <PatchView patch={patch.data ?? ''} />}
  </Modal>;
}

function ActionList({ actions }: { actions: Action[] }) {
  const state = (action: Action) => action.kind === 'release' && ['pending', 'approved', 'skipped'].includes(action.status) && typeof action.result?.message === 'string' ? action.result.message
    : action.status === 'skipped' ? (action.level === 'off' ? '策略为不做' : '前置动作没完成')
    : action.kind === 'release' && action.status === 'done' ? (Array.isArray(action.result?.assets)
      ? action.result.assets.length ? `已核对 ${action.result.assets.length} 个附件` : 'Release 已发布，无指定附件'
      : '标签已核对')
    : action.status === 'pending' ? `策略：${{ auto: '自动', ask: '问我', off: '不做' }[action.level]}`
    : { proposed: '等你确认', approved: '已批准', done: '完成', failed: '失败', rejected: '你拒绝了', pending: '' }[action.status];
  return <div>{actions.map(action => {
    const Icon = actionIcon[action.kind];
    const tone = action.status === 'done' ? 'tone-ok' : action.status === 'failed' || action.status === 'rejected' ? 'tone-bad' : action.status === 'proposed' ? 'tone-signal' : 'faint';
    const title = `${actionLabel[action.kind]}${typeof action.payload.tag === 'string' ? ` · ${action.payload.tag}` : ''}${typeof action.payload.repository === 'string' ? ` · ${action.payload.repository}` : ''}`;
    const label = state(action);
    return <div key={action.id} className="action-item">
      <div className="action-item-top">
        <Icon size={14} className={tone} />
        <span className="ellipsis grow" title={title}>{title}</span>
        {typeof action.result?.url === 'string' && <a className="link small nowrap" href={action.result.url} target="_blank" rel="noreferrer">打开</a>}
      </div>
      {label && <div className="action-item-sub">{label}</div>}
      {action.kind === 'release' && Array.isArray(action.result?.workflows) && action.result.workflows.length > 0 && <div className="action-item-sub">
        <details><summary><ChevronRight size={12} />构建记录（{action.result.workflows.length}）</summary>
          <div>{action.result.workflows.map(build => <div key={build.id}><a className="link" href={build.url} target="_blank" rel="noreferrer">{String(build.workflow)} #{build.id} · 第 {build.attempt} 次</a></div>)}</div>
        </details>
      </div>}
    </div>;
  })}</div>;
}

function InterjectBar({ runId, running }: { runId: string; running: boolean }) {
  const [text, setText] = useState('');
  const queryClient = useQueryClient();
  const send = useMutation({
    mutationFn: (interrupt: boolean) => api(`/runs/${runId}/note`, { body: { message: text, interrupt } }),
    onSuccess: (_, interrupt) => {
      setText('');
      toast(interrupt ? '已插话，正在带着新说明重跑当前阶段' : '已记录，将在下一轮生效');
      void queryClient.invalidateQueries({ queryKey: ['run', runId] });
    },
  });
  return <div className="interject">
    <Textarea rows={2} placeholder="运行中给 agent 补一句话…（⌘↵ 下一轮生效）" value={text}
      onChange={event => setText(event.target.value)}
      onKeyDown={event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && text.trim() && !send.isPending) send.mutate(false); }} />
    <div className="row wrap">
      <span className="faint small grow">{send.error ? <span className="error-text">{errorText(send.error)}</span> : '补充会写入维护者说明，下一轮或重跑时自动附带。'}</span>
      {running && <button className="small" disabled={!text.trim() || send.isPending} onClick={() => send.mutate(true)}>打断并重跑</button>}
      <button className="small primary" disabled={!text.trim() || send.isPending} onClick={() => send.mutate(false)}><ArrowUp size={13} />下一轮生效</button>
    </div>
  </div>;
}

function CompareModal({ detail, onClose }: { detail: RunDetail; onClose: () => void }) {
  const { run, replays } = detail;
  const baseElapsed = new Date(run.finishedAt ?? run.updatedAt).getTime() - new Date(run.createdAt).getTime();
  const entries = [
    {
      id: run.id, label: '原运行', agent: run.agent, model: run.model, status: run.status,
      passed: run.verify ? run.verify.passed : null, round: run.round, usage: run.usage, diff: run.diff, elapsedMs: Math.max(0, baseElapsed),
    },
    ...replays.map((entry, index) => ({ ...entry, label: `重放 #${index + 1}` })),
  ];
  const [selected, setSelected] = useState(entries[0]!.id);
  const patch = useQuery({ queryKey: ['diff', selected], queryFn: () => api<string>(`/runs/${selected}/diff`) });
  return <Modal title="运行对比" large onClose={onClose}>
    <div className="stack">
      <div className="compare-wrap">
        <table className="compare-table">
          <thead><tr><th>运行</th><th>Agent / 模型</th><th>验证</th><th>轮数</th><th>耗时</th><th>改动</th><th>用量</th></tr></thead>
          <tbody>{entries.map(entry => <tr key={entry.id} className={selected === entry.id ? 'selected' : ''} onClick={() => setSelected(entry.id)}>
            <td><strong>{entry.label}</strong></td>
            <td className="mono small">{entry.agent ? agentName[entry.agent] : '—'}{entry.model ? ` · ${entry.model}` : ''}</td>
            <td>{entry.passed === null ? <Badge tone="muted">{entry.status}</Badge> : <Badge tone={entry.passed ? 'ok' : 'bad'}>{entry.passed ? '通过' : '没通过'}</Badge>}</td>
            <td className="mono small">{entry.round || '—'}</td>
            <td className="mono small">{duration(entry.elapsedMs)}</td>
            <td>{entry.diff ? <span className="diffstat"><span className="add">+{entry.diff.added}</span><span className="del">−{entry.diff.removed}</span><span className="faint">({entry.diff.files.length})</span></span> : <span className="faint">—</span>}</td>
            <td className="mono small">{tokens(entry.usage.inputTokens + entry.usage.outputTokens)}{entry.usage.costUsd ? ` · ${money(entry.usage.costUsd)}` : ''}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <div className="stack tight">
        <div className="row"><span className="small muted grow">点击上方任意一行切换查看对应的代码改动（Diff）</span>
          <Link className="link small" to={`/runs/${selected}`} onClick={onClose}>打开该运行 ↗</Link></div>
        {patch.isPending ? <Skeleton rows={6} /> : <PatchView patch={patch.data ?? ''} maxHeight={360} />}
      </div>
    </div>
  </Modal>;
}

function ReplayForm({ detail, onClose }: { detail: RunDetail; onClose: () => void }) {
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api<AgentStatus[]>('/agents') }).data ?? [];
  const providers = useProviders().data ?? [];
  const [agent, setAgent] = useState<AgentId>(detail.run.agent === 'pi' ? 'claude-code' : 'pi');
  const [choice, setChoice] = useState<ModelChoice>({ providerId: providers[0]?.id ?? null, model: providers[0]?.models[0] ?? '' });
  const pickedRef = useRef(false);
  useEffect(() => {
    if (pickedRef.current || choice.providerId || !providers.length) return;
    const first = providers.find(entry => entry.hasKey && entry.models.length > 0) ?? providers[0];
    if (first) setChoice({ providerId: first.id, model: first.models[0] ?? '' });
  }, [providers, choice.providerId]);
  const navigate = useNavigate();
  const replay = useMutation({ mutationFn: () => api<{ runId: string }>(`/runs/${detail.run.id}/replay`, { body: { agent, ...choice } }), onSuccess: ({ runId }) => { onClose(); navigate(`/runs/${runId}`); } });
  return <Modal title="换一个 agent 重放" onClose={onClose} footer={<><button className="ghost" onClick={onClose}>取消</button><button className="primary" disabled={replay.isPending} onClick={() => replay.mutate()}><Repeat size={14} />开始重放</button></>}>
    <div className="stack">
      <p className="muted">同一个基线提交、同一份指令和判断，用同样的验证命令打分。重放不会推送、评论或合并。</p>
      <select value={agent} onChange={event => setAgent(event.target.value as AgentId)}>{agents.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}</select>
      <ModelPicker value={choice} onChange={next => { pickedRef.current = true; setChoice(next); }} allowNative protocols={agents.find(entry => entry.id === agent)?.protocols} />
      {replay.error && <p className="error-text">{errorText(replay.error)}</p>}
    </div>
  </Modal>;
}

function Fact({ title, side, children }: { title: string; side?: ReactNode; children: ReactNode }) {
  return <section className="fact"><div className="fact-head"><h3>{title}</h3>{side}</div>{children}</section>;
}

function More({ label, children }: { label: string; children: ReactNode }) {
  return <details><summary><ChevronRight size={12} />{label}</summary><div>{children}</div></details>;
}

function Facts({ detail, onCompare }: { detail: RunDetail; onCompare: () => void }) {
  const { run, item, actions, sessions, replays, verification } = detail;
  const [diff, setDiff] = useState(false);
  const providers = useProviders().data ?? [];
  const provider = providers.find(entry => entry.id === run.providerId);
  const live = run.status === 'running';
  const monitor = useMonitor(live).data;
  const containers = live ? monitor?.active.find(entry => entry.run.id === run.id)?.containers ?? [] : [];
  const risk = run.decision && { low: ['低', 'ok'], medium: ['中', 'signal'], high: ['高', 'bad'] }[run.decision.risk] as [string, 'ok' | 'signal' | 'bad'];
  return <aside className="facts">
    {run.decision && <Fact title="判断" side={<><Badge>{decisionLabel[run.decision.action]}</Badge>{risk && <Badge tone={risk[1]}>风险{risk[0]}</Badge>}</>}>
      <Markdown>{run.decision.reason}</Markdown>
      {run.decision.plan && <More label="计划"><Markdown>{run.decision.plan}</Markdown></More>}
      {run.decision.acceptance?.map((criterion, index) => {
        const evidence = run.verify?.commands.find(entry => entry.command === criterion.command);
        const status = evidence ? `第 ${run.verify!.round} 轮${evidence.exitCode === 0 ? '通过' : '失败'}` : '尚无执行结果';
        return <More key={index} label={`AC${index + 1} · ${criterion.expected} · ${status}`}><ol>{criterion.steps.map((step, order) => <li key={order}>{step}</li>)}</ol><pre className="log">{criterion.command}</pre>{evidence?.tail && <pre className="log">{evidence.tail}</pre>}</More>;
      })}
      {run.decision.reply && <More label="回复草稿"><Markdown>{run.decision.reply}</Markdown></More>}
      {run.decision.verify.length > 0 && <More label="验证计划"><div className="stack tight">{run.decision.verify.map(command => <code key={command}>{command}</code>)}</div></More>}
    </Fact>}
    {run.diff && <Fact title="改动" side={<><span className="diffstat"><span className="add">+{run.diff.added}</span><span className="del">−{run.diff.removed}</span></span>
      <button className="ghost small" onClick={() => setDiff(true)}><FileDiff size={14} />查看</button></>}>
      {run.diff.files.slice(0, 12).map(file => <div className="line-item" key={file.path}><span className="ellipsis mono small" title={file.path}>{file.path}</span>
        <span className="diffstat"><span className="add">+{file.added}</span><span className="del">−{file.removed}</span></span></div>)}
      {run.diff.files.length > 12 && <p className="faint small">还有 {run.diff.files.length - 12} 个文件</p>}
      {run.result?.summary && <Markdown>{run.result.summary}</Markdown>}
    </Fact>}
    {(item.kind === 'acceptance' || run.verify) && <Fact title={item.kind === 'acceptance' ? '项目验收' : `验证 · 第 ${run.verify!.round} 轮`} side={
      run.verify?.commands.length ? <Badge tone={run.verify.passed ? 'ok' : 'bad'}>{run.verify.passed ? '通过' : '没通过'}</Badge>
        : <Badge>{run.status === 'running' ? '运行中' : run.status === 'queued' ? '排队' : '未执行'}</Badge>}>
      {verification && <dl className="kv">
        <dt>环境</dt><dd>{verification.execution === 'docker' ? 'Docker' : '宿主机'}</dd>
        {run.verify?.repositories?.map(repo => <div key={repo.path} style={{ display: 'contents' }}><dt title={`实测 · ${repo.path}`}>实测 · {repo.path}</dt><dd title={repo.sha} className="mono small">{repo.sha.slice(0, 12)}</dd></div>)}
        {run.verify && !run.verify.repositories?.length && <><dt>实测版本</dt><dd>旧记录未保存提交，交付前会补验</dd></>}
        {verification.execution === 'docker' && <><dt>镜像</dt><dd className="mono small" title={run.verify?.image ?? verification.image}>{verification.image}{run.verify?.image && run.verify.image !== verification.image && ` · ${run.verify.image.slice(0, 19)}`}</dd></>}
        {verification.services.map(service => <div key={service.name} style={{ display: 'contents' }}><dt title={service.name}>{service.name}</dt>
          <dd className="mono small" title={run.verify?.serviceImages?.[service.name] ?? service.image}>{service.image}</dd></div>)}
      </dl>}
      {run.verify?.commands.map(command => <More key={command.command} label={command.exitCode === 0 ? `通过 · ${duration(command.durationMs)}` : '未通过'}>
        <pre className="log">{command.command}</pre>{command.tail && <pre className="log">{command.tail}</pre>}
      </More>)}
    </Fact>}
    {run.steps.length > 0 && <Fact title="节点">{run.steps.map((step, index) => <details key={`${step.stepId}-${index}`} style={{ marginTop: 0 }}>
      <summary className="line-item" style={{ marginTop: 0, color: 'inherit' }}>{step.verdict === 'pass' ? <ShieldCheck size={14} className="tone-ok" /> : <ShieldAlert size={14} className="tone-bad" />}
        <span className="ellipsis">{step.name}</span><span className="faint small">{pointLabel[step.at]}{step.round ? ` · 第 ${step.round} 轮` : ''}</span></summary>
      <div className="muted" style={{ padding: '2px 0 6px 22px' }}><Markdown>{step.summary}</Markdown>{step.edited ? '（改了代码）' : ''}
        {step.issues.length > 0 && <ul style={{ margin: '4px 0 0', paddingLeft: 16 }}>{step.issues.map((issue, position) => <li key={position}><Markdown>{issue}</Markdown></li>)}</ul>}</div>
    </details>)}</Fact>}
    {actions.length > 0 && <Fact title="对外动作"><ActionList actions={actions} /></Fact>}
    <Fact title="运行">
      <dl className="kv">
        <dt>Agent</dt><dd>{run.agent ? agentName[run.agent] : '—'}{run.model ? ` · ${run.model}` : ''}{provider ? <span className="faint"> · {provider.name}</span> : ''}</dd>
        <dt>会话环境</dt><dd>{(sessions.at(-1)?.execution ?? run.execution) === 'docker' ? 'Docker' : '宿主机'}</dd>
        {run.branch && <><dt>分支</dt><dd className="mono small">{run.branch}</dd></>}
        {run.repositories?.map(repo => <div key={repo.path} style={{ display: 'contents' }}><dt title={`基线 · ${repo.path}`}>基线 · {repo.path}</dt><dd title={repo.baseSha} className="mono small">{repo.repo ?? repo.localPath} @ {repo.baseSha.slice(0, 12)}</dd></div>)}
        {actions.filter(action => action.kind === 'merge' && action.status === 'done' && typeof action.result?.sha === 'string').map(action => <div key={action.id} style={{ display: 'contents' }}><dt title={`已合并 · ${String(action.payload.path ?? '.')}`}>已合并 · {String(action.payload.path ?? '.')}</dt><dd className="mono small" title={String(action.result!.sha)}>{String(action.result!.sha).slice(0, 12)}</dd></div>)}
        {run.baseSha && <><dt>基线</dt><dd className="mono small">{run.baseSha.slice(0, 10)}</dd></>}
        <dt>用量</dt><dd>{tokens(run.usage.inputTokens)} 入 · {tokens(run.usage.outputTokens)} 出{run.usage.cacheReadTokens ? ` · ${tokens(run.usage.cacheReadTokens)} 缓存` : ''}{run.usage.costUsd ? ` · ${money(run.usage.costUsd)}` : ''}</dd>
        <dt>开始</dt><dd>{ago(run.createdAt)}</dd>
        <dt>会话</dt><dd>{sessions.length ? sessions.map(session => <div key={session.id}>{{ triage: '判断', work: '编码', analyze: '深度分析', review: '交叉审查', reflect: '反思沉淀', step: run.steps.find(step => step.sessionId === session.id)?.name ?? '节点' }[session.role]}
          <span className="faint"> · {agentName[session.agent]} · {{ running: '进行中', done: '完成', failed: '失败', interrupted: '中断' }[session.status]}</span></div>) : '—'}</dd>
      </dl>
      {containers.length > 0 && <div style={{ marginTop: 12 }}><div className="faint small" style={{ marginBottom: 4 }}>容器</div><Containers containers={containers} cpus={monitor?.docker.cpus ?? null} /></div>}
      {run.replayOf && <p style={{ marginTop: 10 }}>这是 <Link className="link" to={`/runs/${run.replayOf}`}>原运行</Link> 的重放</p>}
      {replays.length > 0 && <div style={{ marginTop: 12 }}>
        <div className="row" style={{ marginBottom: 4 }}><span className="faint small grow">重放</span>
          <button className="ghost small" onClick={onCompare}><Columns2 size={13} />对比</button></div>
        {replays.map(entry => <Link key={entry.id} to={`/runs/${entry.id}`} className="line-item">
          <span className="ellipsis">{entry.agent ? agentName[entry.agent] : '—'} · {entry.model || '默认模型'}</span>
          {entry.passed === null ? <span className="faint small">{entry.status}</span> : <Badge tone={entry.passed ? 'ok' : 'bad'}>{entry.passed ? '通过' : '没通过'}</Badge>}
        </Link>)}</div>}
    </Fact>
    <Fact title="原始内容" side={item.url && <a className="link small" href={item.url} target="_blank" rel="noreferrer">GitHub ↗</a>}>
      <p className="faint small">{item.author} · {item.thread.length} 条评论{item.notes.length ? ` · 你补充了 ${item.notes.length} 条` : ''}</p>
      <More label="正文"><Markdown>{item.body || '（空）'}</Markdown></More>
    </Fact>
    {diff && <DiffModal runId={run.id} onClose={() => setDiff(false)} />}
  </aside>;
}

export function RunPage() {
  const { runId = '' } = useParams();
  const queryClient = useQueryClient(), navigate = useNavigate();
  const detail = useQuery({ queryKey: ['run', runId], queryFn: () => api<RunDetail>(`/runs/${runId}`) });
  const { events, streaming } = useRunEvents(runId);
  const [replay, setReplay] = useState(false);
  const [compare, setCompare] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [summaryOpen, setSummaryOpen] = useState(true);
  const [atBottom, setAtBottom] = useState(true);
  const cancel = useMutation({ mutationFn: () => api(`/runs/${runId}/cancel`, { body: {} }), onSuccess: () => { setConfirmStop(false); toast('已停止'); void queryClient.invalidateQueries({ queryKey: ['run', runId] }); } });
  const again = useMutation({ mutationFn: () => api<{ runId: string }>(`/runs/${runId}/retry`, { body: {} }), onSuccess: ({ runId: next }) => navigate(`/runs/${next}`) });
  const bottom = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    const onScroll = () => {
      const near = window.innerHeight + window.scrollY >= document.body.scrollHeight - 160;
      follow.current = near;
      setAtBottom(near);
    };
    window.addEventListener('scroll', onScroll);
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  const following = detail.data ? ['running', 'queued'].includes(detail.data.run.status) : false;
  useEffect(() => { if (following && follow.current) bottom.current?.scrollIntoView({ block: 'end', behavior: 'smooth' }); }, [events.length, streaming, following]);
  if (detail.error) return <div className="page"><div className="notice bad">{errorText(detail.error)}</div></div>;
  if (!detail.data) return <div className="page wide"><Skeleton rows={8} /></div>;
  const { run, item } = detail.data;
  const live = run.status === 'running' || run.status === 'queued';
  const elapsed = new Date(run.finishedAt ?? run.updatedAt).getTime() - new Date(run.createdAt).getTime();
  return <div className="page wide">
    <div className="crumbs"><Link to="/">收件箱</Link><ChevronRight size={12} /><Link to={`/projects/${run.projectId}`}>{run.projectName}</Link></div>
    <header className="page-head run-head">
      <div className="title">
        <h1 title={run.decision?.title ?? item.title}>{run.decision?.title ?? item.title}</h1>
        <div className="sub"><Status run={run} />
          <span className="sep" />{item.url ? <a className="row" style={{ gap: 4 }} href={item.url} target="_blank" rel="noreferrer"><GithubMark size={12} />{item.kind === 'pull_request' ? `PR #${item.number}` : `#${item.number}`}</a>
            : item.kind === 'onboarding' ? <span className="row" style={{ gap: 4 }}><Sparkles size={12} />项目分析</span>
            : item.kind === 'consolidate' ? <span className="row" style={{ gap: 4 }}><Sparkles size={12} />记忆整理</span>
            : item.kind === 'acceptance' ? <span className="row" style={{ gap: 4 }}><PackageCheck size={12} />项目验收</span>
            : <span className="row" style={{ gap: 4 }}><MessageSquare size={12} />消息</span>}
          {run.agent && <><span className="sep" /><span>{agentName[run.agent]}</span></>}
          {!live && <><span className="sep" /><span>{duration(elapsed)}</span></>}
          {run.usage.costUsd > 0 && <><span className="sep" /><span>{money(run.usage.costUsd)}</span></>}
          {run.replayOf && <Badge>重放</Badge>}
        </div>
      </div>
      <div className="row wrap">
        {run.decision && run.baseSha && !run.replayOf && !live && <button className="ghost" onClick={() => setReplay(true)}><Repeat size={15} />重放</button>}
        <button className="ghost" onClick={() => { window.location.href = `/api/runs/${run.id}/bundle`; }}><Download size={15} />导出</button>
        {live && <button className="danger" onClick={() => setConfirmStop(true)} disabled={cancel.isPending}><Square size={13} fill="currentColor" />停止</button>}
        {['done', 'cancelled'].includes(run.status) && !run.replayOf && <button onClick={() => again.mutate()} disabled={again.isPending}><RotateCcw size={15} />{item.kind === 'acceptance' ? '按当前配置重跑' : '重新处理'}</button>}
      </div>
    </header>
    <Rail detail={detail.data} />
    <div className="run-layout">
      <div>
        <Attention detail={detail.data} />
        {(again.error || cancel.error) && <p className="error-text" role="alert">{errorText(again.error ?? cancel.error)}</p>}
        {!live && <section className={`summary ${summaryOpen ? 'open' : ''}`}>
          <div className="summary-head">
            <button type="button" className="summary-toggle" aria-expanded={summaryOpen} onClick={() => setSummaryOpen(open => !open)}>
              <ChevronRight size={13} className="summary-chevron" /><h2>总结</h2>
            </button>
            <CopyButton text={detail.data.brief} />
          </div>
          {summaryOpen && <Markdown>{detail.data.brief}</Markdown>}
        </section>}
        <div className="section-label">{live && <span className="live-dot" />}过程</div>
        <Timeline events={events} streaming={streaming} running={run.status === 'running'} />
        {live && item.kind !== 'acceptance' && <InterjectBar runId={run.id} running={run.status === 'running'} />}
        <div ref={bottom} />
      </div>
      <Facts detail={detail.data} onCompare={() => setCompare(true)} />
    </div>
    {live && !atBottom && <button type="button" className="primary small jump-bottom" onClick={() => {
      follow.current = true; setAtBottom(true); bottom.current?.scrollIntoView({ block: 'end', behavior: 'smooth' });
    }}><ArrowDown size={13} />回到最新输出</button>}
    {confirmStop && <ConfirmModal title="停止这次运行？" message="将终止当前正在运行的容器或进程。已经做出的改动会保留，之后可以点击「重新处理」。"
      confirmLabel="停止运行" danger busy={cancel.isPending} onConfirm={() => cancel.mutate()} onClose={() => setConfirmStop(false)} />}
    {replay && <ReplayForm detail={detail.data} onClose={() => setReplay(false)} />}
    {compare && <CompareModal detail={detail.data} onClose={() => setCompare(false)} />}
  </div>;
}
