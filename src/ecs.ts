import { setTimeout as sleep } from 'node:timers/promises';
import $Ecs from '@alicloud/ecs20140526';
import $OpenApi from '@alicloud/openapi-client';
import { RuntimeOptions } from '@darabonba/typescript';
import { type Config, instanceId } from './config.ts';
import type { Lease } from './lease.ts';
import { collect } from './openapi.ts';

/** osType 是 windows 或 linux */
export type Instance = { id: string; name: string; status: string; os: string; osType: string; publicIp: string; privateIp: string };
export type Assistant = { online: boolean; version: string; heartbeat: string; supportSessionManager: boolean; osType: string };
/** dropped：输出超过云助手上限被丢掉的字节数 */
export type RunResult = { status: string; exitCode: number | undefined; output: string; error: string; dropped: number };

/**
 * 服务器脚本逐行输出的记录，末尾一列是这一行前面部分的长度，返回去掉这一列的行。云助手的输出超过上限时保留开头和结尾、
 * 丢掉中间，切口那一行由两截拼成，长度对不上，不收；没被截断时不核对：GBK 以外的字符换成问号后长度可能变
 */
export function records(r: RunResult): string[] {
  return r.output.split(/\r?\n/).flatMap((line) => {
    const cut = line.lastIndexOf('\t');
    return cut < 0 || (r.dropped && String(cut) !== line.slice(cut + 1)) ? [] : [line.slice(0, cut)];
  });
}

// Terminated 是在控制台点了"停止执行"
const TERMINAL_STATUS = new Set(['Success', 'Failed', 'Error', 'Timeout', 'Cancelled', 'Stopped', 'Terminated', 'Invalid', 'Aborted']);
// Windows 版云助手客户端只在系统区域是英语（美国）的服务器上把输出当 UTF-8 原样回传，别的服务器上一律按 GBK 解码，不看系统代码页。
// PS 3.0（Server 2012）脚本抛错后退出码仍为 0，trap 保证失败时非 0，aca run 的脚本也要靠它
const PS_PREAMBLE = `[Console]::OutputEncoding = [Text.Encoding]::GetEncoding((936, 65001)[(Get-WinSystemLocale).LCID -eq 1033])
trap { 'ERROR: ' + $_.Exception.Message; exit 1 }
`;
// 云助手执行记录里只有渲染后的脚本，名称写上 aca 命令行才认得出是哪条命令。
// 名称限 128 字符；有 emoji 这类 BMP 以外的字符时整条 RunCommand 被拒，先剔掉
const COMMAND_NAME = ['aca', ...process.argv.slice(2).map((a) => (/\s/.test(a) ? `"${a}"` : a))]
  .join(' ').replace(/[\uD800-\uDFFF]/g, '').replace(/\s+/g, ' ').slice(0, 128);

const MAX_COMMAND_BYTES = 24 * 1024;
export type PowerShellCommand = { commandContent: string };
export class CommandTooLong extends Error {}

/** 发布和回退在摘流量前就要知道命令发不发得出去，发时用同一份编码结果。 */
export function preparePowerShell(script: string, hint = ''): PowerShellCommand {
  const commandContent = Buffer.from(PS_PREAMBLE + script).toString('base64');
  if (commandContent.length > MAX_COMMAND_BYTES) {
    throw new CommandTooLong(`PowerShell command is ${commandContent.length} bytes after Base64 encoding; Cloud Assistant RunCommand allows at most ${MAX_COMMAND_BYTES} bytes${hint}`);
  }
  return { commandContent };
}

/** 只读、互不影响的操作几台服务器同时跑，一台台来的话时间要相加 */
export async function inParallel<T>(cfg: Config, instances: string[], run: (instance: string) => Promise<T>, limit = instances.length): Promise<T[]> {
  if (!instances.length) return [];
  // SDK 的默认凭证链第一次取凭证时被并发调用，会有调用拿到链上还没试通的那一环而报错；先取一次把链定下来
  await cfg.credential.getCredential();
  const pending = instances.entries();
  const results: T[] = [];
  await Promise.all(Array.from({ length: Math.min(limit, instances.length) }, async () => {
    for (const [i, instance] of pending) results[i] = await run(instance);
  }));
  return results;
}

// 同一个查询脚本只编码一次。限制并发以免触发同地域的 API 限流，一台查不了不耽误看别的。
export function queryServers(cfg: Config, instances: string[], script: string, timeoutSec: number): Promise<(RunResult | Error)[]> {
  const command = preparePowerShell(script);
  const ecs = new Ecs(cfg);
  return inParallel(cfg, instances, (instance) => ecs.runPowerShell(instance, command, timeoutSec).catch((e: Error) => e), 4);
}

export class Ecs {
  #client: InstanceType<typeof $Ecs.default>;
  #region: string;
  #aliases: Record<string, string>;
  #credential: Config['credential'];
  #held?: Lease;

  constructor({ region, credential, instances }: Config, held?: Lease) {
    this.#region = region;
    this.#aliases = instances;
    this.#credential = credential;
    this.#held = held;
    this.#client = new $Ecs.default(new $OpenApi.Config({ credential, endpoint: `ecs.${region}.aliyuncs.com` }));
  }

  async listInstances(): Promise<Instance[]> {
    const result: Instance[] = [];
    let nextToken: string | undefined;
    do {
      const { body } = await this.#client.describeInstances(new $Ecs.DescribeInstancesRequest({ regionId: this.#region, maxResults: 100, nextToken }));
      for (const i of body?.instances?.instance ?? []) {
        result.push({
          id: i.instanceId ?? '',
          name: i.instanceName ?? '',
          status: i.status ?? '',
          os: i.OSName ?? '',
          osType: i.OSType ?? '',
          publicIp: i.eipAddress?.ipAddress || i.publicIpAddress?.ipAddress?.[0] || '',
          privateIp: i.vpcAttributes?.privateIpAddress?.ipAddress?.[0] ?? '',
        });
      }
      nextToken = body?.nextToken || undefined;
    } while (nextToken);
    return result;
  }

  listManagedInstances() {
    return collect(async (nextToken) => {
      const { body } = await this.#client.describeManagedInstances(new $Ecs.DescribeManagedInstancesRequest({ regionId: this.#region, maxResults: 50, nextToken }));
      return { items: body?.instances, nextToken: body?.nextToken };
    });
  }

  // 查托管实例必须传 ID，否则云助手只返回 ECS 的状态。
  async assistantStatus(ids?: string[]): Promise<Map<string, Assistant>> {
    const result = new Map<string, Assistant>();
    let nextToken: string | undefined;
    do {
      const { body } = await this.#client.describeCloudAssistantStatus(new $Ecs.DescribeCloudAssistantStatusRequest({
        regionId: this.#region, instanceId: ids, maxResults: ids ? undefined : 50, nextToken,
      }));
      for (const s of body?.instanceCloudAssistantStatusSet?.instanceCloudAssistantStatus ?? []) {
        result.set(s.instanceId ?? '', {
          online: s.cloudAssistantStatus === 'true',
          version: s.cloudAssistantVersion ?? '',
          heartbeat: s.lastHeartbeatTime ?? '',
          supportSessionManager: s.supportSessionManager === true,
          osType: s.OSType ?? '',
        });
      }
      nextToken = body?.nextToken || undefined;
    } while (nextToken);
    return result;
  }

  /** 会话管理的端口转发通道，url 交给 forwardPort 接上本机端口 */
  async startTerminalSession(instance: string, port: number): Promise<string> {
    const id = instanceId(this.#aliases, instance);
    const { body } = await this.#client.startTerminalSessionWithOptions(new $Ecs.StartTerminalSessionRequest({
      regionId: this.#region, instanceId: [id], portNumber: port,
    }), new RuntimeOptions({ connectTimeout: 5000, readTimeout: 15_000 })).catch((e: Error & { code?: string }) => {
      const hint = e.code === 'InvalidOperation.SecurityGroupRuleDenied'
        ? '\nCheck that Session Manager is enabled for this account before changing any security group rules.' : '';
      throw new Error(`Could not start a Session Manager session on ${instance} (${id}): ${e.message}${hint}`, { cause: e });
    });
    if (!body?.webSocketUrl) throw new Error(`StartTerminalSession returned no WebSocket URL for ${instance} (${id})`);
    return body.webSocketUrl;
  }

  /**
   * instance 可以是实例 ID，也可以是配置里的别名。
   * 发命令前查一遍租约；凭证先取到手再交给这一次的客户端，SDK 就不会在查完之后又去刷一次：
   * 刷新要走网络、超时管不到它，命令就可能在别人接手租约之后才发出去
   */
  async runPowerShell(instance: string, script: string | PowerShellCommand, timeoutSec: number): Promise<RunResult> {
    const { commandContent } = typeof script === 'string' ? preparePowerShell(script) : script;
    const { accessKeyId, accessKeySecret, securityToken } = await this.#credential.getCredential();
    this.#held?.check();
    const client = new $Ecs.default(new $OpenApi.Config({ accessKeyId, accessKeySecret, securityToken, endpoint: `ecs.${this.#region}.aliyuncs.com` }));
    const { body } = await client.runCommand(new $Ecs.RunCommandRequest({
      regionId: this.#region,
      name: COMMAND_NAME,
      type: 'RunPowerShellScript',
      contentEncoding: 'Base64',
      commandContent,
      instanceId: [instanceId(this.#aliases, instance)],
      timeout: timeoutSec,
      // 默认超时只杀 powershell，脚本启动的进程会接着跑
      terminationMode: 'ProcessTree',
    }));
    // DescribeInvocationResults 不带执行 ID 会列出其他命令的结果。
    const invokeId = body?.invokeId?.trim();
    const unknown = 'the script may still be running on the server';
    if (!invokeId) throw new Error(`RunCommand returned no invokeId for ${instance}; ${unknown}`);
    // 云助手到时会强杀脚本并置 Timeout，本地再多等一分钟兜底，避免状态没更新时死等
    const deadline = Date.now() + (timeoutSec + 60) * 1000;
    let failures = 0;
    while (Date.now() < deadline) {
      await sleep(2000);
      let r;
      try {
        const res = await this.#client.describeInvocationResults(new $Ecs.DescribeInvocationResultsRequest({
          regionId: this.#region, invokeId, contentEncoding: 'PlainText',
        }));
        r = res.body?.invocation?.invocationResults?.invocationResult?.[0];
        failures = 0;
      } catch (e) {
        // 轮询时的网络抖动不该让一次正在进行的发布"看起来失败"，连续 5 次才放弃
        if (++failures >= 5) throw new Error(`Polling Cloud Assistant results failed 5 times in a row, invokeId=${invokeId}; ${unknown}: ${(e as Error).message}`, { cause: e });
        continue;
      }
      if (r?.invocationStatus && TERMINAL_STATUS.has(r.invocationStatus)) {
        return { status: r.invocationStatus, exitCode: r.exitCode, output: r.output ?? '', error: r.errorInfo ?? '', dropped: r.dropped ?? 0 };
      }
    }
    throw new Error(`Timed out waiting for Cloud Assistant results, invokeId=${invokeId}; ${unknown}`);
  }
}
