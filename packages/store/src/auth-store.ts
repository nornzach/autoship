import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolConnection } from 'mysql2/promise';
import type { AuthCredentials, AuthSession, AuthUser } from '../../contracts/src/auth.js';
import { DomainError } from '../../core/src/invariants.js';
import { execute, rows, transaction } from './db.js';
import type { Sql } from './db.js';

interface UserRow extends AuthUser { password_salt: string; password_hash: string }
const userColumns = 'id, username, password_salt, password_hash';
const sessionPattern = /^[A-Za-z0-9_-]{43}$/;
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
const unauthorized = () => new DomainError('unauthorized', 401);

function credentials(input: AuthCredentials, minimumPasswordLength = 12): AuthCredentials {
  const username = input.username.trim();
  if ([...username].length < 3 || [...username].length > 64
    || [...input.password].length < minimumPasswordLength || [...input.password].length > 256) {
    throw new DomainError('invalid_request', 400);
  }
  return { username, password: input.password };
}

// scrypt N=2^15/r=8/p=3, 16-byte salt and 64-byte key. Never hash under a DB lock.
function derive(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, Buffer.from(salt, 'hex'), 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
      (error, key) => error ? reject(error) : resolve(key));
  });
}

async function passwordMatches(password: string, user?: UserRow): Promise<boolean> {
  // Absent accounts still perform the same expensive work and return the same error.
  const actual = await derive(password, user?.password_salt ?? '00'.repeat(16));
  const expected = Buffer.from(user?.password_hash ?? '00'.repeat(64), 'hex');
  return timingSafeEqual(actual, expected) && user !== undefined;
}

async function audit(sql: Sql, kind: string, userId?: string): Promise<void> {
  await execute(sql, 'INSERT INTO configuration_audit(kind, data) VALUES (?, ?)',
    [kind, JSON.stringify(userId ? { userId } : {})]);
}

async function issueSession(connection: PoolConnection, user: AuthUser): Promise<AuthSession> {
  const token = randomBytes(32).toString('base64url'), hash = tokenHash(token);
  await execute(connection, `INSERT INTO auth_sessions(token_hash, user_id, expires_at)
    VALUES (?, ?, DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 12 HOUR))`, [hash, user.id]);
  const [saved] = await rows<{ expiresAt: string }>(connection,
    "SELECT DATE_FORMAT(expires_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS expiresAt FROM auth_sessions WHERE token_hash = ?", [hash]);
  return { token, user: { id: user.id, username: user.username }, expiresAt: saved!.expiresAt };
}

async function lockSession(connection: PoolConnection, token: string, userId: string): Promise<void> {
  const [session] = await rows(connection, `SELECT token_hash FROM auth_sessions
    WHERE token_hash = ? AND user_id = ? AND revoked_at IS NULL AND expires_at > UTC_TIMESTAMP(6) FOR UPDATE`,
  [tokenHash(token), userId]);
  if (!session) throw unauthorized();
}

export class AuthStore {
  constructor(readonly pool: Pool) {}

  async initialized(): Promise<boolean> {
    return (await rows(this.pool, 'SELECT id FROM auth_users WHERE slot = 1')).length > 0;
  }

  // Only the HTTP setup endpoint may call this after validating the initialization code.
  // The unique checked slot, not the preliminary read, arbitrates concurrent bootstrap.
  async bootstrap(input: AuthCredentials): Promise<AuthSession> {
    const { username, password } = credentials(input);
    if (await this.initialized()) throw new DomainError('already_initialized', 409);
    const salt = randomBytes(16).toString('hex'), hash = (await derive(password, salt)).toString('hex');
    return transaction(this.pool, async connection => {
      const user = { id: randomUUID(), username };
      try {
        await execute(connection, 'INSERT INTO auth_users(id, slot, username, password_salt, password_hash) VALUES (?, 1, ?, ?, ?)',
          [user.id, username, salt, hash]);
      } catch (error) {
        if ((error as { code?: string }).code === 'ER_DUP_ENTRY') throw new DomainError('already_initialized', 409);
        throw error;
      }
      const session = await issueSession(connection, user);
      await audit(connection, 'auth.setup', user.id);
      return session;
    });
  }

  async login(input: AuthCredentials): Promise<AuthSession> {
    const { username, password } = credentials(input, 0);
    const [snapshot] = await rows<UserRow>(this.pool, `SELECT ${userColumns} FROM auth_users WHERE slot = 1`);
    const matches = await passwordMatches(password, snapshot);
    if (!matches || snapshot?.username !== username) {
      await audit(this.pool, 'auth.login_denied');
      throw unauthorized();
    }
    return transaction(this.pool, async connection => {
      const [current] = await rows<UserRow>(connection, `SELECT ${userColumns} FROM auth_users WHERE id = ? FOR UPDATE`, [snapshot.id]);
      // Login and password rotation serialize on the user. A pre-rotation password
      // check must not create a usable session after rotation revoked all sessions.
      if (!current || current.password_hash !== snapshot.password_hash || current.password_salt !== snapshot.password_salt) throw unauthorized();
      const session = await issueSession(connection, current);
      await audit(connection, 'auth.login', current.id);
      return session;
    });
  }

  async authenticate(token: string): Promise<AuthUser | null> {
    if (!sessionPattern.test(token)) return null;
    const [user] = await rows<AuthUser>(this.pool, `SELECT u.id, u.username FROM auth_sessions s
      JOIN auth_users u ON u.id = s.user_id AND u.slot = 1
      WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > UTC_TIMESTAMP(6)`, [tokenHash(token)]);
    return user ?? null;
  }

  async revoke(token: string): Promise<void> {
    const user = await this.authenticate(token);
    if (!user) throw unauthorized();
    await transaction(this.pool, async connection => {
      // All session mutations lock user -> session, including password rotation.
      await rows(connection, 'SELECT id FROM auth_users WHERE id = ? FOR UPDATE', [user.id]);
      await lockSession(connection, token, user.id);
      await execute(connection, 'UPDATE auth_sessions SET revoked_at = UTC_TIMESTAMP(6) WHERE token_hash = ?', [tokenHash(token)]);
      await audit(connection, 'auth.logout', user.id);
    });
  }

  async changePassword(token: string, currentPassword: string, password: string): Promise<void> {
    const user = await this.authenticate(token);
    if (!user) throw unauthorized();
    credentials({ username: user.username, password });
    if ([...currentPassword].length < 12 || [...currentPassword].length > 256) throw new DomainError('invalid_current_password', 400);
    const [snapshot] = await rows<UserRow>(this.pool, `SELECT ${userColumns} FROM auth_users WHERE id = ?`, [user.id]);
    if (!await passwordMatches(currentPassword, snapshot)) throw new DomainError('invalid_current_password', 400);
    const salt = randomBytes(16).toString('hex'), hash = (await derive(password, salt)).toString('hex');
    await transaction(this.pool, async connection => {
      const [current] = await rows<UserRow>(connection, `SELECT ${userColumns} FROM auth_users WHERE id = ? FOR UPDATE`, [user.id]);
      if (!current || current.password_hash !== snapshot!.password_hash || current.password_salt !== snapshot!.password_salt) throw unauthorized();
      await lockSession(connection, token, user.id);
      await execute(connection, `UPDATE auth_users SET password_salt = ?, password_hash = ?, password_changed_at = UTC_TIMESTAMP(6) WHERE id = ?`,
        [salt, hash, user.id]);
      await execute(connection, 'UPDATE auth_sessions SET revoked_at = UTC_TIMESTAMP(6) WHERE user_id = ? AND revoked_at IS NULL', [user.id]);
      await audit(connection, 'auth.password_changed', user.id);
    });
  }
}
