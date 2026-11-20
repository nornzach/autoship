import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ExecutionView } from '../../../packages/contracts/src/delivery.js';
import type { CredentialView } from '../../../packages/contracts/src/connections.js';
import type { OnboardingStatus, ProjectOnboarding as ProjectReadiness, SetupCheck } from '../../../packages/contracts/src/onboarding.js';
import { api, errorText, setupReasonText } from './api.js';
export const useConnections = (token: string) => useQuery({ queryKey: ['connections'], queryFn: () => api<{ credentials: CredentialView[] }>(token, '/connections'), refetchInterval: 15000 });
export const checkActive = (check: SetupCheck | null | undefined) => check?.status === 'queued' || check?.status === 'running';
export const checkLabels = { queued: '排队中', running: '执行中', succeeded: '检查通过', failed: '检查失败' };
export const useOnboarding = (token: string) => useQuery({ queryKey: ['onboarding'], queryFn: () => api<OnboardingStatus>(token, '/onboarding'), refetchInterval: 15000 });
export const useBudget = (token: string) => useQuery({ queryKey: ['model-budget'], queryFn: () => api<{ budget: ExecutionView['budget'] }>(token, '/model-budget'), refetchInterval: 15000 });
export const useReadiness = (token: string, projectId: string) => useQuery({ queryKey: ['project-onboarding', projectId],
  queryFn: () => api<ProjectReadiness>(token, `/projects/${projectId}/onboarding`),
  refetchInterval: query => checkActive(query.state.data?.latestCheck) || query.state.data?.checks.some(check => check.status === 'running') ? 2000 : false,
});
export function useSetupChecks(token: string) {
  return useQuery({ queryKey: ['setup-checks'], queryFn: () => api<{ checks: SetupCheck[] }>(token, '/setup-checks'),
    refetchInterval: query => query.state.data?.checks.some(checkActive) ? 2000 : false });
}

export function CheckProgress({ token, id }: { token: string; id: string }) {
  const client = useQueryClient();
  const query = useQuery({ queryKey: ['setup-check', id], queryFn: () => api<{ check: SetupCheck }>(token, `/setup-checks/${id}`),
    refetchInterval: query => !query.state.data || checkActive(query.state.data.check) ? 2000 : false });
  const check = query.data?.check;
  useEffect(() => {
    if (!check || checkActive(check)) return;
    for (const key of ['setup-checks', 'project-onboarding', 'execution', 'models', 'model-budget']) void client.invalidateQueries({ queryKey: [key] });
  }, [check?.id, check?.status, client]);
  return <div className="check-progress" aria-live="polite">
    {query.isPending && <p className="muted">正在读取检查进度…</p>}
    {query.error && <p className="error" role="alert">{errorText(query.error)} <button className="text-button" onClick={() => void query.refetch()}>重读回执</button></p>}
    {check && <><div className="section-heading"><strong>{check.kind === 'repository' ? '仓库基线' : 'Agent 组合'} · {check.agentId ?? check.projectId ?? check.routeId}</strong><span className={`status ${check.status}`}>{checkLabels[check.status]}</span></div>
      <p>{check.reason ? setupReasonText(check.reason) : check.status === 'succeeded' ? '检查完成' : check.status === 'failed' ? '检查未通过' : check.status === 'running' ? '检查执行中' : '排队中'}</p><p className="field-help">主机 {check.executorId ?? 'primary'} · 检查 {check.id} · {new Date(check.createdAt).toLocaleString('zh-CN')}</p>
      {check.evidence != null && <details><summary>检查证据</summary><pre className="log-excerpt">{JSON.stringify(check.evidence, null, 2)}</pre></details>}
      {check.status === 'succeeded' && <p className="field-help">仅对此版本与组合有效</p>}
    </>}
  </div>;
}

const readinessNames: Record<string, string> = { routes: '模型路线', harness: 'Agent 组合', verification_image: '验证镜像', github: 'GitHub 连接', repository: '仓库', profile: '仓库规则', budget: '模型预算', decision: '决策路线', coding: '编码路线', agent: 'Agent 组合', baseline: '仓库基线', verification: '验证镜像', executor: '执行主机' };
export function ProjectOnboarding({ token, projectId }: { token: string; projectId: string }) {
  const query = useReadiness(token, projectId), client = useQueryClient();
  const check = useMutation({ mutationFn: () => api<{ checkId: string }>(token, `/projects/${projectId}/check`, { method: 'POST' }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['project-onboarding', projectId] });
      void client.invalidateQueries({ queryKey: ['execution', projectId] });
    } });
  const active = checkActive(query.data?.latestCheck) || query.data?.checks.some(item => item.status === 'running');
  return <section className="setup-card readiness-card"><div className="section-heading"><div><p className="eyebrow">PROJECT READINESS</p><h2>接入就绪检查</h2></div><span className={`status ${query.data?.ready && !query.isError ? 'succeeded' : 'waiting_model_capacity'}`}>{query.isPending ? '读取中' : query.isError ? '状态未知' : query.data?.ready ? '已就绪' : '尚未就绪'}</span></div>
    <p className="muted">全部就绪后才能启用自动派发</p>
    <div className="readiness-list">{query.data?.checks.map(item => <div key={item.name}><span className={`state-dot ${item.status === 'ready' ? 'succeeded' : item.status === 'missing' ? 'waiting_model_capacity' : item.status}`} /><div><strong>{readinessNames[item.name] ?? item.name}</strong><p>{setupReasonText(item.reason)}</p></div><span className="tag">{{ ready: '就绪', missing: '缺失', running: '检查中', failed: '失败' }[item.status]}</span></div>)}</div>
    {(query.error || check.error) && <p className="error" role="alert">{errorText(query.error ?? check.error)}</p>}
    <div className="form-actions"><button className="primary" disabled={check.isPending || !!active} onClick={() => check.mutate()}>{check.isPending || active ? '基线检查进行中…' : '检查仓库基线'}</button><button className="quiet" disabled={query.isFetching} onClick={() => void query.refetch()}>刷新就绪状态</button><Link to="/connections">管理连接、预算与探针</Link></div>
    <p className="field-help">检查期间暂停派发，通过后需重新启用 · 隔离容器全量仓库，不创建 PR</p>
    {query.data?.latestCheck && <CheckProgress token={token} id={query.data.latestCheck.id} />}
  </section>;
}
