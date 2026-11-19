import { createDatabase } from '../packages/store/src/db.js';
import { Store } from '../packages/store/src/store.js';

const id = process.env.PROJECT_ID;
if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error('valid_PROJECT_ID_required');
const name = process.env.PROJECT_NAME?.trim();
if (!name || name.length > 160) throw new Error('valid_PROJECT_NAME_required');
const pool = createDatabase();
try {
  await new Store(pool).ensureProject(id, name);
  console.log(`Project ready: ${id}`);
} finally { await pool.end(); }
