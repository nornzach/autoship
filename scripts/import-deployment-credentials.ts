import { readFile } from 'node:fs/promises';
import { createDatabase, execute, transaction } from '../packages/store/src/db.js';
import { createCredential, getCredential, readCredential } from '../packages/store/src/credentials.js';
import type { CredentialKind } from '../packages/contracts/src/connections.js';

const pool = createDatabase();
try {
  const imports: { id: string; name: string; kind: CredentialKind; path: string }[] = [
    { id: 'LEGACY_GITHUB_TOKEN', name: '原部署 GitHub 连接', kind: 'github', path: '/run/legacy-secrets/github_token' },
    { id: 'TYPESAFE_API_KEY', name: '原部署 TypeSafe Key', kind: 'typesafe', path: '/run/legacy-secrets/models/TYPESAFE_API_KEY' },
    { id: 'CODE_MODEL_API_KEY', name: '原部署 DeepSeek Key', kind: 'deepseek', path: '/run/legacy-secrets/models/CODE_MODEL_API_KEY' },
  ];
  for (const item of imports) {
    const secret = (await readFile(item.path, 'utf8')).trim();
    const existing = await getCredential(pool, item.id);
    if (existing) {
      if (await readCredential(pool, item.id, item.kind) !== secret) throw new Error('legacy_credential_conflict');
    } else await createCredential(pool, { name: item.name, kind: item.kind, secret }, item.id);
    console.log(JSON.stringify({ credentialId: item.id, imported: !existing }));
  }
  await transaction(pool, async connection => {
    const result = await execute(connection, "UPDATE project_execution SET github_credential_id='LEGACY_GITHUB_TOKEN' WHERE github_credential_id IS NULL");
    if (result.affectedRows) await execute(connection, "INSERT INTO configuration_audit(kind,data) VALUES ('credentials.deployment_imported',?)",
      [JSON.stringify({ projects: result.affectedRows, historicalRunSnapshotsChanged: false })]);
  });
} finally { await pool.end(); }
