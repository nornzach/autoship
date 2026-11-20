export interface ArtifactRef {
  id: string;
  digest: string;
  bytes: number;
}

const uuidPattern = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const digestPattern = '^[0-9a-f]{64}$';
const uuid = new RegExp(uuidPattern);
const digest = new RegExp(digestPattern);

export function isArtifactRef(value: unknown): value is ArtifactRef {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const ref = value as Record<string, unknown>;
  return typeof ref.id === 'string' && ref.id.length === 36 && uuid.test(ref.id)
    && typeof ref.digest === 'string' && ref.digest.length === 64 && digest.test(ref.digest)
    && typeof ref.bytes === 'number' && Number.isSafeInteger(ref.bytes) && ref.bytes >= 0;
}

export const artifactRefSchema = {
  type: 'object', additionalProperties: false, required: ['id', 'digest', 'bytes'],
  properties: {
    id: { type: 'string', format: 'uuid', minLength: 36, maxLength: 36, pattern: uuidPattern },
    digest: { type: 'string', minLength: 64, maxLength: 64, pattern: digestPattern },
    bytes: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  },
} as const;
