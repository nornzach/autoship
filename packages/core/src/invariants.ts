import { stages } from '../../contracts/src/index.js';
import type { Stage } from '../../contracts/src/index.js';
import { createHash, timingSafeEqual } from 'node:crypto';

export class DomainError extends Error {
  readonly code: string;
  readonly statusCode: number;
  constructor(code: string, statusCode: number) {
    super(code);
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function normalizeSubmission(input: { title: string; body: string }) {
  const title = input.title.trim();
  const body = input.body.trim();
  if (!title || !body || title.length > 160 || body.length > 16000) {
    throw new DomainError('invalid_submission', 400);
  }
  return { title, body };
}

export function submissionDigest(input: { title: string; body: string }): string {
  return createHash('sha256').update(JSON.stringify([input.title, input.body])).digest('hex');
}

export function matchesBearer(header: string | undefined, secret: string): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  // Compare fixed-length hashes so a length mismatch does not throw.
  const actual = createHash('sha256').update(header.slice(7)).digest();
  const expected = createHash('sha256').update(secret).digest();
  return timingSafeEqual(actual, expected);
}

export function parseCursor(value: string | undefined): string {
  if (value === undefined) return '0';
  if (!/^(0|[1-9][0-9]{0,18})$/.test(value) || BigInt(value) > 9223372036854775807n) {
    throw new DomainError('invalid_event_cursor', 400);
  }
  return value;
}

export function retryAfterExpiry(failureCount: number): 'queued' | 'failed' {
  return failureCount < 3 ? 'queued' : 'failed';
}

export function parseWorkMessage(value: unknown) {
  if (!value || typeof value !== 'object') throw new Error('invalid_work_message');
  const record = value as Record<string, unknown>;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (typeof record.projectId !== 'string' || !uuid.test(record.projectId)
    || typeof record.workItemId !== 'string' || !uuid.test(record.workItemId)
    || !Number.isSafeInteger(record.generation) || Number(record.generation) < 1
    || !Number.isSafeInteger(record.dispatchSeq) || Number(record.dispatchSeq) < 1
    || !stages.includes(record.stage as Stage)) throw new Error('invalid_work_message');
  return {
    projectId: record.projectId,
    workItemId: record.workItemId,
    generation: record.generation as number,
    dispatchSeq: record.dispatchSeq as number,
    stage: record.stage as Stage,
  };
}
