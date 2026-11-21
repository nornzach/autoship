import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Action, AgentId, AgentStatus, ModelChoice, Phase, RunDetail, RunEvent, StepPoint } from '../../../../packages/contracts/src/index.js';
import { api, errorText } from '../api.js';
import { actionLabel, ago, decisionLabel, duration, money, phaseLabel, pointLabel, runState, runTone, sourceLabel, tokens, waitingLabel } from '../format.js';
import { useRunEvents } from '../live.js';
import { Markdown, Modal, ModelPicker, Pill, useProviders } from '../ui.js';

const after: Partial<Record<Phase, StepPoint>> = { triage: 'after_triage', verify: 'after_verify', deliver: 'after_deliver' };

function Stepper({ detail }: { detail: RunDetail }) {
  const { run, flow } = detail;
  const skipsCode = run.decision && run.decision.action !== 'implement';
  const nodes: { key: string; label: string; phase: Phase; stepId?: string }[] = [];
  for (const phase of ['triage', 'work', 'verify', 'deliver', 'done'] as Phase[]) {
    if (skipsCode && (phase === 'work' || phase === 'verify')) continue;
    nodes.push({ key: phase, label: phaseLabel[phase], phase });
    const point = after[phase];
    if (point && !(skipsCode && point === 'after_verify') && !run.replayOf) {
      for (const step of flow.filter(entry => entry.enabled && entry.at === point)) nodes.push({ key: step.id, label: step.name, phase: 'step', stepId: step.id });
    }
  }
  const index = run.phase === 'step' && run.stepQueue
    ? nodes.findIndex(node => node.stepId === run.stepQueue!.ids[0])
    : nodes.findIndex(node => node.phase === run.phase && !node.stepId);
  return <div className="stepper">{nodes.map((node, position) => {
    const finished = position < index || run.status === 'done';
    const current = position === index && run.status !== 'done';
    const failedStep = node.stepId && [...run.steps].reverse().find(result => result.stepId === node.stepId)?.verdict === 'fail';
    const state = current ? `current ${run.status === 'waiting' ? 'waiting' : run.status === 'failed' ? 'failed' : ''}` : finished ? 'done' : '';
    return <span key={node.key} className="row" style={{ gap: 6 }}>
      {position > 0 && <span className="step-line" />}
      <span className={`step ${state} ${node.stepId ? 'flow-node' : ''}`}><span className="mark">{finished ? '✓' : current && failedStep ? '✕' : ''}</span>{node.label}
        {node.phase === 'work' && run.round > 1 ? ` · 第 ${run.round} 轮` : ''}</span>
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
  const status = !result ? <span className="status-icon run">●</span> : result.data.ok ? <span className="status-icon ok">✓</span> : <span className="status-icon bad">✕</span>;
  const output = result ? String(result.data.output ?? '') : '';
  const input = event.data.input as any;
  const body = [name.toLowerCase().includes('edit') && input?.oldText !== undefined ? `- ${input.oldText}\n+ ${input.newText}` : '',
    name.toLowerCase().includes('edit') && input?.old_string !== undefined ? `- ${input.old_string}\n+ ${input.new_string}` : '', output].filter(Boolean).join('\n\n');
  return <details className="t-tool">
    <summary>{status}<span className="tool-name">{name}</span><span className="tool-arg">{toolArgument(name, input)}</span></summary>
    {body && <pre>{body}</pre>}
  </details>;
}

function CommandRow({ event, final }: { event: RunEvent; final?: RunEvent }) {
  const data = (final ?? event).data;
  const done = data.exitCode !== undefined;
  const ok = data.exitCode === 0;
  return <details className="t-tool">
    <summary>
      <span className={`status-icon ${!done ? 'run' : ok ? 'ok' : 'bad'}`}>{!done ? '●' : ok ? '✓' : '✕'}</span>
      <span className="tool-name">验证</span>
      <span className="tool-arg">$ {String(data.command)}</span>
      {done && <span className="faint small-text">{data.exitCode === null ? '超时' : `退出码 ${data.exitCode}`} · {duration(Number(data.durationMs))}</span>}
    </summary>
    {done && <pre>{String(data.tail || '（无输出）')}</pre>}
  </details>;
}

function NoteRow({ event }: { event: RunEvent }) {
  const data = event.data as Record<string, any>;
  if (data.kind === 'decision') {
    const decision = data.decision;
    return <div className="t-note"><strong>判断：{decisionLabel[decision.action as keyof typeof decisionLabel]}</strong> · {decision.reason}</div>;
  }
  if (data.kind === 'diff') return <div className="t-note">改动 <span className="add">+{data.diff.added}</span> <span className="del">−{data.diff.removed}</span> · {data.diff.files.length} 个文件</div>;
  if (data.kind === 'step') return <div className={`t-note ${data.verdict === 'pass' ? 'green' : 'red'}`}>
    <strong>{data.verdict === 'pass' ? '✓' : '✕'} {data.name}</strong> · {data.summary}{data.edited ? ' · 改了代码' : ''}
    {data.issues?.length > 0 && <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>{data.issues.map((issue: string, index: number) => <li key={index}>{issue}</li>)}</ul>}
  </div>;
  if (data.kind === 'waiting') return <div className="t-note amber">{data.message}</div>;
  if (data.kind === 'notify') return <div className={`t-note ${data.ok ? '' : 'red'}`}>{data.ok ? '✉ ' : '✕ '}{data.message}</div>;
  return <div className="t-note">{data.message}</div>;
}

function Timeline({ events, streaming, running }: { events: RunEvent[]; streaming: string | null; running: boolean }) {
  const results = useMemo(() => new Map(events.filter(event => event.type === 'tool_result').map(event => [String(event.data.id), event])), [events]);
  const commandFinals = useMemo(() => {
    const map = new Map<number, RunEvent>();
    events.forEach((event, index) => {
      if (event.type !== 'command' || event.data.state !== 'running') return;
      const final = events.slice(index + 1).find(next => next.type === 'command' && next.data.command === event.data.command && next.data.state === undefined);
      if (final) map.set(event.seq, final);
    });
    return map;
  }, [events]);
  const consumed = new Set([...commandFinals.values()].map(event => event.seq));
  const verdictSessions = useMemo(() => new Set(events.filter(event => event.type === 'session' && ['triage', 'step'].includes(String(event.data.role))).map(event => event.sessionId)), [events]);
  const rows: ReactNode[] = [];
  for (const event of events) {
    const data = event.data as Record<string, any>;
    if (event.type === 'phase') rows.push(<div key={event.seq} className="t-phase">{data.phase === 'done' ? '完成' : data.phase === 'step' ? `节点 · ${data.step}` : `${phaseLabel[data.phase as Phase]}${data.phase === 'work' && data.round ? ` · 第 ${data.round} 轮` : ''}`}<span className="faint" style={{ fontWeight: 400 }}>{new Date(event.at).toLocaleTimeString()}</span></div>);
    else if (event.type === 'session') rows.push(<div key={event.seq} className="t-session">{data.state === 'started'
      ? `${data.label ? `${data.label} · ` : ''}${data.agent} · ${data.model} · ${data.execution === 'docker' ? 'Docker' : '宿主机'} 启动`
      : `${data.state === 'done' ? '会话结束' : data.state === 'interrupted' ? '会话中断' : '会话失败'}${data.model ? ` · 实际模型 ${data.model}` : ''}${data.usage ? ` · ${tokens(data.usage.inputTokens + data.usage.outputTokens)} tokens ${money(data.usage.costUsd)}` : ''}${data.error ? ` · ${data.error}` : ''}`}</div>);
    else if (event.type === 'message' && verdictSessions.has(event.sessionId) && splitVerdict(String(data.text))) {
      const { prose, json } = splitVerdict(String(data.text))!;
      if (prose) rows.push(<div key={`${event.seq}-prose`} className="t-message"><span className="avatar">AI</span><Markdown>{prose}</Markdown></div>);
      rows.push(<details key={event.seq} className="t-thinking"><summary>结论 JSON</summary><pre className="log">{json}</pre></details>);
    }
    else if (event.type === 'message') rows.push(<div key={event.seq} className="t-message"><span className="avatar">AI</span><Markdown>{String(data.text)}</Markdown></div>);
    else if (event.type === 'thinking') rows.push(<details key={event.seq} className="t-thinking"><summary>思考</summary><div>{String(data.text)}</div></details>);
    else if (event.type === 'tool') rows.push(<ToolRow key={event.seq} event={event} result={results.get(String(data.id))} />);
    else if (event.type === 'command' && !consumed.has(event.seq)) rows.push(<CommandRow key={event.seq} event={event} final={commandFinals.get(event.seq)} />);
    else if (event.type === 'note') rows.push(<NoteRow key={event.seq} event={event} />);
    else if (event.type === 'action' && data.kind === 'reply' && data.status === 'done' && data.result?.text) rows.push(<div key={event.seq} className="t-message">
      <span className="avatar system">↩</span><div className="stack tight"><span className="faint small-text">{data.result.url ? <>已回复 · <a href={data.result.url} target="_blank" rel="noreferrer">在 GitHub 查看</a></> : '回复你'}</span><Markdown>{String(data.result.text)}</Markdown></div>
    </div>);
    else if (event.type === 'action') rows.push(<div key={event.seq} className={`t-note ${data.status === 'failed' ? 'red' : data.status === 'proposed' ? 'amber' : data.status === 'done' ? 'green' : ''}`}>
      {{ done: '✓ ', failed: '✕ ', proposed: '等你确认：', skipped: '跳过：', approved: '✓ ', rejected: '✕ ' }[String(data.status)] ?? ''}{String(data.summary)}
      {data.result?.url && <> · <a href={data.result.url} target="_blank" rel="noreferrer">{String(data.result.url).replace('https://github.com/', '')}</a></>}
      {data.error && ` · ${data.error}`}
    </div>);
    else if (event.type === 'error') rows.push(<div key={event.seq} className="t-note red">✕ {String(data.message)}</div>);
  }
  if (streaming) rows.push(<div key="streaming" className="t-message"><span className="avatar">AI</span><div className="markdown typing" style={{ whiteSpace: 'pre-wrap' }}>{streaming}</div></div>);
  else if (running) rows.push(<div key="working" className="t-session typing">处理中</div>);
  return <div className="timeline">{rows.length ? rows : <p className="faint">等待开始…</p>}</div>;
}

function WaitingPanel({ detail }: { detail: RunDetail }) {
  const { run, actions } = detail;
  const queryClient = useQueryClient();
  const pending = actions.find(action => action.status === 'proposed');
  const [text, setText] = useState(() => String(pending?.payload.text ?? ''));
  const [message, setMessage] = useState('');
  useEffect(() => setText(String(pending?.payload.text ?? '')), [pending?.id]);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['run', run.id] });
  const decide = useMutation({ mutationFn: (verdict: 'approve' | 'reject') => api(`/actions/${pending!.id}/${verdict}`, { body: pending?.kind === 'reply' ? { text } : {} }), onSuccess: refresh });
  const retry = useMutation({ mutationFn: (options: { phase?: 'verify'; skip?: boolean }) => api(`/runs/${run.id}/retry`, { body: { message, ...options } }), onSuccess: () => { setMessage(''); void refresh(); } });
  const cancel = useMutation({ mutationFn: () => api(`/runs/${run.id}/cancel`, { body: {} }), onSuccess: refresh });
  const error = decide.error ?? retry.error ?? cancel.error;
  if (run.status === 'failed') return <div className="banner red"><div className="grow stack tight">
    <div className="banner-title">出错了</div><p style={{ whiteSpace: 'pre-wrap' }}>{run.error}</p>
    <textarea rows={2} placeholder="可选：补充说明，重试时交给 agent" value={message} onChange={event => setMessage(event.target.value)} />
    <div className="row"><button className="primary" disabled={retry.isPending} onClick={() => retry.mutate({})}>重试</button><button onClick={() => cancel.mutate()}>放弃</button></div>
    {error && <p className="error-text">{errorText(error)}</p>}
  </div></div>;
  if (run.status !== 'waiting') return null;
  if (run.waiting?.kind === 'approval' && pending) return <div className="banner amber"><div className="grow stack tight">
    <div className="banner-title">等你确认：{run.waiting.message}</div>
    {pending.kind === 'reply' && <textarea rows={6} value={text} onChange={event => setText(event.target.value)} />}
    {pending.kind === 'code' && run.decision?.plan && <Markdown>{run.decision.plan}</Markdown>}
    <div className="row"><button className="primary" disabled={decide.isPending} onClick={() => decide.mutate('approve')}>{pending.kind === 'reply' ? '发送' : '批准'}</button>
      <button disabled={decide.isPending} onClick={() => decide.mutate('reject')}>不要</button></div>
    {error && <p className="error-text">{errorText(error)}</p>}
  </div></div>;
  const kind = run.waiting?.kind ?? 'question';
  const question = kind === 'question';
  const stepFailed = kind === 'step_failed';
  const placeholder = question ? '回答，它会带着你的回答重新判断'
    : stepFailed ? (run.stepQueue?.at === 'after_triage' ? '可选：补充说明，带着它重新判断' : '可选：补充说明，重新跑这个节点')
    : '可选：告诉 agent 该怎么改，再来一轮';
  const primary = question ? '回答并继续' : stepFailed ? (run.stepQueue?.at === 'after_triage' ? '重新判断' : '重新检查') : '再来一轮';
  return <div className="banner amber"><div className="grow stack tight">
    <div className="banner-title">{question ? '它在问你' : waitingLabel[kind]}</div>
    <Markdown>{run.waiting?.message ?? ''}</Markdown>
    <textarea rows={3} placeholder={placeholder} value={message} onChange={event => setMessage(event.target.value)} />
    <div className="row wrap"><button className="primary" disabled={retry.isPending || question && !message.trim()} onClick={() => retry.mutate({})}>{primary}</button>
      {kind === 'stuck' && run.verify && !run.verify.passed && <button disabled={retry.isPending} onClick={() => retry.mutate({ phase: 'verify' })}>只重新验证</button>}
      {stepFailed && <button disabled={retry.isPending} onClick={() => retry.mutate({ skip: true })}>忽略，继续</button>}
      <button onClick={() => cancel.mutate()}>结束</button></div>
    {error && <p className="error-text">{errorText(error)}</p>}
  </div></div>;
}

function Brief({ detail }: { detail: RunDetail }) {
  const [copied, setCopied] = useState(false);
  const copy = () => { void navigator.clipboard.writeText(detail.brief).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); };
  return <div className="card"><div className="card-head"><h3 className="grow">简报</h3><button className="small ghost" onClick={copy}>{copied ? '已复制' : '复制'}</button></div>
    <div className="brief"><Markdown>{detail.brief}</Markdown></div></div>;
}

function DiffModal({ runId, onClose }: { runId: string; onClose: () => void }) {
  const patch = useQuery({ queryKey: ['diff', runId], queryFn: () => api<string>(`/runs/${runId}/diff`) });
  return <Modal title="改动" large onClose={onClose}>
    <div className="diff">{(patch.data ?? '').split('\n').map((line, index) => <div key={index} className={
      line.startsWith('diff --git') ? 'd-file' : line.startsWith('@@') ? 'd-hunk' : line.startsWith('+') && !line.startsWith('+++') ? 'd-add' : line.startsWith('-') && !line.startsWith('---') ? 'd-del' : ''}>{line || ' '}</div>)}</div>
  </Modal>;
}

function ActionList({ actions }: { actions: Action[] }) {
  const icon = { pending: '○', proposed: '?', approved: '●', done: '✓', failed: '✕', skipped: '–', rejected: '✕' } as const;
  return <div className="stack tight">{actions.map(action => <div key={action.id} className="row small-text">
    <span className={`status-icon ${action.status === 'done' ? 'ok' : action.status === 'failed' || action.status === 'rejected' ? 'bad' : ''}`}>{icon[action.status]}</span>
    <span className="grow">{actionLabel[action.kind]}<span className="faint"> · {action.status === 'skipped' ? (action.level === 'off' ? '策略为不做' : '前置动作没完成') : action.status === 'pending' ? `策略：${{ auto: '自动', ask: '问我', off: '不做' }[action.level]}` : { proposed: '等你确认', approved: '已批准', done: '完成', failed: '失败', rejected: '你拒绝了', pending: '' }[action.status]}</span></span>
    {typeof action.result?.url === 'string' && <a href={action.result.url} target="_blank" rel="noreferrer">打开</a>}
  </div>)}</div>;
}

function ReplayForm({ detail, onClose }: { detail: RunDetail; onClose: () => void }) {
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api<AgentStatus[]>('/agents') }).data ?? [];
  const providers = useProviders().data ?? [];
  const [agent, setAgent] = useState<AgentId>(detail.run.agent === 'pi' ? 'claude-code' : 'pi');
  const [choice, setChoice] = useState<ModelChoice>({ providerId: providers[0]?.id ?? null, model: providers[0]?.models[0] ?? '' });
  const navigate = useNavigate();
  const replay = useMutation({ mutationFn: () => api<{ runId: string }>(`/runs/${detail.run.id}/replay`, { body: { agent, ...choice } }), onSuccess: ({ runId }) => { onClose(); navigate(`/runs/${runId}`); } });
  return <Modal title="用其他 agent 重放" onClose={onClose} footer={<><button onClick={onClose}>取消</button><button className="primary" disabled={replay.isPending} onClick={() => replay.mutate()}>开始重放</button></>}>
    <div className="stack">
      <p className="subtle">从同一个基线提交、同一份指令和判断开始，用同样的验证命令打分。重放不会推送、评论或合并。</p>
      <select value={agent} onChange={event => setAgent(event.target.value as AgentId)}>{agents.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}</select>
      <ModelPicker value={choice} onChange={setChoice} allowNative protocols={agents.find(entry => entry.id === agent)?.protocols} />
      {replay.error && <p className="error-text">{errorText(replay.error)}</p>}
    </div>
  </Modal>;
}

function Side({ detail }: { detail: RunDetail }) {
  const { run, item, actions, sessions, replays } = detail;
  const [diff, setDiff] = useState(false), [replay, setReplay] = useState(false), [body, setBody] = useState(false);
  const providers = useProviders().data ?? [];
  const provider = providers.find(entry => entry.id === run.providerId);
  return <aside className="run-side">
    {run.decision && <div className="card"><div className="card-head"><h3 className="grow">判断</h3><Pill tone="accent">{decisionLabel[run.decision.action]}</Pill>
      <Pill tone={run.decision.risk === 'high' ? 'red' : run.decision.risk === 'medium' ? 'amber' : 'green'}>风险 {{ low: '低', medium: '中', high: '高' }[run.decision.risk]}</Pill></div>
      <div className="card-body stack tight">
        <p>{run.decision.reason}</p>
        {run.decision.plan && <details><summary className="subtle small-text" style={{ cursor: 'pointer' }}>计划</summary><div style={{ marginTop: 6 }}><Markdown>{run.decision.plan}</Markdown></div></details>}
        {run.decision.reply && <details><summary className="subtle small-text" style={{ cursor: 'pointer' }}>回复草稿</summary><div style={{ marginTop: 6 }}><Markdown>{run.decision.reply}</Markdown></div></details>}
        {run.decision.verify.length > 0 && <details><summary className="subtle small-text" style={{ cursor: 'pointer' }}>验证计划</summary><div className="stack tight" style={{ marginTop: 6 }}>
          {run.decision.verify.map(command => <code key={command} className="small-text">{command}</code>)}</div></details>}
      </div></div>}
    {run.diff && <div className="card"><div className="card-head"><h3 className="grow">改动</h3><span className="add">+{run.diff.added}</span><span className="del">−{run.diff.removed}</span>
      <button className="small" onClick={() => setDiff(true)}>查看</button></div>
      <div className="card-body">{run.diff.files.slice(0, 12).map(file => <div className="file-row" key={file.path}><span className="path" title={file.path}>{file.path}</span><span className="add">+{file.added}</span><span className="del">−{file.removed}</span></div>)}
        {run.diff.files.length > 12 && <p className="faint small-text">还有 {run.diff.files.length - 12} 个文件</p>}
        {run.result?.summary && <p className="subtle small-text" style={{ marginTop: 8 }}>{run.result.summary}</p>}</div></div>}
    {run.verify && <div className="card"><div className="card-head"><h3 className="grow">验证 · 第 {run.verify.round} 轮</h3><Pill tone={run.verify.passed ? 'green' : 'red'}>{run.verify.passed ? '通过' : '未通过'}</Pill></div>
      <div className="card-body stack tight">{run.verify.commands.length ? run.verify.commands.map(command => <div key={command.command} className="row small-text">
        <span className={`status-icon ${command.exitCode === 0 ? 'ok' : 'bad'}`}>{command.exitCode === 0 ? '✓' : '✕'}</span><code className="grow ellipsis">{command.command}</code><span className="faint">{duration(command.durationMs)}</span>
      </div>) : <p className="faint small-text">agent 判断这次改动不需要命令验证</p>}</div></div>}
    {run.steps.length > 0 && <div className="card"><div className="card-head"><h3 className="grow">节点</h3></div>
      <div className="card-body stack tight">{run.steps.map((step, index) => <details key={`${step.stepId}-${index}`}>
        <summary className="row small-text" style={{ cursor: 'pointer' }}><span className={`status-icon ${step.verdict === 'pass' ? 'ok' : 'bad'}`}>{step.verdict === 'pass' ? '✓' : '✕'}</span>
          <span className="grow ellipsis">{step.name}<span className="faint"> · {pointLabel[step.at]}{step.round ? ` · 第 ${step.round} 轮` : ''}{step.edited ? ' · 改了代码' : ''}</span></span></summary>
        <div className="small-text subtle" style={{ padding: '4px 0 4px 24px' }}>{step.summary}
          {step.issues.length > 0 && <ul style={{ margin: '4px 0 0', paddingLeft: 16 }}>{step.issues.map((issue, position) => <li key={position}>{issue}</li>)}</ul>}</div>
      </details>)}</div></div>}
    {actions.length > 0 && <div className="card"><div className="card-head"><h3>对外动作</h3></div><div className="card-body"><ActionList actions={actions} /></div></div>}
    <div className="card"><div className="card-head"><h3 className="grow">运行</h3>{run.decision && run.baseSha && !run.replayOf && <button className="small" onClick={() => setReplay(true)}>重放</button>}
      <button className="small" onClick={() => { window.location.href = `/api/runs/${run.id}/bundle`; }}>导出</button></div>
      <div className="card-body"><dl className="kv">
        <dt>Agent</dt><dd>{run.agent ?? '—'}{run.model ? ` · ${run.model}` : ''}{provider ? <span className="faint"> · {provider.name}</span> : ''}</dd>
        <dt>环境</dt><dd>{run.execution === 'docker' ? 'Docker' : '宿主机'}</dd>
        {run.branch && <><dt>分支</dt><dd className="mono">{run.branch}</dd></>}
        {run.baseSha && <><dt>基线</dt><dd className="mono">{run.baseSha.slice(0, 10)}</dd></>}
        <dt>用量</dt><dd>{tokens(run.usage.inputTokens)} 入 · {tokens(run.usage.outputTokens)} 出{run.usage.cacheReadTokens ? ` · ${tokens(run.usage.cacheReadTokens)} 缓存` : ''} {money(run.usage.costUsd)}</dd>
        <dt>开始</dt><dd>{ago(run.createdAt)}</dd>
        <dt>会话</dt><dd>{sessions.length ? sessions.map(session => <div key={session.id} className="small-text">{session.role === 'triage' ? '判断' : session.role === 'work' ? '编码' : detail.run.steps.find(step => step.sessionId === session.id)?.name ?? '节点'} · {session.agent}{session.model ? ` · ${session.model}` : ''} · {{ running: '进行中', done: '完成', failed: '失败', interrupted: '中断' }[session.status]}</div>) : '—'}</dd>
      </dl>
      {run.replayOf && <p className="small-text" style={{ marginTop: 8 }}>这是 <Link to={`/runs/${run.replayOf}`}>原运行</Link> 的重放</p>}
      {replays.length > 0 && <div style={{ marginTop: 10 }}><div className="section-title">重放</div>{replays.map(entry => <Link key={entry.id} to={`/runs/${entry.id}`} className="row small-text" style={{ padding: '3px 0' }}>
        <span className="grow">{entry.agent} · {entry.model || '默认模型'}</span>{entry.passed === null ? <span className="faint">{entry.status}</span> : <Pill tone={entry.passed ? 'green' : 'red'}>{entry.passed ? '通过' : '未通过'}</Pill>}
      </Link>)}</div>}
      </div></div>
    <div className="card"><div className="card-head"><h3 className="grow">原始内容</h3>{item.url && <a href={item.url} target="_blank" rel="noreferrer" className="small-text">GitHub ↗</a>}</div>
      <div className="card-body stack tight">
        <p className="small-text subtle">{item.author} · {item.thread.length} 条评论{item.notes.length ? ` · 你补充了 ${item.notes.length} 条` : ''}</p>
        {body ? <Markdown>{item.body || '（空）'}</Markdown> : <button className="small ghost" style={{ alignSelf: 'flex-start' }} onClick={() => setBody(true)}>展开正文</button>}
      </div></div>
    {diff && <DiffModal runId={run.id} onClose={() => setDiff(false)} />}
    {replay && <ReplayForm detail={detail} onClose={() => setReplay(false)} />}
  </aside>;
}

export function RunPage() {
  const { runId = '' } = useParams();
  const queryClient = useQueryClient();
  const detail = useQuery({ queryKey: ['run', runId], queryFn: () => api<RunDetail>(`/runs/${runId}`) });
  const { events, streaming } = useRunEvents(runId);
  const cancel = useMutation({ mutationFn: () => api(`/runs/${runId}/cancel`, { body: {} }), onSuccess: () => queryClient.invalidateQueries({ queryKey: ['run', runId] }) });
  const again = useMutation({ mutationFn: () => api<{ runId: string }>(`/runs/${runId}/retry`, { body: {} }), onSuccess: ({ runId: next }) => navigate(`/runs/${next}`) });
  const navigate = useNavigate();
  const bottom = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    const onScroll = () => { follow.current = window.innerHeight + window.scrollY >= document.body.scrollHeight - 160; };
    window.addEventListener('scroll', onScroll);
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  useEffect(() => { if (follow.current) bottom.current?.scrollIntoView({ block: 'end' }); }, [events.length, streaming]);
  if (detail.error) return <div className="page"><p className="error-text">{errorText(detail.error)}</p></div>;
  if (!detail.data) return null;
  const { run, item } = detail.data;
  const live = run.status === 'running' || run.status === 'queued';
  return <div className="page wide">
    <div className="page-head" style={{ marginBottom: 6 }}>
      <Link to="/" className="faint">收件箱</Link><span className="faint">/</span><Link to={`/projects/${run.projectId}`} className="faint">{run.projectName}</Link>
    </div>
    <div className="page-head">
      <span className="tag">{sourceLabel(item)}</span>
      <h1 className="grow" style={{ minWidth: 200 }}>{run.decision?.title ?? item.title}</h1>
      <Pill tone={runTone(run)}>{runState(run)}</Pill>
      {live && <button className="danger" onClick={() => cancel.mutate()} disabled={cancel.isPending}>停止</button>}
      {['done', 'cancelled'].includes(run.status) && !run.replayOf && <button onClick={() => again.mutate()} disabled={again.isPending}>重新处理</button>}
    </div>
    <Stepper detail={detail.data} />
    <div className="run-layout">
      <div className="stack">
        <WaitingPanel detail={detail.data} />
        {!live && <Brief detail={detail.data} />}
        <div className="card pad"><Timeline events={events} streaming={streaming?.text ?? null} running={run.status === 'running'} /><div ref={bottom} /></div>
      </div>
      <Side detail={detail.data} />
    </div>
  </div>;
}
