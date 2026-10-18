import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

type Watcher = { closed: Promise<void>; stop(): void };

// mstsc 的“记住我”按目标地址存 Windows 凭据，各台服务器要用不同的地址。
// 哈希会碰撞，碰撞后两台服务器共用存下的密码，所以按实例 ID 顺序分配并记在 ~/.aca/rdp-addresses.json
export async function loopbackAddress(id: string): Promise<string> {
  const dir = join(homedir(), '.aca');
  const file = join(dir, 'rdp-addresses.json');
  const lock = join(dir, 'rdp-addresses.lock');
  mkdirSync(dir, { recursive: true });
  await acquireLock(lock);
  try {
    const map = readMapping(file);
    const existing = map[id];
    if (existing) return existing;
    const address = allocateAddress(new Set(Object.values(map)));
    if (!address) throw new Error(`No free loopback address left in ${file}; delete entries of servers you no longer use`);
    map[id] = address;
    writeMapping(file, map);
    return address;
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

function allocateAddress(used: Set<string>): string | undefined {
  for (let a = 1; a < 255; a++) {
    for (let b = 0; b < 255; b++) {
      for (let c = 1; c < 255; c++) {
        const address = `127.${a}.${b}.${c}`;
        if (!used.has(address)) return address;
      }
    }
  }
  return undefined;
}

// 两个 aca rdp 同时第一次运行时，读、分配、写要互斥，否则会拿到同一个地址
async function acquireLock(lock: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      mkdirSync(lock);
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      // 不自动删可能有主的锁：两个进程同时判过期会互相删掉对方刚建的锁；崩了留下的锁让用户删
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${lock}; delete it if no other aca rdp is running`);
      await sleep(100);
    }
  }
}

function readMapping(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${(e as Error).message}`, { cause: e });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${file} must map instance IDs to loopback addresses`);
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== 'string' || !/^127(?:\.\d{1,3}){3}$/.test(value) || value.split('.').some((o, i) => i > 0 && Number(o) > 255)) {
      throw new Error(`${file} has an invalid loopback address for ${key}`);
    }
  }
  const map = parsed as Record<string, string>;
  if (new Set(Object.values(map)).size !== Object.keys(map).length) throw new Error(`${file} has duplicate loopback addresses`);
  return map;
}

// 直接覆盖时写到一半失败会把已有映射截断；先写同目录临时文件再 rename，原文件要么全旧要么全新
function writeMapping(file: string, map: Record<string, string>): void {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | undefined = openSync(temp, 'wx');
  try {
    writeFileSync(fd, `${JSON.stringify(map, null, 2)}\n`);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, file);
  } catch (e) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch (cleanup) { console.error(`WARN: could not close ${temp}: ${(cleanup as Error).message}`); }
    }
    try { rmSync(temp, { force: true }); } catch (cleanup) { console.error(`WARN: could not remove ${temp}: ${(cleanup as Error).message}`); }
    throw e;
  }
}

// PowerShell 的 UTF-8 输出和 mstsc 的 UTF-16 文件都可能带 BOM；不清掉会混进路径，或让正则的 ^ 匹配不到第一行
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

// [Environment]::GetFolderPath：Documents 可能被 OneDrive 重定向，不能假定在 ~/Documents
async function documentsFolder(): Promise<string> {
  // 重定向后的路径可能含中文，控制台默认代码页会输出乱码，所以让 PowerShell 按 UTF-8 输出
  const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Environment]::GetFolderPath('MyDocuments')
`;
  let child: ChildProcess;
  try {
    child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 10_000 });
  } catch (e) {
    throw new Error(`Could not locate the Documents folder: ${(e as Error).message}`, { cause: e });
  }
  let out = '';
  let err = '';
  child.stdout?.setEncoding('utf8').on('data', (text: string) => { out += text; });
  child.stderr?.setEncoding('utf8').on('data', (text: string) => { err += text; });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', (e) => reject(new Error(`Could not locate the Documents folder: ${e.message}`, { cause: e })));
    child.once('close', (c) => resolve(c));
  });
  if (code !== 0) throw new Error(`Could not locate the Documents folder: ${err.trim() || `powershell exited with code ${code}`}`);
  const folder = stripBom(out).trim();
  if (!folder) throw new Error('Could not locate the Documents folder: powershell returned an empty path');
  return folder;
}

// mstsc 的默认配置里启用了网关时，/v 也会把 127.x 的隧道地址交给网关，连不到本机监听
export async function assertNoGateway(): Promise<void> {
  const file = join(await documentsFolder(), 'Default.rdp');
  if (!existsSync(file)) return;
  const buf = readFileSync(file);
  const text = stripBom(buf.includes(0) ? buf.toString('utf16le') : buf.toString('utf8'));
  if (/^gatewayusagemethod:i:1\b/mi.test(text)) {
    throw new Error('mstsc is set to always use an RD Gateway; aca connects to a loopback address and cannot go through a gateway. Clear "Use an RD Gateway server" in mstsc, or use --no-launch');
  }
}

export function startMstsc(target: string, size: { width: number; height: number } | undefined, canClose: () => boolean): { closed: Promise<number | null>; close(): Promise<void> } {
  // 直接填地址，不生成 .rdp：未签名的 .rdp 每次都会弹资源确认，剪贴板默认不勾
  const args = [`/v:${target}`];
  if (size) args.push(`/w:${size.width}`, `/h:${size.height}`);
  let child: ChildProcess;
  try {
    child = spawn('mstsc.exe', args, { stdio: 'ignore' });
  } catch (e) {
    const error = new Error(`Could not start mstsc.exe: ${(e as Error).message}`, { cause: e });
    return { closed: Promise.reject(error), close: () => Promise.reject(error) };
  }

  let watcher: Watcher | undefined;
  let exited = false;
  let launchError: Error | undefined;
  let resolveExit!: (code: number | null) => void;
  const exit = new Promise<number | null>((resolve) => { resolveExit = resolve; });
  child.once('exit', (code) => {
    exited = true;
    // 进程没了窗口监测也没意义了，不留后台 PowerShell 进程
    watcher?.stop();
    resolveExit(code);
  });
  child.once('error', (e) => {
    if (exited) return;
    launchError = new Error(`Could not start mstsc.exe: ${e.message}`, { cause: e });
    watcher?.stop();
    resolveExit(null);
  });

  let stopping: Promise<void> | undefined;
  const close = (): Promise<void> => {
    // 幂等：窗口关闭和外部清理可能同时调用；要等进程真正退出，避免留着 mstsc 进程
    stopping ??= (async () => {
      watcher?.stop();
      if (!exited) child.kill();
      await exit;
      if (launchError) throw launchError;
    })();
    return stopping;
  };

  if (child.pid !== undefined) {
    watcher = watchMstsc(child.pid, canClose);
    // 启动错误已经由 closed 报出，这里只负责清理，避免未处理的 rejection
    void watcher.closed.then(() => close().catch(() => {}));
  }

  const closed = exit.then((code) => {
    if (launchError) throw launchError;
    return code;
  });
  return { closed, close };
}

// mstsc 有时窗口关了进程还留着；按窗口类名找它的连接/会话窗口，连续几次都看不到再让调用方确认。
// MainWindowHandle 会被输入法浮层这类小窗口带偏，所以自己枚举；#32770 是安全警告和登录对话框
function watchMstsc(pid: number, canClose: () => boolean): Watcher {
  const watcher = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowWatchScript(pid)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  let err = '';
  let done = false;
  let stopped = false;
  let resolve!: () => void;
  const closed = new Promise<void>((res) => { resolve = res; });
  const warn = (why: string) => {
    const detail = err.trim();
    console.error(`WARN: could not watch the mstsc window (${why}${detail ? `: ${detail}` : ''}); waiting for mstsc to exit`);
  };
  watcher.on('error', (e) => { if (!done && !stopped) warn(e.message); });
  watcher.on('exit', (code) => { if (!done && !stopped && code) warn(`watcher exited with code ${code}`); });
  watcher.stderr?.on('data', (d: Buffer) => { err += d.toString(); });
  watcher.stdout?.on('data', (d: Buffer) => {
    out += d.toString();
    let i: number;
    while ((i = out.indexOf('closed')) >= 0) {
      out = out.slice(i + 6);
      // 连接还在时不结束：窗口消失可能只是在切换连接窗口和会话窗口
      if (!done && canClose()) { done = true; resolve(); }
    }
  });
  return {
    closed,
    stop: () => {
      if (stopped) return;
      stopped = true;
      watcher.kill();
    },
  };
}

function windowWatchScript(pid: number): string {
  return `
$ErrorActionPreference = 'Stop'
try {
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WinCount {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int n);
  public static int Count(uint pid) {
    int n = 0;
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid || !IsWindowVisible(h)) return true;
      var c = new StringBuilder(256);
      GetClassName(h, c, 256);
      var cls = c.ToString();
      if (cls == "TSC_POPUP_PARENT_WNDCLASS" || cls == "TscShellContainerClass" || cls == "#32770") n++;
      return true;
    }, IntPtr.Zero);
    return n;
  }
}
"@
$id = ${pid}
$seen = $false
$zeros = 0
while ($true) {
  $n = [WinCount]::Count($id)
  if ($n -gt 0) { $seen = $true; $zeros = 0 }
  elseif ($seen) {
    $zeros++
    if ($zeros -ge 5 -and ($zeros % 5) -eq 0) { 'closed' }
  }
  Start-Sleep -Milliseconds 400
}
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`;
}
