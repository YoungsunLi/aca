#!/usr/bin/env node
import { cpSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import type { ReplaceOptions } from './certs.ts';
import { getSite, getTarget, loadConfig, relativePath, targetVars } from './config.ts';
import type { DeployOptions } from './deploy.ts';
import type { Assistant, RunResult } from './ecs.ts';
import type { LogOptions, Tail } from './logs.ts';
import { renderBare, renderScript, stateLibs } from './ps.ts';
import type { Saved } from './pull.ts';
import type { RdpOptions } from './rdp.ts';

type InventoryOptions = { managed?: boolean };

const program = new Command('aca').description('Run PowerShell, open a remote desktop, and deploy or roll back IIS sites and Windows services on Windows ECS and Cloud Assistant managed instances')
  .version(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);

program.command('instances').description('List ECS instances in the configured region with their Cloud Assistant status')
  .option('--managed', 'list Cloud Assistant managed instances instead of ECS instances')
  .action(async ({ managed }: InventoryOptions) => {
    const { Ecs } = await import('./ecs.ts');
    const cfg = loadConfig();
    const ecs = new Ecs(cfg);
    if (managed) {
      const list = await ecs.listManagedInstances();
      console.log('InstanceId\tName\tHostname\tOS\tCloudAssistant\tAgentVersion');
      for (const { instanceId, instanceName, hostname, osVersion, osType, connected, agentVersion } of list) {
        const status = connected === undefined ? '-' : connected ? 'online' : 'offline';
        console.log([instanceId, instanceName, hostname, osVersion || osType, status, agentVersion].join('\t'));
      }
      return;
    }
    await cfg.credential.getCredential();
    let [list, assistant] = await Promise.all([ecs.listInstances(), ecs.assistantStatus().catch((e: Error) => e)]);
    // 这一列另要 ecs:DescribeCloudAssistantStatus，AccessKey 没给它时照样列出实例
    if (assistant instanceof Error) {
      console.error(`WARN: could not read the Cloud Assistant status, which needs ecs:DescribeCloudAssistantStatus: ${assistant.message.split('\n')[0]}`);
      assistant = new Map<string, Assistant>();
    }
    console.log(['InstanceId', 'Status', 'PublicIp', 'PrivateIp', 'Name', 'OS', 'CloudAssistant'].join('\t'));
    for (const i of list) {
      const a = assistant.get(i.id);
      console.log([i.id, i.status, i.publicIp || '-', i.privateIp || '-', i.name, i.os, a ? (a.online ? a.version : `offline since ${a.heartbeat || '?'}`) : '-'].join('\t'));
    }
  });

program.command('discover [instances...]').description('List IIS sites and Windows services (excluding services under Windows, Program Files and ProgramData). Pass instance IDs or aliases, or omit them for all running Windows ECS instances in the region. Print draft config entries for unconfigured running sites and enabled services')
  .option('--managed', 'query all online Windows managed instances instead of ECS instances; omit instance IDs and aliases')
  .action(async (names: string[], { managed }: InventoryOptions) => {
    const { discover, printDiscovery } = await import('./discover.ts');
    if (!printDiscovery(await discover(loadConfig(), names, managed))) process.exitCode = 1;
  });

program.command('sites').description('List configured sites with their project, publish directory on this machine and instances').action(() => {
  const { sites } = loadConfig();
  console.log(['Site', 'Project', 'Publish', 'Instances', 'Note'].join('\t'));
  for (const [name, s] of Object.entries(sites)) {
    console.log([name, s.project ?? '-', s.publish ?? '-', s.instances.join(','), s.note ?? ''].join('\t'));
  }
});

program.command('services').description('List configured Windows services with their project, publish directory on this machine, directory on the servers and instances').action(() => {
  const { services } = loadConfig();
  console.log(['Service', 'Project', 'Publish', 'Directory', 'Instances', 'Note'].join('\t'));
  for (const [name, s] of Object.entries(services)) {
    console.log([name, s.project ?? '-', s.publish ?? '-', s.dir, s.instances.join(','), s.note ?? ''].join('\t'));
  }
});

program.command('run <instance> [script]').description('Run PowerShell on a server (instance ID or alias from the config) and wait for its output')
  .option('--file <path>', 'read the script from a UTF-8 file instead: on the command line, the local shell may rewrite its $, quotes and line breaks')
  .option('-t, --timeout <sec>', 'seconds before Cloud Assistant kills the script and the processes it started', '300')
  .option('-o, --output <file>', 'save what the script outputs to this new local file through OSS instead of printing it, free of the Cloud Assistant output limit; errors, warnings and Write-Host still print')
  .action(async (instance: string, inline: string | undefined, opts: { file?: string; timeout: string; output?: string }) => {
    const timeout = Number(opts.timeout);
    if (!Number.isInteger(timeout) || timeout <= 0) throw new Error(`--timeout must be a positive integer of seconds, got "${opts.timeout}"`);
    if ((inline === undefined) === (opts.file === undefined)) throw new Error('Give the script either as an argument or with --file');
    const script = inline ?? readUtf8(opts.file!);
    assertGbk(script);
    const cfg = loadConfig();
    // 放进子作用域：否则前缀里兜底的 trap 会抢在用户自己的 trap 之前接住异常
    if (opts.output) {
      const { save } = await import('./pull.ts');
      reportSaved(await save(cfg, instance, opts.output, 'run', timeout, (vars) => `$acaScript = {\n${script}\n}\n${renderBare('output', vars, ['upload'])}`));
    } else {
      const { Ecs } = await import('./ecs.ts');
      report(await new Ecs(cfg).runPowerShell(instance, `& {\n${script}\n}`, timeout), '; if the script only reads, run it again with --output <file> to save all of it');
    }
  });

program.command('rdp <instance>').description('Open a remote desktop to a Windows ECS or managed instance by ID or alias. Session Manager needs no public IP or public access to port 3389. On Windows, aca starts mstsc; closing it ends the session. Elsewhere, aca prints a local address for your RDP client')
  .option('--no-launch', 'only open the tunnel and print the local address; connect with any RDP client, press Ctrl+C to end')
  .option('--resolution <size>', 'remote desktop size when aca starts mstsc, WIDTHxHEIGHT like 1280x720; mstsc uses its own setting when omitted')
  .action(async (instance: string, opts: RdpOptions) => {
    const { rdp } = await import('./rdp.ts');
    await rdp(loadConfig(), instance, opts);
  });

program.command('pull <instance> <file> [local]').description('Copy a file from a server (instance ID or alias from the config) to this machine through OSS, free of the Cloud Assistant output limit; local defaults to the current directory, and an existing local file is never overwritten')
  .action(async (instance: string, file: string, local = '.') => {
    const { pull } = await import('./pull.ts');
    reportSaved(await pull(loadConfig(), instance, file, local));
  });

program.command('push <instance> <file> <path>').description('Copy a file from this machine to a server (instance ID or alias from the config) through OSS, free of the Cloud Assistant script limit; path is an absolute path on the server, an existing directory takes the file under its own name, and an existing file is never overwritten')
  .action(async (instance: string, file: string, path: string) => {
    const { push } = await import('./pull.ts');
    report(await push(loadConfig(), instance, file, path));
  });

tailOptions(program.command('logs <site>').description('Print the IIS log of a site from each of its servers: the latest lines, or the latest lines in a time range; times in the log are UTC'), 'lines')
  .option('--httperr', 'read the lines of the site in the HTTP.sys error log instead: requests that never reached IIS, answered with an error or dropped by HTTP.sys itself, such as the 503s after the app pool stops; needs --since')
  .action(async (site: string, opts: LogOptions) => {
    const { readLogs } = await import('./logs.ts');
    printTail(await readLogs(loadConfig(), site, opts));
  });

tailOptions(program.command('events <target>').description('Print the Windows events about a site or service from each of its servers: app pool crashes, recycles and rapid-fail stops, ASP.NET and ASP.NET Core errors, service stops, crashes and startup failures; the latest events, or the latest in a time range; times are the server\'s local time'), 'events')
  .action(async (name: string, opts: LogOptions) => {
    const { readEvents } = await import('./logs.ts');
    printTail(await readEvents(loadConfig(), name, opts));
  });

program.command('deploy <target> [path]').description('Deploy a directory or zip to a configured IIS site or Windows service: pre-check every server, then deploy one server at a time; path defaults to its publish directory')
  .option('-c, --check', 'pre-check without stopping the site or service: every server downloads the whole package, including excluded files, and lists files to overwrite and add')
  .option('-m, --message <text>', 'note for the deploy log on the server, e.g. the commit range or branch')
  .option('-f, --force', 'deploy even if the package has files older than those on the server, assembly references that would fail to load, or needs a runtime the server lacks')
  .option('--skip-stage', 'do not require the package to be the latest deploy on the stage site')
  .option('--from-stage', 'deploy the package the stage site last deployed, straight from OSS, instead of a local directory or zip')
  .action(async (name: string, path: string | undefined, opts: DeployOptions) => {
    // 说明会原样写成服务器发布记录的一行，含换行就能伪造出别的记录行
    if (/[\r\n]/.test(opts.message ?? '')) throw new Error('-m must be a single line');
    const { deploy } = await import('./deploy.ts');
    await reportEach(deploy(loadConfig(), name, path, opts));
  });

program.command('status [target]').description('Show what each server is running: the state of the site or service, newest file time and the last 5 deploy/rollback log entries; without a target, one line for every configured site and service on each of its servers, with its state, newest file time and last log entry')
  .action(async (name: string | undefined) => {
    const cfg = loadConfig();
    const { HOME_WAIT, overview } = await import('./overview.ts');
    if (!name) {
      const rows = await overview(cfg);
      console.log(['Target', 'Instance', 'State', 'Newest file', 'Last deploy/rollback'].join('\t'));
      for (const row of rows) console.log(row.join('\t'));
      if (rows.some(([, , state]) => state.startsWith('ERROR: '))) process.exitCode = 1;
      return;
    }
    const target = getTarget(cfg, name);
    const script = renderScript('status', targetVars(name, target), stateLibs(cfg, name));
    const { instances } = target;
    const { queryServers } = await import('./ecs.ts');
    const results = await queryServers(cfg, instances, script, 120 + HOME_WAIT);
    for (const [i, result] of results.entries()) {
      const instance = instances[i];
      if (result instanceof Error) {
        console.error(`${instance}: ${result.message}`);
        process.exitCode = 1;
      } else {
        console.log(`== ${instance}`);
        report(result);
      }
    }
  });

program.command('diff <target> [path]').description('Compare the files of a site or service across its servers by content hash and list the ones that differ; path narrows the comparison to one directory or file under it; exits non-zero if any differ')
  .action(async (name: string, path: string | undefined) => {
    const sub = path ? relativePath(path) : '';
    if (path && !sub) throw new Error(`"${path}" is not a relative path inside the directory of ${name}`);
    const { diff, printDiff } = await import('./diff.ts');
    if (!printDiff(await diff(loadConfig(), name, sub))) process.exitCode = 1;
  });

const certs = program.command('certs').description('Show the certificate each HTTPS binding of the running sites serves on every server of the configured sites, most urgent first; exits non-zero if one is expired, expires within 30 days, does not match its host name or fails the handshake')
  .action(async () => {
    const { checkCerts } = await import('./certs.ts');
    const { checks, failures } = await checkCerts(loadConfig());
    console.log(['Instance', 'Site', 'Binding', 'Expires', 'Days', 'Certificate', 'Thumbprint', 'Status'].join('\t'));
    for (const c of checks) console.log([c.instance, c.site, c.binding, c.expires, c.days ?? '-', c.name, c.thumbprint, c.status].join('\t'));
    for (const f of failures) console.error(f);
    if (failures.length || checks.some((c) => c.status !== 'OK')) process.exitCode = 1;
  });

certs.command('cloud').description('List the unexpired certificates in Certificate Management Service, the soonest to expire first; their IDs are what --from-cloud takes')
  .action(async () => {
    const { listCloudCerts } = await import('./cas.ts');
    const list = await listCloudCerts(loadConfig());
    console.log(['CertificateId', 'Name', 'Certificate', 'Expires', 'Days', 'Status'].join('\t'));
    for (const c of list) console.log([c.id, c.name, c.common, c.expires, c.days, c.status].join('\t'));
  });

certs.command('replace [source]').description('Replace certificates with the same subject name on all HTTPS bindings of the selected servers. Pass a PFX file or the thumbprint of an installed certificate. With a PFX or --from-cloud, even --check sends the private key to every selected server')
  .usage('[source] [options]')
  .option('--instances <instances...>', 'only these servers of configured sites, by ID or alias. Required if any site uses a managed instance; otherwise defaults to all site servers')
  .option('--from-cloud <id>', 'certificate ID from aca certs cloud: aca downloads its PEM and builds the PFX on this machine instead')
  .option('--password-file <file>', 'file holding the PFX password')
  .option('-c, --check', 'only list the bindings each server would switch')
  .option('-f, --force', 'switch even if the source certificate does not expire later than the one it replaces')
  .action(async (source: string | undefined, opts: ReplaceOptions & { fromCloud?: string; passwordFile?: string }) => {
    const { fromCloud, passwordFile } = opts;
    if (fromCloud && (source || passwordFile)) throw new Error('--from-cloud takes no source and no --password-file: aca builds the PFX itself, with a password of its own');
    const cfg = loadConfig();
    const { readSource, replaceCert } = await import('./certs.ts');
    const cert = fromCloud ? { kind: 'cloud' as const, id: fromCloud } : readSource(source, passwordFile);
    await reportEach(replaceCert(cfg, cert, opts));
  });

program.command('rollback <target> [deploy]').description('Roll back a deploy of a site or service together with every deploy after it, the latest deploy by default: restore the files they overwrote and delete the files they added; deploy is a deploy ID from --check')
  .option('-c, --check', 'only list the backups each server has, their size, and which of them would be rolled back')
  .action(async (name: string, deployId: string | undefined, opts: { check?: boolean }) => {
    const cfg = loadConfig();
    const { planRollback, printPlan, rollback } = await import('./rollback.ts');
    if (opts.check) printPlan(await planRollback(cfg, name, deployId));
    else await reportEach(rollback(cfg, name, deployId));
  });

const lb = program.command('lb <site>').description('Show the weight of each server of the site in the server group of its load balancer')
  .action(async (site: string) => {
    const cfg = loadConfig();
    const { siteLb } = await import('./lb.ts');
    await siteLb(cfg, site).check(getSite(cfg, site).instances);
  });

lb.command('restore <site> <instance>').description('Put a server back into the load balancer of the site with the weight aca recorded on this machine when taking it out, or with --weight')
  .option('--weight <n>', 'weight from 1 to 100, for a server aca has no record of')
  .action(async (site: string, instance: string, opts: { weight?: string }) => {
    const { isWeight, siteLb } = await import('./lb.ts');
    const { targetLease } = await import('./lease.ts');
    const weight = opts.weight === undefined ? undefined : Number(opts.weight);
    if (weight !== undefined && !isWeight(weight)) throw new Error(`--weight must be an integer from 1 to 100, got "${opts.weight}"`);
    const cfg = loadConfig();
    // 占着和发布同一份租约：正发着的那台服务器停着站，放回去就会把请求转给它
    const held = await targetLease(cfg, `lb restore ${site} ${instance}`, { names: [site], servers: [instance] });
    try {
      await siteLb(cfg, site, held).restore(instance, weight);
    } finally {
      await held.release();
    }
  });

program.command('reboot <instances...>').description('Restart servers (instance IDs or aliases from the config) in the order given, each once the one before is back: aca takes the server out of the load balancers of the configured sites on it, if any, restarts it, and puts it back once the configured sites and services on it are back up and Windows has finished installing updates; a server that is not stops the run, and stays out of the load balancers it was taken out of')
  .option('-c, --check', 'restart nothing; only list the sites and services aca would check on each server, with their state now, and the server\'s weight in the server groups it would be taken out of')
  .action(async (names: string[], opts: { check?: boolean }) => {
    const { reboot } = await import('./reboot.ts');
    await reboot(loadConfig(), names, opts.check ?? false);
  });

program.command('skill').description('Agent Skill that lets Claude Code, Codex and other AI agents use aca')
  .command('install').description('Install or update the skill in ~/.claude/skills (Claude Code) and ~/.agents/skills (Codex); run again after upgrading aca')
  .action(() => {
    for (const agentDir of ['.claude', '.agents']) {
      const dst = join(homedir(), agentDir, 'skills', 'aca');
      // 先删再拷，旧版多出来的文件不留；npx skills 装的是链接，rmSync 删的是链接本身
      rmSync(dst, { recursive: true, force: true });
      cpSync(new URL('../.claude/skills/aca', import.meta.url), dst, { recursive: true });
      console.log(`Installed ${dst}`);
    }
  });

// 不是 UTF-8 的文件照常解码会把中文悄悄换成替换字符，比如 Windows PowerShell 5.1 的 Set-Content 默认写 ANSI
function readUtf8(file: string): string {
  const bytes = readFileSync(file);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (e) {
    throw new Error(`${file} is not UTF-8 text`, { cause: e });
  }
}

// 系统区域不是英语（美国）的服务器上，云助手客户端把脚本转成 GBK，有一个字符转不了就执行空脚本、照样报成功。
// GBK 有哪些字符用本机的解码表反推，它比客户端的表多出私用区和十几个很少用的字符，只在这些字符上会漏拦
function assertGbk(script: string) {
  if (/^[\x00-\x7f]*$/.test(script)) return;
  const bytes: number[] = [];
  for (let lead = 0x81; lead <= 0xfe; lead++) for (let trail = 0x40; trail <= 0xfe; trail++) if (trail !== 0x7f) bytes.push(lead, trail);
  const gbk = new Set(new TextDecoder('gbk').decode(new Uint8Array(bytes)));
  gbk.delete('\ufffd');
  for (const [i, line] of script.split('\n').entries()) {
    const c = [...line].find((ch) => ch > '\x7f' && !gbk.has(ch));
    if (!c) continue;
    const hex = c.codePointAt(0)!.toString(16).toUpperCase();
    throw new Error(`Line ${i + 1} of the script has "${c}" (U+${hex.padStart(4, '0')}), which is not in GBK: on servers whose system locale is not English (United States), Cloud Assistant converts the script to GBK and runs an empty script when a character does not convert. Write it as [char]::ConvertFromUtf32(0x${hex})`);
  }
}

function tailOptions(cmd: Command, unit: string): Command {
  return cmd.option(`-n, --tail <${unit}>`, `${unit} to show from each server`, '20')
    .option('--since <time>', 'start of the time range: a local time like "2026-09-21 10:00", or a duration back from now like 30m, 2h, 1d')
    .option('--until <time>', 'end of the time range, in the same forms as --since');
}

function printTail(results: Tail) {
  for (const { instance, result, lines } of results) {
    console.log(`== ${instance}`);
    report(result);
    if (lines) console.log(lines.trimEnd());
  }
}

async function reportEach(results: AsyncIterable<[string, RunResult]>) {
  for await (const [name, r] of results) {
    console.log(`== ${name}`);
    report(r);
  }
}

function report(r: RunResult, hint = '') {
  // 写在输出前面：输出被转存进文件再解析时，只看开头几行的人也看得到
  if (r.dropped) console.error(`[output exceeded the Cloud Assistant limit, ${r.dropped} bytes dropped from the middle${hint}]`);
  if (r.output) console.log(r.output.trimEnd());
  if (r.status !== 'Success') {
    console.error(`[${r.status}] exitCode=${r.exitCode ?? '?'} ${r.error}`.trimEnd());
    process.exitCode = r.exitCode || 1;
  }
}

function reportSaved({ result, saved }: Saved) {
  report(result);
  if (saved) console.log(`Saved ${saved}`);
}

// 不用 process.exit：被管道接走时它会丢掉还没写完的 stdout
program.parseAsync().catch((e: Error) => {
  console.error(e.message);
  process.exitCode = 1;
});
