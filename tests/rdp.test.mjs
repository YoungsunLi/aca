import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Ecs } from '../dist/ecs.js';
import { rdp } from '../dist/rdp.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aca-rdp-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, exitCode: process.exitCode };
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  const logs = [];
  t.mock.method(console, 'log', (text) => { logs.push(text); });
  const spawn = t.mock.method(cp, 'spawn', () => { throw new Error('A real GUI must not be started by this test'); });
  syncBuiltinESMExports();
  const status = t.mock.method(Ecs.prototype, 'assistantStatus', async () => new Map([
    ['i-test', { online: true, supportSessionManager: true, osType: 'Windows' }],
  ]));
  t.mock.method(Ecs.prototype, 'startTerminalSession', async () => { throw new Error('A real cloud session must not be started by this test'); });
  const cfg = { region: 'cn-guangzhou', instances: { web: 'i-test' }, credential: { getCredential: async () => { throw new Error('No credentials in tests'); } } };
  t.after(() => {
    for (const key of ['HOME', 'USERPROFILE']) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
    process.exitCode = saved.exitCode;
    spawn.mock.restore();
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  });
  return { logs, status, run: (opts) => rdp(cfg, 'web', opts) };
}

test('validates resolution and launch mode before reading files or calling ECS', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.run({ launch: false, resolution: 'bad' }), /WIDTHxHEIGHT/);
  await assert.rejects(f.run({ launch: false, resolution: '1280x720' }), /only applies/);
  assert.equal(f.status.mock.callCount(), 0);
});

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  test(`${signal} waits for cleanup and preserves its exit code`, async (t) => {
    const f = fixture(t);
    const listeners = process.listenerCount(signal);
    const running = f.run({ launch: false });
    const deadline = Date.now() + 3000;
    while (!f.logs.length) {
      assert.ok(Date.now() < deadline, 'tunnel did not start');
      await delay(5);
    }
    const [, address, port] = / at ([\d.]+):(\d+)\./.exec(f.logs[0]);
    process.emit(signal, signal);
    await running;
    assert.equal(process.exitCode, code);
    assert.equal(process.listenerCount(signal), listeners);
    const socket = net.connect(Number(port), address);
    const [error] = await once(socket, 'error');
    assert.equal(error.code, 'ECONNREFUSED');
  });
}
