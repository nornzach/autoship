import { createHash } from 'node:crypto';
import type { Decision, Item, Project, Run, VerifyResult } from '../../../packages/contracts/src/index.js';
import { revisions } from './workspace.js';

export function fingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value, (_key, entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
    ? Object.fromEntries(Object.entries(entry).sort(([left], [right]) => left.localeCompare(right))) : entry)).digest('hex');
}

export function needsIsolation(item: Item) {
  return item.source === 'github' && item.trust === 'other' || [...item.notes, ...item.thread].some(comment => !comment.mine && comment.trust === 'other');
}

export function executionProject(project: Project, item: Item): Project {
  return needsIsolation(item) ? { ...project, settings: { ...project.settings, execution: 'docker', verifyExecution: 'docker' } } : project;
}

export function verificationKey(project: Project, run: Run, heads: VerifyResult['repositories']) {
  const { environment, image, verifyExecution, verifyScript, workspace } = project.settings;
  const actual = new Map(heads?.map(repo => [repo.path, repo.sha]));
  const repos = revisions(project, run).map(entry => ({ path: entry.path, source: entry.repo ?? entry.localPath, sha: actual.get(entry.path) }));
  if (repos.some(repo => !repo.sha) || repos.length !== heads?.length) return null;
  return fingerprint({ repos: repos.sort((left, right) => left.path.localeCompare(right.path)), criteria: run.decision?.acceptance,
    commands: verifyCommands(run, verifyScript), verifyExecution, ...(verifyExecution === 'docker' ? { image, environment, services: workspace?.services } : {}) });
}

export function readAcceptance(value: unknown): Decision['acceptance'] {
  if (!Array.isArray(value) || !value.length) return undefined;
  const criteria: NonNullable<Decision['acceptance']> = [];
  for (const entry of value) {
    if (!Array.isArray(entry?.steps) || !entry.steps.length || !entry.steps.every((step: unknown) => typeof step === 'string' && step.trim())
      || typeof entry.expected !== 'string' || !entry.expected.trim() || typeof entry.command !== 'string' || !entry.command.trim()) return undefined;
    criteria.push({ steps: entry.steps.map((step: string) => step.trim()), expected: entry.expected.trim(), command: entry.command.trim() });
  }
  return criteria;
}

export function regressionChecks(run: Pick<Run, 'decision' | 'result' | 'replayOf'>) {
  const planned = run.decision?.verify ?? [];
  return !run.decision?.acceptance?.length && !run.replayOf && run.result?.verify.length ? run.result.verify : planned;
}

export function verifyCommands(run: Pick<Run, 'decision' | 'result' | 'replayOf'>, required = '') {
  return [...new Set([...(required ? [required] : []), ...(run.decision?.acceptance ?? []).map(criterion => criterion.command), ...regressionChecks(run)])];
}
