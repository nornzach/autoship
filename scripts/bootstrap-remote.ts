import { createDatabase, execute } from '../packages/store/src/db.js';
import { Store } from '../packages/store/src/store.js';
import { DeliveryStore } from '../packages/store/src/delivery-store.js';
import { probeRoute } from '../packages/delivery/src/models.js';
const pool = createDatabase();
try {
  const projectId = process.env.PROJECT_ID!;
  if (!/^[a-f0-9-]{36}$/.test(projectId)) throw new Error('project_id_required');
  await new Store(pool).ensureProject(projectId, 'Remote acceptance lab');
  const routes = [
    ['mock-decision', 'Mock · Decisions', 'decision', 'mock', 'mock-decisions-v1', 'http://mock:4200', null],
    ['mock-primary', 'Mock · Primary', 'coding', 'mock', 'mock-code-primary', 'http://mock:4200', null],
    ['mock-backup', 'Mock · Backup', 'coding', 'mock', 'mock-code-backup', 'http://mock:4200', null],
    ['mock-failover', 'Mock · 503 failover probe', 'coding', 'mock', 'mock-code-transient', 'http://mock:4200', null],
    ['jev-live', 'Jev · Waiting for key', 'decision', 'typesafe', 'jev-latest', 'https://api.typesafe.ai', 'TYPESAFE_API_KEY'],
    ['code-live', 'Code model · Waiting for key', 'coding', 'openai', 'configure-model-id', 'https://api.openai.com', 'CODE_MODEL_API_KEY'],
  ];
  for (const route of routes) await execute(pool, `INSERT IGNORE INTO model_routes(id, name, role, provider, model, endpoint, credential_ref)
    VALUES (?, ?, ?, ?, ?, ?, ?)`, route);
  const store = new DeliveryStore(pool);
  for (const route of await store.routes()) {
    const probe = await probeRoute(route);
    await store.probeResult(route, probe.ready, probe.reason, probe.digest);
  }
  await execute(pool, `INSERT IGNORE INTO project_execution(project_id, enabled, repository, decision_route, coding_route, fallback_route, agent_id)
    VALUES (?, TRUE, ?, 'mock-decision', 'mock-failover', 'mock-backup', 'patch-agent-strict')`, [projectId, process.env.GITHUB_ALLOWED_REPOSITORIES!]);
  console.log('Remote project and model routes initialized.');
} finally { await pool.end(); }
