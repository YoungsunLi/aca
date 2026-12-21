import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import OSS from 'ali-oss';
import { deploy } from '../dist/deploy.js';
import { Ecs, preparePowerShell } from '../dist/ecs.js';
import { Lb } from '../dist/lb.js';
import { rollback } from '../dist/rollback.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aca-size-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const name = 'Default Web Site/api';
  const cfg = {
    region: 'cn-hangzhou', oss: { bucket: 'example-bucket' }, instances: {}, services: {},
    sites: { [name]: { instances: ['i-test'], clb: 'lb-test' } },
    credential: { getCredential: async () => ({ accessKeyId: 'test', accessKeySecret: 'test' }) },
  };
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 403, headers: { 'x-oss-ec': '0003-00000001' } }));
  t.mock.method(OSS.prototype, 'request', async () => ({ res: { data: Buffer.from('<IsPublic>false</IsPublic>') } }));
  const put = t.mock.method(OSS.prototype, 'put', async () => ({ res: { headers: {} } }));
  t.mock.method(OSS.prototype, 'list', async () => {
    const date = new Date().toUTCString();
    return { res: { headers: { date } }, objects: [{ name: put.mock.calls.at(-1).arguments[0], lastModified: date }] };
  });
  t.mock.method(OSS.prototype, 'delete', async () => {});
  t.mock.method(Lb.prototype, 'check', async () => new Map([['i-test', 100]]));
  const takeOut = t.mock.method(Lb.prototype, 'takeOut', async () => {});
  const run = t.mock.method(Ecs.prototype, 'runPowerShell', async () => ({ status: 'Success', output: '', dropped: 0 }));
  return { cfg, name, dir, run, takeOut };
}

test('RunCommand accepts exactly 24 KB including the encoded preamble', () => {
  const preamble = Buffer.from(preparePowerShell('').commandContent, 'base64');
  const script = '中' + 'x'.repeat(18 * 1024 - preamble.length - 3);
  assert.equal(preparePowerShell(script).commandContent.length, 24576);
  assert.throws(() => preparePowerShell(script + 'x'), /24580.*24576/);
});

for (const check of [true, false]) {
  test(`deploy${check ? ' --check' : ''} rejects an oversized -m before sending scripts or draining traffic`, async (t) => {
    const { cfg, name, dir, run, takeOut } = fixture(t);
    const results = deploy(cfg, name, dir, { check, message: '中'.repeat(8 * 1024) });
    await assert.rejects(Array.fromAsync(results), /24576.*-m/);
    assert.equal(run.mock.callCount(), 0);
    assert.equal(takeOut.mock.callCount(), 0);
  });
}

test('a mixed deploy signs the same package for ECS and managed instances on different endpoints', async (t) => {
  const { cfg, name, dir, run } = fixture(t);
  cfg.instances.office = 'mi-test';
  cfg.sites[name] = { instances: ['i-test', 'office'] };
  const results = await Array.fromAsync(deploy(cfg, name, dir, { check: true }));
  const urls = results.map(([server]) => {
    const { commandContent } = run.mock.calls.find(({ arguments: [s] }) => s === server).arguments[1];
    const script = Buffer.from(commandContent, 'base64').toString();
    const encoded = /\$url = .*FromBase64String\('([^']+)'/.exec(script)[1];
    return new URL(Buffer.from(encoded, 'base64').toString());
  });
  assert.deepEqual(urls.map((u) => u.host), ['example-bucket.oss-cn-hangzhou-internal.aliyuncs.com', 'example-bucket.oss-cn-hangzhou.aliyuncs.com']);
  assert.equal(urls[0].pathname, urls[1].pathname);
});

test('an oversized rollback on the last server stops the first one from draining', async (t) => {
  const { cfg, name, run, takeOut } = fixture(t);
  cfg.sites[name].instances.push('i-last');
  const backups = Array.from({ length: 250 }, (_, i) => {
    const id = new Date(Date.UTC(2026, 0, 1, 0, 0, 249 - i)).toISOString().replace(/[-:]|\.000/g, '');
    return `${id}|1|0|32|`;
  });
  run.mock.mockImplementation(async (instance) => ({
    status: 'Success', output: instance === 'i-last' ? backups.join('\n') : backups[0], dropped: 0,
  }));
  await assert.rejects(Array.fromAsync(rollback(cfg, name, '20260101T000000Z')), /24576.*i-last/);
  assert.equal(takeOut.mock.callCount(), 0);
});
