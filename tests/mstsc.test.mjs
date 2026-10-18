import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { assertNoGateway, loopbackAddress, startMstsc } from '../dist/mstsc.js';


function isolatedHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aca-mstsc-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  t.after(() => {
    if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
    if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = saved.USERPROFILE;
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, aca: join(dir, '.aca'), map: join(dir, '.aca', 'rdp-addresses.json') };
}

async function deadline(promise, ms = 2000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function fakeChild(pid, { exitOnKill = true } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killCalls = 0;
  child.kill = () => {
    child.killCalls += 1;
    if (exitOnKill) queueMicrotask(() => child.emit('exit', null, 'SIGTERM'));
    return true;
  };
  return child;
}

function mockSpawn(t, respond) {
  const calls = [];
  const mock = t.mock.method(cp, 'spawn', (command, args, options) => {
    calls.push({ command, args, options });
    return respond(command, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return calls;
}

function mstscFactory(t, canClose) {
  let mstsc;
  let watcher;
  const calls = mockSpawn(t, (command) => {
    if (command === 'mstsc.exe') {
      mstsc = fakeChild(101);
      return mstsc;
    }
    // 监测进程不发退出事件，验证它不会阻止 mstsc 收尾。
    watcher = fakeChild(202, { exitOnKill: false });
    return watcher;
  });
  return {
    calls,
    start(size) {
      return startMstsc('127.1.0.1:50000', size, canClose);
    },
    mstsc: () => mstsc,
    watcher: () => watcher,
  };
}

function powerShellMock(t, respond) {
  return mockSpawn(t, () => {
    const child = fakeChild(303, { exitOnKill: false });
    queueMicrotask(() => respond(child));
    return child;
  });
}

test('loopbackAddress keeps one address per instance across runs', async (t) => {
  const home = isolatedHome(t);
  assert.equal(await loopbackAddress('i-1'), '127.1.0.1');
  assert.equal(await loopbackAddress('i-1'), '127.1.0.1');
  assert.equal(await loopbackAddress('i-2'), '127.1.0.2');
  assert.deepEqual(JSON.parse(readFileSync(home.map, 'utf8')), { 'i-1': '127.1.0.1', 'i-2': '127.1.0.2' });
  assert.equal(fs.existsSync(join(home.aca, 'rdp-addresses.lock')), false);
});

test('loopbackAddress skips used addresses and does not rewrite the map for a known instance', async (t) => {
  const home = isolatedHome(t);
  mkdirSync(home.aca, { recursive: true });
  const original = `${JSON.stringify({ a: '127.1.0.1', b: '127.1.0.3' }, null, 2)}\n`;
  writeFileSync(home.map, original);
  assert.equal(await loopbackAddress('a'), '127.1.0.1');
  assert.equal(readFileSync(home.map, 'utf8'), original);
  assert.equal(await loopbackAddress('c'), '127.1.0.2');
});

test('loopbackAddress rejects a corrupt map without rewriting it', async (t) => {
  const home = isolatedHome(t);
  mkdirSync(home.aca, { recursive: true });
  writeFileSync(home.map, '{oops');
  await assert.rejects(loopbackAddress('a'), /not valid JSON/);
  assert.equal(readFileSync(home.map, 'utf8'), '{oops');
  assert.deepEqual(readdirSync(home.aca), ['rdp-addresses.json']);
});

test('loopbackAddress rejects invalid and duplicate addresses', async (t) => {
  const home = isolatedHome(t);
  mkdirSync(home.aca, { recursive: true });
  writeFileSync(home.map, JSON.stringify({ a: '127.1.0.1', b: '127.1.0.1' }));
  await assert.rejects(loopbackAddress('c'), /duplicate loopback addresses/);
  writeFileSync(home.map, JSON.stringify({ a: '127.1.0.256' }));
  await assert.rejects(loopbackAddress('c'), /invalid loopback address/);
});

test('loopbackAddress leaves the old map when the atomic replace fails', async (t) => {
  const home = isolatedHome(t);
  mkdirSync(home.aca, { recursive: true });
  const original = `${JSON.stringify({ a: '127.1.0.1' }, null, 2)}\n`;
  writeFileSync(home.map, original);
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('replace failed'); });
  syncBuiltinESMExports();
  try {
    await assert.rejects(loopbackAddress('b'), /replace failed/);
    assert.equal(readFileSync(home.map, 'utf8'), original);
    assert.deepEqual(readdirSync(home.aca), ['rdp-addresses.json']);
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await loopbackAddress('b'), '127.1.0.2');
});

test('loopbackAddress serializes concurrent allocations without changing an existing address', async (t) => {
  isolatedHome(t);
  const [first, second, again] = await Promise.all([loopbackAddress('i-1'), loopbackAddress('i-2'), loopbackAddress('i-1')]);
  assert.notEqual(first, second);
  assert.equal(again, first);
});

test('loopbackAddress never removes a lock held by another process', async (t) => {
  const home = isolatedHome(t);
  const lock = join(home.aca, 'rdp-addresses.lock');
  mkdirSync(lock, { recursive: true });
  let now = Date.now();
  t.mock.method(Date, 'now', () => { now += 20_000; return now; });
  await assert.rejects(loopbackAddress('i-1'), /Timed out waiting/);
  assert.equal(fs.existsSync(lock), true);
});

test('startMstsc passes /v and the requested size, and returns the exit code', async (t) => {
  const session = mstscFactory(t, () => false);
  const handle = session.start({ width: 1280, height: 720 });
  assert.deepEqual(session.calls[0].args, ['/v:127.1.0.1:50000', '/w:1280', '/h:720']);
  session.mstsc().emit('exit', 7, null);
  assert.equal(await deadline(handle.closed), 7);
  assert.equal(session.watcher().killCalls, 1);
  await deadline(handle.close());
  assert.equal(session.mstsc().killCalls, 0);
  assert.equal(session.watcher().killCalls, 1);
});

test('startMstsc ends mstsc when its window goes away and no client is connected', async (t) => {
  let canClose = false;
  const session = mstscFactory(t, () => canClose);
  const handle = session.start();
  session.watcher().stdout.write('closed\n');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.mstsc().killCalls, 0);
  canClose = true;
  session.watcher().stdout.write('closed\n');
  assert.equal(await deadline(handle.closed), null);
  assert.equal(session.mstsc().killCalls, 1);
});

test('startMstsc close is idempotent and does not wait for the watcher', async (t) => {
  const session = mstscFactory(t, () => false);
  const handle = session.start();
  const first = handle.close();
  const second = handle.close();
  await deadline(first);
  await deadline(second);
  assert.equal(session.mstsc().killCalls, 1);
  assert.equal(session.watcher().killCalls, 1);
  assert.equal(await deadline(handle.closed), null);
});

test('startMstsc rejects closed with the spawn error and keeps its cause', async (t) => {
  const error = Object.assign(new Error('spawn mstsc.exe ENOENT'), { code: 'ENOENT' });
  const calls = mockSpawn(t, () => {
    const child = fakeChild(undefined);
    queueMicrotask(() => child.emit('error', error));
    return child;
  });
  const handle = startMstsc('127.0.0.1:1', undefined, () => false);
  await assert.rejects(deadline(handle.closed), (e) => {
    assert.match(e.message, /Could not start mstsc\.exe/);
    assert.equal(e.cause, error);
    return true;
  });
  await assert.rejects(deadline(handle.close()), (e) => e.cause === error);
  assert.equal(calls.length, 1);
});

test('startMstsc reports a synchronous spawn failure', async (t) => {
  const error = Object.assign(new Error('invalid stdio'), { code: 'ERR_INVALID_ARG_VALUE' });
  mockSpawn(t, () => { throw error; });
  const handle = startMstsc('127.0.0.1:1', undefined, () => false);
  await assert.rejects(handle.closed, (e) => e.cause === error);
  await assert.rejects(handle.close(), (e) => e.cause === error);
});

test('assertNoGateway reads Default.rdp from the folder powershell reports', async (t) => {
  const home = isolatedHome(t);
  const literal = join(home.dir, 'Documents');
  mkdirSync(literal, { recursive: true });
  writeFileSync(join(literal, 'Default.rdp'), 'gatewayusagemethod:i:1\r\n');
  const actual = join(home.dir, 'OneDrive', '文档');
  mkdirSync(actual, { recursive: true });
  writeFileSync(join(actual, 'Default.rdp'), 'gatewayusagemethod:i:2\r\n');
  const calls = powerShellMock(t, (child) => {
    child.stdout.write(`${actual}\r\n`);
    child.emit('close', 0);
  });
  await assertNoGateway();
  assert.match(calls[0].args.join(' '), /GetFolderPath\('MyDocuments'\)/);
});

test('assertNoGateway rejects a Default.rdp that always uses a gateway', async (t) => {
  const home = isolatedHome(t);
  const actual = join(home.dir, '文档');
  mkdirSync(actual, { recursive: true });
  writeFileSync(join(actual, 'Default.rdp'), Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from('gatewayusagemethod:i:1\r\n', 'utf16le'),
  ]));
  powerShellMock(t, (child) => {
    child.stdout.write(`${actual}\r\n`);
    child.emit('close', 0);
  });
  await assert.rejects(assertNoGateway(), /RD Gateway/);
});

test('assertNoGateway fails instead of assuming there is no gateway', async (t) => {
  isolatedHome(t);
  powerShellMock(t, (child) => {
    child.stderr.write('The system cannot find the path specified.\r\n');
    child.emit('close', 1);
  });
  await assert.rejects(assertNoGateway(), /Could not locate the Documents folder/);
});

test('assertNoGateway fails when powershell returns no path', async (t) => {
  isolatedHome(t);
  powerShellMock(t, (child) => child.emit('close', 0));
  await assert.rejects(assertNoGateway(), /empty path/);
});
