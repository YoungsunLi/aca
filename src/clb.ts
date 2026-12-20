import $OpenApi from '@alicloud/openapi-client';
import $Slb from '@alicloud/slb20140515';
import type { Config } from './config.ts';
import type { Group, Member } from './lb.ts';
import type { Lease } from './lease.ts';
import { collect, leasedConfig, listenerChecks, TIMEOUTS } from './openapi.ts';

type Slb = InstanceType<typeof $Slb.default>;
type Listener = $Slb.DescribeLoadBalancerListenersResponseBodyListeners;
const checkRules = listenerChecks(3000, 60_000);

// 健康状态 unavailable 既可能是没开检查，也可能是还没查完，开没开得看监听配置
const listenersOf = (client: Slb, region: string, lb: string) => collect(async (nextToken) => {
  const { body } = await client.describeLoadBalancerListeners(new $Slb.DescribeLoadBalancerListenersRequest({ regionId: region, loadBalancerId: [lb], maxResults: 100, nextToken }));
  return { items: body?.listeners, nextToken: body?.nextToken };
});

const checkOn = (l: Listener) => ({ http: l.HTTPListenerConfig, https: l.HTTPSListenerConfig, tcp: l.TCPListenerConfig, udp: l.UDPListenerConfig }[l.listenerProtocol!]?.healthCheck === 'on');
// http 跳 https 的监听不转给后端，配置里的健康检查却可能显示开着
const carries = (l: Listener) => l.status === 'running' && l.HTTPListenerConfig?.listenerForward !== 'on';

// 在接流量：权重不为 0，转发到这个组、开了健康检查的每个监听上都是 normal。健康状态按服务器、协议、监听端口、后端端口对上号：
// UDP 监听可以和 TCP 监听用同一个端口号；同一个监听上转发规则的服务器组可能用这台服务器的另一个端口。
// 同一个号上有几条（转发规则自己另开了健康检查）要条条 normal，分不出哪条是哪个组的
async function normalOf(client: Slb, region: string, lb: string): Promise<Map<string, boolean>> {
  const { body } = await client.describeHealthStatus(new $Slb.DescribeHealthStatusRequest({ regionId: region, loadBalancerId: lb }));
  const normal = new Map<string, boolean>();
  for (const h of body?.backendServers?.backendServer ?? []) {
    const key = `${h.serverId} ${h.protocol} ${h.listenerPort} ${h.port}`;
    normal.set(key, normal.get(key) !== false && h.serverHealthStatus === 'normal');
  }
  return normal;
}

// 只认 ECS：弹性网卡、弹性容器实例一个 ID 下可以挂几个 IP、各有权重和健康状态，按 ID 合在一起会把不接流量的当成在接
const ecsOnly = (servers: { type?: string; serverId?: string; weight?: number; port?: number }[] | undefined): Member[] =>
  (servers ?? []).filter((s) => s.type === 'ecs').map((s) => ({ id: s.serverId!, weight: s.weight!, port: s.port }));

export class ClbGroup implements Group {
  readonly label: string;
  #cfg: Config;
  #held?: Lease;
  #client: Slb;
  #vGroup?: string;
  // 虚拟服务器组所在的 CLB 实例由 members 查到
  #lb?: string;
  // 监听在发布过程中不会变，查一次
  #checked?: Promise<string[]>;

  constructor(cfg: Config, id: string, held: Lease | undefined) {
    this.#cfg = cfg;
    this.#held = held;
    this.#client = new $Slb.default(new $OpenApi.Config({ credential: cfg.credential, regionId: cfg.region, ...TIMEOUTS }));
    if (id.startsWith('rsp-')) this.#vGroup = id;
    else this.#lb = id;
    this.label = this.#vGroup ? `CLB vServer group ${id}` : `CLB ${id}`;
  }

  async members(): Promise<Member[]> {
    const regionId = this.#cfg.region;
    if (this.#vGroup) {
      const { body } = await this.#client.describeVServerGroupAttribute(new $Slb.DescribeVServerGroupAttributeRequest({ regionId, VServerGroupId: this.#vGroup }));
      this.#lb = body?.loadBalancerId;
      return ecsOnly(body?.backendServers?.backendServer);
    }
    const { body } = await this.#client.describeLoadBalancerAttribute(new $Slb.DescribeLoadBalancerAttributeRequest({ regionId, loadBalancerId: this.#lb }));
    return ecsOnly(body?.backendServers?.backendServer);
  }

  async othersServing(id: string, members: Member[]): Promise<boolean> {
    const lb = this.#lb!;
    this.#checked ??= this.#checkedListeners(lb);
    const listeners = await this.#checked;
    const normal = await normalOf(this.#client, this.#cfg.region, lb);
    // 默认组的后端端口由监听指定，虚拟服务器组里每台服务器的端口可以不同
    return members.some((m) => m.id !== id && m.weight > 0 &&
      listeners.every((l) => normal.get(this.#vGroup ? `${m.id} ${l} ${m.port}` : `${m.id} ${l}`)));
  }

  // CLB 改权重是同步的，没有改到一半的条目
  async settle() {}

  async setWeight(member: Member, weight: number) {
    const client = new $Slb.default(await leasedConfig(this.#cfg, this.#held));
    const regionId = this.#cfg.region;
    const server = { ServerId: member.id, Weight: String(weight) };
    if (this.#vGroup) {
      await client.setVServerGroupAttribute(new $Slb.SetVServerGroupAttributeRequest({
        regionId, VServerGroupId: this.#vGroup, backendServers: JSON.stringify([{ ...server, Port: String(member.port), Type: 'ecs' }]),
      }));
    } else {
      await client.setBackendServers(new $Slb.SetBackendServersRequest({ regionId, loadBalancerId: this.#lb, backendServers: JSON.stringify([server]) }));
    }
  }

  async #checkedListeners(lb: string): Promise<string[]> {
    const regionId = this.#cfg.region;
    const listeners = (await listenersOf(this.#client, regionId, lb)).filter(carries);
    // 用虚拟服务器组、主备服务器组的监听不走默认服务器组
    if (!this.#vGroup) return listeners
      .filter((l) => checkOn(l) && !l.VServerGroupId && !l.TCPListenerConfig?.masterSlaveServerGroupId && !l.UDPListenerConfig?.masterSlaveServerGroupId)
      .map((l) => `${l.listenerProtocol} ${l.listenerPort} ${l.backendServerPort}`);

    // 转发到这个组的：监听本身用它，或七层监听上有转发规则用它；规则跟随监听配置（ListenerSync）时健康检查开没开看监听的
    const checked: string[] = [];
    await checkRules(listeners, async (l, beforeRequest) => {
      const enabled = checkOn(l);
      let on = l.VServerGroupId === this.#vGroup && enabled;
      if (!on && (l.listenerProtocol === 'http' || l.listenerProtocol === 'https')) {
        await beforeRequest();
        const { body } = await this.#client.describeRules(new $Slb.DescribeRulesRequest({ regionId, loadBalancerId: lb, listenerPort: l.listenerPort, listenerProtocol: l.listenerProtocol }));
        on = (body?.rules?.rule ?? []).some((r) => r.VServerGroupId === this.#vGroup && (r.listenerSync === 'off' ? r.healthCheck === 'on' : enabled));
      }
      if (on) checked.push(`${l.listenerProtocol} ${l.listenerPort}`);
    });
    return checked;
  }
}
