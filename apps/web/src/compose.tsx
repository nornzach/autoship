import { useEffect, useRef } from 'react';
import { useLocation, useMatch, useNavigate } from 'react-router-dom';
import type { Location } from 'react-router-dom';
import { SubmitForm } from './forms.js';
import type { SubmissionController } from './forms.js';
import { Icon } from './icons.js';

export function composeReturnTo(projectId: string, state: unknown): string {
  const base = `/projects/${projectId}/tasks`;
  const returnTo = state && typeof state === 'object' && 'returnTo' in state ? state.returnTo : null;
  return typeof returnTo === 'string' && (returnTo === base || returnTo.startsWith(`${base}/`) || returnTo.startsWith(`${base}?`))
    ? returnTo : `${base}?list=1`;
}

export function Compose({ submission, projectIds }: { submission: SubmissionController; projectIds: string[] }) {
  const location = useLocation(), navigate = useNavigate();
  const match = useMatch('/projects/:projectId/new');
  const projectId = match?.params.projectId ?? '';
  const open = projectIds.includes(projectId);
  const dialog = useRef<HTMLDialogElement>(null);
  const pendingLocation = useRef<Location | null>(null);
  const pending = submission.isPending;

  useEffect(() => {
    const origin = pendingLocation.current;
    // Browser back and hash navigation must not discard an outstanding submission.
    if (pending && origin && (location.pathname !== origin.pathname || location.search !== origin.search)) {
      navigate(`${origin.pathname}${origin.search}`, { replace: true, state: origin.state });
      return;
    }
    const element = dialog.current;
    if (open && element && !element.open) {
      element.showModal();
      element.querySelector<HTMLInputElement>('#title')?.focus();
    } else if (!open && element?.open) element.close();
  }, [open, pending, location, navigate]);

  useEffect(() => {
    if (!pending) return;
    const preventLeave = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', preventLeave);
    return () => window.removeEventListener('beforeunload', preventLeave);
  }, [pending]);

  const close = () => {
    if (submission.isSubmitting() || !open) return;
    navigate(composeReturnTo(projectId, location.state), { replace: true });
  };
  const submit = async () => {
    if (submission.isSubmitting()) return;
    pendingLocation.current = location;
    const receipt = await submission.submit(projectId);
    pendingLocation.current = null;
    if (receipt) navigate(`/projects/${projectId}/tasks/${receipt.runId}`, { replace: true });
  };

  return <dialog className="compose-dialog" ref={dialog} aria-label="新建需求" onCancel={event => { event.preventDefault(); close(); }} onClose={() => {
    if (submission.isSubmitting()) dialog.current?.showModal();
    else close();
  }}>
    <button className="icon-button dialog-close" disabled={pending} onClick={close} aria-label="关闭新建需求"><Icon name="close" /></button>
    <SubmitForm projectId={pending ? submission.requestProjectId ?? projectId : projectId} submission={submission} onSubmit={() => void submit()} />
  </dialog>;
}
