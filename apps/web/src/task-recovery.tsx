import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { RunDetail } from '../../../packages/contracts/src/index.js';
import type { RecoveryView, SemanticExceptionInput, SemanticExceptionReceipt } from '../../../packages/contracts/src/recovery.js';
import { api, ApiError, errorText } from './api.js';
import { dateText, stageNames } from './task-presenter.js';
import { Icon } from './icons.js';
import './recovery.css';

const recoveryReasons: Record<string, string> = {
  recovery_plan_evidence_missing: '缺少方案、验收或源码快照',
  recovery_review_evidence_missing: '缺少产物或独立验收',
  execution_disabled: '项目已暂停',
  execution_paused: '项目已暂停',
  scope_not_owned: '编辑范围已释放或转交',
  external_action_reconciliation_required: '外部结果待对账',
  recovery_not_available: '当前状态不支持语义例外',
  recovery_project_paused: '项目已暂停',
  recovery_scope_lost: '编辑范围已释放或转交',
  recovery_not_semantic_wait: '不在语义等待状态',
  recovery_active_lease: '仍有活跃执行',
  recovery_stale_generation: '任务代次已变化',
  recovery_generation_unavailable: '当前代次无法恢复',
  recovery_decision_evidence_missing: '缺少原始模型拒绝回执',
  recovery_changed_reload: '任务或证据已变化',
  recovery_binding_changed: '方案或代码已变化',
};
const problemText = (reason: string | null) => reason ? recoveryReasons[reason] ?? reason : '当前状态不支持语义例外';

export function TaskRecovery({ token, projectId, run }: { token: string; projectId: string; run: RunDetail }) {
  const base = `/projects/${projectId}/runs/${run.id}/recovery`;
  const client = useQueryClient(), dialog = useRef<HTMLDialogElement>(null), inFlight = useRef(false);
  const [selected, setSelected] = useState<RecoveryView['exception'] | null>(null);
  const [subject, setSubject] = useState<RecoveryView['exception']['subject']>(null);
  const [reason, setReason] = useState(''), [requestId, setRequestId] = useState('');
  const [lockedInput, setLockedInput] = useState<SemanticExceptionInput | null>(null);
  const [needsCheck, setNeedsCheck] = useState(false), [message, setMessage] = useState(''), [problem, setProblem] = useState('');
  const query = useQuery({ queryKey: ['run-recovery', projectId, run.id], queryFn: () => api<RecoveryView>(token, base), refetchInterval: 5000 });
  const write = useMutation({ mutationKey: ['run-recovery-write'], retry: false,
    mutationFn: (input: SemanticExceptionInput) => api<SemanticExceptionReceipt>(token, `${base}/semantic-exception`, { method: 'POST', body: JSON.stringify(input) }),
  });
  const semanticWait = ['live_plan_gate_denied', 'live_review_gate_denied'].includes(run.reason ?? '');
  const history = query.data?.history ?? [], current = query.data?.exception;
  const open = () => {
    if (!current?.available || query.isError || !current.subject) return;
    setSubject(structuredClone(current.subject));
    setSelected(structuredClone(current)); setReason(''); setRequestId(crypto.randomUUID()); setLockedInput(null);
    setNeedsCheck(false); setProblem(''); write.reset(); dialog.current?.showModal();
  };
  const refresh = async () => {
    const result = await query.refetch();
    if (result.error) { setProblem(errorText(result.error)); return; }
    const next = result.data?.exception;
    if (next?.available && next.generation === selected?.generation && next.binding === selected?.binding) {
      setNeedsCheck(false); setProblem('已读取最新状态；继续将重试同一请求。');
    } else setProblem('状态已变化，请核对介入记录后重试。');
  };
  const confirm = async () => {
    if (inFlight.current || needsCheck || !selected?.workItemId || selected.generation === null || !selected.binding || !reason.trim()) return;
    const input = lockedInput ?? { requestId, workItemId: selected.workItemId, generation: selected.generation, binding: selected.binding, reason: reason.trim() };
    inFlight.current = true; setLockedInput(input); setProblem('');
    try {
      const receipt = await write.mutateAsync(input);
      setMessage(`人工例外已记录，${stageNames[receipt.stage]}已重新排队。`);
      dialog.current?.close(); setReason(''); setLockedInput(null);
      for (const key of ['run', 'runs', 'delivery', 'monitor', 'run-recovery']) void client.invalidateQueries({ queryKey: [key, projectId] });
    } catch (error) {
      const rejected = error instanceof ApiError && error.status === 400;
      setNeedsCheck(!rejected);
      if (rejected) setLockedInput(null);
      setProblem(error instanceof ApiError && error.status === 409 ? '任务版本或证据已变化，请重新读取。'
        : `${errorText(error)}${rejected ? ' 请修正输入。' : ' 结果未确认，请先核对状态。'}`);
    } finally { inFlight.current = false; }
  };
  if (!semanticWait && !history.length && !message) return null;
  return <section className="task-recovery" aria-label="任务介入与恢复">
    <div className="recovery-heading"><div><p className="eyebrow">EXCEPTION CONTROL</p><h2>例外处置</h2></div><span><Icon name="shield" size={15} />保留原判断</span></div>
    <p>仅确认当前版本的语义判断，原分数与项目规则不变。</p>
    {message && <p className="recovery-feedback" role="status">{message}</p>}
    {query.isPending && semanticWait && <p className="fine-print" role="status">正在核对状态…</p>}
    {query.error && <p className="error" role="alert">{errorText(query.error)} <button className="text-button" onClick={() => void query.refetch()}>重新读取</button></p>}
    {semanticWait && current && <div className="recovery-actions"><div>{current.available
      ? <><strong>{current.stage === 'planning' ? '确认这份方案，继续编码' : '确认这份代码的语义，重新验证'}</strong><p className="fine-print">{current.stage === 'planning' ? '沿用已保存方案与基线' : '重跑源码规则、独立验收与回归'}</p></>
      : <p>{problemText(current.reason)} <Link to={`/projects/${projectId}/settings`}>检查项目设置</Link></p>}</div>
      <button className="quiet" disabled={!current.available || query.isError || write.isPending} onClick={open}>核对并恢复… <Icon name="arrow" size={14} /></button></div>}
    {!!history.length && <details className="recovery-history"><summary>人工介入记录 · {history.length}</summary>{history.map(item => <article key={item.id}><div><strong>{stageNames[item.stage]} · 人工语义例外</strong><time>{dateText(item.createdAt)}</time></div><p>{item.reason}</p><small>操作者 {item.actorId} · generation {item.generation} · 绑定 <code title={item.binding}>{item.binding.slice(0, 12)}</code></small></article>)}</details>}
    <dialog className="confirm-dialog recovery-dialog" ref={dialog} aria-labelledby="recovery-title" onCancel={event => { if (inFlight.current) event.preventDefault(); }}>
      <form onSubmit={event => { event.preventDefault(); void confirm(); }}>
        <p className="eyebrow">ONE ATTEMPT · BOUND EVIDENCE</p><h2 id="recovery-title">确认人工语义例外？</h2>
        <p>原拒绝与修复历史保留；确认仅对以下版本有效。</p>
        <dl className="recovery-binding"><div><dt>阶段</dt><dd>{selected?.stage ? stageNames[selected.stage] : '—'}</dd></div><div><dt>当前代次</dt><dd>{selected?.generation}</dd></div><div><dt>证据指纹</dt><dd><code>{selected?.binding}</code></dd></div></dl>
        {subject && <section className="recovery-subject"><h3>本次确认的内容</h3><p>{subject.plan}</p><p className="fine-print">基线 <code>{subject.base.slice(0, 12)}</code>{subject.artifact && <> · 产物 <code>{subject.artifact.slice(0, 12)}</code></>}</p><ul>{subject.paths.map(path => <li key={path}><code>{path}</code></li>)}</ul></section>}
        <p className="notice neutral">{selected?.stage === 'planning' ? '继续已保存方案，仍需独立验证与交付授权' : '重跑独立验证，不重新请求原判断'}</p>
        <label>确认依据<textarea required minLength={1} maxLength={1000} rows={4} disabled={write.isPending || !!lockedInput} value={reason} onChange={event => setReason(event.target.value)} placeholder="说明核对内容与接受依据，勿填密钥。" /></label>
        {problem && <p className="error" role="alert">{problem}</p>}
        {needsCheck && <button type="button" className="text-button" disabled={query.isFetching || write.isPending} onClick={() => void refresh()}>重新读取状态与介入记录</button>}
        <div className="dialog-actions"><button type="button" className="quiet" disabled={write.isPending} onClick={() => dialog.current?.close()}>暂不恢复</button><button className="primary" disabled={write.isPending || needsCheck || !reason.trim()}>{write.isPending ? '正在记录…' : lockedInput ? '重试同一确认请求' : '记录依据并恢复'}</button></div>
      </form>
    </dialog>
  </section>;
}
