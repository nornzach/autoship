import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'mysql2/promise';
import { isArtifactRef } from '../../contracts/src/artifact.js';
import type { ArtifactRef } from '../../contracts/src/artifact.js';
import { execute, rows } from './db.js';

const chunkBytes = 512 * 1024;
interface ArtifactGuard {
  signal?: AbortSignal;
  assertActive?: () => Promise<void>;
}
interface ArtifactRow {
  id: string;
  state: 'writing' | 'ready';
  digest: string | null;
  byte_size: number | string;
}
interface ChunkRow extends ArtifactRow {
  sequence: number | string | null;
  content: Buffer | null;
}
interface ScopeRow extends ArtifactRow {
  project_id: string | null;
  executor_job_id: string | null;
}

async function guard(options: ArtifactGuard): Promise<void> {
  options.signal?.throwIfAborted();
  await options.assertActive?.();
  options.signal?.throwIfAborted();
}

function readyRef(artifact: ArtifactRow): ArtifactRef {
  if (artifact.state !== 'ready') throw new Error('artifact_not_ready');
  // mysql2 returns BIGINT as a string with the shared pool configuration.
  const ref = { id: artifact.id, digest: artifact.digest, bytes: Number(artifact.byte_size) };
  if (!isArtifactRef(ref)) throw new Error('artifact_metadata_invalid');
  return ref;
}

export async function writeArtifact(pool: Pool, source: AsyncIterable<Uint8Array>, options: {
  projectId: string | null;
  executorJobId?: string;
  signal?: AbortSignal;
  assertActive?: () => Promise<void>;
}): Promise<ArtifactRef> {
  const id = randomUUID();
  await guard(options);
  // An unsuccessful INSERT must never trigger cleanup of a pre-existing ID.
  await execute(pool, `INSERT INTO source_artifacts(id, project_id, executor_job_id, state)
    VALUES (?, ?, ?, 'writing')`, [id, options.projectId, options.executorJobId ?? null]);

  try {
    const hash = createHash('sha256');
    let bytes = 0, sequence = 0;
    const pending = Buffer.allocUnsafe(chunkBytes);
    let used = 0;

    async function persist(content: Buffer): Promise<void> {
      await guard(options);
      const nextBytes = bytes + content.length;
      if (!Number.isSafeInteger(nextBytes)) throw new Error('artifact_bytes_unsafe');
      const inserted = await execute(pool, `INSERT INTO source_artifact_chunks(artifact_id, \`sequence\`, content)
        SELECT id, ?, ? FROM source_artifacts WHERE id = ? AND state = 'writing'`, [sequence, content, id]);
      if (inserted.affectedRows !== 1) throw new Error('artifact_write_conflict');
      hash.update(content);
      bytes = nextBytes;
      sequence += 1;
      await guard(options);
    }

    await guard(options);
    for await (const part of source) {
      await guard(options);
      if (!(part instanceof Uint8Array)) throw new Error('artifact_source_chunk_invalid');
      // Coalesce small inputs and split large ones without copying the whole stream.
      for (let offset = 0; offset < part.length;) {
        const length = Math.min(chunkBytes - used, part.length - offset);
        pending.set(part.subarray(offset, offset + length), used);
        used += length;
        offset += length;
        if (used === chunkBytes) {
          await persist(pending);
          used = 0;
        }
      }
    }
    if (used > 0) await persist(pending.subarray(0, used));

    const ref = { id, digest: hash.digest('hex'), bytes };
    await guard(options);
    const sealed = await execute(pool, `UPDATE source_artifacts SET state = 'ready', digest = ?, byte_size = ?,
      finished_at = UTC_TIMESTAMP(6) WHERE id = ? AND state = 'writing'`, [ref.digest, ref.bytes, id]);
    if (sealed.affectedRows !== 1) throw new Error('artifact_write_conflict');
    await guard(options);
    return ref;
  } catch (error) {
    try {
      // Also preserves ready data if sealing committed but its response was lost.
      // Chunks are removed only by this metadata row's foreign-key cascade.
      await execute(pool, "DELETE FROM source_artifacts WHERE id = ? AND state = 'writing'", [id]);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'artifact_cleanup_failed');
    }
    throw error;
  }
}

// Consumers must exhaust the generator successfully before treating the bytes as
// verified. Early return or cancellation is not an integrity-checked completion.
export async function* readArtifact(pool: Pool, ref: ArtifactRef, options: {
  signal?: AbortSignal;
  assertActive?: () => Promise<void>;
} = {}): AsyncGenerator<Buffer> {
  if (!isArtifactRef(ref)) throw new Error('artifact_ref_invalid');
  // Do not let a caller mutate the expected identity while the stream is suspended.
  const expected = { id: ref.id, digest: ref.digest, bytes: ref.bytes };
  const hash = createHash('sha256');
  let bytes = 0, sequence = 0;

  while (true) {
    await guard(options);
    // One chunk per query, including a metadata check at EOF. Seeking >= detects
    // sequence gaps rather than mistaking a missing chunk for a successful EOF.
    const [chunk] = await rows<ChunkRow>(pool, `SELECT a.id, a.state, a.digest, a.byte_size, c.\`sequence\`, c.content
      FROM source_artifacts a LEFT JOIN source_artifact_chunks c
        ON c.artifact_id = a.id AND c.\`sequence\` >= ?
      WHERE a.id = ? ORDER BY c.\`sequence\` LIMIT 1`, [sequence, expected.id]);
    await guard(options);
    if (!chunk) throw new Error('artifact_not_found');
    const stored = readyRef(chunk);
    if (stored.id !== expected.id || stored.digest !== expected.digest || stored.bytes !== expected.bytes) {
      throw new Error('artifact_ref_mismatch');
    }
    if (chunk.sequence === null) break;
    if (Number(chunk.sequence) !== sequence) throw new Error('artifact_chunk_missing');
    if (!Buffer.isBuffer(chunk.content) || chunk.content.length === 0 || chunk.content.length > chunkBytes) {
      throw new Error('artifact_chunk_invalid');
    }
    if (chunk.content.length > expected.bytes - bytes) throw new Error('artifact_size_mismatch');
    hash.update(chunk.content);
    bytes += chunk.content.length;
    sequence += 1;
    yield chunk.content;
  }

  if (bytes !== expected.bytes) throw new Error('artifact_size_mismatch');
  if (hash.digest('hex') !== expected.digest) throw new Error('artifact_digest_mismatch');
  await guard(options);
}

export async function artifactScope(pool: Pool, id: string): Promise<{
  projectId: string | null;
  executorJobId: string | null;
  ref: ArtifactRef;
} | null> {
  const [artifact] = await rows<ScopeRow>(pool, `SELECT id, project_id, executor_job_id, state, digest, byte_size
    FROM source_artifacts WHERE id = ? AND state = 'ready'`, [id]);
  if (!artifact) return null;
  return { projectId: artifact.project_id, executorJobId: artifact.executor_job_id, ref: readyRef(artifact) };
}
