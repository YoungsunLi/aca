import { once } from 'node:events';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket, { type RawData } from 'ws';

// 帧格式来自 cloud-assistant-starter 的 AxtMessage：固定头 30 字节，另加两个变长 ID 和 payload。
const VERSION = '1.02';
const INPUT = 0;
const OUTPUT = 1;
const CLOSE = 3;
const STATUS = 5;
const SYNC = 6;
const OPENED = 3;
const STREAM = 7;
const TERMINAL = new Set([2, 5, 6, 8]);
// 云助手 3 分钟没有输入就断开，空闲 RDP 自己的保活间隔不固定。
const HEARTBEAT_MS = 60_000;
const RATE_CHUNK = 2048;
const QUEUE_PAUSE = 64 * 1024;
const QUEUE_RESUME = 16 * 1024;
const OUTPUT_LIMIT = 256 * 1024;
// 没有下行时不保证有 ACK，缓存只能保留有限历史，不能以等 ACK 为由停掉上行。
const HISTORY_BYTES = 8 * 1024 * 1024;
const HISTORY_COUNT = 8192;
const OPEN_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 1000;
// mstsc 可能马上重连，也可能正在退出；窗口监测要连续约两秒看不到窗口才确认退出。
const DISCONNECT_NOTICE_MS = 3000;

type Message = { type: number; channelId: string; inputSeq: number; outputSeq: number; payload: Buffer };
type Outgoing = { kind: 'sync' | 'replay' | 'input' | 'heartbeat'; payload: Buffer; message?: Message };

function decodeMessage(buf: Buffer): Message {
  let at = 0;
  const need = (n: number) => {
    if (at + n > buf.length) throw new Error('Malformed Session Manager message');
  };
  need(9);
  const type = buf.readUInt32LE(at); at += 4;
  at += 4;
  const channelLength = buf.readUInt8(at); at += 1;
  need(channelLength + 1);
  const channelId = buf.subarray(at, at + channelLength).toString('latin1'); at += channelLength;
  const instanceLength = buf.readUInt8(at); at += 1;
  need(instanceLength + 18);
  at += instanceLength + 8;
  const inputSeq = buf.readUInt32LE(at); at += 4;
  const outputSeq = buf.readUInt32LE(at); at += 4;
  const length = buf.readUInt16LE(at); at += 2;
  need(2 + length);
  at += 2;
  return { type, channelId, inputSeq, outputSeq, payload: buf.subarray(at, at + length) };
}

function encodeMessage(m: Message): Buffer {
  const channel = Buffer.from(m.channelId, 'latin1');
  const buf = Buffer.alloc(30 + channel.length + m.payload.length);
  let at = 0;
  buf.writeUInt32LE(m.type, at); at += 4;
  buf.write(VERSION, at, 4, 'latin1'); at += 4;
  buf.writeUInt8(channel.length, at); at += 1;
  channel.copy(buf, at); at += channel.length;
  // 服务器按 channelId 认会话，官方示例也不发 instanceId。
  buf.writeUInt8(0, at); at += 1;
  buf.writeBigInt64LE(BigInt(Date.now()), at); at += 8;
  buf.writeUInt32LE(m.inputSeq, at); at += 4;
  buf.writeUInt32LE(m.outputSeq, at); at += 4;
  buf.writeUInt16LE(m.payload.length, at); at += 2;
  buf.writeUInt8(0, at); at += 1;
  buf.writeUInt8(0, at); at += 1;
  m.payload.copy(buf, at);
  return buf;
}

export type Tunnel = {
  localPort: number;
  hasClient(): boolean;
  /** 单条转发断开只断本机连接；监听或创建会话失败才结束整个隧道。 */
  closed: Promise<string | undefined>;
  close(): Promise<void>;
};

class Relay {
  #socket: net.Socket;
  #ws?: WebSocket;
  #channelId = '';
  #inputSeq = 0;
  #outputSeq = 0;
  #ready = false;
  #stopped = false;
  #heartbeat?: NodeJS.Timeout;
  #openTimer?: NodeJS.Timeout;
  #wait?: AbortController;
  #pumpTask = Promise.resolve();
  #pumping = false;
  #queue: Buffer[] = [];
  #queued = 0;
  #pending = new Map<number, Message>();
  #pendingBytes = 0;
  #replayFrom?: number;
  #syncNeeded = false;
  #heartbeatDue = false;
  #rate = 25_000;
  #tokens = RATE_CHUNK;
  #tokenTime = performance.now();
  #resolveClosed!: () => void;
  readonly closed = new Promise<void>((resolve) => { this.#resolveClosed = resolve; });

  constructor(socket: net.Socket, open: () => Promise<string>, fatal: (reason: string) => void, clientReset: () => void) {
    this.#socket = socket;
    socket.setNoDelay(true);
    socket.on('data', (data: Buffer) => this.#enqueue(data));
    socket.on('drain', () => { if (!this.#stopped) this.#ws?.resume(); });
    socket.on('error', (e: NodeJS.ErrnoException) => {
      if (this.#stopped) return;
      // mstsc 主动断开也会发 RST。还没收到服务器响应时，保留连接失败的诊断。
      if (e.code === 'ECONNRESET' && e.syscall === 'read' && socket.bytesWritten > 0) {
        clientReset();
        void this.stop();
      } else void this.stop(`Local remote desktop connection failed: ${e.message}`);
    });
    socket.on('close', () => { void this.stop(); });
    void this.#open(open, fatal);
  }

  get connected(): boolean { return !this.#stopped && !this.#socket.destroyed; }

  async #open(open: () => Promise<string>, fatal: (reason: string) => void): Promise<void> {
    try {
      const url = await open();
      if (this.#stopped) return;
      const ws = new WebSocket(url, { maxPayload: 128 * 1024, perMessageDeflate: false });
      this.#ws = ws;
      // 创建会话的 API 有自己的超时，提前断开本机连接会把 API 的报错当成旧连接的结果丢掉。
      this.#openTimer = setTimeout(() => { void this.stop('Timed out waiting for the Session Manager session to open'); }, OPEN_TIMEOUT_MS);
      ws.on('error', (e) => { void this.stop(`Cloud Assistant Session Manager WebSocket failed: ${e.message}`); });
      ws.on('close', (code, reason) => { void this.stop(`Cloud Assistant Session Manager closed the connection (${code}${reason.length ? `: ${reason}` : ''})`); });
      ws.on('message', (data, binary) => this.#onMessage(data, binary));
    } catch (e) {
      // API 本身不可取消；旧连接结束后，迟到的成功和失败都不能影响新连接。
      if (!this.#stopped) fatal((e as Error).message);
    }
  }

  stop(warn?: string): Promise<void> {
    if (this.#stopped) return this.closed;
    this.#stopped = true;
    this.#wait?.abort();
    clearTimeout(this.#openTimer);
    clearInterval(this.#heartbeat);
    this.#socket.destroy();
    if (warn) console.error(`WARN: ${warn}; waiting for the remote desktop client to reconnect`);
    void this.#finish().finally(() => { this.#resolveClosed(); });
    return this.closed;
  }

  async #finish(): Promise<void> {
    await Promise.all([this.#closeWebSocket(), this.#pumpTask]);
    this.#queue = [];
    this.#pending.clear();
  }

  #closeWebSocket(): Promise<void> {
    const ws = this.#ws;
    if (!ws || ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => ws.terminate(), CLOSE_TIMEOUT_MS);
      ws.once('close', () => { clearTimeout(timer); resolve(); });
      ws.resume();
      if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN && this.#channelId) {
        ws.send(encodeMessage(this.#message(CLOSE, Buffer.from('1'))), (e) => {
          if (e) console.error(`WARN: could not send Session Manager Close: ${e.message}`);
          ws.close();
        });
      } else ws.close();
    });
  }

  #onMessage(data: RawData, binary: boolean): void {
    if (this.#stopped) return;
    try {
      if (!binary || !Buffer.isBuffer(data)) throw new Error('Expected a binary Session Manager message');
      const m = decodeMessage(data);
      if (!this.#channelId && m.channelId) this.#channelId = m.channelId;
      if (m.type === STATUS) this.#onStatus(m);
      else if (m.type === OUTPUT) this.#onOutput(m);
      else if (m.type === SYNC) this.#onSync(m.inputSeq);
    } catch (e) {
      void this.stop((e as Error).message);
    }
  }

  #onStatus(m: Message): void {
    const state = m.payload[0];
    if (state === OPENED && !this.#ready) {
      if (!this.#channelId) throw new Error('Session Manager opened a session without a channel ID');
      clearTimeout(this.#openTimer);
      this.#ready = true;
      if (this.#queued < QUEUE_PAUSE) this.#socket.resume();
      this.#heartbeat = setInterval(() => { this.#heartbeatDue = true; this.#kick(); }, HEARTBEAT_MS);
      this.#kick();
    } else if (state === STREAM) {
      const length = m.payload.length - 1;
      if (length < 1 || length > 4) throw new Error('Malformed Session Manager stream limit');
      const speed = m.payload.readUIntBE(1, length);
      this.#refill();
      if (speed > 0) this.#rate = speed / 8;
      this.#kick();
    } else if (state !== undefined && TERMINAL.has(state)) {
      const reason = m.payload.subarray(1).toString('utf8');
      const hint = reason === 'ShellExited' && this.#socket.bytesWritten === 0
        ? '; check that Remote Desktop is enabled on the server and listening on port 3389' : '';
      void this.stop(`Cloud Assistant Session Manager closed the session${reason ? `: ${reason}` : ''}${hint}`);
    }
  }

  #onSync(sequence: number): void {
    const from = Math.max(1, sequence);
    if (from > this.#inputSeq) return;
    if (!this.#pending.has(from)) throw new Error(`Session Manager requested input ${from} outside the retained replay window`);
    this.#replayFrom = Math.min(this.#replayFrom ?? from, from);
    this.#kick();
  }

  #onOutput(m: Message): void {
    if (m.outputSeq > this.#outputSeq + 1) {
      this.#syncNeeded = true;
      this.#kick();
      return;
    }
    this.#trimHistory(m.inputSeq);
    if (m.outputSeq <= this.#outputSeq) return;
    if (this.#socket.writableLength + m.payload.length > OUTPUT_LIMIT) throw new Error('Remote desktop client is not consuming Session Manager output');
    this.#outputSeq = m.outputSeq;
    // pause 后，ws 当前接收块里仍可能有消息，因此同时保留上面的硬上限。
    if (!this.#socket.write(new Uint8Array(m.payload))) this.#ws!.pause();
  }

  #enqueue(data: Buffer): void {
    if (this.#stopped) return;
    for (let off = 0; off < data.length; off += RATE_CHUNK) this.#queue.push(data.subarray(off, off + RATE_CHUNK));
    this.#queued += data.length;
    if (this.#queued >= QUEUE_PAUSE) this.#socket.pause();
    this.#kick();
  }

  #kick(): void {
    this.#wait?.abort();
    if (this.#pumping || !this.#ready || this.#stopped) return;
    this.#pumping = true;
    this.#pumpTask = this.#pump().catch((e: Error) => {
      if (!this.#stopped) void this.stop(`Could not send Session Manager data: ${e.message}`);
    });
  }

  #next(): Outgoing | undefined {
    if (this.#syncNeeded) return { kind: 'sync', payload: Buffer.alloc(0) };
    if (this.#replayFrom !== undefined) {
      const message = this.#pending.get(this.#replayFrom)!;
      return { kind: 'replay', payload: message.payload, message };
    }
    const payload = this.#queue[0];
    if (payload) return { kind: 'input', payload };
    if (this.#heartbeatDue) return { kind: 'heartbeat', payload: Buffer.alloc(0) };
    return undefined;
  }

  #refill(): void {
    const now = performance.now();
    this.#tokens = Math.min(RATE_CHUNK, this.#tokens + ((now - this.#tokenTime) / 1000) * this.#rate);
    this.#tokenTime = now;
  }

  async #waitForTokens(n: number): Promise<boolean> {
    this.#refill();
    if (this.#tokens >= n) return true;
    const wait = new AbortController();
    this.#wait = wait;
    try {
      await sleep(((n - this.#tokens) / this.#rate) * 1000, undefined, { signal: wait.signal });
    } catch (e) {
      if (!wait.signal.aborted) throw e;
    } finally {
      this.#wait = undefined;
    }
    return false;
  }

  async #pump(): Promise<void> {
    try {
      while (!this.#stopped) {
        const candidate = this.#next();
        if (!candidate) return;
        if (!await this.#waitForTokens(candidate.payload.length)) continue;
        if (this.#stopped) return;
        // await 期间可能来了 SYNC，必须重新选择，不能先取走新数据再等限速。
        const item = this.#next();
        if (!item) continue;
        this.#refill();
        if (this.#tokens < item.payload.length) continue;
        this.#tokens -= item.payload.length;
        const message = this.#prepare(item);
        await new Promise<void>((resolve, reject) => {
          this.#ws!.send(encodeMessage(message), (e) => e ? reject(e) : resolve());
        });
        if (item.kind === 'input') this.#queued -= item.payload.length;
        if (item.kind === 'replay' && this.#replayFrom === message.inputSeq) {
          this.#replayFrom = message.inputSeq < this.#inputSeq ? message.inputSeq + 1 : undefined;
        }
        if (!this.#stopped && this.#queued < QUEUE_RESUME) this.#socket.resume();
      }
    } finally {
      this.#pumping = false;
    }
  }

  #prepare(item: Outgoing): Message {
    if (item.kind === 'sync') {
      this.#syncNeeded = false;
      return this.#message(SYNC, item.payload);
    }
    this.#heartbeatDue = false;
    if (item.message) return item.message;
    if (item.kind === 'input') this.#queue.shift();
    // subarray 会保留整个 TCP 读块，重传窗口用独立的小 Buffer 才能按字节数限制内存。
    const message = this.#message(INPUT, Buffer.from(item.payload));
    this.#pending.set(message.inputSeq, message);
    this.#pendingBytes += message.payload.length;
    this.#trimHistory(0);
    return message;
  }

  #message(type: number, payload: Buffer): Message {
    return { type, channelId: this.#channelId, inputSeq: type === INPUT ? ++this.#inputSeq : this.#inputSeq, outputSeq: this.#outputSeq, payload };
  }

  #trimHistory(acknowledged: number): void {
    for (const [sequence, message] of this.#pending) {
      if (sequence > acknowledged && this.#pendingBytes <= HISTORY_BYTES && this.#pending.size <= HISTORY_COUNT) break;
      this.#pending.delete(sequence);
      this.#pendingBytes -= message.payload.length;
      if (this.#replayFrom !== undefined && this.#replayFrom <= sequence) {
        this.#replayFrom = sequence < this.#inputSeq ? sequence + 1 : undefined;
      }
    }
  }
}

// mstsc 输错密码或断线后会重连，每条 TCP 连接都要创建一条新云会话。
export async function forwardPort(open: () => Promise<string>, address = '127.0.0.1'): Promise<Tunnel> {
  let active: Relay | undefined;
  let disconnectNotice: NodeJS.Timeout | undefined;
  let closing: Promise<void> | undefined;
  let done = false;
  const relays = new Set<Relay>();
  let resolveClosed!: (reason?: string) => void;
  const closed = new Promise<string | undefined>((resolve) => { resolveClosed = resolve; });
  // 完全暂停读取也会挡住 FIN；会话打开前仍读入有界队列，才能知道 mstsc 已经取消连接。
  const server = net.createServer((socket) => {
    if (done) { socket.destroy(); return; }
    clearTimeout(disconnectNotice);
    void active?.stop();
    const relay = new Relay(socket, open, (reason) => {
      if (active === relay) void finish(reason);
    }, () => {
      disconnectNotice = setTimeout(() => console.log('Local remote desktop client disconnected. The tunnel is still open.'), DISCONNECT_NOTICE_MS);
    });
    active = relay;
    relays.add(relay);
    void relay.closed.then(() => { relays.delete(relay); });
  });
  const finish = (reason?: string): Promise<void> => {
    if (done) return closing!;
    done = true;
    clearTimeout(disconnectNotice);
    resolveClosed(reason);
    const stopped = [...relays].map((relay) => relay.stop());
    closing = Promise.all([
      ...stopped,
      new Promise<void>((resolve) => server.close(() => resolve())),
    ]).then(() => {});
    return closing;
  };
  server.on('error', (e) => { void finish(`Could not listen on ${address}: ${e.message}`); });
  const listening = once(server, 'listening');
  server.listen(0, address);
  await listening;
  return {
    localPort: (server.address() as net.AddressInfo).port,
    hasClient: () => active?.connected ?? false,
    closed,
    close: () => finish(),
  };
}
