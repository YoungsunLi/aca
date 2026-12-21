import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { forwardPort } from '../dist/session.js';

function frame(type, payload = Buffer.alloc(0), inputSeq = 0, outputSeq = 0) {
  const b = Buffer.alloc(31 + payload.length);
  b.writeUInt32LE(type, 0);
  b.write('1.02', 4);
  b[8] = 1;
  b[9] = 99;
  b.writeUInt32LE(inputSeq, 19);
  b.writeUInt32LE(outputSeq, 23);
  b.writeUInt16LE(payload.length, 27);
  payload.copy(b, 31);
  return b;
}

function parse(b) {
  const at = 18 + b[8];
  return { type: b.readUInt32LE(0), inputSeq: b.readUInt32LE(at), outputSeq: b.readUInt32LE(at + 4), payload: b.subarray(at + 12), at: performance.now() };
}

async function until(predicate, ms = 10_000) {
  const deadline = performance.now() + ms;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error('Timed out waiting for the local fixture');
    await delay(5);
  }
}

async function fixture(t, open) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  const sessions = [];
  const clients = [];
  wss.on('connection', (ws) => {
    const session = { ws, messages: [], inputBytes: 0 };
    ws.on('error', () => {});
    ws.on('message', (b) => {
      const m = parse(b);
      session.messages.push(m);
      if (m.type === 0) session.inputBytes += m.payload.length;
    });
    sessions.push(session);
  });
  const tunnel = await forwardPort(() => open ? open(url) : Promise.resolve(url));
  t.after(async () => {
    for (const c of clients) c.destroy();
    await tunnel.close();
    for (const ws of wss.clients) ws.terminate();
    await new Promise((resolve) => wss.close(resolve));
  });
  return {
    tunnel, sessions,
    async connect() {
      const c = net.connect(tunnel.localPort, '127.0.0.1');
      c.on('error', () => {});
      clients.push(c);
      await once(c, 'connect');
      return c;
    },
    async session(index = 0) {
      await until(() => sessions.length > index);
      return sessions[index];
    },
    ready(s, speed = 0xffff_ffff, width = 4) {
      const payload = Buffer.alloc(1 + width);
      payload[0] = 7;
      payload.writeUIntBE(speed, 1, width);
      s.ws.send(frame(5, payload));
      s.ws.send(frame(5, Buffer.from([3])));
    },
  };
}

test('buffers input until opened and preserves output order through duplicates and gaps', async (t) => {
  const f = await fixture(t);
  const c = await f.connect();
  c.write('hello');
  const s = await f.session();
  await delay(20);
  assert.equal(s.messages.length, 0);
  f.ready(s);
  await until(() => s.inputBytes === 5);
  assert.equal(s.messages[0].payload.toString(), 'hello');
  let output = '';
  c.on('data', (b) => { output += b; });
  s.ws.send(frame(1, Buffer.from('A'), 1, 1));
  s.ws.send(frame(1, Buffer.from('A'), 1, 1));
  s.ws.send(frame(1, Buffer.from('C'), 1, 3));
  await until(() => s.messages.some((m) => m.type === 6));
  s.ws.send(frame(1, Buffer.from('B'), 1, 2));
  s.ws.send(frame(1, Buffer.from('C'), 1, 3));
  await until(() => output === 'ABC');
});

for (const width of [3, 4]) {
  test(`honors a ${width}-byte bandwidth notification`, async (t) => {
    const f = await fixture(t);
    const c = await f.connect();
    const s = await f.session();
    f.ready(s, 65536, width);
    c.write(Buffer.alloc(8192));
    await until(() => s.messages.length === 4);
    const elapsed = s.messages[3].at - s.messages[0].at;
    assert.ok(elapsed >= 650, `sent 8192 bytes too quickly: ${elapsed} ms`);
  });
}

test('zero bandwidth preserves the previous two-byte limit', async (t) => {
  const f = await fixture(t);
  const c = await f.connect();
  const s = await f.session();
  f.ready(s, 32000, 2);
  s.ws.send(frame(5, Buffer.from([7, 0])));
  c.write(Buffer.alloc(4096));
  await until(() => s.messages.length === 2);
  assert.ok(s.messages[1].at - s.messages[0].at >= 400);
});

test('prioritizes and coalesces Sync while new input waits for bandwidth', async (t) => {
  const f = await fixture(t);
  const c = await f.connect();
  const s = await f.session();
  f.ready(s, 65536);
  c.write(Buffer.alloc(8192));
  await until(() => s.messages.length === 1);
  for (let i = 0; i < 5; i++) s.ws.send(frame(6, Buffer.alloc(0), 1));
  await until(() => s.messages.length >= 5);
  assert.deepEqual(s.messages.map((m) => m.inputSeq), [1, 1, 2, 3, 4]);
});

test('Close cancels a long one-byte rate wait and sends no later input', async (t) => {
  const f = await fixture(t);
  const c = await f.connect();
  const s = await f.session();
  f.ready(s, 8, 1);
  c.write(Buffer.alloc(4096));
  await until(() => s.messages.length === 1);
  await f.tunnel.close();
  assert.deepEqual(s.messages.map((m) => m.type), [0, 3]);
  assert.equal(f.tunnel.hasClient(), false);
  assert.equal(await f.tunnel.closed, undefined);
});

test('bounds closing when the WebSocket peer no longer reads', async (t) => {
  const f = await fixture(t);
  const c = await f.connect();
  const s = await f.session();
  f.ready(s);
  c.write('ready');
  await until(() => s.messages.length === 1);
  s.ws.pause();
  const started = performance.now();
  await f.tunnel.close();
  assert.ok(performance.now() - started < 2000);
});

test('replaces an old connection without letting its late API result affect the new one', async (t) => {
  let release;
  let calls = 0;
  const f = await fixture(t, (url) => ++calls === 1 ? new Promise((resolve) => { release = () => resolve(url); }) : Promise.resolve(url));
  await f.connect();
  await until(() => calls === 1);
  const current = await f.connect();
  const s = await f.session();
  f.ready(s);
  release();
  current.write('new');
  await until(() => s.inputBytes === 3);
  assert.equal(f.sessions.length, 1);
  assert.equal(f.tunnel.hasClient(), true);
  const warn = t.mock.method(console, 'error', () => {});
  s.ws.terminate();
  current.resume();
  await until(() => current.destroyed);
  assert.match(warn.mock.calls[0].arguments[0], /WARN: Cloud Assistant Session Manager .*waiting for .*reconnect/);
  await f.connect();
  await f.session(1);
});

test('detects a client disconnect while its cloud session is still opening', async (t) => {
  let rejectOpen;
  let calls = 0;
  const f = await fixture(t, (url) => ++calls === 1 ? new Promise((_, reject) => { rejectOpen = reject; }) : Promise.resolve(url));
  const c = await f.connect();
  await until(() => rejectOpen !== undefined);
  c.write('request');
  c.end();
  await until(() => !f.tunnel.hasClient(), 1000);
  rejectOpen(new Error('cancelled client must not close the tunnel'));
  await f.connect();
  await f.session();
  assert.equal(f.tunnel.hasClient(), true);
});

for (const scenario of ['before first reply', 'exit', 'reconnect', 'idle']) {
  test(`local RDP client resets the connection: ${scenario}`, async (t) => {
    const f = await fixture(t);
    const warn = t.mock.method(console, 'error', () => {});
    const info = t.mock.method(console, 'log', () => {});
    const client = await f.connect();
    const s = await f.session();
    f.ready(s);
    client.write('request');
    await until(() => s.inputBytes === 7);
    if (scenario !== 'before first reply') {
      s.ws.send(frame(1, Buffer.from('reply'), 1, 1));
      await once(client, 'data');
    }
    t.mock.timers.enable({ apis: ['setTimeout'] });
    client.resetAndDestroy();
    await until(() => s.messages.some((m) => m.type === 3));
    assert.equal(f.tunnel.hasClient(), false);
    if (scenario === 'exit') await f.tunnel.close();
    if (scenario === 'reconnect') {
      await f.connect();
      await f.session(1);
    }
    t.mock.timers.tick(5000);
    t.mock.timers.reset();
    if (scenario === 'before first reply') assert.match(warn.mock.calls[0].arguments[0], /WARN: Local remote desktop connection failed: .*ECONNRESET/);
    else assert.equal(warn.mock.callCount(), 0);
    if (scenario === 'idle') assert.match(info.mock.calls[0].arguments[0], /disconnected.*still open/);
    else assert.equal(info.mock.callCount(), 0);
  });
}

for (const [reason, reply, expectHint] of [['ShellExited', '', true], ['ShellExited', 'data', false], ['Timeout', '', false]]) {
  test(`RDP port hint: ${reason} ${reply ? 'after' : 'before'} the first reply`, async (t) => {
    const f = await fixture(t);
    const warn = t.mock.method(console, 'error', () => {});
    const client = await f.connect();
    const session = await f.session();
    f.ready(session);
    if (reply) session.ws.send(frame(1, Buffer.from(reply), 0, 1));
    session.ws.send(frame(5, Buffer.from(`\x05${reason}`)));
    client.resume();
    await until(() => client.destroyed);
    const [message] = warn.mock.calls[0].arguments;
    assert.ok(message.includes(reason), message);
    assert.equal(message.includes('3389'), expectHint, message);
  });
}

test('reports a slow API failure but ignores a rejection after closing', async (t) => {
  const api = Promise.withResolvers();
  const started = Promise.withResolvers();
  const f = await fixture(t, () => { started.resolve(); return api.promise; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const c = await f.connect();
  await started.promise;
  t.mock.timers.tick(15_000);
  t.mock.timers.reset();
  assert.ok(f.tunnel.hasClient());
  api.reject(new Error('permission denied'));
  c.resume();
  assert.equal(await f.tunnel.closed, 'permission denied');
  await until(() => c.destroyed);
  let fail;
  const late = await fixture(t, () => new Promise((_, reject) => { fail = reject; }));
  await late.connect();
  await until(() => fail !== undefined);
  await late.tunnel.close();
  fail(new Error('late failure'));
  await delay(10);
  assert.equal(await late.tunnel.closed, undefined);
});

test('uploads without output ACKs, then fails explicitly for replay outside its window', async (t) => {
  const f = await fixture(t);
  const c = await f.connect();
  const s = await f.session();
  f.ready(s);
  const length = 9 * 1024 * 1024;
  c.write(Buffer.alloc(length, 7));
  await until(() => s.inputBytes === length);
  s.ws.send(frame(6, Buffer.alloc(0), 1));
  c.resume();
  await until(() => c.destroyed);
  assert.equal(f.tunnel.hasClient(), false);
  assert.ok(s.messages.some((m) => m.type === 3));
  await f.connect();
  await f.session(1);
});

test('resumes both directions after a slow consumer starts reading', async (t) => {
  const f = await fixture(t);
  const c = await f.connect();
  const s = await f.session();
  f.ready(s);
  s.ws.pause();
  const size = 12 * 1024 * 1024;
  c.write(Buffer.alloc(size, 1));
  await delay(50);
  s.ws.resume();
  await until(() => s.inputBytes === size);
  let received = 0;
  c.on('data', (b) => { received += b.length; });
  c.pause();
  const payload = Buffer.alloc(2048, 2);
  for (let i = 1; i <= size / payload.length; i++) s.ws.send(frame(1, payload, s.messages.at(-1).inputSeq, i));
  await delay(50);
  assert.equal(received, 0);
  c.resume();
  await until(() => received === size);
  assert.equal(f.tunnel.hasClient(), true);
});
