import { GitHubAdapter } from '../packages/delivery/src/github.js';
import { DeliveryStore } from '../packages/store/src/delivery-store.js';
import { createDatabase } from '../packages/store/src/db.js';

const pool = createDatabase();
try {
  const config = await new DeliveryStore(pool).config(process.env.PROJECT_ID!);
  if (!config) throw new Error('project_required');
  const github = await GitHubAdapter.create(pool, config), target = github.target(config);
  const repo = await github.api.repos.get(target);
  if (!repo.data.private || repo.data.size !== 0) throw new Error('bootstrap_requires_empty_private_repository');
  const workflow = `name: Remote acceptance repository\non: [push, pull_request]\npermissions:\n  contents: read\njobs:\n  regression:\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-node@v4\n        with:\n          node-version: '22'\n      - run: node --test tests/regression.test.mjs\n      - name: Acceptance for changed source\n        run: |\n          if [ "\${{ github.event_name }}" = "pull_request" ]; then\n            git fetch origin "\${{ github.event.pull_request.base.sha }}" --depth=1\n            if git diff --name-only "\${{ github.event.pull_request.base.sha }}" HEAD | grep -qx src/sum.mjs; then node tests/acceptance.mjs sum; fi\n            if git diff --name-only "\${{ github.event.pull_request.base.sha }}" HEAD | grep -qx src/greet.mjs; then node tests/acceptance.mjs greet; fi\n          fi\n`;
  const files: Record<string, string> = {
    'README.md': '# Autoship remote acceptance lab\n\nPrivate disposable fixture repository. Execution mode is recorded on each PR; remote sandbox execution, GitHub commits, pull requests and CI are real. Two deliberately failing acceptance fixtures are repaired independently.\n',
    'package.json': JSON.stringify({ name: 'autoship-acceptance-fixture', private: true, type: 'module', scripts: { test: 'node --test tests/regression.test.mjs' } }, null, 2) + '\n',
    'src/sum.mjs': 'export function sum(a, b) {\n  return a - b;\n}\n',
    'src/greet.mjs': 'export function greet(name) {\n  return `Hello, ${name}!`;\n}\n',
    'tests/regression.test.mjs': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {sum} from '../src/sum.mjs';\nimport {greet} from '../src/greet.mjs';\ntest('existing neutral behavior', () => { assert.equal(sum(2, 0), 2); assert.equal(greet('Ada'), 'Hello, Ada!'); });\n`,
    'tests/acceptance.mjs': `import assert from 'node:assert/strict';\nif (process.argv[2] === 'sum') { const {sum} = await import('../src/sum.mjs'); assert.equal(sum(2,3),5); assert.equal(sum(-4,7),3); assert.equal(sum(0.5,0.25),0.75); }\nelse { const {greet} = await import('../src/greet.mjs'); assert.equal(greet('  Zach  '),'Hello, Zach!'); assert.equal(greet('  '),'Hello, world!'); }\n`,
    '.github/workflows/checks.yml': workflow,
  };
  // GitHub Git Database API cannot create a tree in an entirely empty repository.
  await github.api.repos.createOrUpdateFileContents({ ...target, path: 'README.md', message: 'Initialize private autoship acceptance lab', content: Buffer.from(files['README.md']!).toString('base64') });
  const head = await github.api.git.getRef({ ...target, ref: 'heads/main' });
  const tree = await github.api.git.createTree({ ...target, tree: Object.entries(files).map(([path, content]) => ({ path, mode: '100644', type: 'blob', content })) });
  const commit = await github.api.git.createCommit({ ...target, message: 'Add isolated acceptance fixtures and regression CI', parents: [head.data.object.sha], tree: tree.data.sha });
  await github.api.git.updateRef({ ...target, ref: 'heads/main', sha: commit.data.sha, force: false });
  await github.api.issues.createLabel({ ...target, name: 'autoship', color: '72c9a7', description: 'Authorized autoship acceptance fixture' });
  console.log(JSON.stringify({ repository: config.repository, baseSha: commit.data.sha }));
} finally { await pool.end(); }
