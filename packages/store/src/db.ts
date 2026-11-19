import mysql from 'mysql2/promise';
import type { Pool, PoolConnection, ResultSetHeader } from 'mysql2/promise';

export type Sql = Pool | PoolConnection;
type SqlValue = string | number | boolean | Date | Buffer | null;

export function createDatabase(env: NodeJS.ProcessEnv = process.env): Pool {
  return configuredPool(env, false);
}

// Only the migration command receives multi-statement capability. HTTP and
// scheduler connections keep it disabled and use parameterized statements.
export function createMigrationDatabase(env: NodeJS.ProcessEnv = process.env): Pool {
  return configuredPool(env, true);
}

function configuredPool(env: NodeJS.ProcessEnv, multipleStatements: boolean): Pool {
  const database = env.MYSQL_DATABASE;
  const user = env.MYSQL_USER;
  const password = env.MYSQL_PASSWORD;
  if (!database || !user || !password) throw new Error('mysql_configuration_required');
  const port = Number(env.MYSQL_PORT ?? 3306);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid_mysql_port');
  const pool = mysql.createPool({
    host: env.MYSQL_HOST ?? '127.0.0.1', port, database, user, password,
    ...(env.MYSQL_SOCKET ? { socketPath: env.MYSQL_SOCKET } : {}),
    connectionLimit: 8,
    queueLimit: 64,
    connectTimeout: 5000,
    timezone: 'Z',
    supportBigNumbers: true,
    bigNumberStrings: true,
    charset: 'utf8mb4',
    multipleStatements,
    enableKeepAlive: true,
  });
  pool.on('connection', (connection) => { connection.query("SET time_zone = '+00:00'"); });
  return pool;
}

export async function rows<T>(sql: Sql, query: string, values: SqlValue[] = []): Promise<T[]> {
  const [result] = await sql.execute(query, values);
  return result as T[];
}

export async function execute(sql: Sql, query: string, values: SqlValue[] = []): Promise<ResultSetHeader> {
  const [result] = await sql.execute(query, values);
  return result as ResultSetHeader;
}

export async function transaction<T>(pool: Pool, operation: (connection: PoolConnection) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const connection = await pool.getConnection();
    try {
      await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await connection.beginTransaction();
      const result = await operation(connection);
      await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      // Only retry a DB-confirmed transaction rollback. Unknown commit outcomes
      // propagate to the caller, whose operation has a persistent idempotency key.
      const code = (error as { code?: string }).code;
      if (code !== 'ER_LOCK_DEADLOCK' || attempt >= 2) throw error;
    } finally {
      connection.release();
    }
  }
}
