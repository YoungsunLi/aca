import { type Config, getTarget, instanceId } from './config.ts';
import { CommandTooLong, Ecs, inParallel, type RunResult } from './ecs.ts';
import { renderScript, targetLibs } from './ps.ts';

/** 站点的状态要请求首页，卡住时最多等这么多秒：http 读响应 60 秒，跳到 https 再握手 10 秒、读 60 秒 */
export const HOME_WAIT = 130;

/** 每个站点和服务在每台服务器上一行：目标、服务器、状态、最新文件的时间、最后一条发布或回退记录；查不了的，状态是 ERROR: 原因 */
export async function overview(cfg: Config): Promise<string[][]> {
  // 同一台服务器只查一次，输出保留各目标配置的名字和顺序。
  const rows = [...Object.keys(cfg.sites), ...Object.keys(cfg.services)].flatMap((name) =>
    getTarget(cfg, name).instances.map((instance) => [name, instance]));
  const groups = new Map<string, string[][]>();
  for (const row of rows) {
    const id = instanceId(cfg.instances, row[1]);
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  const ecs = new Ecs(cfg);
  await inParallel(cfg, [...groups.keys()], async (id) => {
    const group = groups.get(id)!;
    const states = await onServer(cfg, ecs, group[0][1], group.map(([name]) => name), true);
    for (const [i, row] of group.entries()) row.push(...states[i]);
  });
  return rows;
}

/** 一台服务器上这些目标各一行：状态、最新文件的时间、最后一条发布或回退记录；files 为 false 时后两列是 - */
export async function onServer(cfg: Config, ecs: Ecs, instance: string, names: string[], files: boolean): Promise<string[][]> {
  // 服务带上目录，脚本靠它分辨站点和服务
  const lines = names.map((name) => {
    const target = getTarget(cfg, name);
    return target.kind === 'service' ? `${name}\t${target.dir}` : name;
  });
  const sites = names.filter((name) => Object.hasOwn(cfg.sites, name)).length;
  // 一台服务器查不了（比如关着机）不耽误看别的
  const r = await ecs.runPowerShell(instance, renderScript('overview', { TARGETS: lines.join('\n'), FILES: String(files) }, [...targetLibs(cfg, ...names), 'inspect', 'newest', 'tls', 'state']), 300 + HOME_WAIT * sites).catch((e: Error) => e);
  // 合并同一台服务器的目标后，命令或输出可能超过云助手上限。
  if (names.length > 1 && (r instanceof Error ? r instanceof CommandTooLong : r.status === 'Success' && r.dropped)) {
    const mid = Math.floor(names.length / 2);
    const first = await onServer(cfg, ecs, instance, names.slice(0, mid), files);
    return first.concat(await onServer(cfg, ecs, instance, names.slice(mid), files));
  }
  const row = lookup(r);
  return names.map((_, i) => row(i));
}

function lookup(r: RunResult | Error): (index: number) => string[] {
  const failed = (error: string) => () => [error, '-', '-'];
  if (r instanceof Error) return failed(`ERROR: ${r.message.split('\n')[0]}`);
  if (r.status !== 'Success') return failed(`ERROR: [${r.status}] ${r.error}`.trimEnd());
  // 截断处可能落在哪一行中间，哪一行都信不过
  if (r.dropped) return failed(`ERROR: Cloud Assistant truncated the output by ${r.dropped} bytes`);
  const rows = new Map(r.output.split(/\r?\n/).filter(Boolean).map((row) => {
    const [index, ...rest] = row.split('\t');
    return [index, rest];
  }));
  return (index) => {
    const [state, newest, last] = rows.get(String(index)) ?? ['ERROR: the server printed no line for it'];
    return [state, newest || '-', last || '-'];
  };
}
