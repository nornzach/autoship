import type { Pool } from 'mysql2/promise';
import { isDeepStrictEqual } from 'node:util';
import { isArtifactRef } from '../../contracts/src/artifact.js';
import type { ArtifactView, AttemptView, DeliveryView, GitInbox, ModelCallView, MonitorView } from '../../contracts/src/delivery.js';
import { archiveTextFiles } from '../../delivery/src/repository-archive.js';
import { artifactScope, readArtifact } from './artifact-store.js';
import { digest } from '../../delivery/src/models.js';
import { validatePilotEdits } from '../../delivery/src/source-policy.js';
import { isEditablePath } from '../../contracts/src/profile.js';
import { DomainError } from '../../core/src/invariants.js';
import type { ProjectEvent, RunStatus } from '../../contracts/src/index.js';
import { execute, rows } from './db.js';
import { resolveConfiguration } from './configuration-store.js';

const date = (column: string) => `DATE_FORMAT(${column}, '%Y-%m-%dT%H:%i:%s.%fZ')`;
const callColumns = `c.id, c.attempt_id AS attemptId, c.route_id AS routeId, c.purpose, c.status,
  c.input_tokens AS inputTokens, c.output_tokens AS outputTokens, c.charged_microusd AS chargedMicrousd,
  c.response_model AS responseModel, c.reason, ${date('c.created_at')} AS createdAt, ${date('c.finished_at')} AS finishedAt`;

// Read-only projections. Do not expose provider endpoints, credentials, source
// snapshots, prompts or tool arguments through the task/monitoring views.
export async function taskObservability(pool: Pool, projectId: string, runId: string, view: DeliveryView): Promise<DeliveryView> {
  const [calls, attempts, sources, pullRequestSources, pullRequestReviewAction, events, execution, scopeClaims] = await Promise.all([
    rows<ModelCallView>(pool, `SELECT ${callColumns} FROM model_calls c WHERE c.project_id = ? AND c.run_id = ? ORDER BY c.created_at, c.id`, [projectId, runId]),
    rows<AttemptView>(pool, `SELECT a.id, w.stage, a.generation, a.status, ${date('a.started_at')} AS startedAt,
      ${date('a.ended_at')} AS endedAt, IF(w.active_attempt_id = a.id, ${date('w.lease_expires_at')}, NULL) AS leaseExpiresAt
      FROM attempts a JOIN work_items w ON w.project_id = a.project_id AND w.id = a.work_item_id
      WHERE a.project_id = ? AND w.run_id = ? ORDER BY a.started_at, a.id`, [projectId, runId]),
    rows<{ issueNumber: number; repository: string }>(pool, `SELECT s.issue_number AS issueNumber, p.repository
      FROM github_sources s JOIN project_execution p ON p.project_id = s.project_id
      WHERE s.project_id = ? AND s.run_id = ?`, [projectId, runId]),
    rows<NonNullable<DeliveryView['pullRequestSource']>>(pool, `SELECT s.pull_number AS pullNumber, s.repository, s.pr_url AS url,
      s.head_sha AS headSha, s.base_sha AS baseSha FROM github_pr_sources s
      WHERE s.project_id = ? AND s.run_id = ?`, [projectId, runId]),
    rows<NonNullable<DeliveryView['pullRequestReviewAction']>>(pool, `SELECT status, review_url AS reviewUrl FROM github_pr_review_actions
      WHERE project_id = ? AND run_id = ?`, [projectId, runId]),
    rows<ProjectEvent>(pool, `SELECT CAST(seq AS CHAR) AS id, project_id AS projectId, run_id AS runId, kind, data,
      ${date('created_at')} AS createdAt FROM audit_events WHERE project_id = ? AND run_id = ? AND kind <> 'agent.activity' ORDER BY seq DESC LIMIT 200`, [projectId, runId]),
    rows<ProjectEvent>(pool, `SELECT CAST(seq AS CHAR) AS id, data, ${date('created_at')} AS createdAt
      FROM audit_events WHERE project_id = ? AND run_id = ? AND kind = 'agent.activity' ORDER BY seq LIMIT 768`, [projectId, runId]),
    rows<{ resource: string }>(pool, 'SELECT resource FROM scope_claims WHERE project_id = ? AND run_id = ?', [projectId, runId]),
  ]);
  const routeSnapshots = view.data?.routes?.map(({ id, name, role, provider, model, revision }) => ({ id, name, role, provider, model, revision })) ?? [];
  const data = view.data ? { ...view.data } : null;
  if (data) { delete data.files; delete data.edits; delete data.routes; delete data.repositoryFileModes; }
  const scopeHeld = !!view.data?.scope?.length && view.data.scope.every(resource => scopeClaims.some(claim => claim.resource === resource));
  return { ...view, data, scopeHeld, routeSnapshots, calls, attempts, source: sources[0] ?? null, events: events.reverse(),
    pullRequestSource: pullRequestSources[0] ?? null,
    pullRequestReviewAction: pullRequestReviewAction[0] ?? null,
    executionEvents: execution.flatMap(event => event.data.execution ? [{ ...event.data.execution, id: event.id, createdAt: event.createdAt }] : []) };
}

export async function taskArtifact(pool: Pool, projectId: string, runId: string): Promise<ArtifactView> {
  const [row] = await rows<{ data: NonNullable<DeliveryView['data']> }>(pool,
    'SELECT data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [projectId, runId]);
  const data = row?.data;
  if (!data?.edits?.length) return { baseSha: data?.baseSha ?? null, artifactDigest: null, files: [] };
  if (digest(data.edits) !== data.artifactDigest) throw new DomainError('artifact_unavailable', 409);
  if (data.profile?.adapter === 'general') {
    const profile = data.profile;
    for (const edit of data.edits) {
      if (!isEditablePath(edit.path, profile)) throw new DomainError('artifact_unavailable', 409);
    }
    let beforeMap: Record<string, string>;
    if (data.repositoryArtifact !== undefined) {
      const ref = data.repositoryArtifact;
      if (!isArtifactRef(ref)) throw new DomainError('artifact_unavailable', 409);
      const scope = await artifactScope(pool, ref.id);
      if (scope?.projectId !== projectId || !isDeepStrictEqual(scope.ref, ref)) throw new DomainError('artifact_unavailable', 409);
      // Read directly to avoid a DeliveryStore dependency cycle. Consume and
      // verify the entire stream, but expose only the edited files below.
      beforeMap = await archiveTextFiles(readArtifact(pool, ref));
    } else {
      const paths = data.edits.map(edit => edit.path);
      const before = await rows<{ path: string; content: string }>(pool,
        `SELECT path, content FROM snapshot_files WHERE run_id = ? AND path IN (${paths.map(() => '?').join(',')})`, [runId, ...paths]);
      beforeMap = Object.fromEntries(before.map(file => [file.path, file.content]));
    }
    const files = data.edits.map(edit => ({ path: edit.path, before: beforeMap[edit.path] ?? '', after: edit.content }));
    return { baseSha: data.baseSha ?? null, artifactDigest: data.artifactDigest, files };
  }
  if (!['sum', 'greet'].includes(data.fixture ?? '')) throw new DomainError('artifact_unavailable', 409);
  try { validatePilotEdits(data.edits, data.fixture!); } catch { throw new DomainError('artifact_unavailable', 409); }
  const files = data.edits.map(edit => ({ path: edit.path, before: data.files?.[edit.path] ?? '', after: edit.content }));
  if (files.some(file => file.before.length > 32768 || file.after.length > 16384)) throw new DomainError('artifact_unavailable', 409);
  return { baseSha: data.baseSha ?? null, artifactDigest: data.artifactDigest, files };
}

export async function projectMonitor(pool: Pool, projectId: string, queuePrefix: string): Promise<MonitorView> {
  const [configuration, clock, counts, stages, services, globalActive, active, waits, calls, sync, inbox] = await Promise.all([
    resolveConfiguration(pool),
    rows<{ now: string }>(pool, `SELECT ${date('UTC_TIMESTAMP(6)')} AS now`),
    rows<MonitorView['counts'][number]>(pool, 'SELECT status, COUNT(*) AS count FROM unit_runs WHERE project_id = ? GROUP BY status', [projectId]),
    rows<MonitorView['stages'][number]>(pool, `SELECT stage, status, COUNT(*) AS count FROM work_items WHERE project_id = ?
      AND status IN ('queued','running','waiting_model_capacity') GROUP BY stage, status`, [projectId]),
    rows<MonitorView['services'][number]>(pool, `SELECT service, ${date('MAX(last_seen_at)')} AS lastSeenAt,
      SUM(last_seen_at > DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 45 SECOND)) AS instances
      FROM service_heartbeats WHERE queue_prefix = ? GROUP BY service`, [queuePrefix]),
    rows<{ count: number }>(pool, "SELECT COUNT(*) AS count FROM work_items WHERE stage <> 'intake' AND status = 'running' AND lease_expires_at > UTC_TIMESTAMP(6)"),
    rows<MonitorView['active'][number]>(pool, `SELECT r.id AS runId, u.title, w.stage, w.generation, ${date('a.started_at')} AS startedAt,
      ${date('w.lease_expires_at')} AS leaseExpiresAt, (w.lease_expires_at > UTC_TIMESTAMP(6)) AS leaseValid
      FROM work_items w JOIN unit_runs r ON r.project_id = w.project_id AND r.id = w.run_id
      JOIN change_units u ON u.id = r.unit_id JOIN attempts a ON a.id = w.active_attempt_id
      WHERE w.project_id = ? AND w.status = 'running' ORDER BY a.started_at LIMIT 30`, [projectId]),
    rows<MonitorView['waits'][number]>(pool, `SELECT COALESCE(reason, 'unknown') AS reason, COUNT(*) AS count FROM unit_runs
      WHERE project_id = ? AND status = 'waiting_model_capacity' GROUP BY reason`, [projectId]),
    rows<MonitorView['calls'][number]>(pool, `SELECT ${callColumns}, c.run_id AS runId, u.title FROM model_calls c
      JOIN unit_runs r ON r.project_id = c.project_id AND r.id = c.run_id JOIN change_units u ON u.id = r.unit_id
      WHERE c.project_id = ? ORDER BY c.created_at DESC, c.id DESC LIMIT 30`, [projectId]),
    rows<NonNullable<MonitorView['sync']>>(pool, `SELECT status, reason, ${date('last_ok_at')} AS lastOkAt, ${date('last_attempt_at')} AS lastAttemptAt
      FROM project_sync_health WHERE project_id = ?`, [projectId]),
    rows<{ snapshot: GitInbox; scannedAt: string }>(pool, `SELECT snapshot, ${date('scanned_at')} AS scannedAt
      FROM project_git_inbox WHERE project_id = ?`, [projectId]),
  ]);
  const gitInbox = inbox[0];
  const runIds = [...new Set(gitInbox?.snapshot.entries.flatMap(entry => 'runId' in entry ? [entry.runId] : []) ?? [])];
  const sources = runIds.length ? await rows<{ id: string; status: RunStatus; reason: string | null }>(pool, `SELECT r.id, r.status, r.reason
    FROM JSON_TABLE(?, '$[*]' COLUMNS(run_id CHAR(36) PATH '$')) ids
    JOIN unit_runs r ON r.project_id = ? AND r.id = CONVERT(ids.run_id USING ascii) COLLATE ascii_bin`, [JSON.stringify(runIds), projectId]) : [];
  const byRun = new Map(sources.map(source => [source.id, source]));
  const entries = gitInbox?.snapshot.entries.map(entry => {
    const source = 'runId' in entry ? byRun.get(entry.runId) : undefined;
    return source ? { ...entry, runStatus: source.status, runReason: source.reason } : entry;
  });
  return { observedAt: clock[0]!.now, counts: counts.map(c => ({ ...c, count: Number(c.count) })), stages: stages.map(s => ({ ...s, count: Number(s.count) })), services: services.map(s => ({ ...s, instances: Number(s.instances) })),
    capacity: { activeDelivery: Number(globalActive[0]?.count ?? 0), onlineSupervisors: Number(services.find(s => s.service === 'supervisor')?.instances ?? 0), slotsPerSupervisor: configuration.values.runtime.deliveryConcurrency },
    active: active.map(a => ({ ...a, leaseValid: Boolean(Number(a.leaseValid)) })), waits: waits.map(w => ({ ...w, count: Number(w.count) })), calls, sync: sync[0] ?? null,
    gitInbox: gitInbox && entries ? { ...gitInbox.snapshot, entries, scannedAt: gitInbox.scannedAt } : null };
}

export async function recordGitInbox(pool: Pool, projectId: string, snapshot: GitInbox): Promise<void> {
  await execute(pool, `INSERT INTO project_git_inbox(project_id, snapshot, scanned_at) VALUES (?, ?, UTC_TIMESTAMP(6))
    ON DUPLICATE KEY UPDATE snapshot = VALUES(snapshot), scanned_at = VALUES(scanned_at)`, [projectId, JSON.stringify(snapshot)]);
}

// Durable per-project Git intake outcome. A failed pass never erases the last
// successful sync time; only the reason and attempt time advance.
export async function recordSyncHealth(pool: Pool, projectId: string, ok: boolean, reason: string | null): Promise<void> {
  await execute(pool, `INSERT INTO project_sync_health(project_id, status, reason, last_ok_at, last_attempt_at)
    VALUES (?, ?, ?, ${ok ? 'UTC_TIMESTAMP(6)' : 'NULL'}, UTC_TIMESTAMP(6))
    ON DUPLICATE KEY UPDATE status = VALUES(status), reason = VALUES(reason),
    last_ok_at = IF(VALUES(status) = 'ok', UTC_TIMESTAMP(6), last_ok_at), last_attempt_at = UTC_TIMESTAMP(6)`,
  [projectId, ok ? 'ok' : 'error', ok ? null : reason]);
}
