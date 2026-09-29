import { type Config, getTarget } from './config.ts';
import { Ecs, inParallel, type RunResult } from './ecs.ts';
import { renderScript, targetLibs } from './ps.ts';

/** 站点的状态要请求首页，卡住时最多等这么多秒：http 读响应 60 秒，跳到 https 再握手 10 秒、读 60 秒 */
export const HOME_WAIT = 130;

/** 每个站点和服务在每台服务器上一行：目标、服务器、状态、最新文件的时间、最后一条发布或回退记录；查不了的，状态是 ERROR: 原因 */
export async function overview(cfg: Config): Promise<string[][]> {
  const targets = [...Object.keys(cfg.sites), ...Object.keys(cfg.services)].map((name) => ({ name, instances: getTarget(cfg, name).instances }));
  // 一台服务器只跑一次，查完它上面所有的目标
  const here = new Map<string, string[]>();
  for (const t of targets) for (const instance of t.instances) here.set(instance, [...here.get(instance) ?? [], t.name]);
  const ecs = new Ecs(cfg);
  const instances = [...here.keys()];
  const rows = await inParallel(cfg, instances, (instance) => onServer(cfg, ecs, instance, here.get(instance)!, true));
  const byInstance = new Map(instances.map((instance, i) => [instance, rows[i]]));
  return targets.flatMap((t) => t.instances.map((instance) => [t.name, instance, ...byInstance.get(instance)![here.get(instance)!.indexOf(t.name)]]));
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
