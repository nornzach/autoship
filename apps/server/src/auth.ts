import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { exec, row } from './db.js';
import { getSetting, setSetting } from './store.js';

const scrypt = promisify(scryptCallback) as (password: string, salt: string, length: number) => Promise<Buffer>;
export const cookieName = 'autoship_session';
const sessionDays = 30;
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export async function pruneSessions() {
  await exec('DELETE FROM auth_sessions WHERE expires_at <= NOW(3)').catch(() => undefined);
}

interface Credential { salt: string; hash: string }

export async function initialized() {
  return Boolean(await getSetting<Credential | null>('auth', null));
}

export async function setPassword(password: string) {
  const salt = randomBytes(16).toString('hex');
  await setSetting('auth', { salt, hash: (await scrypt(password, salt, 64)).toString('hex') });
}

export async function checkPassword(password: string) {
  const credential = await getSetting<Credential | null>('auth', null);
  if (!credential) return false;
  const actual = await scrypt(password, credential.salt, 64);
  return timingSafeEqual(actual, Buffer.from(credential.hash, 'hex'));
}

export async function openSession(request: FastifyRequest, reply: FastifyReply) {
  void pruneSessions();
  const token = randomBytes(32).toString('hex');
  await exec('INSERT INTO auth_sessions (token_hash, expires_at) VALUES (?, NOW(3) + INTERVAL ? DAY)', [hashToken(token), sessionDays]);
  const secure = request.protocol === 'https' || request.headers['x-forwarded-proto'] === 'https';
  reply.setCookie(cookieName, token, { path: '/', httpOnly: true, sameSite: 'lax', ...(secure ? { secure: true } : {}), maxAge: sessionDays * 86400 });
}

export async function closeSession(request: FastifyRequest, reply: FastifyReply) {
  const token = request.cookies[cookieName];
  if (token) await exec('DELETE FROM auth_sessions WHERE token_hash = ?', [hashToken(token)]);
  reply.clearCookie(cookieName, { path: '/' });
}

export async function revokeOtherSessions(request: FastifyRequest) {
  const token = request.cookies[cookieName];
  if (token) await exec('DELETE FROM auth_sessions WHERE token_hash <> ?', [hashToken(token)]);
  else await exec('DELETE FROM auth_sessions');
}

export async function authenticated(request: FastifyRequest) {
  const token = request.cookies[cookieName];
  if (!token) return false;
  return Boolean(await row('SELECT token_hash FROM auth_sessions WHERE token_hash = ? AND expires_at > NOW(3)', [hashToken(token)]));
}
