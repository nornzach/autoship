import type { Pool, PoolConnection } from 'mysql2/promise';
import { agentPresets } from '../../contracts/src/delivery.js';
import type { AgentPreset, ExecutionConfig, ModelRoute } from '../../contracts/src/delivery.js';
import { rows } from './db.js';
import { configuredAgents } from '../../contracts/src/agents.js';
import type { RuntimeConfiguration } from '../../contracts/src/configuration.js';
import { decisionDigest } from './decision-journal.js';
import { resolveConfiguration } from './configuration-store.js';

export function registeredAgentDigest(runtime: RuntimeConfiguration, id: string): string {
  const registered = runtime.agents?.find(agent => agent.id === id);
  return registered ? decisionDigest(registered) : '';
}

export function registeredAgentProbeMatches(runtime: RuntimeConfiguration, id: string, evidence: Record<string, unknown>): boolean {
  const registered = runtime.agents?.find(agent => agent.id === id);
  return !registered || Boolean(evidence.agentDefinition && decisionDigest(evidence.agentDefinition) === decisionDigest(registered));
}

export async function executionCapabilities(database: Pool | PoolConnection, config: ExecutionConfig | null): Promise<{ agents: AgentPreset[]; routesReady: boolean }> {
  const { values } = await resolveConfiguration(database, config?.projectId);
  const definitions = configuredAgents(values.runtime);
  const presets: AgentPreset[] = [...agentPresets, ...(values.runtime.agents ?? []).map(agent => ({ id: agent.id, name: agent.name,
    status: 'unavailable' as const, reason: '等待执行组合探针', boundary: '容器执行契约 · 受限模型代理 · 独立验证' }))];
  if (!config) return { routesReady: false, agents: presets.map(agent => ({ ...agent, status: 'unavailable', reason: '项目尚未配置执行路线' })) };
  const nodes = values['ai.nodes'], gates = values['ai.gates'];
  // Retain the project defaults/fallback, even when nodes or gates override them.
  const selections: { id: string; role: ModelRoute['role'] }[] = [
    { id: config.decisionRoute, role: 'decision' }, { id: config.codingRoute, role: 'coding' },
    ...(config.fallbackRoute ? [{ id: config.fallbackRoute, role: 'coding' as const }] : []),
    ...Object.values(nodes).map(node => ({ id: node.routeId ?? config.codingRoute, role: 'coding' as const })),
    ...[gates.intake, gates.plan, gates.review].map(gate => ({ id: gate.routeId ?? config.decisionRoute, role: 'decision' as const })),
  ];
  const routeIds = [...new Set(selections.map(selection => selection.id))];
  const routes = await rows<ModelRoute>(database, `SELECT id, role, provider, revision, probe_status AS probeStatus FROM model_routes
    WHERE id IN (${routeIds.map(() => '?').join(',')})`, routeIds);
  const routesReady = selections.every(({ id, role }) => routes.some(route => route.id === id && route.role === role
    && route.probeStatus === 'ready' && route.provider === (config.mode === 'mock' ? 'mock' : role === 'decision' ? 'typesafe' : 'openai')));
  // Planning and acceptance call models directly, not a CLI. Only the effective
  // coding node and optional fallback need a harness/route/image combination.
  const cliRouteIds = [...new Set([nodes.coding.routeId ?? config.codingRoute, ...(config.fallbackRoute ? [config.fallbackRoute] : [])])];
  const probes = config.mode === 'live' ? await rows<{ agent_id: string; image: string; route_id: string; route_revision: number; evidence: Record<string, unknown> }>(database,
    `SELECT agent_id, image, route_id, route_revision, evidence
      FROM harness_probes WHERE executor_id = ? AND route_id IN (${cliRouteIds.map(() => '?').join(',')})`, [config.executorId, ...cliRouteIds]) : [];
  const agents = presets.map((agent): AgentPreset => {
    const definition = definitions.find(item => item.id === agent.id);
    const supported = config.mode === 'mock' ? ['patch-agent', 'patch-agent-strict'].includes(agent.id) : Boolean(definition);
    if (!supported) return { ...agent, status: 'unavailable', reason: '当前项目执行模式不支持此 Agent' };
    if (!routesReady) return { ...agent, status: 'unavailable', reason: '当前项目、节点或门控路线尚未通过探针' };
    const ready = config.mode === 'mock' || Boolean(definition?.image && values.runtime.images.verification) && cliRouteIds.every(id => {
      const route = routes.find(item => item.id === id)!;
      return probes.some(probe => probe.agent_id === agent.id && probe.image === definition?.image && probe.route_id === route.id
        && probe.route_revision === route.revision && probe.evidence.verificationImage === values.runtime.images.verification
        && registeredAgentProbeMatches(values.runtime, agent.id, probe.evidence));
    });
    return { ...agent, status: ready ? 'ready' : 'unavailable', reason: ready ? '当前项目路线与执行器组合已验证' : '当前编码节点或备用路线缺少匹配的 CLI 镜像探针' };
  });
  return { agents, routesReady };
}
