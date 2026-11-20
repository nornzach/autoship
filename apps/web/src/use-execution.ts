import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ExecutionSelection, ExecutionView, ModelRoute } from '../../../packages/contracts/src/delivery.js';
import { api, ApiError, setupReasonText } from './api.js';
import type { ProjectOnboarding } from '../../../packages/contracts/src/onboarding.js';
import { useBudget, useReadiness } from './onboarding.js';

export function useExecution(token: string, projectId: string) {
  const client = useQueryClient();
  const [feedback, setFeedback] = useState('');
  const readiness = useReadiness(token, projectId), budget = useBudget(token);
  const models = useQuery({ queryKey: ['models'], queryFn: () => api<{ routes: ModelRoute[] }>(token, '/models') });
  const execution = useQuery({ queryKey: ['execution', projectId], queryFn: () => api<ExecutionView>(token, `/projects/${projectId}/execution`), refetchInterval: 5000 });
  const refresh = async () => {
    // Route revisions/probes also change this project's Agent compatibility.
    await Promise.all([
      client.invalidateQueries({ queryKey: ['models'] }),
      client.invalidateQueries({ queryKey: ['execution', projectId] }),
      client.invalidateQueries({ queryKey: ['project-onboarding', projectId] }),
      client.invalidateQueries({ queryKey: ['model-budget'] }),
    ]);
  };
  const selection = useMutation({
    mutationFn: async (change: Partial<Omit<ExecutionSelection, 'revision'>>) => {
      const config = execution.data?.config;
      if (!config) throw new Error('configuration_missing');
      if (change.enabled === true) {
        const current = await api<ProjectOnboarding>(token, `/projects/${projectId}/onboarding`);
        client.setQueryData(['project-onboarding', projectId], current);
        if (!current.ready) throw new ApiError(409, 'project_not_ready');
      }
      const selection: ExecutionSelection = {
        revision: config.revision, enabled: config.enabled, decisionRoute: config.decisionRoute, codingRoute: config.codingRoute,
        fallbackRoute: config.fallbackRoute, agentId: config.agentId, executorId: config.executorId,
        ...(config.githubCredentialId === undefined ? {} : { githubCredentialId: config.githubCredentialId }), ...change,
      };
      return api(token, `/projects/${projectId}/execution`, { method: 'PUT', body: JSON.stringify(selection) });
    },
    onMutate: () => setFeedback(''),
    onSuccess: async (_result, change) => {
      setFeedback(change.githubCredentialId !== undefined
        ? 'GitHub 连接已保存 · 派发暂停，需重过基线'
        : change.executorId !== undefined ? '主机已保存 · 需组合探针与仓库检查'
        : '配置已保存');
      await refresh();
    },
  });
  const probe = useMutation({
    mutationFn: (id: string) => api<{ ready: boolean; reason: string }>(token, `/models/${id}/probe`, { method: 'POST' }),
    onMutate: () => setFeedback(''),
    onSuccess: async result => {
      setFeedback(result.ready ? '连接探针通过 · Agent 待组合验证' : `未就绪 · ${setupReasonText(result.reason)}`);
      await refresh();
    },
  });
  const save = useMutation({
    mutationFn: (route: ModelRoute) => api(token, `/models/${route.id}`, { method: 'PUT', body: JSON.stringify({
      revision: route.revision, name: route.name, model: route.model, endpoint: route.endpoint, credentialRef: route.credentialRef,
      ...(route.provider === 'openai' ? { protocol: route.protocol ?? 'openai_chat', inputUsdPerMtok: route.inputUsdPerMtok ?? null, outputUsdPerMtok: route.outputUsdPerMtok ?? null } : {}),
    }) }),
    onMutate: () => setFeedback(''),
    onSuccess: async () => { setFeedback('路线已保存 · 需重新探针'); await refresh(); },
  });
  const reloadRoute = async (id: string): Promise<ModelRoute> => {
    const result = await models.refetch();
    if (result.isError) throw result.error;
    const route = result.data?.routes.find(item => item.id === id);
    if (!route) throw new ApiError(404, 'route_not_found');
    return route;
  };
  const reloadSelection = async () => {
    const result = await execution.refetch();
    if (!result.isError) selection.reset();
  };
  return { models, execution, selection, probe, save, feedback, reloadRoute, reloadSelection, readiness, budget };
}
