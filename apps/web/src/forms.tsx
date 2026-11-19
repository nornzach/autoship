import { v4 as uuid } from 'uuid';
import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { SubmissionReceipt } from '../../../packages/contracts/src/index.js';
import { api, errorText } from './api.js';
type SubmissionDraft = { title: string; body: string };
const emptyDraft: SubmissionDraft = { title: '', body: '' };

// Owned above the routes: closing the dialog never loses a request or its retry key.
export function useSubmission(token: string) {
  const client = useQueryClient();
  const [drafts, setDrafts] = useState<Record<string, SubmissionDraft>>({});
  const identities = useRef(new Map<string, { payload: string; key: string }>());
  const inFlight = useRef(false);
  const mutation = useMutation({ mutationFn: (request: { projectId: string; payload: string; key: string }) =>
    api<SubmissionReceipt>(token, `/projects/${request.projectId}/submissions`, {
      method: 'POST', headers: { 'Idempotency-Key': request.key }, body: request.payload,
    }) });
  const draftFor = (projectId: string) => drafts[projectId] ?? emptyDraft;
  const update = (projectId: string, change: Partial<SubmissionDraft>) => {
    if (inFlight.current) return;
    setDrafts(current => ({ ...current, [projectId]: { ...(current[projectId] ?? emptyDraft), ...change } }));
  };
  const submit = async (projectId: string) => {
    if (inFlight.current) return;
    const draft = draftFor(projectId);
    if (!draft.title.trim() || !draft.body.trim()) return;
    const payload = JSON.stringify({ title: draft.title.trim(), body: draft.body.trim() });
    let identity = identities.current.get(projectId);
    if (!identity || identity.payload !== payload) {
      identity = { payload, key: uuid() };
      identities.current.set(projectId, identity);
    }
    inFlight.current = true;
    try {
      const receipt = await mutation.mutateAsync({ projectId, ...identity });
      identities.current.delete(projectId);
      setDrafts(current => ({ ...current, [projectId]: emptyDraft }));
      void client.invalidateQueries({ queryKey: ['runs', projectId] });
      return receipt;
    } catch {
      // The mutation exposes the error; the draft and identity remain available for retry.
      return undefined;
    } finally { inFlight.current = false; }
  };
  return { draftFor, update, submit, isPending: mutation.isPending, isSubmitting: () => inFlight.current,
    error: mutation.error, requestProjectId: mutation.variables?.projectId };
}
export type SubmissionController = ReturnType<typeof useSubmission>;

export function SubmitForm({ projectId, submission, onSubmit }: { projectId: string; submission: SubmissionController; onSubmit: () => void }) {
  const { title, body } = submission.draftFor(projectId);
  return <section className="panel submit-panel"><div className="section-heading"><h2>提交需求</h2><span className="tag">私密受理</span></div>
    <p className="muted">描述你希望改变的行为，以及怎样判断它已经完成。</p>
    <form onSubmit={event => { event.preventDefault(); if (!submission.isSubmitting()) onSubmit(); }} aria-busy={submission.isPending}>
      <label htmlFor="title">需求标题</label><input id="title" placeholder="例如：保存设置后，重启仍保留选择" maxLength={160} required disabled={submission.isPending} value={title} onChange={event => submission.update(projectId, { title: event.target.value })} />
      <label htmlFor="body">背景与预期结果</label><textarea id="body" placeholder="当前发生了什么？你期望怎样？可以附上复现步骤和验收条件。" rows={6} maxLength={16000} required disabled={submission.isPending} value={body} onChange={event => submission.update(projectId, { body: event.target.value })} />
      <button className="primary" disabled={submission.isPending || !title.trim() || !body.trim()}>{submission.isPending ? '正在保存…' : '提交并跟踪 →'}</button>
      {submission.isPending && <p className="fine-print" role="status">正在等待保存回执，请勿离开页面；提交期间不能关闭或重复提交。</p>}
      {submission.error && submission.requestProjectId === projectId && <p className="error" role="alert">{errorText(submission.error)} 输入已保留；内容不变时重试沿用本次提交编号。</p>}
    </form><p className="fine-print">当前保存为内部需求，尚未同步至 GitHub。</p>
  </section>;
}

