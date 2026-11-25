import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { workspaceSchema } from '../packages/contracts/src/workspace.js';
import { output } from '../apps/server/src/process.js';

test('real database and broker round trips; failed and cancelled scopes leave no test data or Docker resources', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'autoship-live-services-'));
  process.env.AUTOSHIP_HOME = home;
  const { withServices } = await import('../apps/server/src/services.js');
  const { runDir } = await import('../apps/server/src/git.js');
  const { instanceLabel } = await import('../apps/server/src/docker.js');
  const { services } = workspaceSchema.parse(JSON.parse(await readFile('docs/examples/integration-services.json', 'utf8')));
  const checks: Record<string, string> = {
    mysql: `mysql -hmysql -ufixture -ptest-only fixture -e 'CREATE TABLE probe (value INT); INSERT INTO probe VALUES (42)' && test "$(mysql -N -hmysql -ufixture -ptest-only fixture -e 'SELECT value FROM probe')" = 42`,
    redis: `test "$(redis-cli -h redis set probe 42)" = OK && test "$(redis-cli -h redis get probe)" = 42`,
    clickhouse: `clickhouse-client --host clickhouse --user fixture --password test-only -nq 'CREATE TABLE fixture.probe (value UInt32) ENGINE=Memory; INSERT INTO fixture.probe VALUES (42)' && test "$(clickhouse-client --host clickhouse --user fixture --password test-only -q 'SELECT value FROM fixture.probe')" = 42`,
    redpanda: `rpk topic create probe -X brokers=redpanda:9092 && printf '42\n' | rpk topic produce probe -X brokers=redpanda:9092 && test "$(rpk topic consume probe -n1 -f '%v' -X brokers=redpanda:9092)" = 42`,
  };
  try {
    const together = process.env.AUTOSHIP_TEST_ALL_SERVICES === '1';
    const groups = together ? [services] : Object.entries(services).map(([name, service]) => ({ [name]: service }));
    for (const group of groups) {
      const runId = randomUUID(), controller = new AbortController();
      const opts = { runId, replayOf: null, phase: 'verify' as const, round: 1, signal: controller.signal, services: group, note: async (message: string) => console.log(message) };
      await mkdir(runDir(runId), { recursive: true });
      const volumes: string[] = [];
      const start = Date.now();
      await assert.rejects(withServices(opts, async stack => {
        assert.ok(stack);
        for (const [name, service] of Object.entries(group)) {
          await output('docker', ['run', '--rm', '--network', stack.network, '--entrypoint', 'sh', service.image, '-ec', checks[name]!], { timeoutMs: 60_000 });
          const id = await output('docker', ['ps', '-q', '--filter', `label=autoship.run=${runId}`, '--filter', `label=autoship.role=service:${name}`]);
          const mounts = JSON.parse(await output('docker', ['inspect', '--format', '{{json .Mounts}}', id])) as { Type: string; Name: string }[];
          volumes.push(...mounts.filter(mount => mount.Type === 'volume').map(mount => mount.Name));
          console.log(name, await output('docker', ['stats', '--no-stream', '--format', '{{.MemUsage}}', id]));
        }
        throw new Error('expected test failure');
      }), /expected test failure/);
      assert.equal(await output('docker', ['ps', '-aq', '--filter', `label=autoship.run=${runId}`]), '');
      assert.equal(await output('docker', ['network', 'ls', '-q', '--filter', `label=autoship.run=${runId}`]), '');
      for (const volume of volumes) await assert.rejects(output('docker', ['volume', 'inspect', volume]));
      console.log('cleaned in', ((Date.now() - start) / 1000).toFixed(1), 's');
      if (group.redis) {
        const cancel = setTimeout(() => controller.abort(), 700);
        try { await assert.rejects(withServices(opts, async () => controller.signal.throwIfAborted())); } finally { clearTimeout(cancel); }
      }
    }
    assert.equal(await output('docker', ['ps', '-aq', '--filter', `label=${instanceLabel}`]), '');
    assert.equal(await output('docker', ['network', 'ls', '-q', '--filter', `label=${instanceLabel}`]), '');
  } finally { await rm(home, { recursive: true, force: true }); }
});
