import type { ExecutionEventInput } from '../../contracts/src/delivery.js';

const pilotPath = /^(src\/(sum|greet)\.mjs|tests\/regression\.test\.mjs|package\.json)$/;

export function executionEvent(value: unknown, allowedPath?: (path: string) => boolean): ExecutionEventInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_execution_event');
  const event = value as Record<string, unknown>;
  if (!Number.isInteger(event.sequence) || Number(event.sequence) < 1 || Number(event.sequence) > 128
    || !['session.started', 'session.finished', 'tool.started', 'tool.finished', 'turn.finished'].includes(String(event.kind))) throw new Error('invalid_execution_event');
  const result: ExecutionEventInput = { sequence: Number(event.sequence), kind: event.kind as ExecutionEventInput['kind'] };
  if (result.kind.startsWith('tool.')) {
    if (!['read', 'edit', 'write', 'exec'].includes(String(event.tool)) || typeof event.toolCallId !== 'string'
      || !/^[a-zA-Z0-9_-]{1,96}$/.test(event.toolCallId)) throw new Error('invalid_execution_tool');
    result.tool = event.tool as NonNullable<ExecutionEventInput['tool']>; result.toolCallId = event.toolCallId;
    const path = typeof event.path === 'string' ? event.path.replace(/^\/workspace\//, '').replace(/^\.\//, '') : '';
    if (allowedPath ? allowedPath(path) : pilotPath.test(path)) result.path = path;
    if (result.kind === 'tool.finished') {
      if (typeof event.isError !== 'boolean') throw new Error('invalid_execution_outcome');
      result.isError = event.isError;
    }
  }
  if (result.kind === 'turn.finished') {
    if (!Number.isInteger(event.turn) || Number(event.turn) < 1 || Number(event.turn) > 32) throw new Error('invalid_execution_turn');
    result.turn = Number(event.turn);
  }
  return result;
}
