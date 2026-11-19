import type { PoolConnection } from 'mysql2/promise';
import type { Stage } from '../../contracts/src/index.js';
import { rows } from './db.js';
import { lockProject } from './store.js';
import type { Claim, WorkRow } from './store.js';

export async function validClaim(connection: PoolConnection, claim: Claim): Promise<WorkRow | null> {
  await lockProject(connection, claim.projectId);
  const [run] = await rows<{ status: string; stage: Stage }>(connection,
    'SELECT status, stage FROM unit_runs WHERE project_id = ? AND id = ? FOR UPDATE', [claim.projectId, claim.runId]);
  const [work] = await rows<WorkRow>(connection, `SELECT *, (lease_expires_at > UTC_TIMESTAMP(6)) AS lease_valid
    FROM work_items WHERE project_id = ? AND id = ? FOR UPDATE`, [claim.projectId, claim.workItemId]);
  return run?.status === 'running' && run.stage === claim.stage && work?.run_id === claim.runId
    && work.stage === claim.stage && work.status === 'running' && work.generation === claim.generation
    && work.lease_owner === claim.owner && work.active_attempt_id === claim.attemptId
    && Number(work.lease_valid) === 1 ? work : null;
}
