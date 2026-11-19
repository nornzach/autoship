import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Pool } from 'mysql2/promise';
import { execute, rows } from './db.js';

export async function migrate(pool: Pool, directory = resolve('migrations')): Promise<void> {
  const connection = await pool.getConnection();
  let locked = false;
  try {
    const [database] = await rows<{ name: string }>(connection, 'SELECT DATABASE() AS name');
    const lock = `autoship-migrate-${createHash('sha256').update(database!.name).digest('hex').slice(0, 40)}`;
    const [result] = await rows<{ acquired: number | string | null }>(connection, 'SELECT GET_LOCK(?, 5) AS acquired', [lock]);
    if (String(result?.acquired) !== '1') throw new Error('migration_lock_unavailable');
    locked = true;
    await connection.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name VARCHAR(255) PRIMARY KEY, checksum CHAR(64) NOT NULL,
      applied_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
    ) ENGINE=InnoDB`);
    const files = (await readdir(directory)).filter((name) => /^\d+_[a-z0-9_]+\.sql$/.test(name)).sort();
    for (const name of files) {
      const source = await readFile(resolve(directory, name), 'utf8');
      const checksum = createHash('sha256').update(source).digest('hex');
      const [existing] = await rows<{ checksum: string }>(connection, 'SELECT checksum FROM schema_migrations WHERE name = ?', [name]);
      if (existing) {
        if (existing.checksum !== checksum) throw new Error(`migration_checksum_mismatch:${name}`);
        continue;
      }
      // Use MySQL's parser for trusted, versioned SQL files. Do not split SQL on
      // semicolons: literals/comments can contain them. The dedicated migration
      // pool enables multipleStatements; application pools never do.
      // MySQL DDL is not transactional, so migrations must still resume safely.
      await connection.query(source);
      await execute(connection, 'INSERT INTO schema_migrations (name, checksum) VALUES (?, ?)', [name, checksum]);
    }
    await connection.query('SELECT RELEASE_LOCK(?)', [lock]);
    locked = false;
  } finally {
    if (locked) connection.destroy(); // Releases connection-scoped locks on failure.
    else connection.release();
  }
}
