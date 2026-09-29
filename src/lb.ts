import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ClbDefaultGroup, ClbVServerGroup } from './clb.ts';
import { type Config, getSite, instanceId, lbRef } from './config.ts';
import type { RunResult } from './ecs.ts';
import type { Lease } from './lease.ts';
import { AlbGroup, NlbGroup } from './servergroup.ts';

/**
 * port 只有虚拟服务器组、ALB、NLB 的条目有：同一台服务器可以按不同端口进组，改权重要带上端口。
 * changing：ALB、NLB 的这一条正在添加、变更或移除，显示的权重还没生效
 */
export type Member = { id: string; weight: number; port?: number; changing?: boolean };

/** 站点的服务器在负载均衡里所在的服务器组 */
export interface Group {
  readonly label: string;
  members(): Promise<Member[]>;
  /** 除了 id 还有服务器在接流量 */
  othersServing(id: string, members: Member[]): Promise<boolean>;
  setWeight(member: Member, weight: number): Promise<void>;
  /** 等 changing 的这一条改完 */
  settle(member: Member): Promise<unknown>;
}

export type TakenOut = { putBack(): Promise<void>; leaveOut(): void };

export const isWeight = (weight: number) => Number.isInteger(weight) && weight > 0 && weight <= 100;

// 失败后留在外面、aca 被中途终止时没放回的服务器，aca lb restore 靠这份记录调回原来的权重
const recordOf = (scope: string, id: string) => join(homedir(), '.aca', scope, id);

function readRecord(scope: string, id: string): number | undefined {
  const file = recordOf(scope, id);
  if (!existsSync(file)) return undefined;
  const weight = Number(readFileSync(file, 'utf8'));
  if (!isWeight(weight)) throw new Error(`${file} does not hold a weight from 1 to 100; delete it`);
  return weight;
}

const forgetRecord = (scope: string, id: string) => rmSync(recordOf(scope, id), { force: true });

export class Lb {
  #group: Group;
  #scope: string;
  #aliases: Record<string, string>;

  constructor(group: Group, scope: string, aliases: Record<string, string>) {
    this.#group = group;
    this.#scope = scope;
    this.#aliases = aliases;
  }

  // 处理第一台服务器之前核对：处理到一半才发现有服务器不在组里，服务器之间的版本就不一致了
  async check(names: string[]): Promise<Map<string, number>> {
    const members = await this.#group.members();
    const weights = new Map(names.map((name) => [name, this.#memberOf(members, name).weight]));
    console.log(`${this.#group.label} weights: ${[...weights].map(([name, weight]) => {
      const before = weight === 0 && readRecord(this.#scope, instanceId(this.#aliases, name));
      return `${name} ${weight}${before ? ` (${before} before aca took it out)` : ''}`;
    }).join(', ')}`);
    return weights;
  }

  /** weight 为空时用 aca 摘它时记下的权重 */
  async restore(name: string, weight?: number) {
    const [, member] = await this.#settled(name);
    if (member.weight > 0) {
      // 在控制台放回过的：记录留着，以后在控制台再摘下，会被当成 aca 摘的、按这个旧权重放回
      forgetRecord(this.#scope, member.id);
      console.log(`${this.#group.label}: ${name} already has weight ${member.weight}`);
      return;
    }
    const target = weight ?? readRecord(this.#scope, member.id);
    if (!target) throw new Error(`No record of the weight ${name} had before aca took it out of ${this.#group.label} on this machine; give it with --weight`);
    await this.#putBack(member, name, target);
  }

  /** 返回 undefined：这台服务器的权重本来就是 0，aca 不动它 */
  async takeOut(name: string): Promise<TakenOut | undefined> {
    const label = this.#group.label;
    const deadline = Date.now() + 300_000;
    for (let waiting = false; ; waiting = true) {
      const [members, member] = await this.#settled(name);
      const { weight } = member;
      if (weight === 0) {
        console.log(`${label}: ${name} already has weight 0, aca leaves it as is`);
        return undefined;
      }
      // 别的服务器权重都是 0 时等也没用：留在外面的要人确认站点正常后才放回
      if (!members.some((m) => m.id !== member.id && m.weight > 0)) throw new Error(`${label}: every other server has weight 0, and taking ${name} out would stop the service; put back the ones whose sites work first (aca lb restore)`);
      const putBack = () => this.#putBack(member, name, weight);
      // 还有别的服务器在接流量才摘，否则整个站点都停了。刚放回去的服务器要等健康检查连续成功几次才重新接流量。
      // 摘完再查一遍：别的 aca 可能同时摘了另一台，那就先放回去再等。摘的请求报错时可能已经生效，复查出错时已经摘了，都先放回去
      if (await this.#group.othersServing(member.id, members)) {
        const record = recordOf(this.#scope, member.id);
        mkdirSync(dirname(record), { recursive: true });
        writeFileSync(record, String(weight));
        const serving = await this.#group.setWeight(member, 0).then(async () => {
          console.log(`${label}: ${name} weight ${weight} -> 0`);
          return this.#group.othersServing(member.id, await this.#group.members());
        }).catch(async (e: Error) => {
          await putBack().catch((p: Error) => { throw new Error(`${p.message}, after taking it out failed: ${e.message}`, { cause: e }); });
          throw e;
        });
        if (serving) {
          // 实测 CLB 在接口返回后约 2 秒才不再往这台转新请求，回退脚本开始后一两秒就停站
          await sleep(5000);
          return { putBack, leaveOut: () => console.error(`WARN: ${name} stays out of ${label} with weight 0 (was ${weight}); once its sites work, put it back with aca lb restore`) };
        }
        await putBack();
      }
      if (Date.now() > deadline) throw new Error(`${label}: no other server took traffic (weight above 0, enabled health checks normal) within 300 seconds, and taking ${name} out would stop the service`);
      if (!waiting) console.log(`${label}: waiting for another server to take traffic before taking ${name} out`);
      // 随机错开：两个 aca 同时摘、同时放回后，下一轮别再撞上
      await sleep(3000 + Math.random() * 4000);
    }
  }

  // ALB、NLB 的这一条改到一半时，显示的权重还没生效：当成已经摘下就停站，负载均衡照样转请求给它；当成已经放回就删掉记录，改动失败了也退不回去
  async #settled(name: string): Promise<[Member[], Member]> {
    const members = await this.#group.members();
    const member = this.#memberOf(members, name);
    if (!member.changing) return [members, member];
    await this.#group.settle(member);
    return this.#settled(name);
  }

  #memberOf(members: Member[], name: string): Member {
    const id = instanceId(this.#aliases, name);
    const mine = members.filter((m) => m.id === id);
    if (!mine.length) throw new Error(`${name} is not in ${this.#group.label}`);
    // 按几个端口进组的，摘一条另几条照样接流量
    if (mine.length > 1) throw new Error(`${name} is in ${this.#group.label} on ${mine.length} ports (${mine.map((m) => m.port).join(', ')}); aca handles only a server that is in it once`);
    return mine[0];
  }

  async #putBack(member: Member, name: string, weight: number) {
    await this.#group.setWeight(member, weight).catch((e: Error) => {
      throw new Error(`${this.#group.label}: failed to set the weight of ${name} back to ${weight}: ${e.message}`, { cause: e });
    });
    forgetRecord(this.#scope, member.id);
    console.log(`${this.#group.label}: ${name} weight 0 -> ${weight}`);
  }
}

export function lbOf(cfg: Config, site: string, held?: Lease): Lb | undefined {
  const ref = lbRef(getSite(cfg, site));
  if (!ref) return undefined;
  const { product, id } = ref;
  const group = product === 'alb' ? new AlbGroup(cfg, id, held)
    : product === 'nlb' ? new NlbGroup(cfg, id, held)
    : id.startsWith('rsp-') ? new ClbVServerGroup(cfg, id, held)
    : new ClbDefaultGroup(cfg, id, held);
  return new Lb(group, ref.scope, cfg.instances);
}

export function siteLb(cfg: Config, site: string, held?: Lease): Lb {
  const lb = lbOf(cfg, site, held);
  if (!lb) throw new Error(`Site ${site} has no clb, alb or nlb in the config`);
  return lb;
}

// 停过站还失败的留在外面：负载均衡的健康检查查的不一定是这个站点，放回去用户就会撞上没起来或发坏了的站点
export async function* outOfLb(lb: Lb | undefined, name: string, run: () => Promise<RunResult>): AsyncGenerator<[string, RunResult], RunResult> {
  const out = await lb?.takeOut(name);
  // 租约在 takeOut 里等没了的话，run 里发命令前的那遍检查会报错，服务器留在负载均衡外
  const r = await run().catch((e: unknown) => {
    out?.leaveOut();
    throw e;
  });
  yield [name, r];
  // 脚本在停站之前报错退出的（磁盘不够等）放回去，Stop-AcaTarget 停站前先打印 Stopping site。锁被占时不放回：
  // 占着锁的 aca 可能也摘了这台、正停着站。超时被杀等别的状态和输出被截断的，看不准停没停过，当停过
  const untouched = r.status === 'Failed' && !r.dropped && !/^Stopping site |Another aca operation is modifying this site/m.test(r.output);
  if (r.status === 'Success' || untouched) await out?.putBack();
  else out?.leaveOut();
  return r;
}
