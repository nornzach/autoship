import { browserServerSchema } from './browser.js';
import type { BrowserServer } from './browser.js';

// Versioned, per-project repository contract. The worker reads this instead of
// hardcoding fixture paths, languages, CI jobs or visibility. A run freezes the
// profile and its digest; grants bind that digest so a later profile edit cannot
// retroactively authorize an in-flight delivery.
export interface RepositoryProfile {
  version: 1;
  adapter: 'pilot' | 'general';
  repository: string;
  baseBranch: string;
  visibility: 'private' | 'public';
  language: 'javascript' | 'go';
  snapshot: {
    include: string[]; exclude: string[];
    maxFiles: number | null; maxFileBytes: number | null; maxTotalBytes: number | null;
  };
  context: { files: string[]; maxBytes: number };
  scope: { editable: string[]; maxFiles: number | null; maxFileBytes: number | null };
  sourcePolicy: { kind: 'acorn-pilot' | 'go-ast'; module?: string; allowedImports?: string[] };
  verification: {
    image: string; memory: string; cpus: string; pids: number; timeoutMs: number; tmpfsExec: boolean;
    regression: { name: string; argv: string[] }[];
    acceptance: { kind: 'go-test' | 'node-assert' | 'browser'; mountPath: string; packageDir: string; testPrefix: string; argv: string[]; server?: BrowserServer };
    baselineRegression: boolean;
  };
  agent: { contextWindow: number; maxRequestBytes: number; maxOutputTokens: number };
  ci: { workflowPath: string; jobs: string[] } | null;
  integration: { merge: 'disabled' | 'auto'; method: 'squash' | 'merge' | 'rebase' };
  notify: { issueComment: boolean; pullRequestReview?: boolean };
}

const globPattern = { type: 'string', minLength: 1, maxLength: 200 } as const;
const argvSchema = { type: 'array', minItems: 1, maxItems: 12, items: { type: 'string', minLength: 1, maxLength: 200 } } as const;

export const repositoryProfileSchema = {
  type: 'object', additionalProperties: false,
  required: ['version', 'adapter', 'repository', 'baseBranch', 'visibility', 'language', 'snapshot', 'context', 'scope', 'sourcePolicy', 'verification', 'agent', 'ci', 'integration', 'notify'],
  properties: {
    version: { const: 1 },
    adapter: { enum: ['pilot', 'general'] },
    repository: { type: 'string', pattern: '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' },
    baseBranch: { type: 'string', minLength: 1, maxLength: 128 },
    visibility: { enum: ['private', 'public'] },
    language: { enum: ['javascript', 'go'] },
    snapshot: {
      type: 'object', additionalProperties: false, required: ['include', 'exclude', 'maxFiles', 'maxFileBytes', 'maxTotalBytes'],
      properties: {
        include: { type: 'array', minItems: 1, maxItems: 40, items: globPattern },
        exclude: { type: 'array', maxItems: 40, items: globPattern },
        maxFiles: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] },
        maxFileBytes: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] },
        maxTotalBytes: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] },
      },
    },
    context: {
      type: 'object', additionalProperties: false, required: ['files', 'maxBytes'],
      properties: {
        files: { type: 'array', maxItems: 20, items: globPattern },
        maxBytes: { type: 'integer', minimum: 1, maximum: 262144 },
      },
    },
    scope: {
      type: 'object', additionalProperties: false, required: ['editable', 'maxFiles', 'maxFileBytes'],
      properties: {
        editable: { type: 'array', minItems: 1, maxItems: 20, items: globPattern },
        maxFiles: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] },
        maxFileBytes: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] },
      },
    },
    sourcePolicy: {
      type: 'object', additionalProperties: false, required: ['kind'],
      properties: {
        kind: { enum: ['acorn-pilot', 'go-ast'] },
        module: { type: 'string', minLength: 1, maxLength: 128 },
        allowedImports: { type: 'array', maxItems: 80, items: { type: 'string', minLength: 1, maxLength: 128 } },
      },
    },
    verification: {
      type: 'object', additionalProperties: false,
      required: ['image', 'memory', 'cpus', 'pids', 'timeoutMs', 'tmpfsExec', 'regression', 'acceptance', 'baselineRegression'],
      properties: {
        image: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$' },
        memory: { type: 'string', pattern: '^[0-9]+(m|g)$' },
        cpus: { type: 'string', pattern: '^[0-9]+(\\.[0-9]+)?$' },
        pids: { type: 'integer', minimum: 16, maximum: 512 },
        timeoutMs: { type: 'integer', minimum: 5000, maximum: 600000 },
        tmpfsExec: { type: 'boolean' },
        regression: { type: 'array', minItems: 1, maxItems: 8, items: {
          type: 'object', additionalProperties: false, required: ['name', 'argv'],
          properties: { name: { type: 'string', pattern: '^[a-z0-9_-]{1,40}$' }, argv: argvSchema },
        } },
        acceptance: {
          type: 'object', additionalProperties: false, required: ['kind', 'mountPath', 'packageDir', 'testPrefix', 'argv'],
          properties: {
            kind: { enum: ['go-test', 'node-assert', 'browser'] }, server: browserServerSchema,
            mountPath: { type: 'string', minLength: 1, maxLength: 200 },
            packageDir: { type: 'string', minLength: 1, maxLength: 200 },
            testPrefix: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_]{0,60}$' },
            argv: argvSchema,
          },
        },
        baselineRegression: { type: 'boolean' },
      },
    },
    agent: {
      type: 'object', additionalProperties: false, required: ['contextWindow', 'maxRequestBytes', 'maxOutputTokens'],
      properties: {
        contextWindow: { type: 'integer', minimum: 4096, maximum: 1048576 },
        maxRequestBytes: { type: 'integer', minimum: 4096, maximum: 1048576 },
        maxOutputTokens: { type: 'integer', minimum: 256, maximum: 16384 },
      },
    },
    ci: { anyOf: [
      { type: 'null' },
      { type: 'object', additionalProperties: false, required: ['workflowPath', 'jobs'], properties: {
        workflowPath: { type: 'string', minLength: 1, maxLength: 200 },
        jobs: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'string', minLength: 1, maxLength: 80 } },
      } },
    ] },
    integration: {
      type: 'object', additionalProperties: false, required: ['merge', 'method'],
      properties: { merge: { enum: ['disabled', 'auto'] }, method: { enum: ['squash', 'merge', 'rebase'] } },
    },
      notify: { type: 'object', additionalProperties: false, required: ['issueComment'], properties: {
        issueComment: { type: 'boolean' }, pullRequestReview: { type: 'boolean' },
      } },
  },
} as const;

// Trusted, bounded glob semantics for profile patterns: `*` within one path
// segment, `**` across segments, `?` one character. No brace expansion or extglob.
function globToRegExp(pattern: string): RegExp {
  if (!pattern || pattern.length > 200 || /[^A-Za-z0-9_.*?/\-]/.test(pattern)) throw new Error('invalid_profile_glob');
  let source = '^';
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        i++;
        if (pattern[i + 1] === '/') { i++; source += '(?:.*/)?'; } else source += '.*';
      } else source += '[^/]*';
    } else if (char === '?') source += '[^/]';
    else if (char === '/') source += '/';
    else if (char === '.') source += '\\.';
    else if (char === '-') source += '\\-';
    else source += char;
  }
  return new RegExp(`${source}$`);
}

export function matchesAny(path: string, patterns: readonly string[]): boolean {
  return patterns.some(pattern => globToRegExp(pattern).test(path));
}

export function planScopeViolations(declared: readonly string[], editable: readonly string[], editPaths: readonly string[]): string[] {
  return editPaths.filter(path => !declared.includes(path) || !matchesAny(path, editable));
}

export function usesRepositoryScope(profile: RepositoryProfile): boolean {
  return profile.adapter === 'general' && profile.scope.editable.length === 1 && profile.scope.editable[0] === '**';
}

export function withRepositoryScope(profile: RepositoryProfile): RepositoryProfile {
  if (profile.adapter !== 'general') return profile;
  return { ...profile, scope: { editable: ['**'], maxFiles: null, maxFileBytes: null },
    snapshot: { include: ['**'], exclude: [], maxFiles: null, maxFileBytes: null, maxTotalBytes: null } };
}

export function isRepositorySourcePath(path: string): boolean {
  return !!path && !path.startsWith('/') && !path.includes('\0')
    && path.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

// Editable scope never includes test files, VCS metadata, CI workflows or
// dependency manifests, regardless of what a profile pattern says.
export function isEditablePath(path: string, profile: RepositoryProfile): boolean {
  if (!matchesAny(path, profile.scope.editable)) return false;
  if (/(^|\/)(\.git|\.github|node_modules)(\/|$)/.test(path)) return false;
  if (/(^|\/)[^/]*_test\.go$/.test(path) || /\.test\.[a-z]+$/.test(path) || /(^|\/)(tests?|testdata)\//.test(path)) return false;
  if (/(^|\/)(package\.json|package-lock\.json|go\.mod|go\.sum|Dockerfile|Makefile)$/.test(path)) return false;
  if (usesRepositoryScope(profile)) {
    return isRepositorySourcePath(path) && !/(^|\/)(\.gitmodules|\.gitattributes|Dockerfile[^/]*|go\.work|\.golangci[^/]*|compose[^/]*\.ya?ml)$/i.test(path);
  }
  return true;
}

export function validateProfile(value: unknown): RepositoryProfile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_repository_profile');
  const profile = value as RepositoryProfile;
  if (profile.version !== 1 || !['pilot', 'general'].includes(profile.adapter)) throw new Error('invalid_repository_profile');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(profile.repository ?? '')) throw new Error('invalid_repository_profile');
  if (!['private', 'public'].includes(profile.visibility) || !['javascript', 'go'].includes(profile.language)) throw new Error('invalid_repository_profile');
  if (profile.adapter === 'general') {
    if (profile.language !== 'go') throw new Error('general_language_not_probed');
    if (!profile.snapshot?.include?.length || !profile.scope?.editable?.length) throw new Error('invalid_repository_profile');
    if (!/^sha256:[a-f0-9]{64}$/.test(profile.verification?.image ?? '')) throw new Error('verification_image_not_pinned');
    if (profile.sourcePolicy?.kind !== 'go-ast') throw new Error('general_source_policy_required');
    if (!profile.sourcePolicy.module || !profile.sourcePolicy.allowedImports?.length) throw new Error('go_policy_contract_required');
    if (!profile.verification.regression?.length || !profile.verification.acceptance?.argv?.length) throw new Error('verification_commands_required');
    if (!['go-test', 'browser'].includes(profile.verification.acceptance.kind)) throw new Error('general_acceptance_kind_required');
    if (profile.verification.acceptance.kind === 'browser' && !profile.verification.acceptance.server) throw new Error('browser_server_required');
    for (const pattern of [...profile.snapshot.include, ...profile.snapshot.exclude, ...profile.scope.editable, ...profile.context.files]) globToRegExp(pattern);
    if (profile.integration?.merge === 'auto' && !profile.ci) throw new Error('auto_merge_requires_ci');
  }
  if (profile.integration && !['disabled', 'auto'].includes(profile.integration.merge)) throw new Error('invalid_repository_profile');
  return profile;
}
export function verificationPolicy(profile: RepositoryProfile): 'go_test_events_v1' | 'browser_geometry_v1' {
  return profile.verification.acceptance.kind === 'browser' ? 'browser_geometry_v1' : 'go_test_events_v1';
}
