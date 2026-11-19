import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Pool } from 'mysql2/promise';
import { credentialKinds } from '../../contracts/src/connections.js';
import type { CredentialKind, CredentialView } from '../../contracts/src/connections.js';
import { DomainError } from '../../core/src/invariants.js';
import { execute, rows, transaction } from './db.js';

type CredentialInput = { name: string; kind: CredentialKind; secret: string };
type CredentialCheck = Pick<CredentialView, 'status' | 'reason' | 'metadata'>;
type ViewRow = Omit<CredentialView, 'metadata'> & { metadata: Record<string, unknown> | string | null };
interface SecretRow { id: string; kind: CredentialKind; ciphertext: Buffer; iv: Buffer; tag: Buffer }

const viewColumns = `id, name, kind, masked, status, reason, metadata,
  DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS createdAt,
  DATE_FORMAT(verified_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS verifiedAt`;

function view(row: ViewRow): CredentialView {
  // Explicit projection: adding a storage column must not expose it to callers.
  return { id: row.id, name: row.name, kind: row.kind, masked: row.masked, status: row.status,
    reason: row.reason, metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) as Record<string, unknown> : row.metadata,
    createdAt: row.createdAt, verifiedAt: row.verifiedAt };
}

async function masterKey(): Promise<Buffer> {
  try {
    const encoded = (await readFile(process.env.AUTOSHIP_MASTER_KEY_FILE ?? '/run/secrets/master_key', 'utf8')).trim();
    if (encoded.length !== 44) throw new Error('invalid_key');
    const key = Buffer.from(encoded, 'base64');
    if (key.length !== 32 || key.toString('base64') !== encoded) {
      key.fill(0);
      throw new Error('invalid_key');
    }
    return key;
  } catch {
    // Neither the path, file contents nor filesystem error is public evidence.
    throw new DomainError('credential_store_not_ready', 503);
  }
}

function aad(id: string, kind: CredentialKind): Buffer {
  return Buffer.from(JSON.stringify(['autoship.credentials.v1', id, kind]), 'utf8');
}

export async function listCredentials(pool: Pool): Promise<CredentialView[]> {
  return (await rows<ViewRow>(pool, `SELECT ${viewColumns} FROM credentials ORDER BY created_at DESC, id`)).map(view);
}

export async function getCredential(pool: Pool, id: string): Promise<CredentialView | null> {
  const [row] = await rows<ViewRow>(pool, `SELECT ${viewColumns} FROM credentials WHERE id = ?`, [id]);
  return row ? view(row) : null;
}

// optionalId is ONLY for trusted, one-time static-reference migration. It is not
// part of CredentialInput or the HTTP schema. Even migration cannot overwrite.
export async function createCredential(pool: Pool, input: CredentialInput, optionalId?: string): Promise<CredentialView> {
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 160
    || !credentialKinds.includes(input.kind)
    || typeof input.secret !== 'string' || !input.secret.trim() || input.secret.length > 8192) {
    throw new DomainError('invalid_credential', 400);
  }
  const id = optionalId ?? randomUUID();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new DomainError('invalid_credential_id', 400);
  const key = await masterKey();
  let ciphertext: Buffer, iv: Buffer, tag: Buffer;
  try {
    iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    cipher.setAAD(aad(id, input.kind));
    ciphertext = Buffer.concat([cipher.update(input.secret, 'utf8'), cipher.final()]);
    tag = cipher.getAuthTag();
  } catch {
    throw new DomainError('credential_store_not_ready', 503);
  } finally { key.fill(0); }
  const characters = Array.from(input.secret);
  // Short dummy inputs must not be exposed in full; never retain the prefix.
  const masked = characters.length > 4 ? `****${characters.slice(-4).join('')}` : '****';
  try {
    await transaction(pool, async connection => {
      await execute(connection, 'INSERT INTO credentials (id, name, kind, ciphertext, iv, tag, masked) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, input.name.trim(), input.kind, ciphertext, iv, tag, masked]);
      await execute(connection, "INSERT INTO configuration_audit(kind,data) VALUES ('credential.created',?)", [JSON.stringify({ credentialId: id, kind: input.kind })]);
    });
  } catch (error) {
    // mysql2 errors may include SQL with binary parameters; never propagate it.
    if ((error as { code?: string } | null)?.code === 'ER_DUP_ENTRY') throw new DomainError('credential_id_exists', 409);
    throw new DomainError('credential_store_unavailable', 503);
  }
  const created = await getCredential(pool, id);
  if (!created) throw new DomainError('credential_not_found', 404);
  return created;
}

// Reading is a trusted-server operation. Probe readiness is checked by callers;
// a failed probe must not prevent reading the immutable value for a later probe.
export async function readCredential(pool: Pool, id: string, expectedKind: CredentialKind | readonly CredentialKind[]): Promise<string> {
  const [row] = await rows<SecretRow>(pool, 'SELECT id, kind, ciphertext, iv, tag FROM credentials WHERE id = ?', [id]);
  if (!row) throw new DomainError('credential_not_found', 404);
  if (!(Array.isArray(expectedKind) ? expectedKind as readonly CredentialKind[] : [expectedKind]).includes(row.kind)) throw new DomainError('credential_kind_mismatch', 409);
  const key = await masterKey();
  try {
    if (!Buffer.isBuffer(row.ciphertext) || row.ciphertext.length === 0
      || !Buffer.isBuffer(row.iv) || row.iv.length !== 12 || !Buffer.isBuffer(row.tag) || row.tag.length !== 16) {
      throw new Error('invalid_ciphertext');
    }
    const decipher = createDecipheriv('aes-256-gcm', key, row.iv, { authTagLength: 16 });
    decipher.setAAD(aad(row.id, row.kind));
    decipher.setAuthTag(row.tag);
    // Do not return any plaintext until final() has authenticated the whole value.
    return Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new DomainError('credential_decryption_failed', 503);
  } finally { key.fill(0); }
}

// Checks come from trusted adapters: pass safe reason codes and selected metadata,
// never raw provider responses, authorization headers or exception objects.
export async function recordCredentialCheck(pool: Pool, id: string, check: CredentialCheck): Promise<void> {
  let metadata: string | null;
  try {
    if (!['not_checked', 'ready', 'unavailable'].includes(check.status)
      || (check.reason !== null && (typeof check.reason !== 'string' || check.reason.length > 512))
      || (check.metadata !== null && (typeof check.metadata !== 'object' || Array.isArray(check.metadata)))) throw new Error('invalid_check');
    metadata = check.metadata === null ? null : JSON.stringify(check.metadata);
    if (metadata !== null) {
      const parsed: unknown = JSON.parse(metadata);
      if (metadata.length > 16384 || parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid_metadata');
    }
  } catch { throw new DomainError('invalid_credential_check', 400); }
  let result;
  try {
    result = await transaction(pool, async connection => {
      const updated = await execute(connection, `UPDATE credentials SET status = ?, reason = ?, metadata = ?,
        verified_at = CASE WHEN ? = 'not_checked' THEN NULL ELSE UTC_TIMESTAMP(6) END WHERE id = ?`,
      [check.status, check.reason, metadata, check.status, id]);
      if (updated.affectedRows) await execute(connection, "INSERT INTO configuration_audit(kind,data) VALUES ('credential.checked',?)",
        [JSON.stringify({ credentialId: id, status: check.status, reason: check.reason })]);
      return updated;
    });
  } catch { throw new DomainError('credential_store_unavailable', 503); }
  // A repeated not_checked write can be a no-op when CLIENT_FOUND_ROWS is off.
  if (result.affectedRows === 0 && !await getCredential(pool, id)) throw new DomainError('credential_not_found', 404);
}
