import { mkdir, writeFile, readFile, lstat, rm, readdir } from 'node:fs/promises';
import { constants, createReadStream, realpathSync } from 'node:fs';
import path from 'node:path';
import type { Claim } from '../../store/src/store.js';
import type { FileEdit } from '../../contracts/src/delivery.js';
import { command } from './process.js';
import { localExecutionEnabled } from '../../store/src/executor-store.js';
import { digest } from './models.js';
import type { ModelRoute } from '../../contracts/src/delivery.js';
import type { AgentModelContext } from './model-broker.js';
import { modelBroker } from './model-broker.js';
import { acceptance } from './live-models.js';
import { resolveConfiguration } from '../../store/src/configuration-store.js';
import type { RepositoryProfile } from '../../contracts/src/profile.js';
import { isEditablePath, usesRepositoryScope } from '../../contracts/src/profile.js';
import { extractArchive, validRepositoryPath } from './repository-archive.js';
import { additiveUndefinedSymbols, goTestFailureExcerpt, inspectGoTestOutput } from './go-test-events.js';
import type { GoTestReceipt } from './go-test-events.js';
import { browserProbeSpec } from '../../contracts/src/browser.js';
import type { BrowserReceipt } from '../../contracts/src/browser.js';
import { assertBrowserReceipt, browserTests, parseBrowserSpec } from './browser-verification.js';

const workspaceRoot = () => path.resolve(process.env.WORKSPACE_ROOT ?? '/workspaces');
const sourceRoot = () => path.resolve(process.env.SOURCE_ROOT ?? '/app');
function requireImage(image: string | null | undefined): asserts image is string {
  if (!image || !/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('sandbox_image_must_be_pinned');
}
function snapshotPathAllowed(name: string, profile?: RepositoryProfile | null): boolean {
  if (profile?.adapter === 'general') return validRepositoryPath(name);
  if (name.includes('..') || path.isAbsolute(name)) return false;
  return /^(src\/(sum|greet)\.mjs|tests\/[a-zA-Z0-9_-]+\.test\.mjs|package\.json)$/.test(name);
}
function workspacePathAllowed(directory: string, file: string): boolean {
  if (!validRepositoryPath(file)) return false;
  try {
    const root = realpathSync(path.join(directory, 'workspace'));
    const resolved = realpathSync(path.join(root, file));
    return validRepositoryPath(path.relative(root, resolved).split(path.sep).join('/'));
  } catch { return false; }
}
async function prepare(claim: Claim, files: Record<string, string>, suffix: string, profile?: RepositoryProfile | null, sourceArchive?: string) {
  if (!localExecutionEnabled()) throw new Error('executor_not_ready');
  if (!/^[a-f0-9-]{36}$/.test(claim.projectId) || !/^[a-f0-9-]{36}$/.test(claim.runId)
    || !/^[a-f0-9-]{36}$/.test(claim.attemptId) || !/^[a-z0-9-]{1,48}$/.test(suffix)) throw new Error('workspace_identity_invalid');
  const directory = path.join(workspaceRoot(), claim.projectId, claim.runId, `${claim.attemptId}-${suffix}`);
  await mkdir(path.dirname(directory), { recursive: true, mode: 0o700 });
  // Acquire the attempt exclusively before taking ownership of its cleanup.
  await mkdir(directory, { mode: 0o700 });
  try {
    const workspace = path.join(directory, 'workspace');
    await mkdir(workspace, { mode: 0o700 });
    if (sourceArchive !== undefined) {
      const source = createReadStream(sourceArchive);
      // Extraction validates the destination before consuming the stream; keep early I/O errors catchable.
      source.on('error', () => undefined);
      try { await extractArchive(source, workspace); }
      finally { source.destroy(); }
    } else {
      // Legacy probes use text fixtures; real archives are never overlaid or filtered by this view.
      for (const [name, content] of Object.entries(files)) {
        if (!snapshotPathAllowed(name, profile)) throw new Error('snapshot_path_denied');
        await mkdir(path.dirname(path.join(workspace, name)), { recursive: true });
        await writeFile(path.join(workspace, name), content, { flag: 'wx', mode: 0o644 });
      }
    }
    return directory;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
interface ContainerOptions {
  image?: string; memory?: string; cpus?: string; pids?: number; timeoutMs?: number;
  tmpfsExec?: boolean; tmpfsSize?: string; entrypoint?: string; env?: Record<string, string>;
}
async function container(claim: Claim, directory: string, args: string[], writable: boolean, signal: AbortSignal, options: ContainerOptions = {}) {
  const image = options.image;
  requireImage(image);
  const name = `autoship-${claim.attemptId}-${Math.random().toString(36).slice(2, 8)}`;
  const remove = () => { void command('docker', ['rm', '-f', name], { timeout: 10000 }).catch(() => undefined); };
  signal.throwIfAborted(); signal.addEventListener('abort', remove, { once: true });
  const tmpfsExec = options.tmpfsExec ? 'exec' : 'noexec';
  try {
    return await command('docker', ['run', '--rm', '--name', name, '--label', 'autoship.sandbox=true',
      '--label', `autoship.attempt=${claim.attemptId}`, '--label', `autoship.expires=${Date.now() + 90000}`,
      '--pull', 'never', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--pids-limit', String(options.pids ?? 64), '--memory', options.memory ?? '256m', '--memory-swap', options.memory ?? '256m',
      '--cpus', options.cpus ?? '1', '--user', '1000:1000',
      '--init', '--log-driver', 'none', '--tmpfs', `/tmp:rw,${tmpfsExec},nosuid,size=${options.tmpfsSize ?? '64m'}`,
      ...(options.image ? [] : ['--tmpfs', '/home/node:rw,noexec,nosuid,size=8m']),
      ...Object.entries(options.env ?? {}).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
      '--mount', `type=bind,src=${directory}/workspace,dst=/workspace${writable ? '' : ',readonly'}`,
      '--mount', `type=bind,src=${directory}/input,dst=/input,readonly`,
      '--mount', `type=bind,src=${sourceRoot()}/sandbox,dst=/harness,readonly`,
      '--workdir', '/workspace', image, options.entrypoint ?? 'node', ...args], { signal, timeout: options.timeoutMs ?? 60000 });
  } finally {
    signal.removeEventListener('abort', remove);
    await command('docker', ['rm', '-f', name], { timeout: 10000 }).catch(() => undefined);
  }
}
export async function applyEdits(claim: Claim, files: Record<string, string>, edits: FileEdit[], signal: AbortSignal, image: string): Promise<FileEdit[]> {
  const directory = await prepare(claim, files, 'coding');
  try {
    await mkdir(`${directory}/input`);
    await writeFile(`${directory}/input/request.json`, JSON.stringify(edits[0]), { mode: 0o444 });
    await container(claim, directory, ['/harness/patch-agent.mjs'], true, signal, { image });
    const results: FileEdit[] = [];
    // Import only approved regular files. Never execute or publish sandbox Git metadata.
    for (const edit of edits) {
      const file = `${directory}/workspace/${edit.path}`;
      const stat = await lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384) throw new Error('unsafe_artifact');
      const content = await readFile(file, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW });
      results.push({ path: edit.path, content });
    }
    for (const [file, content] of Object.entries(files)) if (!edits.some(edit => edit.path === file)) {
      if (await readFile(`${directory}/workspace/${file}`, 'utf8') !== content) throw new Error('unapproved_file_change');
    }
    return results;
  } finally { await rm(directory, { recursive: true, force: true }); }
}
async function importAgentEdits(directory: string, files: Record<string, string>, profile: RepositoryProfile | null, approved: (file: string) => boolean, maxBytes: number | null): Promise<FileEdit[]> {
  const edits: FileEdit[] = [];
  // Every imported source is checked without following links. Nothing from
  // the agent's sessions, settings, or modified tests reaches verification.
  for (const [file, before] of Object.entries(files)) {
    if (!workspacePathAllowed(directory, file)) throw new Error('unsafe_artifact');
    const stat = await lstat(`${directory}/workspace/${file}`);
    if (!stat.isFile() || stat.isSymbolicLink() || maxBytes !== null && stat.size > Math.max(maxBytes, Buffer.byteLength(before))) throw new Error('unsafe_artifact');
    const buffer = await readFile(`${directory}/workspace/${file}`, { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
    const after = buffer.toString('utf8');
    if (!Buffer.from(after).equals(buffer)) throw new Error('unsafe_artifact');
    if (after !== before) {
      if (!approved(file) || maxBytes !== null && stat.size > maxBytes || buffer.includes(0)) throw new Error('unapproved_file_change');
      edits.push({ path: file, content: after });
    }
  }
  if (profile?.adapter === 'pilot' && profile.scope.maxFiles !== null && edits.length > profile.scope.maxFiles) throw new Error('edit_scope_exceeded');
  return edits;
}
export async function runPi(claim: Claim, files: Record<string, string>, fixture: 'sum' | 'greet', issue: { title: string; body: string }, plan: string,
  route: ModelRoute, context: AgentModelContext, signal: AbortSignal, image?: string): Promise<{ edits: FileEdit[]; evidence: Record<string, unknown> }> {
  const piSandboxImage = image ?? ('proxy' in context ? null : (context.configuration ?? await resolveConfiguration(context.pool)).values.runtime.images.pi);
  requireImage(piSandboxImage);
  const directory = await prepare(claim, files, 'pi');
  let broker: Awaited<ReturnType<typeof modelBroker>> | undefined;
  const name = `autoship-pi-${claim.attemptId}`;
  const remove = () => { void command('docker', ['rm', '-f', name]).catch(() => undefined); };
  try {
    await mkdir(`${directory}/input`);
    const approvedPath = `src/${fixture}.mjs`;
    await writeFile(`${directory}/input/task.json`, JSON.stringify({ agentId: 'pi', protocol: 'autoship-v1', issue, model: route.model, path: approvedPath, acceptance: acceptance[fixture], plan }), { mode: 0o444 });
    broker = await modelBroker(directory, route, context, signal);
    signal.throwIfAborted(); signal.addEventListener('abort', remove, { once: true });
    const output = await command('docker', ['run', '--rm', '--name', name, '--label', 'autoship.sandbox=true',
      '--label', `autoship.attempt=${claim.attemptId}`, '--label', `autoship.expires=${Date.now() + 300000}`,
      '--pull', 'never', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--pids-limit', '96', '--memory', '512m', '--memory-swap', '512m', '--cpus', '1', '--user', '1000:1000',
      '--init', '--log-driver', 'none', '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
      '--mount', `type=bind,src=${directory}/workspace,dst=/workspace`,
      '--mount', `type=bind,src=${directory}/input,dst=/input,readonly`,
      '--mount', broker.mount,
      '--mount', `type=bind,src=${sourceRoot()}/sandbox,dst=/harness,readonly`, piSandboxImage], { signal, timeout: 240000 });
    broker.throwIfCapacityDenied();
    const metadata = JSON.parse(output.trim()) as Record<string, unknown>;
    if (metadata?.agent !== 'pi' || typeof metadata.version !== 'string') throw new Error('agent_image_mismatch');
    const edits = await importAgentEdits(directory, files, null, file => file === approvedPath, 32768);
    if (edits.length !== 1) throw new Error('agent_produced_no_change');
    for (const edit of edits) if (edit.content.length > 16384) throw new Error('unapproved_file_change');
    return { edits, evidence: { ...metadata, image: piSandboxImage, workspacePath: path.join(directory, 'workspace'),
      modelCalls: broker.count(), network: 'none', credentials: false, tools: ['read', 'edit', 'write'] } };
  } catch (error) {
    signal.throwIfAborted();
    broker?.throwIfCapacityDenied();
    throw error;
  } finally {
    signal.removeEventListener('abort', remove);
    await command('docker', ['rm', '-f', name], { timeout: 10000 }).catch(() => undefined);
    await broker?.close();
    await rm(directory, { recursive: true, force: true });
  }
}
export async function runRepositoryAgent(claim: Claim, files: Record<string, string>, profile: RepositoryProfile, issue: { title: string; body: string },
  plan: string, contract: string, repairContext: DeliveryRepairContext[] | undefined, route: ModelRoute, context: AgentModelContext, signal: AbortSignal,
  image: string, agentId: string, plannedPaths?: readonly string[], sourceArchive?: string): Promise<{ edits: FileEdit[]; evidence: Record<string, unknown> }> {
  if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('agent_image_not_configured');
  const paths = (plannedPaths ?? Object.keys(files)).filter(file => Object.hasOwn(files, file) && isEditablePath(file, profile));
  if (plannedPaths && paths.length !== plannedPaths.length) throw new Error('plan_scope_not_declared');
  if (!paths.length) throw new Error('no_editable_source_in_context');
  const directory = await prepare(claim, files, 'pi', profile, sourceArchive);
  let broker: Awaited<ReturnType<typeof modelBroker>> | undefined;
  const name = `autoship-pi-${claim.attemptId}`;
  const remove = () => { void command('docker', ['rm', '-f', name]).catch(() => undefined); };
  try {
    await mkdir(`${directory}/input`);
    await writeFile(`${directory}/input/task.json`, JSON.stringify({ agentId, protocol: 'autoship-v1', issue, model: route.model, paths, acceptance: contract, plan,
      contextWindow: profile.agent.contextWindow, maxOutputTokens: profile.agent.maxOutputTokens,
      instructions: ('proxy' in context ? context.prompt : context.configuration?.values['ai.nodes'].coding.prompt) ?? '',
      ...(repairContext?.length ? { repairContext } : {}) }), { mode: 0o444 });
    broker = await modelBroker(directory, route, context, signal,
      file => profile.adapter === 'general' ? workspacePathAllowed(directory, file) : Object.hasOwn(files, file));
    signal.throwIfAborted(); signal.addEventListener('abort', remove, { once: true });
    const output = await command('docker', ['run', '--rm', '--name', name, '--label', 'autoship.sandbox=true',
      '--label', `autoship.attempt=${claim.attemptId}`, '--label', `autoship.expires=${Date.now() + 300000}`,
      '--pull', 'never', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--pids-limit', '96', '--memory', '512m', '--memory-swap', '512m', '--cpus', '1', '--user', '1000:1000',
      '--init', '--log-driver', 'none', '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
      '--mount', `type=bind,src=${directory}/workspace,dst=/workspace`,
      '--mount', `type=bind,src=${directory}/input,dst=/input,readonly`,
      '--mount', broker.mount,
      '--mount', `type=bind,src=${sourceRoot()}/sandbox,dst=/harness,readonly`, image], { signal, timeout: 300000 });
    broker.throwIfCapacityDenied();
    const metadata = JSON.parse(output.trim()) as Record<string, unknown>;
    if (metadata?.agent !== agentId || typeof metadata.version !== 'string') throw new Error('agent_image_mismatch');
    const edits = await importAgentEdits(directory, files, profile, file => paths.includes(file), profile.adapter === 'general' ? null : profile.scope.maxFileBytes);
    return { edits, evidence: { ...metadata, image, workspacePath: path.join(directory, 'workspace'),
      modelCalls: broker.count(), network: 'none', credentials: false, tools: context.limits?.allowedTools ?? ['read', 'edit', 'write'] } };
  } catch (error) {
    signal.throwIfAborted();
    broker?.throwIfCapacityDenied();
    throw error;
  } finally {
    signal.removeEventListener('abort', remove);
    await command('docker', ['rm', '-f', name], { timeout: 10000 }).catch(() => undefined);
    await broker?.close();
    await rm(directory, { recursive: true, force: true });
  }
}
type DeliveryRepairContext = { reason: string; stage: string; excerpt: string; digest: string };
export interface GeneralStepResult { passed: boolean; assertionFailure: boolean; buildFailed: boolean; digest: string; excerpt: string; tests?: GoTestReceipt; browser?: BrowserReceipt; additive?: string[];
  review?: import('../../contracts/src/browser.js').BrowserAcceptanceReview }
function classifyFailure(error: unknown, signal: AbortSignal): GeneralStepResult {
  signal.throwIfAborted();
  const cause = error instanceof Error ? error.cause as { code?: unknown; output?: string } | undefined : undefined;
  const output = cause?.output ?? '';
  // Exit 1 is a test or compile failure inside the sandbox; anything else is
  // infrastructure and must not be mistaken for a reproduced defect.
  if (cause?.code !== 1) throw error;
  const buildFailed = output.includes('[build failed]') || output.includes('[setup failed]');
  return { passed: false, assertionFailure: output.includes('--- FAIL:') && !buildFailed, buildFailed,
    digest: digest(output), excerpt: output.slice(-2000) };
}
const goEnv = { HOME: '/tmp', GOENV: '/tmp/goenv', GOCACHE: '/tmp/gocache', GOTMPDIR: '/tmp', GOPATH: '/tmp/gopath', GOPROXY: 'off', GOTOOLCHAIN: 'local', CGO_ENABLED: '0', GOFLAGS: '-mod=mod' };
// One bounded verification step in the pinned general image. The archive is the
// complete step workspace, including frozen acceptance tests; `files` is its text view.
export async function verifyGeneralStep(claim: Claim, files: Record<string, string>, profile: RepositoryProfile, signal: AbortSignal, suffix: string,
  step: 'policy' | 'acceptance' | 'regression' | 'browser_probe', policyInput?: { module: string; allowedImports: string[]; edits: { path: string; before: string; after: string }[] },
  browserBaseline?: BrowserReceipt, sourceArchive?: string): Promise<GeneralStepResult> {
  const directory = await prepare(claim, files, suffix, profile, sourceArchive);
  const options: ContainerOptions = { image: profile.verification.image, memory: profile.verification.memory, cpus: profile.verification.cpus,
    pids: profile.verification.pids, timeoutMs: profile.verification.timeoutMs, tmpfsExec: profile.verification.tmpfsExec, tmpfsSize: '512m', env: goEnv };
  try {
    await mkdir(`${directory}/input`);
    const outputs: string[] = [];
    if (step === 'browser_probe' || step === 'acceptance' && profile.verification.acceptance.kind === 'browser') {
      const contract = profile.verification.acceptance;
      if (!contract.server) throw new Error('browser_server_required');
      const spec = step === 'browser_probe' ? browserProbeSpec : parseBrowserSpec(files[contract.mountPath] ?? '', contract.testPrefix);
      if (browserBaseline) assertBrowserReceipt(browserBaseline, spec);
      await writeFile(`${directory}/input/browser.json`, JSON.stringify({ server: contract.server, spec, ...(browserBaseline ? { baseline: browserBaseline } : {}) }), { mode: 0o444 });
      const output = await container(claim, directory, ['/opt/autoship/browser-acceptance.mjs'], false, signal, options);
      const result = JSON.parse(output) as GeneralStepResult;
      if (result.passed || result.assertionFailure) {
        assertBrowserReceipt(result.browser, spec);
        const tests = browserTests(spec, result.browser, browserBaseline);
        if (digest(tests) !== digest(result.tests) || result.passed !== (tests.failed.length === 0)
          || result.assertionFailure !== (tests.failed.length > 0) || result.buildFailed) throw new Error('browser_receipt_invalid');
        return result;
      }
      return { passed: false, assertionFailure: false, buildFailed: result.buildFailed, digest: result.digest, excerpt: result.excerpt };
    }
    if (step === 'policy') {
      if (!policyInput?.edits.length) throw new Error('policy_input_missing');
      const goEdits = policyInput.edits.filter(edit => edit.path.endsWith('.go'));
      const otherEdits = policyInput.edits.filter(edit => !edit.path.endsWith('.go'));
      if (otherEdits.length) {
        if (!usesRepositoryScope(profile) || otherEdits.some(edit => !isEditablePath(edit.path, profile)
          || files[edit.path] !== edit.after || edit.after.includes('\0'))) {
          throw new Error('go_verification_contract_denied');
        }
        outputs.push(JSON.stringify({ sourceFiles: otherEdits.map(edit => ({ path: edit.path, digest: digest(edit.after) })) }));
      }
      if (goEdits.length) {
        await writeFile(`${directory}/input/policy.json`, JSON.stringify({ ...policyInput, edits: goEdits }), { mode: 0o444 });
        outputs.push(await container(claim, directory, ['/input/policy.json'], false, signal, { ...options, entrypoint: '/usr/local/bin/autoship-policy', tmpfsExec: false, tmpfsSize: '64m' }));
      }
    } else if (step === 'acceptance') {
      const acceptance = profile.verification.acceptance;
      await writeFile(`${directory}/input/acceptance.json`, JSON.stringify({ module: profile.sourcePolicy.module,
        allowedImports: profile.sourcePolicy.allowedImports, files: { [acceptance.mountPath]: files[acceptance.mountPath] },
        acceptance: { path: acceptance.mountPath, testPrefix: acceptance.testPrefix } }), { mode: 0o444 });
      let inspection: string;
      try {
        inspection = await container(claim, directory, ['/input/acceptance.json'], false, signal,
          { ...options, entrypoint: '/usr/local/bin/autoship-policy', tmpfsExec: false, tmpfsSize: '64m' });
      } catch (error) {
        signal.throwIfAborted();
        const cause = error instanceof Error ? error.cause as { code?: unknown; stdout?: string } | undefined : undefined;
        if (cause?.code === 2) throw new Error('go_verification_contract_unavailable');
        if (cause?.code !== 1 || !cause.stdout) throw error;
        inspection = cause.stdout;
      }
      const manifest = JSON.parse(inspection) as { ok: boolean; tests: string[]; violations: { path: string; rule: string }[] };
      if (typeof manifest.ok !== 'boolean' || !Array.isArray(manifest.tests) || !Array.isArray(manifest.violations)
        || manifest.tests.some(name => typeof name !== 'string' || !name.startsWith(acceptance.testPrefix))) throw new Error('go_verification_contract_unavailable');
      if (!manifest.ok || !manifest.tests.length) {
        if (manifest.violations.some(problem => problem.path !== acceptance.mountPath)) throw new Error('go_verification_contract_denied');
        return { passed: false, assertionFailure: false, buildFailed: false, digest: digest(inspection), excerpt: inspection.slice(-2000) };
      }
      if (acceptance.argv[0] !== 'test') throw new Error('go_verification_contract_denied');
      let output: string, stderr = '', exitCode = 0;
      try {
        output = await container(claim, directory, ['test', '-json', '-count=1', '-gcflags=-e', ...acceptance.argv.slice(1)], false, signal, { ...options, entrypoint: 'go' });
      } catch (error) {
        signal.throwIfAborted();
        const cause = error instanceof Error ? error.cause as { code?: unknown; stdout?: string; stderr?: string } | undefined : undefined;
        if (cause?.code !== 1 || typeof cause.stdout !== 'string') throw error;
        output = cause.stdout; stderr = cause.stderr ?? ''; exitCode = 1;
      }
      const packageName = `${profile.sourcePolicy.module}${acceptance.packageDir === '.' ? '' : `/${acceptance.packageDir.replace(/^\.\//, '')}`}`;
      const receipt = inspectGoTestOutput(output, packageName, manifest.tests, exitCode);
      const additive = receipt.buildFailed ? additiveUndefinedSymbols(output, stderr, files[acceptance.mountPath] ?? '',
        Object.fromEntries(Object.entries(files).filter(([path]) => path !== acceptance.mountPath))) : null;
      const diagnosis = receipt.passed || receipt.assertionFailure ? '' : '\nAcceptance did not complete the expected tests without skips.';
      const failure = receipt.assertionFailure ? goTestFailureExcerpt(output, receipt.tests.failed) : '';
      return { ...receipt, ...(additive ? { additive } : {}), digest: digest([inspection, output, stderr]), excerpt: (failure || `${output}${stderr}`.slice(-1700)) + diagnosis };
    } else {
      for (const regression of profile.verification.regression) outputs.push(await container(claim, directory, regression.argv, false, signal, { ...options, entrypoint: 'go' }));
    }
    return { passed: true, assertionFailure: false, buildFailed: false, digest: digest(outputs), excerpt: outputs.join('\n').slice(-2000) };
  } catch (error) {
    return classifyFailure(error, signal);
  } finally { await rm(directory, { recursive: true, force: true }); }
}
export async function verify(claim: Claim, files: Record<string, string>, fixture: string, signal: AbortSignal, suffix: string, image: string): Promise<{ passed: boolean; assertionFailure: boolean; digest: string }> {
  const directory = await prepare(claim, files, suffix);
  try {
    await mkdir(`${directory}/input`);
    try {
      // Independent immutable acceptance file is outside the coding workspace.
      const acceptance = await container(claim, directory, ['/harness/acceptance.mjs', fixture], false, signal, { image });
      const regression = await container(claim, directory, ['--test', 'tests/regression.test.mjs'], false, signal, { image });
      return { passed: true, assertionFailure: false, digest: digest([acceptance, regression]) };
    } catch (error) {
      signal.throwIfAborted();
      const cause = error instanceof Error ? error.cause as { code?: unknown; output?: string } | undefined : undefined;
      if (cause?.code !== 1 || !cause.output?.includes('AssertionError')) throw error;
      return { passed: false, assertionFailure: true, digest: digest(cause.output) };
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
}
export async function reapSandboxes(): Promise<void> {
  const root = workspaceRoot();
  const projects = await readdir(root, { withFileTypes: true });
  for (const project of projects) {
    if (!project.isDirectory() || !/^[a-f0-9-]{36}$/.test(project.name)) continue;
    const runs = await readdir(path.join(root, project.name), { withFileTypes: true }).catch(() => []);
    for (const run of runs) {
      if (!run.isDirectory() || !/^[a-f0-9-]{36}$/.test(run.name)) continue;
      const attempts = await readdir(path.join(root, project.name, run.name), { withFileTypes: true }).catch(() => []);
      for (const attempt of attempts) {
        if (!attempt.isDirectory() || !/^[a-f0-9-]{36}-(coding|pi|baseline(-r[0-9]+)?|verification-[0-9]+|regression|policy|setup-regression)$/.test(attempt.name)) continue;
        const directory = path.join(root, project.name, run.name, attempt.name);
        const stat = await lstat(directory);
        if (stat.mtimeMs < Date.now() - 1200000) await rm(directory, { recursive: true, force: true });
      }
    }
  }
  const ids = (await command('docker', ['ps', '-aq', '--filter', 'label=autoship.sandbox=true'], { timeout: 10000 })).trim().split('\n').filter(Boolean);
  for (const id of ids) {
    const raw = await command('docker', ['inspect', '--format', '{{ index .Config.Labels "autoship.expires" }}', id], { timeout: 10000 }).catch(() => '');
    if (Number(raw.trim()) < Date.now()) await command('docker', ['rm', '-f', id], { timeout: 10000 }).catch(() => undefined);
  }
}
export async function isolationProbe(image: string | null, signal?: AbortSignal): Promise<Record<string, unknown>> {
  if (!localExecutionEnabled()) throw new Error('executor_not_ready');
  requireImage(image);
  const result = await command('docker', ['run', '--rm', '--pull', 'never', '--network', 'none', '--read-only', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges', '--pids-limit', '32', '--memory', '128m', '--cpus', '0.5', '--user', '1000:1000',
    image, 'node', '-e', `const fs=require('fs'),os=require('os');
      const forbidden=['/var/run/docker.sock','/run/secrets','/root/.ssh'];
      if(forbidden.some(p=>fs.existsSync(p)) || Object.keys(process.env).some(k=>/TOKEN|MYSQL|REDIS|PASSWORD|KEY/.test(k))) process.exit(2);
      if(Object.values(os.networkInterfaces()).flat().some(n=>n&&!n.internal)) process.exit(3);
      try {fs.writeFileSync('/probe-write','x');process.exit(4)} catch(e) {if(e.code!=='EROFS'&&e.code!=='EACCES')throw e}
      console.log('isolated');`], { timeout: 20000, ...(signal ? { signal } : {}) });
  if (result.trim() !== 'isolated') throw new Error('isolation_probe_invalid');
  return { image, network: 'none', user: 1000, readOnlyRoot: true, controlCredentials: false, digest: digest(result) };
}
