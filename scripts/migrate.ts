import { createMigrationDatabase } from '../packages/store/src/db.js';
import { migrate } from '../packages/store/src/migrate.js';

const pool = createMigrationDatabase();
try {
  await migrate(pool);
  console.log('MySQL migrations applied.');
} finally { await pool.end(); }
