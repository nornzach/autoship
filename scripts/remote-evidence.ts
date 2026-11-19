import { createDatabase, rows } from '../packages/store/src/db.js';
import { DeliveryStore } from '../packages/store/src/delivery-store.js';
import { Store } from '../packages/store/src/store.js';
const pool = createDatabase();
try {
  const store = new Store(pool), delivery = new DeliveryStore(pool);
  const projectId = process.env.PROJECT_ID!;
  const results = [];
  for (const run of await store.runs(projectId)) {
    const view = await delivery.view(projectId, run.id);
    if (run.status !== 'succeeded' || !view.data) { results.push({ runId: run.id, title: run.title, status: run.status, reason: run.reason }); continue; }
    const attempts = await rows(pool, `SELECT w.stage, a.generation, a.status,
      DATE_FORMAT(a.started_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS startedAt,
      DATE_FORMAT(a.ended_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS endedAt
      FROM attempts a JOIN work_items w ON w.id = a.work_item_id WHERE w.run_id = ? ORDER BY a.started_at`, [run.id]);
    results.push({ runId: run.id, title: run.title, status: run.status, configVersion: view.config?.revision, agent: view.config?.agentId,
      routeHistory: view.data.routeHistory, baseSha: view.data.baseSha, headSha: view.data.headSha,
      repository: view.config?.repository, mode: view.config?.mode, integration: view.data.integration,
      verification: view.data.verification, prUrl: view.data.prUrl, recordedChecks: view.data.checks, evidence: view.evidence, attempts });
  }
  console.log(JSON.stringify({ collectedAt: new Date().toISOString(), scope: 'recorded_delivery_evidence',
    remoteRechecked: false, results }, null, 2));
} finally { await pool.end(); }
