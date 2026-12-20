import { setTimeout as sleep } from 'node:timers/promises';
import $OpenApi from '@alicloud/openapi-client';
import type { Config } from './config.ts';
import type { Lease } from './lease.ts';

// SetBackendServers 实测要两三秒才返回，SDK 默认 3 秒没收到数据就报超时（报的是 ConnectTimeout），这时权重多半已经改了
export const TIMEOUTS = { connectTimeout: 30_000, readTimeout: 30_000 };

// 翻页和摘出服务器后的复查都占同一份接口配额，只限并发数仍可能触发限流。
export function listenerChecks(count: number, windowMs: number) {
  const starts: number[] = [];
  return async <T>(listeners: T[], check: (listener: T, beforeRequest: () => Promise<void>) => Promise<void>) => {
    const controller = new AbortController();
    const { signal } = controller;
    async function beforeRequest() {
      signal.throwIfAborted();
      while (starts.length === count) {
        const wait = starts[0] + windowMs - performance.now();
        if (wait > 0) await sleep(Math.ceil(wait), undefined, { signal });
        else starts.shift();
      }
      starts.push(performance.now());
    }

    const batch = 5;
    try {
      for (let i = 0; i < listeners.length; i += batch) {
        await Promise.all(listeners.slice(i, i + batch).map((l) => check(l, beforeRequest)));
      }
    } finally {
      // 复查失败时 aca 要立即放回服务器，其他监听没必要再等配额或翻页。
      controller.abort();
    }
  };
}

export async function collect<T>(page: (nextToken: string | undefined) => Promise<{ items?: T[]; nextToken?: string }>): Promise<T[]> {
  const all: T[] = [];
  let nextToken: string | undefined;
  do {
    const r = await page(nextToken);
    all.push(...r.items ?? []);
    nextToken = r.nextToken || undefined;
  } while (nextToken);
  return all;
}

/**
 * 改动前查一遍租约：takeOut 等别的服务器接流量最多要等 5 分钟，足够把租约等没。
 * 凭证先取到手、再交给这一次的客户端，SDK 就不会在查完租约之后又去刷一次：刷新要走网络，连接、读取超时管不到它，会把租约剩下的余量耗掉
 */
export async function leasedCredentials(credential: Config['credential'], held: Lease | undefined) {
  const { accessKeyId, accessKeySecret, securityToken } = await credential.getCredential();
  held?.check();
  return { accessKeyId, accessKeySecret, securityToken };
}

export async function leasedConfig({ credential, region }: Config, held: Lease | undefined): Promise<$OpenApi.Config> {
  return new $OpenApi.Config({ ...await leasedCredentials(credential, held), regionId: region, ...TIMEOUTS });
}
