import { Ajv } from 'ajv';
import type { ValidateFunction } from 'ajv';
import type { Pool } from 'mysql2/promise';
import { auditBoundaries, configurationKeys, configurationSchemas, nodeIds } from '../../contracts/src/configuration.js';
import type {
  ConfigurationChange, ConfigurationEntry, ConfigurationHistory, ConfigurationKey, ConfigurationScope,
  ConfigurationSnapshot, ConfigurationValues, ConfigurationView,
} from '../../contracts/src/configuration.js';
import { DomainError } from '../../core/src/invariants.js';
import { decisionDigest } from './decision-journal.js';
import { execute, rows, transaction } from './db.js';
import type { Sql } from './db.js';

export type ConfigurationInheritance = Omit<ConfigurationChange, 'value'>;
export type ConfigurationRestore = ConfigurationInheritance & { historyId: string };

interface ConfigurationRow {
  scope_type: ConfigurationScope['type']; scope_id: string; config_key: ConfigurationKey;
  value_json: unknown; schema_version: number; revision: number | string;
  updated_by: string | null; updated_at: Date;
}
interface AuditData {
  scope: ConfigurationScope; key: ConfigurationKey; before: unknown; after: unknown;
  revision: number; globalRevision: number; actorId: string | null; reason: string;
}
interface AuditRow { id: string; data: AuditData; created_at: Date }

const ajv = new Ajv({ allErrors: false, strict: true, coerceTypes: false, removeAdditional: false, ownProperties: true });
const validators = Object.fromEntries(configurationKeys.map(key => [key, ajv.compile(configurationSchemas[key])])) as Record<ConfigurationKey, ValidateFunction>;
const validUuid = (value: unknown): value is string => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const columns = 'scope_type,scope_id,config_key,value_json,schema_version,revision,updated_by,updated_at';

// Configuration is not credential storage. Reject common credential formats and
// credential assignments in free text as well as unknown secret-bearing fields.
// Never include the matching text (or Ajv's input details) in errors or logs.
const credentialPattern = /\b(?:sk-[a-z0-9_-]{16,}|(?:gh[pousr]_|github_pat_)[a-z0-9_]{16,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b|-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----|\bBearer\s+[a-z0-9._~+\/-]{16,}|\b(?:api[_ -]?key|access[_ -]?token|client[_ -]?secret|password)\s*[:=]\s*["']?[^\s"']{8,}/i;
function rejectCredentials(value: unknown): void {
  if (typeof value === 'string' && credentialPattern.test(value)) throw new DomainError('configuration_secret_not_allowed', 400);
  if (value !== null && typeof value === 'object') for (const item of Object.values(value)) rejectCredentials(item);
}

/** Validate the whole group; no coercion, partial updates, deep merges or defaults. */
export function validateConfigurationValue(key: ConfigurationKey, value: unknown): void {
  if (!configurationKeys.includes(key) || !validators[key](value)) throw new DomainError('invalid_configuration_value', 400);
  rejectCredentials(value);
  if (key === 'runtime') {
    for (const origin of (value as ConfigurationValues['runtime']).allowedModelOrigins) {
      if (origin === 'http://mock:4200') continue;
      let url: URL;
      try { url = new URL(origin); } catch { throw new DomainError('invalid_model_origin', 400); }
      // Exact origin comparison also rejects empty ?/#, backslashes, normalized
      // dot paths, trailing slash, credentials and URL-parser whitespace repair.
      if (url.protocol !== 'https:' || origin !== url.origin || url.username || url.password
        || url.search || url.hash || url.pathname !== '/') throw new DomainError('invalid_model_origin', 400);
    }
  }
  if (key === 'git.intake') {
    const intake = value as ConfigurationValues['git.intake'];
    if (intake.authors === 'allowlist' && intake.allowedAuthors.length === 0) throw new DomainError('configuration_allowlist_required', 400);
  }
  if (key === 'workflow') {
    const workflow = value as ConfigurationValues['workflow'];
    if (workflow.release && workflow.delivery !== 'github') throw new DomainError('release_requires_github_delivery', 400);
    if (workflow.externalPullRequests && workflow.delivery !== 'github') throw new DomainError('pr_merge_requires_github_delivery', 400);
    if (workflow.closeUndeliveredIssues && workflow.delivery !== 'github') throw new DomainError('issue_closure_requires_github_delivery', 400);
    if ((workflow.closeDeclinedPullRequests || workflow.closeReviewedDrafts) && workflow.delivery !== 'github') throw new DomainError('pr_closure_requires_github_delivery', 400);
    for (const boundary of auditBoundaries) {
      const audits = workflow.audits[boundary]?.flat() ?? [];
      if (audits.reduce((total, audit) => total + audit.repeats, 0) > 9
        || new Set(audits.map(audit => audit.name.trim().toLowerCase())).size !== audits.length) {
        throw new DomainError('invalid_workflow_audits', 400);
      }
    }
  }
}

function scopeFor(projectId?: string): ConfigurationScope {
  if (projectId === undefined) return { type: 'system', id: 'global' };
  if (!validUuid(projectId)) throw new DomainError('invalid_project_id', 400);
  return { type: 'project', id: projectId };
}
function checkKey(key: ConfigurationKey): void {
  if (!configurationKeys.includes(key)) throw new DomainError('invalid_configuration_key', 400);
}
async function requireProject(sql: Sql, scope: ConfigurationScope, lock = false): Promise<void> {
  if (scope.type !== 'project') return;
  const [project] = await rows(sql, `SELECT id FROM projects WHERE id = ?${lock ? ' FOR UPDATE' : ''}`, [scope.id]);
  if (!project) throw new DomainError('project_not_found', 404);
}
function revision(row: ConfigurationRow): number {
  const number = Number(row.revision);
  if (!Number.isSafeInteger(number) || number < 1) throw new DomainError('configuration_unavailable', 503);
  return number;
}
function storedValue(row: ConfigurationRow): ConfigurationValues[ConfigurationKey] {
  if (row.schema_version !== 1) throw new DomainError('configuration_schema_unavailable', 503);
  try { validateConfigurationValue(row.config_key, row.value_json); }
  catch { throw new DomainError('configuration_unavailable', 503); }
  return row.value_json as ConfigurationValues[ConfigurationKey];
}
function configurationView(scope: ConfigurationScope, loaded: ConfigurationRow[]): ConfigurationView {
  const entries: ConfigurationEntry[] = configurationKeys.map(key => {
    const global = loaded.find(row => row.scope_type === 'system' && row.scope_id === 'global' && row.config_key === key);
    if (!global) throw new DomainError('configuration_not_initialized', 503);
    // Validate global content even when shadowed; no environment/JS fallback.
    const globalValue = storedValue(global), globalRevision = revision(global);
    const local = scope.type === 'project'
      ? loaded.find(row => row.scope_type === 'project' && row.scope_id === scope.id && row.config_key === key) : undefined;
    if (local && (local.schema_version !== 1 || key === 'runtime')) throw new DomainError('configuration_unavailable', 503);
    const overridden = local !== undefined && local.value_json !== null;
    const source = overridden ? local : global;
    return {
      key, value: overridden ? storedValue(local) : globalValue,
      revision: scope.type === 'system' ? globalRevision : local ? revision(local) : 0,
      globalRevision, source: overridden ? 'project' : 'system',
      updatedAt: source.updated_at.toISOString(), updatedBy: source.updated_by,
    };
  });
  return { scope, entries };
}

export async function getConfigurations(sql: Sql, projectId?: string): Promise<ConfigurationView> {
  const scope = scopeFor(projectId);
  await requireProject(sql, scope);
  // One consistent-read statement for both scopes: never combine a previous
  // global version with a later project row by issuing separate reads.
  const loaded = await rows<ConfigurationRow>(sql, `SELECT ${columns} FROM system_configs
    WHERE (scope_type = 'system' AND scope_id = 'global') OR (scope_type = 'project' AND scope_id = ?)
    ORDER BY scope_type DESC, config_key`, [scope.id]);
  return configurationView(scope, loaded);
}

export async function resolveConfiguration(sql: Sql, projectId?: string): Promise<ConfigurationSnapshot> {
  const view = await getConfigurations(sql, projectId);
  const values = Object.fromEntries(view.entries.map(entry => [entry.key, entry.value])) as unknown as ConfigurationValues;
  const revisions = Object.fromEntries(view.entries.map(entry => [entry.key, {
    source: entry.source, revision: entry.source === 'system' ? entry.globalRevision : entry.revision,
  }])) as ConfigurationSnapshot['revisions'];
  return { values, revisions, digest: decisionDigest({ values, revisions }) };
}

function checkMutation(input: ConfigurationInheritance, mode: 'save' | 'inherit' | 'restore', actorId: string | null): void {
  const allowed = ['revision', 'globalRevision', 'reason', ...(mode === 'save' ? ['value'] : mode === 'restore' ? ['historyId'] : [])];
  if (!input || typeof input !== 'object' || Object.keys(input).length !== allowed.length
    || Object.keys(input).some(key => !allowed.includes(key))
    || !Number.isSafeInteger(input.revision) || input.revision < 0
    || !Number.isSafeInteger(input.globalRevision) || input.globalRevision < 1
    || typeof input.reason !== 'string' || input.reason.length > 1000 || !input.reason.trim()
    || (actorId !== null && !validUuid(actorId))) throw new DomainError('invalid_configuration_change', 400);
  rejectCredentials(input.reason);
  if (mode === 'restore') {
    const id = (input as ConfigurationRestore).historyId;
    if (typeof id !== 'string' || !/^[1-9][0-9]{0,19}$/.test(id) || BigInt(id) > 18446744073709551615n) {
      throw new DomainError('invalid_configuration_history_id', 400);
    }
  }
}

async function validateRoutes(sql: Sql, key: ConfigurationKey, value: unknown): Promise<void> {
  let role: 'coding' | 'decision', ids: (string | null)[];
  if (key === 'ai.nodes') {
    const nodes = value as ConfigurationValues['ai.nodes'];
    role = 'coding'; ids = nodeIds.map(id => nodes[id].routeId);
  } else if (key === 'ai.gates') {
    const gates = value as ConfigurationValues['ai.gates'];
    role = 'decision'; ids = [gates.intake.routeId, gates.plan.routeId, gates.review.routeId];
  } else if (key === 'workflow') {
    role = 'coding'; ids = Object.values((value as ConfigurationValues['workflow']).audits).flat(2).map(audit => audit.routeId);
  } else return;
  // Null deliberately means use the project's existing selection. A stored
  // route only needs the correct role; probe readiness gates execution, not editing.
  for (const id of [...new Set(ids.filter((id): id is string => id !== null))].sort()) {
    const [route] = await rows<{ role: string }>(sql, 'SELECT role FROM model_routes WHERE id = ? FOR SHARE', [id]);
    if (!route || route.role !== role) throw new DomainError('configuration_route_role_mismatch', 400);
  }
}

async function auditRows(sql: Sql, scope: ConfigurationScope, key: ConfigurationKey, id?: string): Promise<AuditRow[]> {
  return rows<AuditRow>(sql, `SELECT CAST(id AS CHAR) AS id,data,created_at FROM configuration_audit
    WHERE project_id <=> ? AND kind = ? AND data->>'$.scope.type' = ? AND data->>'$.scope.id' = ? AND data->>'$.key' = ?
    ${id === undefined ? '' : 'AND configuration_audit.id = ?'} ORDER BY configuration_audit.id DESC LIMIT 30`,
  [scope.type === 'project' ? scope.id : null, `settings.${key}`, scope.type, scope.id, key, ...(id === undefined ? [] : [id])]);
}
function historyEntry(row: AuditRow, scope: ConfigurationScope, key: ConfigurationKey): ConfigurationHistory {
  const data = row.data;
  // Fail closed on malformed historical JSON instead of ever returning secret
  // fields written outside this API. Historical route readiness is not checked.
  try {
    if (!Number.isSafeInteger(data.revision) || data.revision < 1 || typeof data.reason !== 'string'
      || data.reason.length > 1000 || !data.reason.trim() || (data.actorId !== null && !validUuid(data.actorId))) throw new Error();
    rejectCredentials(data.reason);
    for (const value of [data.before, data.after]) if (value !== null) validateConfigurationValue(key, value);
    if (scope.type === 'system' && data.after === null) throw new Error();
  } catch { throw new DomainError('configuration_history_unavailable', 503); }
  return { id: row.id, key, scope, before: data.before, after: data.after, revision: data.revision,
    actorId: data.actorId, reason: data.reason, createdAt: row.created_at.toISOString() };
}

export class ConfigurationStore {
  constructor(readonly pool: Pool) {}

  view(projectId?: string): Promise<ConfigurationView> { return getConfigurations(this.pool, projectId); }

  save(key: ConfigurationKey, input: ConfigurationChange, actorId: string | null, projectId?: string): Promise<ConfigurationView> {
    return this.mutate('save', key, input, actorId, projectId);
  }

  inherit(key: ConfigurationKey, input: ConfigurationInheritance, actorId: string | null, projectId: string): Promise<ConfigurationView> {
    return this.mutate('inherit', key, input, actorId, projectId);
  }

  async history(key: ConfigurationKey, projectId?: string): Promise<ConfigurationHistory[]> {
    checkKey(key);
    const scope = scopeFor(projectId);
    await requireProject(this.pool, scope);
    return (await auditRows(this.pool, scope, key)).map(row => historyEntry(row, scope, key));
  }

  restore(key: ConfigurationKey, input: ConfigurationRestore, actorId: string | null, projectId?: string): Promise<ConfigurationView> {
    return this.mutate('restore', key, input, actorId, projectId);
  }

  private async mutate(mode: 'save' | 'inherit' | 'restore', key: ConfigurationKey,
    input: ConfigurationChange | ConfigurationInheritance | ConfigurationRestore, actorId: string | null, projectId?: string): Promise<ConfigurationView> {
    checkKey(key);
    const scope = scopeFor(projectId);
    if ((scope.type === 'project' && key === 'runtime') || (mode === 'inherit' && scope.type !== 'project')) {
      throw new DomainError('configuration_scope_not_editable', 400);
    }
    checkMutation(input, mode, actorId);
    if (mode === 'save') validateConfigurationValue(key, (input as ConfigurationChange).value);
    // Freeze callers' input before the first await and possible deadlock retries.
    const change = structuredClone(input);
    return transaction(this.pool, async connection => {
      // Match task freezing: project first, then global and project configuration.
      await requireProject(connection, scope, true);
      const globals = await rows<ConfigurationRow>(connection, `SELECT ${columns} FROM system_configs
        WHERE scope_type = 'system' AND scope_id = 'global' ORDER BY config_key ${scope.type === 'system' ? 'FOR UPDATE' : 'FOR SHARE'}`);
      configurationView({ type: 'system', id: 'global' }, globals);
      const locals = scope.type === 'project' ? await rows<ConfigurationRow>(connection, `SELECT ${columns} FROM system_configs
        WHERE scope_type = 'project' AND scope_id = ? ORDER BY config_key FOR UPDATE`, [scope.id]) : [];
      const current = configurationView(scope, [...globals, ...locals]).entries.find(entry => entry.key === key)!;
      if (current.revision !== change.revision || current.globalRevision !== change.globalRevision) {
        throw new DomainError('configuration_changed_reload', 409);
      }
      if (current.revision >= Number.MAX_SAFE_INTEGER) throw new DomainError('configuration_revision_exhausted', 409);
      let value: unknown = null;
      if (mode === 'save') value = (change as ConfigurationChange).value;
      if (mode === 'restore') {
        const [past] = await auditRows(connection, scope, key, (change as ConfigurationRestore).historyId);
        if (!past) throw new DomainError('configuration_history_not_found', 404);
        value = historyEntry(past, scope, key).after;
      }
      if (scope.type === 'system' && key === 'workflow' && (value as ConfigurationValues['workflow'] | null)?.release) {
        throw new DomainError('release_requires_project_policy', 400);
      }
      if (value !== null) { validateConfigurationValue(key, value); await validateRoutes(connection, key, value); }
      else if (scope.type !== 'project') throw new DomainError('configuration_scope_not_editable', 400);
      const row = (scope.type === 'project' ? locals : globals).find(row => row.config_key === key);
      const nextRevision = current.revision + 1;
      if (row) {
        const updated = await execute(connection, `UPDATE system_configs SET value_json = ?,revision = ?,updated_by = ?,updated_at = UTC_TIMESTAMP(6)
          WHERE scope_type = ? AND scope_id = ? AND config_key = ? AND revision = ?`,
        [value === null ? null : JSON.stringify(value), nextRevision, actorId, scope.type, scope.id, key, current.revision]);
        if (updated.affectedRows !== 1) throw new DomainError('configuration_changed_reload', 409);
      } else {
        await execute(connection, `INSERT INTO system_configs(scope_type,scope_id,config_key,value_json,revision,updated_by)
          VALUES (?,?,?,?,?,?)`, [scope.type, scope.id, key, value === null ? null : JSON.stringify(value), nextRevision, actorId]);
      }
      const audit: AuditData = { scope, key, before: row?.value_json ?? null, after: value, revision: nextRevision,
        globalRevision: current.globalRevision, actorId, reason: change.reason };
      await execute(connection, 'INSERT INTO configuration_audit(project_id,kind,data) VALUES (?,?,?)',
        [scope.type === 'project' ? scope.id : null, `settings.${key}`, JSON.stringify({ ...audit, action: mode,
          ...(mode === 'restore' ? { historyId: (change as ConfigurationRestore).historyId } : {}) })]);
      return getConfigurations(connection, projectId);
    });
  }
}
