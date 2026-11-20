import { posix } from 'node:path';
import type { Pool } from 'mysql2/promise';
import { Octokit } from '@octokit/rest';
import type { RepositoryProfile } from '../../contracts/src/profile.js';
import { isEditablePath, isRepositorySourcePath, usesRepositoryScope, validateProfile, withRepositoryScope } from '../../contracts/src/profile.js';
import { repositoryNamePattern } from '../../contracts/src/onboarding.js';
import type { RepositoryInspection, RepositoryInspectionInput, RepositoryToolchain } from '../../contracts/src/onboarding.js';
import { DomainError } from '../../core/src/invariants.js';
import { readCredential } from '../../store/src/credentials.js';
import { onboardingOptions } from '../../store/src/onboarding-store.js';
import { checkoutRepositorySnapshot } from './repository-source.js';

const modelContextMaxBytes = 262144;
const manifests: Record<RepositoryToolchain, RegExp> = {
  go: /^(go\.mod|go\.work)$/,
  node: /^package\.json$/,
  python: /^(pyproject\.toml|requirements\.txt|Pipfile|setup\.py|setup\.cfg)$/,
  rust: /^Cargo\.toml$/,
  jvm: /^(pom\.xml|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?)$/,
  dotnet: /\.(csproj|fsproj|vbproj|sln|slnx)$/,
  ruby: /^Gemfile$/,
  php: /^composer\.json$/,
};
const githubFetch: typeof fetch = (url, init) => fetch(url, { ...init, redirect: 'error' });
interface TreeFile { path: string; bytes: number; sha: string; mode: '100644' | '100755' | '120000' | '160000' }
interface RepositoryTree {
  api: Octokit; target: { owner: string; repo: string }; repository: string; baseBranch: string;
  visibility: 'private' | 'public'; baseSha: string; baseTree: string; files: TreeFile[]; account: { login: string };
}
const safePath = (path: string) => path.length <= 200 && /^[A-Za-z0-9_./-]+$/.test(path)
  && !path.startsWith('/') && !path.includes('..') && !path.split('/').some(part => !part || part === '.');
const regularFile = (file: TreeFile) => file.mode === '100644' || file.mode === '100755';
// These heuristics only identify the supported toolchain and suggest model
// context/acceptance packages. They never select the files in the checkout.
const summaryPath = (path: string) => safePath(path) && isRepositorySourcePath(path)
  && !/(^|\/)(\.github|node_modules|vendor)(\/|$)/.test(path);
function goSource(path: string): boolean {
  return summaryPath(path) && path.endsWith('.go')
    && !/(^|\/)(tests?|testdata)(\/|$)/.test(path) && !path.endsWith('_test.go');
}
function repositoryToolchains(files: readonly TreeFile[]) {
  const evidence = new Map<RepositoryToolchain, string[]>();
  let goModules = 0, rootGoModule = false, goWorkspace = false;
  for (const { path, mode } of files) {
    if (!summaryPath(path) || mode === '160000') continue;
    const name = posix.basename(path);
    for (const kind of Object.keys(manifests) as RepositoryToolchain[]) {
      if (!manifests[kind].test(name)) continue;
      const paths = evidence.get(kind) ?? [];
      paths.push(path);
      evidence.set(kind, paths);
      if (name === 'go.mod') { goModules++; if (path === 'go.mod' && (mode === '100644' || mode === '100755')) rootGoModule = true; }
      if (name === 'go.work') goWorkspace = true;
    }
  }
  const toolchains = [...evidence].map(([kind, paths]) => ({ kind,
    manifests: paths.sort((left, right) => left.split('/').length - right.split('/').length || left.localeCompare(right)).slice(0, 8),
  })).sort((left, right) => left.kind.localeCompare(right.kind));
  const reason = !toolchains.length ? 'repository_toolchain_unknown'
    : toolchains.length > 1 ? 'repository_toolchain_mixed'
    : toolchains[0]!.kind !== 'go' ? 'repository_toolchain_unsupported'
    : !rootGoModule || goModules !== 1 || goWorkspace ? 'repository_go_workspace_unsupported' : null;
  return { toolchains, reason } as const;
}
function assertBranch(branch: string): void {
  if (!branch || branch.length > 128 || branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.')
    || branch.includes('..') || branch.includes('@{') || branch.includes('//') || /[\x00-\x20\x7f~^:?*\[\\]/.test(branch)
    || branch.split('/').some(part => part.startsWith('.') || part.endsWith('.lock'))) throw new DomainError('invalid_repository_branch', 400);
}
async function readGitHub<T>(operation: () => Promise<T>, missing = 'repository_not_found'): Promise<T> {
  try { return await operation(); } catch (error) {
    if (error instanceof DomainError) throw error;
    const status = (error as { status?: number } | null)?.status;
    if (status === 404) throw new DomainError(missing, 404);
    if (status === 401 || status === 403) throw new DomainError('repository_access_denied', 409);
    throw new DomainError('github_read_unavailable', 503);
  }
}
async function repositoryTree(pool: Pool, input: RepositoryInspectionInput, signal: AbortSignal): Promise<RepositoryTree> {
  if (!repositoryNamePattern.test(input.repository)) throw new DomainError('invalid_repository_name', 400);
  if (input.branch !== undefined) assertBranch(input.branch);
  const token = await readCredential(pool, input.credentialId, 'github');
  // Only github.com REST read endpoints. No caller-provided URL, enterprise
  // baseUrl, global repository allowlist, or redirect can forward this token.
  const api = new Octokit({ auth: token, baseUrl: 'https://api.github.com',
    request: { timeout: 20000, fetch: githubFetch },
    log: { debug() {}, info() {}, warn() {}, error() {} } });
  const [owner, repo] = input.repository.split('/');
  const target = { owner: owner!, repo: repo! };
  const request = { signal };
  const repository = await readGitHub(() => api.repos.get({ ...target, request }));
  const account = await readGitHub(() => api.users.getAuthenticated({ request }));
  if (repository.data.archived || repository.data.disabled || repository.data.full_name.toLowerCase() !== input.repository.toLowerCase()) {
    throw new DomainError('repository_profile_changed', 409);
  }
  const baseBranch = input.branch ?? repository.data.default_branch;
  assertBranch(baseBranch);
  const ref = await readGitHub(() => api.git.getRef({ ...target, ref: `heads/${baseBranch}`, request }), 'repository_branch_not_found');
  if (ref.data.object.type !== 'commit' || !/^[a-f0-9]{40}$/.test(ref.data.object.sha)) throw new DomainError('repository_profile_changed', 409);
  const commit = await readGitHub(() => api.git.getCommit({ ...target, commit_sha: ref.data.object.sha, request }));
  if (!/^[a-f0-9]{40}$/.test(commit.data.tree.sha)) throw new DomainError('repository_profile_changed', 409);
  const tree = await readGitHub(() => api.git.getTree({ ...target, tree_sha: commit.data.tree.sha, recursive: '1', request }));
  const files: TreeFile[] = [];
  const pending: { sha: string; prefix: string }[] = [];
  const collect = (items: typeof tree.data.tree, prefix: string, descend: boolean) => {
    for (const item of items) {
      if (!item.path || !item.sha || !/^[a-f0-9]{40}$/.test(item.sha)
        || !isRepositorySourcePath(item.path) || (descend && item.path.includes('/'))) throw new DomainError('unsafe_repository_file', 422);
      const path = prefix + item.path;
      if (!isRepositorySourcePath(path)) throw new DomainError('unsafe_repository_file', 422);
      if (item.type === 'tree') {
        if (item.mode !== '040000') throw new DomainError('unsafe_repository_file', 422);
        if (descend) pending.push({ sha: item.sha, prefix: `${path}/` });
      } else if (item.type === 'commit' && item.mode === '160000') {
        // A gitlink is metadata for the exact submodule checkout, not a blob.
        files.push({ path, bytes: 0, sha: item.sha, mode: item.mode });
      } else {
        if (item.type !== 'blob' || (item.mode !== '100644' && item.mode !== '100755' && item.mode !== '120000')) {
          throw new DomainError('unsafe_repository_file', 422);
        }
        const bytes = item.size;
        if (bytes === undefined || !Number.isSafeInteger(bytes) || bytes < 0) throw new DomainError('unsafe_repository_file', 422);
        files.push({ path, bytes, sha: item.sha, mode: item.mode });
      }
    }
  };
  if (!tree.data.truncated) collect(tree.data.tree, '', false);
  else {
    // Discard the partial recursive response and enumerate every subtree at the
    // frozen commit. The queue has no repository/file-count cutoff.
    pending.push({ sha: commit.data.tree.sha, prefix: '' });
    while (pending.length) {
      signal.throwIfAborted();
      const { sha, prefix } = pending.pop()!;
      const subtree = await readGitHub(() => api.git.getTree({ ...target, tree_sha: sha, request }));
      // A non-recursive read must be complete; never use a partial API response
      // as evidence of a complete tree or classify it as a repository size limit.
      if (subtree.data.truncated) throw new DomainError('github_read_unavailable', 503);
      collect(subtree.data.tree, prefix, true);
    }
  }
  return { api, target, repository: repository.data.full_name, baseBranch, visibility: repository.data.private ? 'private' : 'public',
    baseSha: ref.data.object.sha, baseTree: commit.data.tree.sha, files: files.sort((a, b) => a.path.localeCompare(b.path)), account: { login: account.data.login } };
}
function snapshotSelection(tree: RepositoryTree): TreeFile[] {
  // Profile patterns and model-context budgets do not define the workspace.
  for (const file of tree.files) {
    if (!isRepositorySourcePath(file.path) || !['100644', '100755', '120000', '160000'].includes(file.mode)
      || !/^[a-f0-9]{40}$/.test(file.sha)) throw new DomainError('unsafe_repository_file', 422);
  }
  return tree.files;
}
async function readBlob(tree: RepositoryTree, file: TreeFile, signal: AbortSignal): Promise<string> {
  // Only module metadata/model summaries use this UTF-8 view. Workspace bytes,
  // modes, submodules and LFS content are prepared by the Git checkout adapter.
  if (!regularFile(file)) throw new DomainError('repository_context_file_not_text', 422);
  if (file.bytes > modelContextMaxBytes) throw new DomainError('repository_context_limit', 422);
  const blob = await readGitHub(() => tree.api.git.getBlob({ ...tree.target, file_sha: file.sha, request: { signal } }));
  if (blob.data.encoding !== 'base64') throw new DomainError('repository_context_blob_invalid', 422);
  const buffer = Buffer.from(blob.data.content, 'base64');
  if (buffer.length > modelContextMaxBytes) throw new DomainError('repository_context_limit', 422);
  if (buffer.length !== file.bytes) throw new DomainError('repository_context_blob_invalid', 422);
  const text = buffer.toString('utf8');
  if (buffer.includes(0) || !Buffer.from(text).equals(buffer)) throw new DomainError('repository_context_file_not_text', 422);
  return text;
}
function moduleName(source: string): string {
  const match = /^\s*module\s+(?:"([^"\r\n]+)"|([^\s]+))/m.exec(source);
  const module = match?.[1] ?? match?.[2];
  if (!module || module.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(module) || module.includes('..')) throw new DomainError('repository_go_module_invalid', 422);
  return module;
}

// Tokenize only the Go package/import preamble. Comments and string literals
// are opaque tokens, so text such as `var s = "import ..."` is never an import.
// Escaped/noncanonical import literals are deliberately not suggested.
function goImports(source: string): string[] {
  const tokens: { kind: 'word' | 'string' | 'symbol'; value: string }[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index]!;
    if (/\s/.test(char)) { index++; continue; }
    if (source.startsWith('//', index)) { const end = source.indexOf('\n', index + 2); index = end < 0 ? source.length : end + 1; continue; }
    if (source.startsWith('/*', index)) { const end = source.indexOf('*/', index + 2); if (end < 0) return []; index = end + 2; continue; }
    if (char === '"' || char === '`' || char === "'") {
      const quote = char; let value = ''; index++;
      let closed = false;
      while (index < source.length) {
        const next = source[index++]!;
        if (next === quote) { closed = true; break; }
        value += next;
        if (next === '\\' && quote !== '`' && index < source.length) value += source[index++]!;
      }
      if (!closed) return [];
      tokens.push({ kind: 'string', value });
    } else {
      const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(index));
      if (word) { tokens.push({ kind: 'word', value: word[0] }); index += word[0].length; }
      else { tokens.push({ kind: 'symbol', value: char }); index++; }
    }
    // Imports must precede other declarations; no need to lex function bodies.
    if (tokens.at(-1)?.kind === 'word' && ['func', 'var', 'const', 'type'].includes(tokens.at(-1)!.value)) break;
  }
  let cursor = 0;
  if (tokens[cursor++]?.value !== 'package' || tokens[cursor++]?.kind !== 'word') return [];
  const imports: string[] = [];
  const skipSemicolons = () => { while (tokens[cursor]?.value === ';') cursor++; };
  const spec = (): boolean => {
    if (tokens[cursor]?.kind === 'word' || tokens[cursor]?.value === '.') cursor++;
    const literal = tokens[cursor++];
    if (!literal || literal.kind !== 'string') return false;
    if (/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(literal.value) && !literal.value.includes('..')) imports.push(literal.value);
    return true;
  };
  skipSemicolons();
  while (tokens[cursor]?.kind === 'word' && tokens[cursor]?.value === 'import') {
    cursor++;
    if (tokens[cursor]?.value === '(') {
      cursor++; skipSemicolons();
      while (tokens[cursor] && tokens[cursor]?.value !== ')') { if (!spec()) return []; skipSemicolons(); }
      if (tokens[cursor++]?.value !== ')') return [];
    } else if (!spec()) return [];
    skipSemicolons();
  }
  return [...new Set(imports)].filter(importAllowed);
}
function importAllowed(path: string): boolean {
  return path !== 'C' && !/^(unsafe|os\/exec|syscall|plugin)(\/|$)/.test(path);
}

async function validateOnboardingProfile(pool: Pool, profile: RepositoryProfile): Promise<void> {
  try { validateProfile(profile); } catch { throw new DomainError('invalid_repository_profile', 400); }
  if (profile.adapter !== 'general' || profile.language !== 'go' || !repositoryNamePattern.test(profile.repository)) throw new DomainError('general_go_profile_required', 400);
  assertBranch(profile.baseBranch);
  const { verificationImage } = await onboardingOptions(pool);
  if (!verificationImage || profile.verification.image !== verificationImage) throw new DomainError('verification_image_not_ready', 409);
  const acceptance = profile.verification.acceptance;
  const packageDir = acceptance.packageDir;
  if (packageDir !== '.' && !safePath(packageDir)) throw new DomainError('invalid_acceptance_package', 400);
  const packageArg = packageDir === '.' ? '.' : `./${packageDir}`;
  const browser = acceptance.kind === 'browser';
  const expectedArgv = browser ? ['browser'] : ['test', '-run', `^${acceptance.testPrefix}`, '-count=1', packageArg];
  if (!safePath(acceptance.mountPath) || !acceptance.mountPath.endsWith(browser ? '.browser.json' : '_test.go') || posix.dirname(acceptance.mountPath) !== packageDir
    || !/^[A-Za-z][A-Za-z0-9_]{0,60}$/.test(acceptance.testPrefix)
    || JSON.stringify(acceptance.argv) !== JSON.stringify(expectedArgv)) {
    throw new DomainError('invalid_acceptance_contract', 400);
  }
  if (!profile.verification.baselineRegression || profile.verification.regression.length !== 1
    || JSON.stringify(profile.verification.regression[0]!.argv) !== JSON.stringify(['test', '-count=1', './...'])) throw new DomainError('full_regression_required', 400);
  if (profile.context.files.length > 20 || profile.context.maxBytes > modelContextMaxBytes
    || !profile.scope.editable.length || profile.scope.editable.length > 20
    || profile.sourcePolicy.allowedImports!.some(path => !importAllowed(path))) throw new DomainError('invalid_repository_profile', 400);
  if ((!usesRepositoryScope(profile) && profile.scope.editable.some(path => !goSource(path) || !isEditablePath(path, profile)))
    || profile.context.files.some(path => !safePath(path) || !isRepositorySourcePath(path))) throw new DomainError('invalid_repository_selected_path', 400);
}

function assertSelected(tree: RepositoryTree, profile: RepositoryProfile): TreeFile[] {
  if (tree.repository !== profile.repository || tree.baseBranch !== profile.baseBranch || tree.visibility !== profile.visibility) throw new DomainError('repository_profile_changed', 409);
  const { reason } = repositoryToolchains(tree.files);
  if (reason) throw new DomainError(reason, 422);
  const selected = snapshotSelection(tree), context = new Set(profile.context.files);
  if (context.size > 20) throw new DomainError('repository_context_limit', 422);
  let bytes = 0;
  for (const path of context) {
    const file = selected.find(item => item.path === path);
    if (!file) throw new DomainError('repository_context_file_missing', 422);
    if (!regularFile(file)) throw new DomainError('repository_context_file_not_text', 422);
    bytes += file.bytes;
  }
  if (bytes > Math.min(modelContextMaxBytes, profile.context.maxBytes)) throw new DomainError('repository_context_limit', 422);
  const dir = profile.verification.acceptance.packageDir;
  if (!selected.some(file => regularFile(file) && file.path.endsWith('.go') && posix.dirname(file.path) === dir && isEditablePath(file.path, profile))) {
    throw new DomainError('repository_acceptance_package_missing', 422);
  }
  if (tree.files.some(file => file.path === profile.verification.acceptance.mountPath)) throw new DomainError('acceptance_mount_already_exists', 422);
  return selected;
}

export async function inspectRepository(pool: Pool, input: RepositoryInspectionInput): Promise<RepositoryInspection> {
  const signal = AbortSignal.timeout(120000), tree = await repositoryTree(pool, input, signal);
  const { toolchains, reason } = repositoryToolchains(tree.files);
  const info = { repository: tree.repository, baseBranch: tree.baseBranch, visibility: tree.visibility, baseSha: tree.baseSha, toolchains, account: tree.account };
  if (reason) return { ...info, paths: [], setup: { status: 'blocked', reason } };
  const image = (await onboardingOptions(pool)).verificationImage;
  if (!image) return { ...info, paths: [], setup: { status: 'blocked', reason: 'verification_image_not_ready' } };
  const profile: RepositoryProfile = {
    version: 1, adapter: 'general', repository: tree.repository, baseBranch: tree.baseBranch, visibility: tree.visibility, language: 'go',
    snapshot: { include: ['**'], exclude: [], maxFiles: null, maxFileBytes: null, maxTotalBytes: null },
    context: { files: [], maxBytes: modelContextMaxBytes }, scope: { editable: ['**'], maxFiles: null, maxFileBytes: null },
    sourcePolicy: { kind: 'go-ast', module: '', allowedImports: ['testing'] },
    verification: { image, memory: '1g', cpus: '2', pids: 128, timeoutMs: 180000, tmpfsExec: true,
      regression: [{ name: 'go-test', argv: ['test', '-count=1', './...'] }],
      acceptance: { kind: 'go-test', mountPath: 'zz_autoship_acceptance_test.go', packageDir: '.', testPrefix: 'TestAutoshipAcceptance',
        argv: ['test', '-run', '^TestAutoshipAcceptance', '-count=1', '.'] }, baselineRegression: true },
    agent: { contextWindow: 131072, maxRequestBytes: 1048576, maxOutputTokens: 4096 },
    ci: null, integration: { merge: 'disabled', method: 'squash' }, notify: { issueComment: false, pullRequestReview: false },
  };
  const selected = snapshotSelection(tree), context: TreeFile[] = [];
  let contextBytes = 0;
  const add = (file: TreeFile | undefined) => {
    if (!file || !regularFile(file) || !safePath(file.path) || context.some(item => item.path === file.path)
      || context.length >= 20 || contextBytes + file.bytes > modelContextMaxBytes) return false;
    context.push(file); contextBytes += file.bytes; return true;
  };
  if (!add(selected.find(file => file.path === 'go.mod'))) throw new DomainError('repository_context_limit', 422);
  const sources = selected.filter(file => regularFile(file) && goSource(file.path))
    .sort((left, right) => left.path.split('/').length - right.path.split('/').length || left.path.localeCompare(right.path));
  // These are optional model summaries, not an editable-file allowlist. Even
  // when no source fits the model budget, the checkout still contains it all.
  let summarizedSource = false;
  for (const source of sources) {
    if (!add(source)) continue;
    add(selected.find(file => file.path === source.path.replace(/\.go$/, '_test.go')));
    if (!summarizedSource) add(selected.find(file => /^README(?:\.[A-Za-z0-9_-]+)?$/i.test(file.path)));
    summarizedSource = true;
  }
  if (!sources.length) throw new DomainError('repository_acceptance_package_missing', 422);
  const occupied = new Set(tree.files.map(file => file.path));
  let acceptancePackageFound = false;
  // Select the acceptance package from the full tree, independently of context.
  for (const { path } of sources) {
    const packageDir = posix.dirname(path);
    const mountPath = posix.join(packageDir, 'zz_autoship_acceptance_test.go');
    if (occupied.has(mountPath)) continue;
    profile.verification.acceptance = { ...profile.verification.acceptance, mountPath, packageDir,
      argv: ['test', '-run', '^TestAutoshipAcceptance', '-count=1', packageDir === '.' ? '.' : `./${packageDir}`] };
    acceptancePackageFound = true;
    break;
  }
  if (!acceptancePackageFound) throw new DomainError('acceptance_mount_already_exists', 422);
  const summaries = await Promise.all(context.map(async file => {
    try { return [file.path, await readBlob(tree, file, signal)] as const; }
    catch (error) {
      // Optional non-text summaries are absent only from the model view, never
      // from the full tree or the checkout artifact. go.mod remains required metadata.
      if (file.path === 'go.mod' || !(error instanceof DomainError) || error.code !== 'repository_context_file_not_text') throw error;
      return null;
    }
  }));
  const contents = summaries.filter(summary => summary !== null);
  profile.context.files = contents.map(([path]) => path);
  profile.sourcePolicy.module = moduleName(contents.find(([path]) => path === 'go.mod')![1]);
  profile.sourcePolicy.allowedImports = [...new Set(['testing', ...contents.filter(([path]) => path.endsWith('.go')).flatMap(([, content]) => goImports(content))])].slice(0, 80);
  const automaticProfile = withRepositoryScope(profile);
  await validateOnboardingProfile(pool, automaticProfile);
  const available = assertSelected(tree, automaticProfile);
  return { ...info, paths: available.map(file => ({ path: file.path, bytes: file.bytes,
    editable: regularFile(file) && isEditablePath(file.path, automaticProfile) })),
    setup: { status: 'available', profile: automaticProfile } };
}

export async function validateRepositoryForOnboarding(pool: Pool, credentialId: string, profile: RepositoryProfile): Promise<void> {
  await validateOnboardingProfile(pool, profile);
  const signal = AbortSignal.timeout(120000);
  const tree = await repositoryTree(pool, { credentialId, repository: profile.repository, branch: profile.baseBranch }, signal);
  const selected = assertSelected(tree, profile);
  const module = await readBlob(tree, selected.find(file => file.path === 'go.mod')!, signal);
  if (moduleName(module) !== profile.sourcePolicy.module) throw new DomainError('repository_go_module_changed', 409);
}

export async function snapshotRepository(pool: Pool, credentialId: string, profile: RepositoryProfile, signal: AbortSignal,
  projectId: string | null = null) {
  await validateOnboardingProfile(pool, profile);
  const tree = await repositoryTree(pool, { credentialId, repository: profile.repository, branch: profile.baseBranch }, signal);
  const selected = assertSelected(tree, profile);
  const module = await readBlob(tree, selected.find(file => file.path === 'go.mod')!, signal);
  if (moduleName(module) !== profile.sourcePolicy.module) throw new DomainError('repository_go_module_changed', 409);
  const snapshot = await checkoutRepositorySnapshot(pool, credentialId, tree.repository, tree.baseSha, projectId, signal);
  if (snapshot.baseSha !== tree.baseSha || snapshot.baseTree !== tree.baseTree) throw new DomainError('repository_profile_changed', 409);
  // The artifact is the complete workspace; files is only its UTF-8 model view.
  return snapshot;
}
