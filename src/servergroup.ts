import { setTimeout as sleep } from 'node:timers/promises';
import $Alb from '@alicloud/alb20200616';
import $Nlb from '@alicloud/nlb20220430';
import $OpenApi from '@alicloud/openapi-client';
import type { Config } from './config.ts';
import type { Group, Member } from './lb.ts';
import type { Lease } from './lease.ts';
import { collect, leasedConfig, listenerChecks, TIMEOUTS } from './openapi.ts';

// ALB、NLB 改权重是异步的：接口返回后组里这一条先变成 Configuring，回到 Available 才算生效；变更中再改，接口直接报错
const SETTLE = 120_000;
const checkAlbHealth = listenerChecks(100, 3000);
const checkNlbHealth = listenerChecks(10, 1000);

type Server = { serverId?: string; serverType?: string; port?: number; weight?: number; status?: string };
// 变更中的监听照样在转发
const carries = (status: string | undefined) => status === 'Running' || status === 'Configuring';
const crossZoneOff = (what: string) => new Error(`${what} has cross-zone load balancing turned off, where a server only takes the traffic of its own zone; aca cannot tell whether taking one out leaves its zone without a server`);
const affinityOn = (what: string) => new Error(`${what} has IP version affinity turned on, where IPv4 and IPv6 requests only go to servers of their own IP version; aca cannot tell whether taking one out leaves an IP version without a server`);

// 按负载均衡查的接口一次最多给 20 个 ID
async function perLbs<T>(lbs: string[], page: (ids: string[], nextToken: string | undefined) => Promise<{ items?: T[]; nextToken?: string }>): Promise<T[]> {
  const all: T[] = [];
  for (let i = 0; i < lbs.length; i += 20) all.push(...await collect((nextToken) => page(lbs.slice(i, i + 20), nextToken)));
  return all;
}

abstract class ServerGroup implements Group {
  abstract readonly label: string;
  protected cfg: Config;
  protected id: string;
  #held?: Lease;
  // 组挂在哪些负载均衡上，发布过程中不会变，查一次
  #lbs?: Promise<string[]>;

  constructor(cfg: Config, id: string, held: Lease | undefined) {
    this.cfg = cfg;
    this.id = id;
    this.#held = held;
  }

  protected abstract servers(serverIds?: string[]): Promise<Server[]>;
  protected abstract update(config: $OpenApi.Config, member: Member, weight: number): Promise<unknown>;
  /** 组挂在哪些负载均衡上；组不存在、关了跨可用区时报错 */
  protected abstract relatedLbs(): Promise<string[]>;
  /** 挂着这个组的负载均衡上，转发到这个组、开了健康检查的监听和转发规则里不正常的条目，写成 <实例 ID> <端口> */
  protected abstract nonNormal(lbs: string[]): Promise<Set<string>>;

  // 只认 ECS：弹性网卡、弹性容器实例、IP 类型的条目对不上配置里的服务器
  async members(): Promise<Member[]> {
    this.#lbs ??= this.relatedLbs();
    await this.#lbs;
    return (await this.servers()).filter((s) => s.serverType === 'Ecs').map((s) => ({ id: s.serverId!, weight: s.weight!, port: s.port!, changing: s.status !== 'Available' }));
  }

  // 在接流量：权重不为 0，这一条不在添加、变更、移除中，引用这个组、开了健康检查的监听和转发规则上都正常。
  // 健康状态只列出不正常的条目，权重为 0 的也在里面
  async othersServing(id: string, members: Member[]): Promise<boolean> {
    const nonNormal = await this.nonNormal(await this.#lbs!);
    return members.some((m) => m.id !== id && m.weight > 0 && !m.changing && !nonNormal.has(`${m.id} ${m.port}`));
  }

  async setWeight(member: Member, weight: number) {
    if ((await this.settle(member)).weight === weight) return;
    await this.update(await leasedConfig(this.cfg, this.#held), member, weight);
    await this.settle(member, weight);
  }

  async settle(member: Member, weight?: number): Promise<Server> {
    const deadline = Date.now() + SETTLE;
    for (;;) {
      const now = (await this.servers([member.id])).find((s) => s.serverType === 'Ecs' && s.port === member.port);
      if (!now) throw new Error(`${member.id} is no longer in ${this.label}`);
      if (now.status === 'Available' && (weight === undefined || now.weight === weight)) return now;
      if (Date.now() > deadline) throw new Error(`${this.label}: ${member.id} is ${now.status} with weight ${now.weight} after ${SETTLE / 1000} seconds${weight === undefined ? '' : `, not Available with weight ${weight}`}`);
      await sleep(2000);
    }
  }
}

export class AlbGroup extends ServerGroup {
  readonly label: string;
  #client: InstanceType<typeof $Alb.default>;

  constructor(cfg: Config, id: string, held: Lease | undefined) {
    super(cfg, id, held);
    this.label = `ALB server group ${id}`;
    this.#client = new $Alb.default(new $OpenApi.Config({ credential: cfg.credential, regionId: cfg.region, ...TIMEOUTS }));
  }

  protected servers(serverIds?: string[]) {
    return collect(async (nextToken) => {
      const { body } = await this.#client.listServerGroupServers(new $Alb.ListServerGroupServersRequest({ serverGroupId: this.id, serverIds, maxResults: 100, nextToken }));
      return { items: body?.servers, nextToken: body?.nextToken };
    });
  }

  protected update(config: $OpenApi.Config, member: Member, weight: number) {
    return new $Alb.default(config).updateServerGroupServersAttribute(new $Alb.UpdateServerGroupServersAttributeRequest({
      serverGroupId: this.id,
      servers: [new $Alb.UpdateServerGroupServersAttributeRequestServers({ serverId: member.id, serverType: 'Ecs', port: member.port, weight })],
    }));
  }

  // 查不存在的组，这个接口和 ListServerGroupServers 都返回空列表、不报错：填进 alb 的 NLB 服务器组会被当成空组
  protected async relatedLbs(): Promise<string[]> {
    const { body } = await this.#client.listServerGroups(new $Alb.ListServerGroupsRequest({ serverGroupIds: [this.id] }));
    const group = body?.serverGroups?.[0];
    if (!group) throw new Error(`No ALB server group ${this.id} in ${this.cfg.region}; an NLB server group goes in nlb`);
    if (group.crossZoneEnabled === false) throw crossZoneOff(this.label);
    if (group.ipVersionAffinityMode === 'Affinity') throw affinityOn(this.label);
    return group.relatedLoadBalancerIds ?? [];
  }

  // 转发规则也能指向这个组，IncludeRule 把规则上的一并列出；做流量镜像的不算接流量
  protected async nonNormal(lbs: string[]): Promise<Set<string>> {
    const listeners = await perLbs(lbs, async (ids, nextToken) => {
      const { body } = await this.#client.listListeners(new $Alb.ListListenersRequest({ loadBalancerIds: ids, maxResults: 100, nextToken }));
      return { items: body?.listeners, nextToken: body?.nextToken };
    });
    const result = new Set<string>();
    await checkAlbHealth(listeners.filter((l) => carries(l.listenerStatus)), async (l, beforeRequest) => {
      const infos = await collect(async (nextToken) => {
        await beforeRequest();
        const { body } = await this.#client.getListenerHealthStatus(new $Alb.GetListenerHealthStatusRequest({ listenerId: l.listenerId, includeRule: true, maxResults: 30, nextToken }));
        return { items: [...body?.listenerHealthStatus ?? [], ...body?.ruleHealthStatus ?? []].flatMap((h) => h.serverGroupInfos ?? []), nextToken: body?.nextToken };
      });
      for (const info of infos) {
        if (info.serverGroupId !== this.id || info.healthCheckEnabled !== 'on' || info.actionType === 'TrafficMirror') continue;
        for (const s of info.nonNormalServers ?? []) result.add(`${s.serverId} ${s.port}`);
      }
    });
    return result;
  }
}

export class NlbGroup extends ServerGroup {
  readonly label: string;
  #client: InstanceType<typeof $Nlb.default>;

  constructor(cfg: Config, id: string, held: Lease | undefined) {
    super(cfg, id, held);
    this.label = `NLB server group ${id}`;
    this.#client = new $Nlb.default(new $OpenApi.Config({ credential: cfg.credential, regionId: cfg.region, ...TIMEOUTS }));
  }

  protected servers(serverIds?: string[]) {
    return collect(async (nextToken) => {
      const { body } = await this.#client.listServerGroupServers(new $Nlb.ListServerGroupServersRequest({ regionId: this.cfg.region, serverGroupId: this.id, serverIds, maxResults: 100, nextToken }));
      return { items: body?.servers, nextToken: body?.nextToken };
    });
  }

  protected update(config: $OpenApi.Config, member: Member, weight: number) {
    return new $Nlb.default(config).updateServerGroupServersAttribute(new $Nlb.UpdateServerGroupServersAttributeRequest({
      regionId: this.cfg.region,
      serverGroupId: this.id,
      servers: [new $Nlb.UpdateServerGroupServersAttributeRequestServers({ serverId: member.id, serverType: 'Ecs', port: member.port, weight })],
    }));
  }

  // NLB 的跨可用区开关在负载均衡实例上
  protected async relatedLbs(): Promise<string[]> {
    const { body } = await this.#client.listServerGroups(new $Nlb.ListServerGroupsRequest({ regionId: this.cfg.region, serverGroupIds: [this.id] }));
    const group = body?.serverGroups?.[0];
    if (!group) throw new Error(`No NLB server group ${this.id} in ${this.cfg.region}; an ALB server group goes in alb`);
    if (group.ipVersionAffinityMode === 'Affinity') throw affinityOn(this.label);
    const lbs = group.relatedLoadBalancerIds ?? [];
    const off = (await perLbs(lbs, async (ids, nextToken) => {
      const { body } = await this.#client.listLoadBalancers(new $Nlb.ListLoadBalancersRequest({ regionId: this.cfg.region, loadBalancerIds: ids, maxResults: 100, nextToken }));
      return { items: body?.loadBalancers, nextToken: body?.nextToken };
    })).filter((l) => l.crossZoneEnabled === false);
    if (off.length) throw crossZoneOff(`NLB ${off.map((l) => l.loadBalancerId).join(', ')} of ${this.label}`);
    return lbs;
  }

  protected async nonNormal(lbs: string[]): Promise<Set<string>> {
    const listeners = await perLbs(lbs, async (ids, nextToken) => {
      const { body } = await this.#client.listListeners(new $Nlb.ListListenersRequest({ regionId: this.cfg.region, loadBalancerIds: ids, maxResults: 100, nextToken }));
      return { items: body?.listeners, nextToken: body?.nextToken };
    });
    const result = new Set<string>();
    await checkNlbHealth(listeners.filter((l) => l.serverGroupId === this.id && carries(l.listenerStatus)), async (l, beforeRequest) => {
      await beforeRequest();
      const { body } = await this.#client.getListenerHealthStatus(new $Nlb.GetListenerHealthStatusRequest({ regionId: this.cfg.region, listenerId: l.listenerId }));
      for (const info of (body?.listenerHealthStatus ?? []).flatMap((h) => h.serverGroupInfos ?? [])) {
        if (info.serverGroupId !== this.id || !info.heathCheckEnabled) continue;
        for (const s of info.nonNormalServers ?? []) result.add(`${s.serverId} ${s.port}`);
      }
    });
    return result;
  }
}
