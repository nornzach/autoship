import type { AttemptView, DeliveryView } from '../../../packages/contracts/src/delivery.js';
import { Icon } from './icons.js';
import { dateText, elapsed, money, reasonText, stageNames } from './task-presenter.js';
import './rounds.css';

// Shows how much of the bounded repair budget a task has used and what each repair was for.
// Executions and repairs are listed separately on purpose: a coding attempt can also be
// replaced by lease expiry or crash recovery, so attempts cannot be paired with repairs by position.
const stateText: Record<AttemptView['status'], string> = { running: '进行中', succeeded: '编码完成', abandoned: '中断 / 未通过', cancelled: '已取消' };

export function CodingRounds({ view }: { view: DeliveryView }) {
  const attempts = (view.attempts ?? []).filter(attempt => attempt.stage === 'coding');
  const repairs = view.data?.repairContext ?? [];
  const used = view.data?.repairCount ?? repairs.length;
  const limit = view.data?.configuration?.values['ai.gates'].maxRepairs;
  if (!attempts.length && !used) return null;
  return <section className="inspector-section coding-rounds" aria-label="编码与修复">
    <h2><Icon name="refresh" size={16} />编码与修复</h2>
    <p className="rounds-summary">已修复 <strong>{used}</strong>{limit !== undefined && <> / 上限 {limit}</>} 次 · 编码执行 <strong>{attempts.length}</strong> 次</p>
    {limit !== undefined && limit > 0 && <span className="rounds-meter" role="img" aria-label={`已使用 ${used} 次修复，共 ${limit} 次`}>
      {Array.from({ length: limit }, (_, index) => <i key={index} className={index < used ? 'used' : ''} />)}</span>}
    {repairs.length > 0 && <>
      <h3>修复记录</h3>
      <ol className="rounds-list">{repairs.map((repair, index) => <li key={`${repair.digest}-${index}`} className="abandoned">
        <div className="round-head"><strong>第 {index + 1} 次修复</strong></div>
        <p className="round-reason"><Icon name="arrow" size={11} />{stageNames[repair.stage as keyof typeof stageNames] ?? repair.stage}未通过：{reasonText(repair.reason)}</p>
        {repair.excerpt && <details><summary>失败摘要（回传给下一次编码）</summary><pre className="log-excerpt">{repair.excerpt.slice(0, 600)}</pre></details>}
      </li>)}</ol>
    </>}
    {attempts.length > 0 && <>
      <h3>编码执行</h3>
      <ol className="rounds-list">{attempts.map((attempt, index) => {
        const calls = (view.calls ?? []).filter(call => call.attemptId === attempt.id);
        return <li key={attempt.id} className={attempt.status}>
          <div className="round-head"><strong>执行 {index + 1}</strong><span className={`attempt-state ${attempt.status}`}>{stateText[attempt.status]}</span></div>
          <p className="fine-print">{dateText(attempt.startedAt)} · {attempt.endedAt ? `用时 ${elapsed(attempt.startedAt, attempt.endedAt)}` : '进行中'}
            {calls.length > 0 && ` · ${calls.length} 次模型请求 · ${money(calls.reduce((sum, call) => sum + call.chargedMicrousd, 0))}`}</p>
        </li>;
      })}</ol>
    </>}
    <p className="fine-print">每次修复都会带着失败证据重新编码，并回到独立验证；达到上限仍未通过则停止并等待处理，不会无限重试。</p>
  </section>;
}
