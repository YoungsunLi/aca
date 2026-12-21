import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfig } from '../dist/config.js';
import { discover } from '../dist/discover.js';
import { Ecs, preparePowerShell } from '../dist/ecs.js';
import { overview } from '../dist/overview.js';
import { reboot } from '../dist/reboot.js';
import { planRollback } from '../dist/rollback.js';

function fixture(t, output) {
  const cfg = {
    region: 'cn-beijing', instances: { web: 'i-1', other: 'i-1' },
    sites: { a: { instances: ['web'] } }, services: { b: { instances: ['i-1'], dir: 'D:\\b' } },
    credential: { getCredential: async () => {} },
  };
  t.mock.method(Ecs.prototype, 'listInstances', assert.fail);
  const run = t.mock.method(Ecs.prototype, 'runPowerShell', async () => ({ status: 'Success', output, dropped: 0 }));
  function load() {
    const dir = mkdtempSync(join(tmpdir(), 'aca-config-'));
    const saved = process.env.ACA_CONFIG;
    t.after(() => {
      if (saved === undefined) delete process.env.ACA_CONFIG; else process.env.ACA_CONFIG = saved;
      rmSync(dir, { recursive: true, force: true });
    });
    process.env.ACA_CONFIG = join(dir, 'config.json');
    writeFileSync(process.env.ACA_CONFIG, JSON.stringify(cfg));
    return loadConfig();
  }
  return { cfg, run, load };
}

test('OSS can be omitted until a command needs the bucket', (t) => {
  const cfg = fixture(t).load();
  assert.throws(() => cfg.oss, /requires oss\.bucket/);
});

test('an explicit OSS section still needs a bucket', (t) => {
  const { cfg, load } = fixture(t);
  cfg.oss = {};
  assert.throws(load, /oss\.bucket is required/);
});

test('a target cannot list the same server under different aliases', (t) => {
  const { cfg, load } = fixture(t);
  cfg.sites.a.instances.push('other');
  assert.throws(load, /site "a" lists i-1 more than once/);
});

test('reboot rejects repeated or malformed IDs before checking the first server', async (t) => {
  const { cfg, run } = fixture(t);
  await assert.rejects(reboot(cfg, ['web', 'i-1'], true), /i-1 more than once/);
  await assert.rejects(reboot(cfg, ['web', 'mi-2 '], true), /neither an instance ID/);
  assert.equal(run.mock.callCount(), 0);
});

test('rollback lists backups together but plans in server order, skipping servers without the latest deploy', async (t) => {
  const { cfg, run } = fixture(t);
  cfg.sites.a.instances.push('i-2');
  run.mock.mockImplementation(async (instance) => {
    if (instance === 'web') {
      await Promise.resolve();
      assert.equal(run.mock.callCount(), 2);
    }
    const day = instance === 'web' ? '01' : '02';
    return { status: 'Success', dropped: 0, output: `202601${day}T000000Z|1|0|32|` };
  });
  const { steps } = await planRollback(cfg, 'a');
  assert.deepEqual(steps.map(({ name, undo }) => [name, undo.length]), [['web', 0], ['i-2', 1]]);
});

test('Unicode separators in a deploy note cannot introduce backups or mask a missing backup', async (t) => {
  const note = 'note\u2028missing|20260101T000000Z|20260101T000000Z\u202920260104T000000Z|1|0|32|';
  const { cfg } = fixture(t, `20260102T000000Z|1|0|32|${note}\r\nmissing|20260103T000000Z|20260103T000000Z\r\n`);
  await assert.rejects(planRollback(cfg, 'a'), /missing.*20260103T000000Z/);
});

test('discover queries an explicit instance once without listing the region', async (t) => {
  const row = 'site\tapp\tStarted\tD:\\app\t\t\tTrue';
  const { cfg, run } = fixture(t, `${row}\t${row.length}`);
  const { draft } = await discover(cfg, ['web', 'i-1']);
  assert.equal(run.mock.callCount(), 1);
  assert.deepEqual(draft.sites.app.instances, ['web']);
});

test('status splits an oversized group and keeps the results in config order', async (t) => {
  const { cfg, run } = fixture(t);
  cfg.sites = {};
  cfg.services = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [
    `worker${i}`, { instances: [i < 32 ? 'web' : 'i-1'], dir: `D:\\${'x'.repeat(130)}${i}` },
  ]));
  let batch = 0;
  run.mock.mockImplementation(async (_, script) => {
    preparePowerShell(script);
    const output = Array.from({ length: 32 }, (_, i) => `${i}\tstate${32 * batch + i}`).join('\n');
    batch++;
    return { status: 'Success', output, dropped: 0 };
  });
  const rows = await overview(cfg);
  assert.equal(batch, 2);
  assert.deepEqual(rows.map((r) => r[2]), Array.from({ length: 64 }, (_, i) => `state${i}`));
});

test('status queries both targets at once and keeps their configured names', async (t) => {
  const { cfg, run } = fixture(t, '0\tStarted\n1\tRunning');
  assert.deepEqual(await overview(cfg), [['a', 'web', 'Started', '-', '-'], ['b', 'i-1', 'Running', '-', '-']]);
  assert.equal(run.mock.callCount(), 1);
});
