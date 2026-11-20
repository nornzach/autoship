import { randomUUID } from 'node:crypto';
import { browserProbeSpec } from '../../contracts/src/browser.js';
import { browserTests } from '../../delivery/src/browser-verification.js';
import type { BrowserReceipt } from '../../contracts/src/browser.js';
import type { Pool, PoolConnection } from 'mysql2/promise';
import type { ExecutionConfig, ModelRoute } from '../../contracts/src/delivery.js';
import type { RepositoryProfile } from '../../contracts/src/profile.js';
import { validateProfile } from '../../contracts/src/profile.js';
import { pinnedImagePattern } from '../../contracts/src/onboarding.js';
import { agentIdPattern, configuredAgents } from '../../contracts/src/agents.js';
import { localExecutionEnabled } from './executor-store.js';
import { registeredAgentDigest, registeredAgentProbeMatches } from './execution-capabilities.js';
import type {
  HarnessSetupRequest, OnboardingOptions, ProjectCreationInput, ProjectCreationReceipt,
  RepositorySetupRequest, SetupCheck, SetupCheckRequest,
} from '../../contracts/src/onboarding.js';
import { DomainError } from '../../core/src/invariants.js';
import { decisionDigest } from './decision-journal.js';
import { execute, rows, transaction } from './db.js';
import { lockProject } from './store.js';
import { resolveConfiguration } from './configuration-store.js';

// Canonical identity survives MySQL's JSON key reordering.
export const onboardingDigest = decisionDigest;
export async function onboardingOptions(sql: Pool | PoolConnection): Promise<OnboardingOptions> {
  const runtime = (await resolveConfiguration(sql)).values.runtime;
  const pinned = (value: string | null) => value && pinnedImagePattern.test(value) ? value : null;
  return { verificationImage: pinned(runtime.images.verification), supportedLanguage: 'go', agents: configuredAgents(runtime) };
}
export async function assertProjectOnboarding(connection: PoolConnection, config: ExecutionConfig): Promise<void> {
  if (config.mode !== 'live') return;
  if (config.executorId === 'primary' && !localExecutionEnabled()) throw new DomainError('executor_not_ready', 409);
  if (!config.githubCredentialId) throw new DomainError('github_credential_required', 409);
  const [executor] = config.executorId === 'primary'
    ? await rows(connection, `SELECT instance_id FROM service_heartbeats WHERE service = 'supervisor' AND queue_prefix = ?
        AND last_seen_at > DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 45 SECOND) LIMIT 1`, [process.env.QUEUE_PREFIX ?? 'autoship-dev'])
    : await rows(connection, `SELECT id FROM executors WHERE id = ? AND status = 'active'
        AND last_seen_at > DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 20 SECOND)`, [config.executorId]);
  if (!executor) throw new DomainError('executor_not_ready', 409);
  const options = await onboardingOptions(connection);
  const [saved] = await rows<{ profile: RepositoryProfile }>(connection, 'SELECT profile FROM repository_profiles WHERE project_id = ?', [config.projectId]);
  if (!saved || !options.verificationImage || saved.profile.verification.image !== options.verificationImage) throw new DomainError('verification_image_not_ready', 409);
  const [check] = await rows<{ status: string; evidence: { regression?: { passed?: boolean }; browser?: BrowserReceipt; browserCheck?: { passed?: boolean } } | null }>(connection,
    `SELECT status,evidence FROM setup_checks WHERE queue_prefix = ? AND project_id = ? AND kind = 'repository'
      AND request->>'$.profileDigest' = ? AND request->>'$.githubCredentialId' = ? AND request->>'$.executorId' = ?
      ORDER BY created_at DESC,id DESC LIMIT 1`,
  [process.env.QUEUE_PREFIX ?? 'autoship-dev', config.projectId, onboardingDigest(saved.profile), config.githubCredentialId, config.executorId]);
  if (check?.status !== 'succeeded' || check.evidence?.regression?.passed !== true) throw new DomainError('repository_check_required', 409);
  if (saved.profile.verification.acceptance.kind === 'browser') {
    try {
      if (check.evidence.browserCheck?.passed !== true || !check.evidence.browser
        || browserTests(browserProbeSpec, check.evidence.browser).failed.length) throw new Error('browser_check_required');
    } catch { throw new DomainError('browser_check_required', 409); }
  }
  const image = options.agents.find(agent => agent.id === config.agentId)?.image;
  if (!image) throw new DomainError('agent_image_not_configured', 409);
  const runtime = (await resolveConfiguration(connection)).values.runtime;
  for (const routeId of [config.codingRoute, ...(config.fallbackRoute ? [config.fallbackRoute] : [])]) {
    const [probe] = await rows<{ evidence: Record<string, unknown> }>(connection, `SELECT p.evidence FROM harness_probes p JOIN model_routes r ON r.id = p.route_id
      WHERE p.executor_id = ? AND p.agent_id = ? AND p.image = ? AND p.route_id = ? AND p.route_revision = r.revision
        AND p.evidence->>'$.verificationImage' = ? AND p.agent_digest = ?`,
    [config.executorId, config.agentId, image, routeId, options.verificationImage, registeredAgentDigest(runtime, config.agentId)]);
    if (!probe || !registeredAgentProbeMatches(runtime, config.agentId, probe.evidence)) throw new DomainError('harness_probe_required_paid', 409);
  }
}

const routeColumns = `id, name, role, provider, model, endpoint, credential_ref AS credentialRef,
  revision, probe_status AS probeStatus, probe_reason AS probeReason, probe_digest AS probeDigest,
  protocol, CAST(input_usd_per_mtok AS DOUBLE) AS inputUsdPerMtok, CAST(output_usd_per_mtok AS DOUBLE) AS outputUsdPerMtok`;
const checkColumns = `id, kind, project_id AS projectId, route_id AS routeId, agent_id AS agentId,
  COALESCE(JSON_UNQUOTE(request->'$.executorId'), 'primary') AS executorId,
  status, reason, evidence, DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS createdAt`;
export interface SetupCheckClaim { id: string; owner: string; queuePrefix: string; request: SetupCheckRequest }

async function assertAgent(connection: PoolConnection, agentId: string): Promise<void> {
  if (!new RegExp(agentIdPattern).test(agentId) || !(await onboardingOptions(connection)).agents.some(agent => agent.id === agentId)) {
    throw new DomainError('agent_not_supported', 400);
  }
}
function assertCodingRoute(route: ModelRoute | undefined): asserts route is ModelRoute {
  if (!route || route.role !== 'coding' || route.provider !== 'openai') throw new DomainError('coding_route_required', 409);
  if (route.probeStatus !== 'ready') throw new DomainError('coding_route_not_ready', 409);
}
async function activeExecutor(connection: PoolConnection, executorId: string): Promise<boolean> {
  if (executorId === 'primary' && !localExecutionEnabled()) return false;
  const [executor] = executorId === 'primary'
    ? await rows(connection, `SELECT instance_id FROM service_heartbeats WHERE service = 'supervisor' AND queue_prefix = ?
        AND last_seen_at > DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 45 SECOND) LIMIT 1`, [process.env.QUEUE_PREFIX ?? 'autoship-dev'])
    : await rows(connection, `SELECT id FROM executors WHERE id = ? AND status = 'active'
        AND last_seen_at > DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 20 SECOND)`, [executorId]);
  return Boolean(executor);
}
function replay(row: { payload_digest: string; project_id: string | null }, input: ProjectCreationInput): ProjectCreationReceipt | null {
  if (row.payload_digest !== onboardingDigest(input)) throw new DomainError('idempotency_key_conflict', 409);
  return row.project_id ? { project: { id: row.project_id, name: input.name }, replayed: true } : null;
}

async function saveHarnessProbeInTransaction(connection: PoolConnection, request: HarnessSetupRequest,
  evidence: Record<string, unknown>): Promise<boolean> {
  const [route] = await rows<ModelRoute>(connection, `SELECT ${routeColumns} FROM model_routes WHERE id = ? FOR SHARE`, [request.route.id]);
  const options = await onboardingOptions(connection), runtime = (await resolveConfiguration(connection)).values.runtime;
  if (!route || route.probeStatus !== 'ready' || onboardingDigest(route) !== onboardingDigest(request.route)
    || options.agents.find(agent => agent.id === request.agentId)?.image !== request.agentImage
    || !registeredAgentProbeMatches(runtime, request.agentId, { agentDefinition: request.agentDefinition })
    || options.verificationImage !== request.verificationImage) return false;
  await execute(connection, `INSERT INTO harness_probes(executor_id, agent_id, image, route_id, route_revision, evidence, agent_digest) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE evidence = VALUES(evidence), created_at = UTC_TIMESTAMP(6)`,
  [request.executorId, request.agentId, request.agentImage, route.id, route.revision,
    JSON.stringify({ ...evidence, verificationImage: request.verificationImage,
      ...(request.agentDefinition ? { agentDefinition: request.agentDefinition } : {}) }), registeredAgentDigest(runtime, request.agentId)]);
  return true;
}

export class OnboardingStore {
  constructor(readonly pool: Pool, readonly queuePrefix = process.env.QUEUE_PREFIX ?? 'autoship-dev') {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(queuePrefix)) throw new Error('invalid_queue_prefix');
  }

  async replayProject(key: string, input: ProjectCreationInput): Promise<ProjectCreationReceipt | null> {
    const [row] = await rows<{ payload_digest: string; project_id: string | null }>(this.pool,
      'SELECT payload_digest, project_id FROM project_creation_requests WHERE queue_prefix = ? AND idempotency_key = ?', [this.queuePrefix, key.toLowerCase()]);
    return row ? replay(row, input) : null;
  }

  async createProject(key: string, input: ProjectCreationInput): Promise<ProjectCreationReceipt> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)) throw new DomainError('idempotency_key_required', 400);
    if (!input.name.trim() || input.name.length > 160) throw new DomainError('invalid_project_name', 400);
    validateProfile(input.profile);
    if (input.profile.adapter !== 'general' || input.profile.language !== 'go') throw new DomainError('general_go_profile_required', 400);
    try {
      return await transaction(this.pool, async connection => {
        // The unique request row serializes retries. Its temporary NULL reference
        // is never committed: every subsequent failure rolls back this reservation.
        await execute(connection, `INSERT INTO project_creation_requests(queue_prefix, idempotency_key, payload_digest)
          VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE idempotency_key = VALUES(idempotency_key)`,
        [this.queuePrefix, key.toLowerCase(), onboardingDigest(input)]);
        const [request] = await rows<{ payload_digest: string; project_id: string | null }>(connection,
          'SELECT payload_digest, project_id FROM project_creation_requests WHERE queue_prefix = ? AND idempotency_key = ? FOR UPDATE',
          [this.queuePrefix, key.toLowerCase()]);
        const existing = replay(request!, input);
        if (existing) return existing;
        await assertAgent(connection, input.agentId);
        // Creation is paused, so missing probes do not spend tokens or prevent
        // saving configuration. Execution readiness is a separate, explicit gate.
        const routes = await rows<ModelRoute>(connection, `SELECT ${routeColumns} FROM model_routes WHERE id IN (?, ?) ORDER BY id FOR SHARE`,
          [input.decisionRoute, input.codingRoute]);
        if (!routes.some(route => route.id === input.decisionRoute && route.role === 'decision' && route.provider === 'typesafe')
          || !routes.some(route => route.id === input.codingRoute && route.role === 'coding' && route.provider === 'openai')) {
          throw new DomainError('route_role_provider_mismatch', 409);
        }
        const [credential] = await rows(connection, "SELECT id FROM credentials WHERE id = ? AND kind = 'github' FOR SHARE", [input.githubCredentialId]);
        if (!credential) throw new DomainError('github_credential_required', 409);
        const [executor] = await rows(connection, "SELECT id FROM executors WHERE id = ? AND status = 'active' FOR SHARE", [input.executorId]);
        if (!executor) throw new DomainError('executor_not_ready', 409);
        const id = randomUUID();
        await execute(connection, 'INSERT INTO projects(id, name) VALUES (?, ?)', [id, input.name]);
        await execute(connection, `INSERT INTO project_execution(project_id, enabled, mode, repository, base_branch,
          decision_route, coding_route, agent_id, executor_id, github_credential_id) VALUES (?, FALSE, 'live', ?, ?, ?, ?, ?, ?, ?)`,
        [id, input.profile.repository, input.profile.baseBranch, input.decisionRoute, input.codingRoute, input.agentId, input.executorId, input.githubCredentialId]);
        await execute(connection, 'INSERT INTO repository_profiles(project_id, revision, profile) VALUES (?, 1, ?)', [id, JSON.stringify(input.profile)]);
        await execute(connection, "INSERT INTO configuration_audit(project_id, kind, data) VALUES (?, 'project.created', ?)",
          [id, JSON.stringify({ queuePrefix: this.queuePrefix, enabled: false, profileDigest: onboardingDigest(input.profile),
            githubCredentialId: input.githubCredentialId, decisionRoute: input.decisionRoute, codingRoute: input.codingRoute, agentId: input.agentId,
            executorId: input.executorId })]);
        await execute(connection, 'UPDATE project_creation_requests SET project_id = ? WHERE queue_prefix = ? AND idempotency_key = ?',
          [id, this.queuePrefix, key.toLowerCase()]);
        return { project: { id, name: input.name }, replayed: false };
      });
    } catch (error) {
      if ((error as { code?: string }).code === 'ER_DUP_ENTRY') throw new DomainError('repository_already_exists', 409);
      throw error;
    }
  }

  private async enqueue(connection: PoolConnection, request: SetupCheckRequest): Promise<string> {
    const identity = request.kind === 'repository'
      ? { kind: request.kind, projectId: request.projectId, profileDigest: request.profileDigest, githubCredentialId: request.githubCredentialId,
        executorId: request.executorId }
      : { kind: request.kind, routeId: request.route.id, routeRevision: request.route.revision, agentId: request.agentId,
        executorId: request.executorId, agentImage: request.agentImage, verificationImage: request.verificationImage,
        ...(request.agentDefinition ? { agentDefinition: request.agentDefinition } : {}) };
    const key = onboardingDigest(identity), id = randomUUID();
    await execute(connection, `INSERT INTO setup_checks(id, queue_prefix, kind, project_id, route_id, agent_id, request_key, request)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE id = id`,
    [id, this.queuePrefix, request.kind, request.kind === 'repository' ? request.projectId : null,
      request.kind === 'harness' ? request.route.id : null, request.kind === 'harness' ? request.agentId : null, key, JSON.stringify(request)]);
    const [active] = await rows<{ id: string }>(connection, 'SELECT id FROM setup_checks WHERE queue_prefix = ? AND active_key = ? FOR UPDATE', [this.queuePrefix, key]);
    if (!active) throw new Error('setup_check_enqueue_failed');
    return active.id;
  }

  queueHarness(routeId: string, agentId: string, executorId = 'primary'): Promise<string> {
    return transaction(this.pool, async connection => {
      await assertAgent(connection, agentId);
      const options = await onboardingOptions(connection), agentImage = options.agents.find(agent => agent.id === agentId)?.image;
      if (!agentImage) throw new DomainError('agent_image_not_configured', 409);
      if (!options.verificationImage) throw new DomainError('verification_image_not_ready', 409);
      const verificationImage = options.verificationImage;
      const [route] = await rows<ModelRoute>(connection, `SELECT ${routeColumns} FROM model_routes WHERE id = ? FOR SHARE`, [routeId]);
      assertCodingRoute(route);
      const [executor] = await rows(connection, "SELECT id FROM executors WHERE id = ? AND status = 'active' FOR SHARE", [executorId]);
      if (!executor) throw new DomainError('executor_not_ready', 409);
      if (!await activeExecutor(connection, executorId)) throw new DomainError('executor_not_ready', 409);
      const agentDefinition = (await resolveConfiguration(connection)).values.runtime.agents?.find(agent => agent.id === agentId);
      return this.enqueue(connection, { kind: 'harness', route, agentId, executorId, agentImage, verificationImage,
        ...(agentDefinition ? { agentDefinition } : {}) });
    });
  }

  queueRepository(projectId: string): Promise<string> {
    return transaction(this.pool, async connection => {
      await lockProject(connection, projectId);
      const request = await this.repositoryRequest(connection, projectId);
      if (!await activeExecutor(connection, request.executorId)) throw new DomainError('executor_not_ready', 409);
      const paused = await execute(connection, `UPDATE project_execution SET enabled = FALSE, revision = revision + 1
        WHERE project_id = ? AND mode = 'live' AND enabled = TRUE`, [projectId]);
      if (paused.affectedRows === 1) {
        await execute(connection, `INSERT INTO configuration_audit(project_id, kind, data)
          SELECT project_id, 'execution.paused', JSON_OBJECT('reason', 'repository_check_requested', 'revision', revision)
          FROM project_execution WHERE project_id = ?`, [projectId]);
      }
      return this.enqueue(connection, request);
    });
  }

  private async repositoryRequest(connection: PoolConnection, projectId: string): Promise<RepositorySetupRequest> {
    const [row] = await rows<{ profile: RepositoryProfile; githubCredentialId: string | null; executorId: string }>(connection,
      `SELECT p.profile, e.github_credential_id AS githubCredentialId, e.executor_id AS executorId FROM repository_profiles p
        JOIN project_execution e ON e.project_id = p.project_id WHERE p.project_id = ?`, [projectId]);
    if (!row?.githubCredentialId) throw new DomainError('github_credential_required', 409);
    const [credential] = await rows(connection, "SELECT id FROM credentials WHERE id = ? AND kind = 'github'", [row.githubCredentialId]);
    if (!credential) throw new DomainError('github_credential_required', 409);
    validateProfile(row.profile);
    if (row.profile.adapter !== 'general' || row.profile.language !== 'go') throw new DomainError('general_go_profile_required', 409);
    if ((await onboardingOptions(connection)).verificationImage !== row.profile.verification.image) throw new DomainError('verification_image_not_ready', 409);
    return { kind: 'repository', projectId, profile: row.profile, profileDigest: onboardingDigest(row.profile),
      githubCredentialId: row.githubCredentialId, executorId: row.executorId };
  }

  private async expire(connection: Pool | PoolConnection): Promise<void> {
    // Never requeue or release model reservations: an interrupted paid probe has
    // an unknown outcome. A new probe requires a new explicit operator request.
    await execute(connection, `UPDATE setup_checks SET status = 'failed', reason = 'probe_interrupted', finished_at = UTC_TIMESTAMP(6)
      WHERE queue_prefix = ? AND status = 'running' AND expires_at <= UTC_TIMESTAMP(6)`, [this.queuePrefix]);
  }

  claim(checkId?: string): Promise<SetupCheckClaim | null> {
    return transaction(this.pool, async connection => {
      await this.expire(connection);
      const [check] = await rows<{ id: string; request: SetupCheckRequest }>(connection,
        `SELECT id, request FROM setup_checks WHERE queue_prefix = ? AND status = 'queued' ${checkId ? 'AND id = ?' : ''}
          ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`, checkId ? [this.queuePrefix, checkId] : [this.queuePrefix]);
      if (!check) return null;
      const owner = randomUUID();
      const result = await execute(connection, `UPDATE setup_checks SET status = 'running', owner = ?, started_at = UTC_TIMESTAMP(6),
        expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 10 MINUTE) WHERE id = ? AND queue_prefix = ? AND status = 'queued'`,
      [owner, check.id, this.queuePrefix]);
      return result.affectedRows === 1 ? { id: check.id, owner, queuePrefix: this.queuePrefix, request: check.request } : null;
    });
  }

  async finish(claim: SetupCheckClaim, status: 'succeeded' | 'failed', reason: string | null,
    evidence: Record<string, unknown> | null): Promise<boolean> {
    if (claim.queuePrefix !== this.queuePrefix) return false;
    return transaction(this.pool, async connection => {
      const [stored] = await rows<{ request: SetupCheckRequest }>(connection, `SELECT request FROM setup_checks
        WHERE id = ? AND queue_prefix = ? AND owner = ? AND status = 'running' AND expires_at > UTC_TIMESTAMP(6) FOR UPDATE`,
      [claim.id, this.queuePrefix, claim.owner]);
      if (!stored) return false;
      let finalStatus = status, finalReason = reason;
      if (finalStatus === 'succeeded' && stored.request.kind === 'harness') {
        if (!evidence || !await saveHarnessProbeInTransaction(connection, stored.request, evidence)) {
          finalStatus = 'failed'; finalReason = 'probe_configuration_changed';
        }
      }
      const result = await execute(connection, `UPDATE setup_checks SET status = ?, reason = ?, evidence = ?, finished_at = UTC_TIMESTAMP(6)
        WHERE id = ? AND queue_prefix = ? AND owner = ? AND status = 'running' AND expires_at > UTC_TIMESTAMP(6)`,
      [finalStatus, finalReason, evidence === null ? null : JSON.stringify(evidence), claim.id, this.queuePrefix, claim.owner]);
      // Roll back the registry insert as well if the deadline elapsed while
      // waiting for the route lock. No expired receipt may grant readiness.
      if (result.affectedRows !== 1) throw new Error('setup_check_lease_lost');
      return true;
    }).catch((error: unknown) => {
      if (error instanceof Error && error.message === 'setup_check_lease_lost') return false;
      throw error;
    });
  }

  async get(id: string): Promise<SetupCheck | null> {
    await this.expire(this.pool);
    const [check] = await rows<SetupCheck>(this.pool, `SELECT ${checkColumns} FROM setup_checks WHERE queue_prefix = ? AND id = ?`, [this.queuePrefix, id]);
    return check ?? null;
  }
  async list(): Promise<SetupCheck[]> {
    await this.expire(this.pool);
    return rows(this.pool, `SELECT ${checkColumns} FROM setup_checks WHERE queue_prefix = ? ORDER BY created_at DESC, id DESC LIMIT 50`, [this.queuePrefix]);
  }
  async latestHarness(routeId: string, revision: number, agentId: string, executorId: string, image: string, verificationImage: string): Promise<SetupCheck | null> {
    await this.expire(this.pool);
    const [check] = await rows<SetupCheck>(this.pool, `SELECT ${checkColumns} FROM setup_checks
      WHERE queue_prefix = ? AND kind = 'harness' AND route_id = ? AND agent_id = ? AND request->>'$.executorId' = ?
        AND request->>'$.route.revision' = ? AND request->>'$.agentImage' = ? AND request->>'$.verificationImage' = ?
      ORDER BY created_at DESC, id DESC LIMIT 1`, [this.queuePrefix, routeId, agentId, executorId, String(revision), image, verificationImage]);
    return check ?? null;
  }
  async latestRepository(projectId: string, profileDigest: string, githubCredentialId: string | undefined, executorId?: string): Promise<SetupCheck | null> {
    if (!githubCredentialId) return null;
    await this.expire(this.pool);
    const [check] = await rows<SetupCheck>(this.pool, `SELECT ${checkColumns} FROM setup_checks
      WHERE queue_prefix = ? AND kind = 'repository' AND project_id = ? AND request->>'$.profileDigest' = ?
        AND request->>'$.githubCredentialId' = ? ${executorId ? "AND request->>'$.executorId' = ?" : ''}
      ORDER BY created_at DESC, id DESC LIMIT 1`, executorId
      ? [this.queuePrefix, projectId, profileDigest, githubCredentialId, executorId]
      : [this.queuePrefix, projectId, profileDigest, githubCredentialId]);
    return check ?? null;
  }
}

// Do not persist provider exceptions, repository output, endpoints or secrets.
const safeReasons = new Set([
  'model_budget_exhausted', 'run_model_call_limit', 'attempt_model_call_limit', 'model_request_failed', 'model_usage_missing',
  'credential_not_found', 'credential_kind_mismatch', 'credential_decryption_failed', 'credential_store_not_ready',
  'repository_access_denied', 'repository_not_found', 'repository_branch_not_found', 'repository_profile_changed', 'github_read_unavailable',
  'repository_context_limit', 'repository_snapshot_incomplete', 'repository_go_module_invalid', 'repository_go_module_changed',
  'repository_artifact_missing', 'repository_checkout_incomplete', 'repository_submodule_incomplete', 'repository_lfs_incomplete',
  'repository_git_operation_failed', 'repository_archive_invalid', 'repository_link_escape', 'repository_link_invalid', 'repository_path_invalid',
  'repository_acceptance_package_missing', 'acceptance_mount_already_exists', 'acceptance_mount_not_in_snapshot',
  'invalid_acceptance_package', 'invalid_acceptance_contract', 'full_regression_required', 'invalid_repository_selected_path',
  'repository_tree_truncated', 'repository_too_large', 'repository_file_too_large', 'repository_snapshot_too_large',
  'repository_too_many_files', 'unsafe_repository_file', 'repository_binary_file_not_supported',
  'repository_toolchain_unknown', 'repository_toolchain_unsupported', 'repository_toolchain_mixed', 'repository_go_workspace_unsupported',
  'repository_regression_failed', 'repository_selected_file_missing', 'repository_no_editable_source',
  'invalid_repository_profile', 'verification_image_not_ready', 'agent_image_not_configured', 'coding_route_not_ready',
  'probe_configuration_changed', 'harness_probe_verification_failed', 'agent_image_mismatch', 'go_verification_contract_unavailable',
  'go_verification_contract_denied', 'agent_produced_no_change', 'unapproved_file_change', 'snapshot_path_denied', 'executor_payload_too_large',
  'model_broker_storage_invalid', 'model_broker_directory_unsafe', 'executor_workspace_socket_path_too_long',
]);
export function setupFailureReason(error: unknown): string {
  if (error instanceof Error && safeReasons.has(error.message)) return error.message;
  return 'setup_check_failed';
}
