import mysql from 'mysql2/promise';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { config } from './config.js';
import { schema } from './schema.js';

export let pool: Pool;

export async function connect() {
  const url = new URL(config.databaseUrl);
  const database = url.pathname.replace(/^\//, '');
  if (!/^[A-Za-z0-9_]+$/.test(database)) throw new Error('DATABASE_URL must name a database');
  const bootstrap = await mysql.createConnection({
    host: url.hostname, port: Number(url.port || 3306),
    user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
  });
  await bootstrap.query(`CREATE DATABASE IF NOT EXISTS \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  await bootstrap.end();
  pool = mysql.createPool({ uri: config.databaseUrl, connectionLimit: 10, timezone: 'Z', charset: 'utf8mb4' });
  pool.pool.on('connection', connection => { connection.query(`SET time_zone = '+00:00'`); });
  for (const statement of schema) await pool.query(statement);
}

export type Row = RowDataPacket & Record<string, any>;

export async function rows<T = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
  const [result] = await pool.query<Row[]>(sql, params);
  return result as T[];
}

export async function row<T = Row>(sql: string, params: unknown[] = []): Promise<T | undefined> {
  return (await rows<T>(sql, params))[0];
}

export async function exec(sql: string, params: unknown[] = []): Promise<ResultSetHeader> {
  const [result] = await pool.query<ResultSetHeader>(sql, params);
  return result;
}

export async function tx<T>(fn: (conn: PoolConnection) => Promise<T>): Promise<T> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
}

export const json = (value: unknown) => JSON.stringify(value);
export const iso = (value: Date | null | undefined) => value ? value.toISOString() : null;
