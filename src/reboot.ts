import { setTimeout as sleep } from 'node:timers/promises';
import { type Config, getTarget, instanceId, instancesById, lbRef } from './config.ts';
import { Ecs } from './ecs.ts';
import { lbOf, type TakenOut } from './lb.ts';
import { type Lease, targetLease } from './lease.ts';
import { onServer } from './overview.ts';
import { renderScript } from './ps.ts';

// 装 Windows 更新的那次重启，关机前、开机时都在装更新，更新大时要几十分钟
const BACK = 3_600_000;
// 装完累积更新，Windows 开机后可能自己再重启一次；"自动（延迟启动）"的服务开机后还要两三分钟才启动
const SETTLE = 900_000;
// 装完累积更新，Windows 第一次开机后还要自己再重启一次才装完，这时站点可能已经起来了：这几个标记还在，就是更新没装完。
// PendingFileRenameOperations 不算：很多服务器上常年挂着别的程序留下的条目
const UPDATES_PENDING = String.raw`$cbs = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing'
@("$cbs\RebootPending", "$cbs\PackagesPending", 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired') | Where-Object { Test-Path $_ } | Split-Path -Leaf`;

// 按给出的顺序一台一台重启、一台没恢复就停：和发布一样，负载均衡后面只少一台。只检查时看完每台服务器再报错
export async function reboot(cfg: Config, names: string[], check: boolean) {
  instancesById(cfg.instances, names, 'aca reboot');
  const failed: string[] = [];
  for (const [i, name] of names.entries()) {
    console.log(`== ${name}`);
    try {
      await rebootOne(cfg, name, check);
    } catch (e) {
      const left = names.length - i - 1;
      if (!check) throw new Error(`${(e as Error).message}${left ? `; ${left} remaining server(s) not processed` : ''}`, { cause: e });
      console.error((e as Error).message);
      failed.push(name);
    }
  }
  if (failed.length) throw new Error(`Check failed on ${failed.join(', ')}`);
}

async function rebootOne(cfg: Config, name: string, check: boolean) {
  const id = instanceId(cfg.instances, name);
  // 重启会停掉服务器上的每个目标，配置里跑在这台服务器上的站点和服务都占进租约
  const targets = [...Object.keys(cfg.sites), ...Object.keys(cfg.services)].filter((t) => getTarget(cfg, t).instances.some((i) => instanceId(cfg.instances, i) === id));
  const held = check ? undefined : await targetLease(cfg, `reboot ${name}`, { names: targets, restart: name });
  try {
    const ecs = new Ecs(cfg, held);
    const states = async () => (targets.length ? await onServer(cfg, ecs, name, targets, false) : []).map(([state]) => state);
    const before = await states();
    if (!targets.length) console.log(`No site or service in the config runs on ${name}`);
    for (const [j, t] of targets.entries()) console.log(`${t}: ${before[j]}`);
    // 几个站点走同一个服务器组时只摘一次
    const sites = new Map(targets.filter((t) => Object.hasOwn(cfg.sites, t)).flatMap((t) => {
      const ref = lbRef(cfg.sites[t]);
      return ref ? [[ref.scope, t] as const] : [];
    }));
    const lbs = [...sites.values()].map((site) => lbOf(cfg, site, held)!);
    for (const lb of lbs) await lb.check([name]);
    // 重启前的状态读不出来，重启完就判断不了恢复没有
    const unknown = targets.filter((_, j) => before[j].startsWith('ERROR: '));
    if (unknown.length) throw new Error(`${name}: could not read the state of ${unknown.join(', ')} before the restart, so aca could not tell whether they come back; fix that or take them out of the config first`);
    if (check) return;

    const { time: boot, why } = await bootTime(ecs, name);
    if (!boot) throw new Error(`${name}: could not read when it last started: ${why}`);
    const out: TakenOut[] = [];
    try {
      for (const lb of lbs) {
        const o = await lb.takeOut(name);
        if (o) out.push(o);
      }
    } catch (e) {
      await putBack(out);
      throw e;
    }
    // 重启命令发出去之后出的错都留在负载均衡外，等人确认：说不准它重启了没有、恢复了没有
    try {
      const r = await ecs.runPowerShell(name, renderScript('reboot', {}, ['lock']), 60).catch((e: Error) => e);
      // 没拿到结果的命令可能晚些才执行，当它在重启、接着等，租约不放
      if (r instanceof Error) console.error(`WARN: got no result from the restart command, so aca waits to see whether ${name} restarts: ${r.message.split('\n')[0]}`);
      // 云助手客户端看的是退出码 3010，这里也只认它，不看执行状态
      else if (r.exitCode !== 3010) throw new Error(`${name}: the restart command did not exit with 3010: [${r.status}] exitCode=${r.exitCode ?? '?'} ${r.output.trim() || r.error}`);
      console.log(`Restarting ${name}`);
      await waitBack(ecs, name, boot, held);
      await waitAsBefore(cfg, ecs, name, targets, before, states);
    } catch (e) {
      for (const o of out) o.leaveOut();
      throw e;
    }
    if (!await putBack(out)) throw new Error(`${name}: could not put it back into every load balancer`);
    console.log(`OK: ${name} restarted`);
  } finally {
    await held?.release();
  }
}

// WMI 查不了时脚本照样以 0 退出、输出里只有报错，只认 20260929221500.500000+480 这样的开机时间；读不出时给出原因
async function bootTime(ecs: Ecs, name: string): Promise<{ time?: string; why?: string }> {
  const r = await ecs.runPowerShell(name, '(Get-WmiObject Win32_OperatingSystem).LastBootUpTime', 60).catch((e: Error) => e);
  if (r instanceof Error) return { why: r.message.split('\n')[0] };
  const out = r.output.trim();
  return r.status === 'Success' && /^\d{14}\.\d{6}[+-]\d{3}$/.test(out) ? { time: out } : { why: `[${r.status}] ${out || r.error}` };
}

// 开机时间变了才算重启完：关机前发出的命令可能还是这次开机执行的，关机、开机途中发的排着队，等云助手客户端起来再执行
async function waitBack(ecs: Ecs, name: string, boot: string, held: Lease | undefined) {
  const started = Date.now();
  let why = '';
  for (;;) {
    if (Date.now() - started > BACK) throw new Error(`${name} did not come back within ${BACK / 60_000} minutes; the last read of its boot time got: ${why}`);
    await sleep(10_000);
    // 租约在这里查：读开机时间时续不上租约的报错，和服务器没起来的报错一样只当成还没回来
    held?.check();
    const now = await bootTime(ecs, name);
    if (now.time && now.time !== boot) break;
    why = now.why ?? `the boot time from before the restart, ${boot}`;
  }
  console.log(`${name} is back after ${Math.round((Date.now() - started) / 1000)}s`);
}

// 连着两次都和重启前一样、Windows 也装完了更新才算恢复：服务可能刚报 Running 就崩溃
async function waitAsBefore(cfg: Config, ecs: Ecs, name: string, targets: string[], before: string[], states: () => Promise<string[]>) {
  const deadline = Date.now() + SETTLE;
  for (let good = 0; ;) {
    const after = await states();
    const bad = worse(cfg, targets, before, after);
    const pending = await updatesPending(ecs, name);
    good = bad.length || pending ? 0 : good + 1;
    if (good === 2 || ((bad.length || pending) && Date.now() > deadline)) {
      for (const [j, t] of targets.entries()) console.log(`${t}: ${after[j]} (before: ${before[j]})`);
      const why = [...bad.length ? [`${bad.join(', ')} not back to the state before the restart`] : [], ...pending ? [`Windows has not finished installing updates (${pending})`] : []];
      if (why.length) throw new Error(`${name}: ${why.join('; ')} within ${SETTLE / 60_000} minutes`);
      return;
    }
    await sleep(10_000);
  }
}

// 返回还在的标记；读不出来（比如正在第二次重启）也算没装完
async function updatesPending(ecs: Ecs, name: string): Promise<string> {
  const r = await ecs.runPowerShell(name, UPDATES_PENDING, 60).catch((e: Error) => e);
  if (r instanceof Error) return `could not read: ${r.message.split('\n')[0]}`;
  return r.status === 'Success' ? r.output.trim().split(/\s+/).join(', ') : `could not read: [${r.status}] ${r.error}`;
}

// 重启前就不正常的不算：站点照发布的规则，首页 5xx 或连不上、且和重启前不同才算坏；服务是原来在跑、现在没在跑
function worse(cfg: Config, targets: string[], before: string[], after: string[]): string[] {
  return targets.filter((t, j) => after[j] !== before[j] && (Object.hasOwn(cfg.sites, t)
    ? !/^Started, home (?!5\d\d$|unreachable$)/.test(after[j])
    : before[j] === 'Running' || after[j].startsWith('ERROR: ')));
}

// 一个组放不回去不耽误放别的组；放不回的报错里写着组和原权重
async function putBack(out: TakenOut[]): Promise<boolean> {
  let all = true;
  for (const o of out) {
    await o.putBack().catch((e: Error) => {
      console.error(e.message);
      all = false;
    });
  }
  return all;
}
