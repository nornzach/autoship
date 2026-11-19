import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { RepositoryProfile } from '../../../packages/contracts/src/profile.js';
import { usesRepositoryScope, withRepositoryScope } from '../../../packages/contracts/src/profile.js';
import { api, errorText, isConfigurationConflict } from './api.js';
import { ProfileFields, profileProblem } from './profile-fields.js';

type ProfileVersion = { profile: RepositoryProfile | null; revision: number | null };
type Draft = { profile: RepositoryProfile; revision: number | null };

function fileSelection(profile: RepositoryProfile): string {
  return usesRepositoryScope(profile) ? '每个任务自动定位' : profile.scope.editable.join('、');
}

export function ProfileEditor({ token, projectId }: { token: string; projectId: string }) {
  const client = useQueryClient();
  const query = useQuery({ queryKey: ['project-profile', projectId], queryFn: () => api<ProfileVersion>(token, `/projects/${projectId}/profile`) });
  const [draft, setDraft] = useState<Draft | null>(null), [validation, setValidation] = useState(''), [saved, setSaved] = useState(false);
  const save = useMutation({ mutationFn: (value: Draft) => api<ProfileVersion>(token, `/projects/${projectId}/profile`, { method: 'PUT', body: JSON.stringify(value) }),
    onSuccess: result => { client.setQueryData(['project-profile', projectId], result); setDraft(null); setSaved(true); for (const key of ['project-onboarding', 'execution', 'project-profile']) void client.invalidateQueries({ queryKey: [key, projectId] }); } });
  const latest = useMutation({ mutationFn: async () => { const result = await query.refetch(); if (result.error) throw result.error; if (!result.data?.profile) throw new Error('profile_missing'); return result.data; } });
  const conflict = isConfigurationConflict(save.error);
  const adopt = (keep: boolean) => {
    if (!latest.data?.profile || !draft) return;
    const current = latest.data.profile;
    // Only editable rule fields cross the CAS rebase; repository identity always comes from the server.
    const profile = keep ? { ...current, sourcePolicy: draft.profile.sourcePolicy,
      verification: { ...current.verification, acceptance: draft.profile.verification.acceptance }, ci: draft.profile.ci, integration: draft.profile.integration, notify: draft.profile.notify } : current;
    setDraft({ profile: withRepositoryScope(profile), revision: latest.data.revision }); save.reset(); latest.reset(); setValidation('');
  };
  const currentProfile = query.data?.profile;
  const upgrade = currentProfile?.adapter === 'general' && !usesRepositoryScope(currentProfile);
  return <section className="setup-card"><div className="section-heading"><div><p className="eyebrow">REPOSITORY RULES</p><h2>仓库规则</h2></div>{!draft && <button className="quiet" disabled={!currentProfile || query.isError} onClick={() => { if (currentProfile && query.data) { setDraft({ profile: withRepositoryScope(currentProfile), revision: query.data.revision }); setSaved(false); save.reset(); } }}>{upgrade ? '启用自动选文件' : '编辑规则'}</button>}</div>
    <p className="muted">调整后续任务的验收与 CI。已开始任务保留原契约。</p>
    {query.isPending && <p className="empty">正在读取仓库规则…</p>}
    {query.error && <p className="error" role="alert">{errorText(query.error)} <button className="text-button" onClick={() => void query.refetch()}>重新读取规则</button></p>}
    {!draft && query.data && (currentProfile ? <dl className="setup-facts"><div><dt>契约版本</dt><dd>v{query.data.revision ?? '—'} · {currentProfile.adapter} / {currentProfile.language}</dd></div><div><dt>仓库</dt><dd>{currentProfile.repository} · {currentProfile.baseBranch}</dd></div><div><dt>{upgrade ? '旧版固定文件' : '文件选择'}</dt><dd>{fileSelection(currentProfile)}</dd></div><div><dt>CI</dt><dd>{currentProfile.ci ? `${currentProfile.ci.workflowPath} · ${currentProfile.ci.jobs.join('、')}` : '未配置'}</dd></div><div><dt>PR 评论审查</dt><dd>{currentProfile.notify.pullRequestReview === true ? '启用（COMMENT only）' : '关闭，仅在 AutoShip 内查看'}</dd></div><div><dt>自动合并</dt><dd>{currentProfile.integration.merge === 'auto' ? '开启（仍受门控与 CI 约束）' : '关闭'}</dd></div></dl> : <p className="notice warning">此项目尚未配置仓库契约。</p>)}
    {draft && <form onSubmit={event => { event.preventDefault(); const problem = profileProblem(draft.profile); setValidation(problem ?? ''); if (!problem && !conflict && !latest.data && !save.isPending) save.mutate(draft); }}>
      <p className="field-help">草稿基于 v{draft.revision ?? '—'}。后台刷新不会覆盖正在编辑的内容。</p>
      {upgrade && <p className="notice neutral">保存后，新任务会自动定位文件。项目会暂停派发，重新通过基线检查后可启用。</p>}
      <fieldset className="form-fields" disabled={save.isPending || latest.isPending}><ProfileFields profile={draft.profile} onChange={profile => setDraft({ ...draft, profile })} /></fieldset>
      {(validation || save.error) && <p className="error" role="alert">{validation || errorText(save.error)}</p>}
      {conflict && <p className="notice warning">版本冲突，草稿已保留。先读取远端版本，再明确选择保留草稿或采用当前规则；不会自动重试写入。</p>}
      {(conflict || latest.data || latest.error) && <div className="route-conflict"><button className="quiet" type="button" disabled={save.isPending || latest.isPending} onClick={() => latest.mutate()}>{latest.isPending ? '正在读取…' : '读取最新规则'}</button>
        {latest.error && <p className="error" role="alert">{errorText(latest.error)}</p>}
        {latest.data?.profile && <><h3>远端 v{latest.data.revision ?? '—'}</h3><p className="field-help">文件选择：{fileSelection(latest.data.profile)}</p><p className="field-help">CI：{latest.data.profile.ci?.workflowPath ?? '未配置'} · 自动合并 {latest.data.profile.integration.merge}</p><div className="form-actions"><button type="button" className="quiet" onClick={() => adopt(true)}>保留草稿，使用新版本</button><button type="button" className="quiet" onClick={() => adopt(false)}>采用远端，放弃草稿</button></div></>}
      </div>}
      <div className="form-actions"><button className="primary" disabled={save.isPending || conflict || latest.isPending || !!latest.data}>{save.isPending ? '正在保存…' : '保存仓库规则'}</button><button type="button" className="quiet" disabled={save.isPending} onClick={() => { setDraft(null); setValidation(''); save.reset(); latest.reset(); }}>取消编辑</button></div>
    </form>}
    {saved && <p className="config-feedback" role="status">规则已保存；真实项目的规则变更会自动暂停新任务派发。请重新检查仓库基线与项目就绪状态，通过后再启用。历史任务不变。</p>}
  </section>;
}
