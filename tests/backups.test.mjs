import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Ecs } from '../dist/ecs.js';
import { planRollback } from '../dist/rollback.js';

const a = '20260101T000000Z', b = '20260102T000000Z', c = '20260103T000000Z';
const windows = { skip: process.platform !== 'win32' };

function fixture(t, servers) {
  const cwd = mkdtempSync(join(tmpdir(), 'aca-backups-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const [name, { backups, log, pruned }] of Object.entries(servers)) {
    const root = join(cwd, name);
    for (const id of backups) {
      const dir = `${root}.bak-${id.slice(0, 8)}-000000`;
      mkdirSync(dir);
      writeFileSync(join(dir, 'aca-manifest.txt'), id);
    }
    if (log) writeFileSync(`${root}.aca-log.txt`, log.map((line) => `2026-01-01 00.00.00 | ${line}`).join('\r\n'));
    if (pruned) writeFileSync(`${root}.aca-pruned`, pruned.join('\r\n'));
  }
  const cfg = {
    region: 'cn-beijing', instances: {}, services: {}, sites: { site: { instances: Object.keys(servers) } },
    credential: { getCredential: async () => {} },
  };
  t.mock.method(Ecs.prototype, 'runPowerShell', async (instance, { commandContent }) => {
    const script = `function Get-Website { @{ physicalPath = (Join-Path $PWD '${instance}') } }\n${Buffer.from(commandContent, 'base64')}`;
    const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { cwd });
    return { status: 'Success', output: stdout, dropped: 0 };
  });
  return (id) => planRollback(cfg, 'site', id);
}

test('a localized log timestamp does not hide a missing backup on the last server', windows, async (t) => {
  const plan = fixture(t, {
    web1: { backups: [b] },
    web2: { backups: [], log: [`deploy ${b} | pkg=abc`], pruned: [a] },
  });
  await assert.rejects(plan(), /web2.*missing.*20260102T000000Z/);
});

test('a deploy that overwrote files but failed to start only blocks rollbacks that need its backup', windows, async (t) => {
  const plan = fixture(t, { web: { backups: [a, c], log: [`deploy ${b} files overwritten but start failed | error`] } });
  assert.equal((await plan()).since, c);
  await assert.rejects(plan(a), /missing.*20260102T000000Z/);
});

test('clock skew cannot hide a later deploy with a smaller ID', windows, async (t) => {
  const plan = fixture(t, {
    web: { backups: [b, c], log: [`deploy ${b} | pkg=abc`, `deploy ${a} copy failed | error`, `deploy ${c} | pkg=def`] },
  });
  assert.equal((await plan()).since, c);
  await assert.rejects(plan(b), /missing.*20260101T000000Z/);
});

test('a failed rollback proves a backup existed even without a deploy log entry', windows, async (t) => {
  const plan = fixture(t, { web: { backups: [a], log: [`rollback ${b} failed | error`] } });
  await assert.rejects(plan(), /missing.*20260102T000000Z/);
});

test('rollback skips a server already rolled back and one that failed before making a backup', windows, async (t) => {
  const plan = fixture(t, {
    web1: { backups: [b] },
    web2: { backups: [a], log: [`deploy ${b} | pkg=abc`, `rollback ${b} | restored 1 deleted 0`] },
    web3: { backups: [], log: [`deploy ${b} failed | could not stop site`] },
  });
  assert.deepEqual((await plan()).steps.map((s) => s.undo.length), [1, 0, 0]);
});

test('keep only blocks rollback past a backup actually removed', windows, async (t) => {
  const plan = fixture(t, {
    web1: { backups: [a, b] },
    web2: { backups: [b], log: [`deploy ${a} | pkg=abc`, `deploy ${b} | pkg=def`], pruned: [a, b] },
  });
  assert.equal((await plan()).since, b);
  await assert.rejects(plan(a), /web2.*pruned.*20260101T000000Z.*keep/);
});
