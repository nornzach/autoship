import type { RuntimeConfiguration } from './configuration.js';

export interface AgentDefinition {
  id: string;
  name: string;
  image: string | null;
  tools: string[];
  maxCalls: number | null;
}
export const agentIdPattern = '^[a-z][a-z0-9-]{0,47}$';
export const builtinAgents = [
  { id: 'pi', name: 'pi CLI', tools: ['read', 'edit', 'write'], maxCalls: 12 },
  { id: 'codex', name: 'Codex CLI', tools: ['exec_command', 'write_stdin', 'apply_patch', 'view_image', 'shell'], maxCalls: 16 },
  { id: 'claude-code', name: 'Claude Code', tools: ['Read', 'Edit', 'Write'], maxCalls: 12 },
] as const;
export const reservedAgentIds = [...builtinAgents.map(agent => agent.id), 'patch-agent', 'patch-agent-strict', 'pilot', 'verification'];

export function configuredAgents(runtime: RuntimeConfiguration): AgentDefinition[] {
  return [...builtinAgents.map(agent => {
    const limit = runtime.agentCallLimits?.[agent.id];
    return { ...agent, maxCalls: limit === undefined ? agent.maxCalls : limit, tools: [...agent.tools], image: runtime.images[agent.id] };
  }), ...(runtime.agents ?? [])];
}
export function agentLimits(agent: { tools: readonly string[]; maxCalls: number | null }) {
  return { allowedTools: [...agent.tools], maxTools: agent.tools.length, maxCalls: agent.maxCalls };
}
