import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import type { Pool } from 'mysql2/promise';
import { executorApi } from '../../apps/control/src/executor-api.js';
import type { ArtifactRef } from '../../packages/contracts/src/artifact.js';
import { isArtifactRef } from '../../packages/contracts/src/artifact.js';
import { DomainError } from '../../packages/core/src/invariants.js';
import { artifactScope, readArtifact, writeArtifact } from '../../packages/store/src/artifact-store.js';
import { createDatabase, execute, rows } from '../../packages/store/src/db.js';
import { ExecutorStore } from '../../packages/store/src/executor-store.js';
import type { ExecutorJob } from '../../packages/store/src/executor-store.js';
import { Store } from '../../packages/store/src/store.js';

// Deliberately narrower than the other integration suites: never migrate, fall
// back to an application database, or read/print the private env file here.
if (process.env.MYSQL_DATABASE !== 'autoship_artifact_test'
  || process.env.MYSQL_HOST !== '127.0.0.1' || process.env.MYSQL_PORT !== '13316'
  || process.env.QUEUE_PREFIX !== 'autoship-test-artifacts' || process.env.MYSQL_SOCKET) {
  throw new Error('dedicated_artifact_test_environment_required');
}

const chunkBytes = 512 * 1024;
const largeBytes = 35 * 1024 * 1024;
const sha256 = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');

function binaryChunk(sequence: number, bytes = chunkBytes): Buffer {
  const chunk = Buffer.alloc(bytes, (sequence * 37) & 255);
  if (bytes >= 4) chunk.writeUInt32LE(sequence, 0);
  return chunk;
}

async function* binarySource(bytes: number): AsyncGenerator<Buffer> {
  for (let offset = 0, sequence = 0; offset < bytes; offset += chunkBytes, sequence++) {
    yield binaryChunk(sequence, Math.min(chunkBytes, bytes - offset));
  }
}

async function* partsSource(parts: readonly Uint8Array[]): AsyncGenerator<Uint8Array> {
  yield* parts;
}

async function summary(source: AsyncIterable<Uint8Array>): Promise<{ bytes: number; digest: string }> {
  const hash = createHash('sha256');
  let bytes = 0;
  // Always exhaust the real reader: receiving an initial chunk is not proof of
  // integrity, because missing tails and digest failures are detected at EOF.
  for await (const chunk of source) { hash.update(chunk); bytes += chunk.byteLength; }
  return { bytes, digest: hash.digest('hex') };
}

async function withDatabase(operation: (pool: Pool) => Promise<void>): Promise<void> {
  const pool = createDatabase();
  try {
    const [database] = await rows<{ name: string; version: string }>(pool, 'SELECT DATABASE() AS name, VERSION() AS version');
    assert.equal(database?.name, 'autoship_artifact_test');
    assert.match(database?.version ?? '', /^8\.4\./);
    const migration = await rows(pool, 'SELECT name FROM schema_migrations WHERE name = ?', ['033_repository_artifacts.sql']);
    assert.equal(migration.length, 1, 'the dedicated database must already be migrated to 033');
    await operation(pool);
  } finally { await pool.end(); }
}

async function withProject(pool: Pool, operation: (projectId: string) => Promise<void>): Promise<void> {
  const projectId = randomUUID();
  // A plain INSERT, not an upsert, ensures cleanup can only own a new project.
  await execute(pool, 'INSERT INTO projects(id, name) VALUES (?, ?)', [projectId, `Artifact transport test ${projectId}`]);
  try { await operation(projectId); }
  finally {
    const artifacts = await rows<{ id: string }>(pool, 'SELECT id FROM source_artifacts WHERE project_id = ?', [projectId]);
    await execute(pool, 'DELETE FROM source_artifacts WHERE project_id = ?', [projectId]);
    await execute(pool, 'DELETE FROM projects WHERE id = ?', [projectId]);
    for (const artifact of artifacts) await assertRemoved(pool, artifact.id);
    assert.equal((await rows(pool, 'SELECT id FROM projects WHERE id = ?', [projectId])).length, 0);
  }
}

async function metadata(pool: Pool, id: string) {
  const [record] = await rows<{
    project_id: string | null; executor_job_id: string | null; state: string;
    digest: string | null; byte_size: string | number; finished_at: Date | null;
  }>(pool, 'SELECT project_id, executor_job_id, state, digest, byte_size, finished_at FROM source_artifacts WHERE id = ?', [id]);
  assert.ok(record);
  return record;
}

async function assertChunks(pool: Pool, ref: ArtifactRef): Promise<void> {
  const chunks = await rows<{ sequence: number | string; bytes: number }>(pool,
    'SELECT `sequence`, OCTET_LENGTH(content) AS bytes FROM source_artifact_chunks WHERE artifact_id = ? ORDER BY `sequence`', [ref.id]);
  assert.equal(chunks.length, Math.ceil(ref.bytes / chunkBytes));
  chunks.forEach((chunk, index) => {
    assert.equal(Number(chunk.sequence), index);
    assert.equal(Number(chunk.bytes), Math.min(chunkBytes, ref.bytes - index * chunkBytes));
  });
}

async function assertRemoved(pool: Pool, id: string): Promise<void> {
  assert.equal((await rows(pool, 'SELECT id FROM source_artifacts WHERE id = ?', [id])).length, 0);
  assert.equal((await rows(pool, 'SELECT `sequence` FROM source_artifact_chunks WHERE artifact_id = ?', [id])).length, 0);
}

test('real MySQL artifact streams: integrity, immutable reads and failed-write cleanup', { timeout: 180_000 }, async t => {
  await withDatabase(async pool => {
    await t.test('35 MiB round trip uses seventy 512 KiB chunks and stable ready rereads', async () => {
      await withProject(pool, async projectId => {
        const expected = await summary(binarySource(largeBytes));
        const ref = await writeArtifact(pool, binarySource(largeBytes), { projectId });
        assert.ok(isArtifactRef(ref));
        assert.deepEqual({ bytes: ref.bytes, digest: ref.digest }, expected);
        await assertChunks(pool, ref);
        const before = await metadata(pool, ref.id);
        assert.equal(before.state, 'ready');
        assert.equal(before.project_id, projectId);
        assert.equal(before.executor_job_id, null);
        assert.equal(Number(before.byte_size), largeBytes);
        assert.equal(before.digest, expected.digest);
        assert.ok(before.finished_at);
        for (let reread = 0; reread < 2; reread++) {
          let sequence = 0;
          const checked = async function* () {
            for await (const chunk of readArtifact(pool, ref)) {
              assert.equal(chunk.length, chunkBytes);
              assert.ok(chunk.equals(binaryChunk(sequence++)), 'every chunk must match its original binary bytes');
              yield chunk;
            }
          };
          assert.deepEqual(await summary(checked()), expected);
          assert.equal(sequence, 70);
          assert.deepEqual(await metadata(pool, ref.id), before);
        }
      });
    });

    await t.test('small/oversized input chunks coalesce and split without losing the final partial chunk', async () => {
      await withProject(pool, async projectId => {
        const source = Buffer.concat([binaryChunk(0), binaryChunk(1), binaryChunk(2, 17)]);
        const ref = await writeArtifact(pool, partsSource([
          source.subarray(0, 11), new Uint8Array(0), source.subarray(11, source.length - 7), source.subarray(-7),
        ]), { projectId });
        await assertChunks(pool, ref);
        assert.deepEqual(await summary(readArtifact(pool, ref)), { bytes: source.length, digest: sha256(source) });
      });
    });

    await t.test('empty streams seal and repeatedly read with the empty SHA-256 and no chunks', async () => {
      await withProject(pool, async projectId => {
        const ref = await writeArtifact(pool, partsSource([]), { projectId });
        assert.equal(ref.bytes, 0);
        assert.equal(ref.digest, sha256(Buffer.alloc(0)));
        assert.equal((await metadata(pool, ref.id)).state, 'ready');
        await assertChunks(pool, ref);
        for (let i = 0; i < 2; i++) assert.deepEqual(await summary(readArtifact(pool, ref)), { bytes: 0, digest: ref.digest });
      });
    });

    for (const failureKind of ['source', 'abort', 'assertActive'] as const) {
      await t.test(`${failureKind} failure removes the observed writing row and its persisted chunks, not ready data`, async () => {
        await withProject(pool, async projectId => {
          const sentinelBytes = Buffer.from('previously sealed transport bytes');
          const sentinel = await writeArtifact(pool, partsSource([sentinelBytes]), { projectId });
          const before = await metadata(pool, sentinel.id);
          const controller = new AbortController();
          const failure = new Error(`artifact_test_${failureKind}_interrupted`);
          let active = true, writingId = '', sourceClosed = false;
          const source = async function* () {
            try {
              yield binaryChunk(0);
              const writing = await rows<{ id: string }>(pool,
                "SELECT id FROM source_artifacts WHERE project_id = ? AND state = 'writing'", [projectId]);
              assert.equal(writing.length, 1);
              writingId = writing[0]!.id;
              await assertChunks(pool, { id: writingId, bytes: chunkBytes, digest: sha256(binaryChunk(0)) });
              if (failureKind === 'source') throw failure;
              if (failureKind === 'abort') controller.abort(failure);
              if (failureKind === 'assertActive') active = false;
              yield binaryChunk(1);
            } finally { sourceClosed = true; }
          };
          await assert.rejects(writeArtifact(pool, source(), {
            projectId, signal: controller.signal,
            assertActive: async () => { if (!active) throw failure; },
          }), error => error === failure);
          assert.ok(writingId, 'the fault must occur after a real chunk INSERT, not before the write starts');
          assert.equal(sourceClosed, true);
          await assertRemoved(pool, writingId);
          assert.deepEqual(await metadata(pool, sentinel.id), before);
          assert.deepEqual(await summary(readArtifact(pool, sentinel)), { bytes: sentinelBytes.length, digest: sha256(sentinelBytes) });
        });
      });
    }

    for (const corruption of ['missing-middle', 'missing-tail', 'tampered-bytes'] as const) {
      await t.test(`ready artifacts reject ${corruption} when the reader is fully consumed`, async () => {
        await withProject(pool, async projectId => {
          const ref = await writeArtifact(pool, binarySource(3 * chunkBytes + 17), { projectId });
          if (corruption === 'tampered-bytes') {
            const changed = binaryChunk(1);
            changed[100] = changed[100]! ^ 1;
            assert.equal((await execute(pool,
              'UPDATE source_artifact_chunks SET content = ? WHERE artifact_id = ? AND `sequence` = 1', [changed, ref.id])).affectedRows, 1);
          } else {
            assert.equal((await execute(pool,
              'DELETE FROM source_artifact_chunks WHERE artifact_id = ? AND `sequence` = ?',
              [ref.id, corruption === 'missing-middle' ? 1 : 3])).affectedRows, 1);
          }
          const reason = corruption === 'missing-middle' ? 'artifact_chunk_missing'
            : corruption === 'missing-tail' ? 'artifact_size_mismatch' : 'artifact_digest_mismatch';
          await assert.rejects(summary(readArtifact(pool, ref)), { message: reason });
        });
      });
    }

    await t.test('wrong digest, size, nonexistent identity and invalid references are rejected', async () => {
      await withProject(pool, async projectId => {
        const ref = await writeArtifact(pool, binarySource(chunkBytes + 9), { projectId });
        for (const wrong of [{ ...ref, digest: '0'.repeat(64) }, { ...ref, bytes: ref.bytes + 1 }]) {
          await assert.rejects(summary(readArtifact(pool, wrong)), { message: 'artifact_ref_mismatch' });
        }
        await assert.rejects(summary(readArtifact(pool, { ...ref, id: randomUUID() })), { message: 'artifact_not_found' });
        await assert.rejects(summary(readArtifact(pool, { ...ref, bytes: -1 })), { message: 'artifact_ref_invalid' });
        assert.deepEqual(await summary(readArtifact(pool, ref)), { bytes: ref.bytes, digest: ref.digest });
      });
    });
  });
});

test('loopback HTTP executor artifacts use real authentication, jobs, leases and MySQL', { timeout: 180_000 }, async t => {
  await withDatabase(async pool => {
    await withProject(pool, async projectId => {
      const app = Fastify({ logger: false });
      // Preserve the production DomainError status/code rather than masking
      // authorization failures as generic Fastify errors. No createApp/Redis.
      app.setErrorHandler((error, _request, reply) => {
        if (error instanceof DomainError) return reply.code(error.statusCode).send({ error: error.code });
        const status = error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
          ? error.statusCode : 500;
        const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'internal_error';
        return reply.code(status).send({ error: code });
      });
      executorApi(app, new Store(pool));
      const executors = new ExecutorStore(pool);
      type Machine = Awaited<ReturnType<ExecutorStore['create']>>;
      const machines: Machine[] = [];
      const parentIds: string[] = [];
      const pending: Promise<Record<string, unknown>>[] = [];
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(150_000)]);
      let address = '';

      const headers = (machine: Machine) => ({
        'x-autoship-executor-id': machine.executor.id, authorization: `Bearer ${machine.token}`,
      });
      const post = (machine: Machine, path: string, body: unknown) => fetch(`${address}${path}`, {
        method: 'POST', headers: { ...headers(machine), 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
      const read = (machine: Machine, job: ExecutorJob, artifact: ArtifactRef, owner = job.owner) =>
        post(machine, `/api/executor/v1/jobs/${job.id}/artifacts/read`, { owner, artifact });
      const upload = (machine: Machine, job: ExecutorJob, source: AsyncIterable<Uint8Array>, owner = job.owner) => {
        const request: RequestInit & { duplex: 'half' } = {
          method: 'POST', headers: { ...headers(machine), 'content-type': 'application/octet-stream', 'x-autoship-job-owner': owner },
          body: Readable.from(source, { objectMode: false }) as unknown as BodyInit,
          duplex: 'half', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        };
        return fetch(`${address}/api/executor/v1/jobs/${job.id}/artifacts`, request);
      };
      const reject = async (response: Response, status: number, code: string) => {
        assert.equal(response.status, status);
        assert.deepEqual(await response.json(), { error: code });
      };
      const uploadedRef = async (response: Response): Promise<ArtifactRef> => {
        assert.equal(response.status, 201);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const ref: unknown = await response.json();
        assert.ok(isArtifactRef(ref));
        return ref;
      };
      const result = (machine: Machine, job: ExecutorJob, value: Record<string, unknown>) =>
        post(machine, `/api/executor/v1/jobs/${job.id}/result`, { owner: job.owner, result: value });
      const startJob = async (machine: Machine, source: ArtifactRef) => {
        const heartbeat = await post(machine, '/api/executor/v1/heartbeat', {
          workspaceRoot: machine.executor.workspaceRoot, capabilities: { artifactTransportTest: true },
        });
        assert.equal(heartbeat.status, 200);
        assert.deepEqual(await heartbeat.json(), { accepted: true });
        const parentId = randomUUID(), parentOwner = randomUUID(), transportTestId = randomUUID();
        // This real, test-owned setup lease supplies a non-null project scope.
        // It has no model/verification evidence and is never marked succeeded.
        await execute(pool, `INSERT INTO setup_checks(id, queue_prefix, kind, project_id, request_key, request,
          status, owner, started_at, expires_at) VALUES (?, ?, 'repository', ?, ?, ?, 'running', ?,
          UTC_TIMESTAMP(6), DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 5 MINUTE))`,
        [parentId, process.env.QUEUE_PREFIX!, projectId, sha256(Buffer.from(parentId)),
          JSON.stringify({ executorId: machine.executor.id, artifactTransportTest: true }), parentOwner]);
        parentIds.push(parentId);
        const completion = executors.setupJob(machine.executor.id, 'repository_check', {
          transportTestId, source, claim: { projectId, workItemId: parentId, owner: parentOwner },
        }, signal);
        pending.push(completion);
        void completion.catch(() => undefined); // Observe early failure before awaiting the eventual result.
        const deadline = performance.now() + 5_000;
        let insertedId = '';
        while (performance.now() < deadline) {
          const inserted = await rows<{ id: string; status: string }>(pool,
            "SELECT id, status FROM executor_jobs WHERE executor_id = ? AND payload->>'$.transportTestId' = ?",
            [machine.executor.id, transportTestId]);
          if (inserted.length) {
            assert.equal(inserted.length, 1);
            assert.equal(inserted[0]!.status, 'queued');
            insertedId = inserted[0]!.id;
            break;
          }
          await delay(20, undefined, { signal });
        }
        assert.ok(insertedId, 'setupJob must commit its own row within the bounded SQL poll');
        const response = await post(machine, '/api/executor/v1/jobs/claim', {});
        assert.equal(response.status, 200);
        const { job } = await response.json() as { job: ExecutorJob | null };
        assert.ok(job);
        assert.equal(job.id, insertedId);
        assert.equal(job.kind, 'repository_check');
        assert.equal(job.claim, null);
        assert.deepEqual(job.payload.source, source);
        assert.ok(await executors.getOwned(job.id, machine.executor.id, job.owner));
        return { job, completion };
      };
      const finishSummary = async (machine: Machine, job: ExecutorJob, completion: Promise<Record<string, unknown>>, ref: ArtifactRef) => {
        const transport = { artifactTransportTest: { bytes: ref.bytes, digest: ref.digest } };
        const response = await result(machine, job, transport);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { accepted: true });
        assert.deepEqual(await completion, transport);
      };

      try {
        address = await app.listen({ host: '127.0.0.1', port: 0 });
        for (const name of ['selected', 'other']) {
          const machine = await executors.create({ name: `Artifact transport ${name} ${projectId}`, workspaceRoot: `/var/tmp/autoship-artifact-tests/${projectId}/${name}` });
          machines.push(machine);
          assert.ok(machine.executor.workspaceRoot);
          await executors.heartbeat(machine.executor.id, machine.token, machine.executor.workspaceRoot, { artifactTransportTest: true });
        }
        const [selected, other] = machines as [Machine, Machine];
        const sourceBytes = 3 * chunkBytes + 19;
        const source = await writeArtifact(pool, binarySource(sourceBytes), { projectId });
        const sameBytesDifferentRef = await writeArtifact(pool, binarySource(sourceBytes), { projectId });
        assert.equal(source.digest, sameBytesDifferentRef.digest);
        assert.notEqual(source.id, sameBytesDifferentRef.id);

        await t.test('download exhausts the exact source twice over real HTTP with stable bytes and metadata', async () => {
          const { job, completion } = await startJob(selected, source);
          const before = await metadata(pool, source.id);
          for (let i = 0; i < 2; i++) {
            const response = await read(selected, job, source);
            assert.equal(response.status, 200);
            assert.equal(response.headers.get('content-type'), 'application/octet-stream');
            assert.equal(response.headers.get('cache-control'), 'no-store');
            assert.ok(response.body);
            const reader = response.body.getReader();
            const received = async function* () {
              try {
                for (;;) {
                  const { done, value } = await reader.read();
                  if (done) return;
                  yield value;
                }
              } finally { reader.releaseLock(); }
            };
            assert.deepEqual(await summary(received()), { bytes: source.bytes, digest: source.digest });
          }
          assert.deepEqual(await metadata(pool, source.id), before);
          await finishSummary(selected, job, completion, source);
        });

        await t.test('source identity, digest, size, owner and executor are independently fenced', async () => {
          const { job, completion } = await startJob(selected, source);
          for (const wrong of [sameBytesDifferentRef, { ...source, digest: '0'.repeat(64) }, { ...source, bytes: source.bytes + 1 }]) {
            await reject(await read(selected, job, wrong), 403, 'executor_artifact_forbidden');
          }
          await reject(await read(selected, job, source, randomUUID()), 409, 'executor_job_lease_lost');
          await reject(await read(other, job, source), 409, 'executor_job_lease_lost');
          await reject(await upload(selected, job, binarySource(17), randomUUID()), 409, 'executor_job_lease_lost');
          await reject(await upload(other, job, binarySource(17)), 409, 'executor_job_lease_lost');
          assert.equal((await rows(pool, 'SELECT id FROM source_artifacts WHERE executor_job_id = ?', [job.id])).length, 0);
          await finishSummary(selected, job, completion, source);
        });

        await t.test('binary uploads exceed the old 1.1 MB JSON limit and retain full project/job/ref attribution', async () => {
          const { job, completion } = await startJob(selected, source);
          const bytes = 3 * 1024 * 1024 + 17;
          assert.ok(bytes > 1_100_000);
          const expected = await summary(binarySource(bytes));
          const ref = await uploadedRef(await upload(selected, job, binarySource(bytes)));
          assert.deepEqual({ bytes: ref.bytes, digest: ref.digest }, expected);
          assert.deepEqual(await artifactScope(pool, ref.id), { projectId, executorJobId: job.id, ref });
          await assertChunks(pool, ref);
          assert.deepEqual(await summary(readArtifact(pool, ref)), expected);
          const record = await metadata(pool, ref.id);
          assert.equal(record.state, 'ready');
          assert.equal(record.project_id, projectId);
          assert.equal(record.executor_job_id, job.id);
          assert.equal(record.digest, ref.digest);
          assert.equal(Number(record.byte_size), bytes);
          assert.ok(record.finished_at);
          await reject(await read(selected, job, ref), 403, 'executor_artifact_forbidden');
          // The unbuffered parser must not raise the unrelated JSON result limit.
          await reject(await result(selected, job, { artifactTransportTest: 'x'.repeat(1_100_001) }), 413, 'FST_ERR_CTP_BODY_TOO_LARGE');
          await finishSummary(selected, job, completion, ref);
        });

        await t.test('result refs reject source reuse, foreign job/project and altered metadata before a transport-only result', async () => {
          const { job, completion } = await startJob(selected, source);
          const foreign = await startJob(other, source);
          const transport = { artifactTransportTest: { bytes: source.bytes, digest: source.digest } };
          const encoded = Buffer.from(JSON.stringify(transport));
          const own = await uploadedRef(await upload(selected, job, partsSource([encoded])));
          const foreignRef = await uploadedRef(await upload(other, foreign.job, partsSource([encoded])));
          // Still our own new row: isolate the project guard from the job guard.
          const wrongProject = await writeArtifact(pool, partsSource([encoded]), { projectId: null, executorJobId: job.id });
          for (const ref of [source, foreignRef, wrongProject, { ...own, digest: '0'.repeat(64) }, { ...own, bytes: own.bytes + 1 }]) {
            await reject(await result(selected, job, { resultArtifact: ref }), 403, 'executor_result_artifact_forbidden');
          }
          assert.deepEqual(await artifactScope(pool, own.id), { projectId, executorJobId: job.id, ref: own });
          const response = await result(selected, job, { resultArtifact: own });
          assert.equal(response.status, 200);
          assert.deepEqual(await response.json(), { accepted: true });
          assert.deepEqual(await completion, transport);
          const [stored] = await rows<{ status: string; result: Record<string, unknown> }>(pool,
            'SELECT status, result FROM executor_jobs WHERE id = ? AND executor_id = ?', [job.id, selected.executor.id]);
          assert.ok(stored);
          assert.equal(stored.status, 'completed');
          assert.deepEqual(stored.result, { resultArtifact: own });
          await finishSummary(other, foreign.job, foreign.completion, foreignRef);
        });

        await t.test('executor revocation rejects download, upload and result with the original token and owner', async () => {
          const { job, completion } = await startJob(other, source);
          const transport = Buffer.from(JSON.stringify({ artifactTransportTest: { bytes: source.bytes, digest: source.digest } }));
          const ref = await uploadedRef(await upload(other, job, partsSource([transport])));
          const before = await metadata(pool, ref.id);
          await executors.revoke(other.executor.id);
          await reject(await read(other, job, source), 401, 'executor_unauthorized');
          await reject(await upload(other, job, binarySource(17)), 401, 'executor_unauthorized');
          await reject(await result(other, job, { resultArtifact: ref }), 401, 'executor_unauthorized');
          assert.equal(await executors.getOwned(job.id, other.executor.id, job.owner), null);
          await assert.rejects(completion, { message: 'executor_revoked' });
          const [stored] = await rows<{ status: string; reason: string; result: unknown }>(pool,
            'SELECT status, reason, result FROM executor_jobs WHERE id = ?', [job.id]);
          assert.deepEqual(stored, { status: 'cancelled', reason: 'executor_revoked', result: null });
          assert.deepEqual(await metadata(pool, ref.id), before);
          assert.deepEqual((await rows<{ id: string }>(pool, 'SELECT id FROM source_artifacts WHERE executor_job_id = ?', [job.id])).map(row => row.id), [ref.id]);
        });
      } finally {
        controller.abort();
        // Join real setupJob waiters before deleting their rows or ending MySQL.
        await Promise.allSettled(pending);
        try { await app.close(); }
        finally {
          for (const machine of machines) {
            const artifacts = await rows<{ id: string }>(pool, `SELECT a.id FROM source_artifacts a
              JOIN executor_jobs j ON j.id = a.executor_job_id WHERE j.executor_id = ?`, [machine.executor.id]);
            await execute(pool, `DELETE a FROM source_artifacts a JOIN executor_jobs j ON j.id = a.executor_job_id
              WHERE j.executor_id = ?`, [machine.executor.id]);
            await execute(pool, 'DELETE FROM executor_jobs WHERE executor_id = ?', [machine.executor.id]);
            await execute(pool, "DELETE FROM configuration_audit WHERE kind IN ('executor.created', 'executor.revoked') AND data->>'$.executorId' = ?", [machine.executor.id]);
            await execute(pool, 'DELETE FROM executors WHERE id = ?', [machine.executor.id]);
            for (const artifact of artifacts) await assertRemoved(pool, artifact.id);
            assert.equal((await rows(pool, "SELECT id FROM configuration_audit WHERE data->>'$.executorId' = ?", [machine.executor.id])).length, 0);
          }
          for (const parentId of parentIds) {
            await execute(pool, 'DELETE FROM setup_checks WHERE id = ? AND project_id = ?', [parentId, projectId]);
            assert.equal((await rows(pool, 'SELECT id FROM setup_checks WHERE id = ?', [parentId])).length, 0);
          }
          for (const machine of machines) {
            assert.equal((await rows(pool, 'SELECT id FROM executor_jobs WHERE executor_id = ?', [machine.executor.id])).length, 0);
            assert.equal((await rows(pool, 'SELECT id FROM executors WHERE id = ?', [machine.executor.id])).length, 0);
          }
        }
      }
    });
  });
});
