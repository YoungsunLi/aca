import { randomBytes } from 'node:crypto';
import { hostname, userInfo } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { type Config, getTarget, instanceId, lbRef } from './config.ts';
import { list, readJson, remove, upload } from './oss.ts';

/** 别人超过这么久没见着续约就把租约抢走 */
const TTL = 180_000;
/** 自己只信到这里，比 TTL 短：OSS 的对象时间只精确到秒，差额还要盖住一次云 API 调用（SLB 客户端连接、读取各 30 秒） */
const OWNED = 115_000;
const RENEW = 30_000;
/** 租约对象只有几百字节，写不动就赶紧失败等下一拍重试，别把 release 挂在那里 */
const WRITE = 20_000;
/** 早就没人续的对象顺手删掉：只靠 TTL 过滤，攒多了会把还活着的那条挤到列举的下一页 */
const STALE = 3_600_000;
/** 两个 aca 同时开跑会互相看见、一起退回重试，这是重试的时限 */
const RETRY = 30_000;

/** shared：共享的持有者之间互不冲突 */
type Holder = { by: string; host: string; what: string; since: string; held: boolean; shared: boolean };
type Stamp = { mono: number; wall: number };
const stamp = (): Stamp => ({ mono: performance.now(), wall: Date.now() });
// 两种钟取大的那个：时钟被往回调会让 Date.now() 算少，休眠的时间不计进 performance.now()，两种都会让自己以为租约还有效
const since = (s: Stamp) => Math.max(performance.now() - s.mono, Date.now() - s.wall);
/** check：续不上租约时抛错。每动一台服务器前调一次，别在接手的那个 aca 手底下接着改 */
export type Lease = { check(): void; release(): Promise<void> };

/**
 * 发布、回退整轮持有；站点配了负载均衡的连它的服务器组一起持有，同一个组里别的站点得排队。
 * 重启服务器要停它上面的每个目标，names 是这些目标，共用的站点、服务器组只占一次。
 * 服务器另有租约：发布、回退、换证书共享它们要动的服务器（servers），互不妨碍；重启独占（restart），和它们都互斥。
 * 站点的租约挡不住别的配置在这台服务器上发的站点，证书绑定也不归哪个站点；重启脚本退出时服务器本机的锁就放了，到真正关机前还有几秒
 */
export async function targetLease(cfg: Config, what: string, { names = [], servers = [], restart }: { names?: string[]; servers?: string[]; restart?: string }): Promise<Lease> {
  // 先服务器、再站点、再应用、最后服务器组，顺序固定：两个 aca 各拿到一个再互等就是死锁
  // 统一小写：IIS 站点名和服务名都不分大小写，两份配置写成 App 和 app 就会各拿各的租约
  const targets = names.map((name) => ({ name, target: getTarget(cfg, name) }));
  // 按实例 ID 占：别名和 ID 指的是同一台
  const server = (instance: string) => `server/${instanceId(cfg.instances, instance)}`;
  const shared = new Set(servers.map(server));
  const scopes = new Set([
    ...restart ? [server(restart)] : [],
    ...shared,
    ...targets.flatMap(({ name, target }) => {
      // 停站点会连带停掉站点下的应用，发应用时连站点一起占着
      const site = name.split('/')[0];
      return [...target.kind === 'site' && site !== name ? [`site/${encodeURIComponent(site.toLowerCase())}`] : [], `${target.kind}/${encodeURIComponent(name.toLowerCase())}`];
    }),
    ...targets.flatMap(({ target }) => (target.kind === 'site' && lbRef(target)?.scope) || []),
  ]);
  const held: Lease[] = [];
  try {
    for (const scope of scopes) held.push(await acquire(cfg, scope, what, shared.has(scope)));
  } catch (e) {
    await release(held);
    throw e;
  }
  return {
    check: () => { for (const l of held) l.check(); },
    release: () => release(held),
  };
}

const release = async (held: Lease[]) => { await Promise.all(held.map((l) => l.release())); };

async function acquire(cfg: Config, scope: string, what: string, shared: boolean): Promise<Lease> {
  const prefix = `${cfg.oss.prefix ?? ''}lease/${cfg.region}/${scope}/`;
  const me: Holder = { by: userInfo().username, host: hostname(), what, since: new Date().toISOString(), held: false, shared };
  const started = stamp();
  for (;;) {
    // 每次重试换一个名字，才能认出缓存里上次的列表
    const key = prefix + randomBytes(8).toString('hex');
    // 自己那条从这一刻起在别人眼里开始变旧
    const claimedAt = stamp();
    let other: Holder | undefined;
    try {
      await write(cfg, key, me);
      other = await liveOther(cfg, prefix, key, shared);
      if (!other) {
        // 标成 held，后来的人看到就直接报错；看到没标的才知道是撞在同一刻、该退回重试
        const mine = { ...me, held: true };
        // 续约从这次写算起：对象在 OSS 上的时间是它盖的，从 claimedAt 算会把抢租约花掉的时间也算进去
        const wroteAt = stamp();
        await write(cfg, key, mine);
        // 两次写加起来超过了失效时限，自己那条在别人眼里已经过期，可能已被接手
        if (since(claimedAt) > OWNED) throw new Error(`${scope}: taking the lease took more than ${OWNED / 1000} seconds, by which time another aca could have taken it; try again`);
        return renewing(cfg, scope, key, mine, wroteAt);
      }
    } catch (e) {
      // 自己那条留着，下一次重试会被自己挡在外面；写报错时对象也可能已经落地
      await remove(cfg, key, undefined).catch(() => {});
      throw e;
    }
    await remove(cfg, key, undefined);
    const who = `${other.by}@${other.host}`;
    if (other.held) throw new Error(`${scope} is held by ${who} since ${other.since} (${other.what}); wait for it to finish, or, if that machine is gone, ${TTL / 1000} seconds after its last renewal`);
    if (since(started) > RETRY) throw new Error(`${scope}: aca on ${who} started at the same moment and neither took the lease within ${RETRY / 1000} seconds; try again`);
    await sleep(1000 + Math.random() * 3000);
  }
}

// 写下自己那条，列一遍，只有自己一条还活着才算拿到：并发的两个都会看到对方、都退回去，
// 所以不靠两台机器的时钟对齐，也不靠 x-oss-forbid-overwrite（bucket 开了版本控制它就失效）
async function liveOther(cfg: Config, prefix: string, key: string, shared: boolean): Promise<Holder | undefined> {
  const objects = await list(cfg, prefix);
  if (!objects.some((o) => o.name === key)) throw new Error(`OSS listing for ${prefix} is missing the lease just written; make sure requests go directly to OSS without caching`);
  const live: string[] = [];
  for (const o of objects) {
    if (o.name === key) continue;
    if (o.age < TTL) live.push(o.name);
    else if (o.age > STALE) await remove(cfg, o.name, undefined);
  }
  let first: Holder | undefined;
  for (const name of live) {
    // 读的时候已经不在，说明刚放掉，等于没这条
    const holder = await readJson<Holder>(cfg, name);
    if (!holder || (shared && holder.shared)) continue;
    // 真正占着的那条优先报给用户，同时开跑的那条只说明该退回重试
    if (holder.held) return holder;
    first ??= holder;
  }
  return first;
}

function renewing(cfg: Config, scope: string, key: string, me: Holder, wroteAt: Stamp): Lease {
  let renewedAt = wroteAt;
  let lost = false;
  let renewal = Promise.resolve();
  let inFlight = false;
  // 过期是终局：写得慢的那次续约落地时别人可能已经接手，不能靠它把自己救回来
  const expired = () => lost || since(renewedAt) > OWNED;
  const timer = setInterval(() => {
    // 上一次还没落地就跳过这一拍：两次续约重叠时，先发的那次可能在 release 删掉对象之后才写回去。
    // 过了失效时限也不再续：这时别人可能已经拿走，再写回去就是两个都活着的持有者
    if (inFlight || expired()) return;
    inFlight = true;
    // 算起点取发请求的时刻，不是收到响应的：别人是从 OSS 落盘那一刻算这个对象的岁数
    const at = stamp();
    renewal = write(cfg, key, me)
      .then(() => { if (expired()) lost = true; else renewedAt = at; })
      .catch((e: Error) => console.error(`WARN: could not renew the lease on ${scope}: ${e.message}`))
      .finally(() => { inFlight = false; });
  }, RENEW);
  timer.unref();
  return {
    check: () => {
      if (expired()) throw new Error(`The lease on ${scope} could not be renewed for over ${OWNED / 1000} seconds and has expired; another aca may have taken it, so this run stops here`);
    },
    release: async () => {
      clearInterval(timer);
      // 等在路上的那次续约落完，否则它会把刚删掉的对象写回去
      await renewal;
      // 放不掉就等它过期，别盖掉调用方真正的错误
      await remove(cfg, key, undefined).catch((e: Error) => console.error(`WARN: could not release the lease ${key}: ${e.message}; it expires in ${TTL / 1000} seconds`));
    },
  };
}

const write = async (cfg: Config, key: string, holder: Holder) => { await upload(cfg, Buffer.from(JSON.stringify(holder)), key, WRITE); };
