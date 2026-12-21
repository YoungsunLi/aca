import { existsSync, readFileSync } from 'node:fs';
import { type Config, instancesById, isInstanceId, isManaged } from './config.ts';
import { Ecs, queryServers, records, type RunResult } from './ecs.ts';
import { targetLease } from './lease.ts';
import { uploadEncrypted } from './oss.ts';
import { renderScript } from './ps.ts';

/** days：握手不上时没有证书，也就没有剩余天数 */
type CertCheck ={ instance: string; site: string; binding: string; expires: string; days?: number; name: string; thumbprint: string; status: string };
export type CertSource = { kind: 'pfx'; bytes: Buffer; password: string } | { kind: 'thumbprint'; thumbprint: string };
export type ReplaceOptions = { check?: boolean; force?: boolean; instances?: string[] };

// 剩不到 30 天就报：留出买证书、逐台换的时间
const WARN_DAYS = 30;
const CERT_LIBS = ['tls', 'certcommon'];
const ROW = /^(.+?)\t(\S+)\t(?:([0-9A-F]{40})\t(\S+)\t(-?\d+)\t(.*?)\t(True|False)|ERROR\t(.*))$/;

const certInstances = (cfg: Config) => instancesById(cfg.instances, Object.values(cfg.sites).flatMap((s) => s.instances));

function replacementServers(cfg: Config, selected?: string[]) {
  const servers = certInstances(cfg);
  if (!selected) {
    // 托管实例可能分属不同客户，服务器在筛选绑定之前就拿到了 PFX 私钥。
    if ([...servers.keys()].some(isManaged)) throw new Error('A configured site uses a managed instance. Specify the servers with --instances <IDs or aliases>. With a PFX or --from-cloud, even --check sends the private key to each selected server');
    return [...servers.values()];
  }
  for (const [id, name] of instancesById(cfg.instances, selected, '--instances')) {
    if (name !== id && isInstanceId(name)) throw new Error(`${name} looks like an instance ID but is an alias for ${id}; use an unambiguous ID or alias with --instances`);
    if (!servers.has(id)) throw new Error(`No configured site runs on ${name} (${id})`);
  }
  return selected;
}

export async function checkCerts(cfg: Config): Promise<{ checks: CertCheck[]; failures: string[] }> {
  const instances = [...certInstances(cfg).values()];
  const checks: CertCheck[] = [];
  const failures: string[] = [];
  const results = await queryServers(cfg, instances, renderScript('certs', {}, CERT_LIBS), 300);
  for (const [i, r] of results.entries()) {
    const instance = instances[i];
    if (r instanceof Error || r.status !== 'Success') {
      failures.push(`${instance}: ${r instanceof Error ? r.message : r.output.trim() || r.error}`);
      continue;
    }
    if (r.dropped) failures.push(`${instance}: Cloud Assistant truncated the output by ${r.dropped} bytes, some bindings are missing`);
    for (const m of records(r).map((line) => ROW.exec(line))) {
      if (!m) continue;
      const [, site, binding, thumbprint, expires, daysLeft, name, nameOk, error] = m;
      if (error !== undefined) {
        checks.push({ instance, site, binding, expires: '-', name: '-', thumbprint: '-', status: `handshake failed: ${error}` });
        continue;
      }
      const days = Number(daysLeft);
      const problems = [];
      if (days < 0) problems.push('expired');
      else if (days < WARN_DAYS) problems.push('expiring');
      if (nameOk === 'False') problems.push('name mismatch');
      checks.push({ instance, site, binding, expires, days, name, thumbprint, status: problems.join('; ') || 'OK' });
    }
  }
  // 最急的排在最前：握手不上的先看，再按剩余天数
  checks.sort((a, b) => (a.days ?? Number.MIN_SAFE_INTEGER) - (b.days ?? Number.MIN_SAFE_INTEGER));
  return { checks, failures };
}

export function readSource(source: string | undefined, passwordFile?: string): CertSource {
  if (!source) throw new Error('Pass a PFX file, the thumbprint of a certificate on the servers, or --from-cloud <certificate ID>');
  if (!existsSync(source)) {
    const thumbprint = source.toUpperCase();
    if (!/^[0-9A-F]{40}$/.test(thumbprint)) throw new Error(`${source} is neither a PFX file nor a certificate thumbprint`);
    return { kind: 'thumbprint', thumbprint };
  }
  // 密码从文件读，不出现在命令行和 AI Agent 的上下文里；去掉编辑器加的 BOM 和末尾换行
  const password = passwordFile ? readFileSync(passwordFile, 'utf8').replace(/^\uFEFF/, '').replace(/[\r\n]+$/, '') : '';
  return { kind: 'pfx', bytes: readFileSync(source), password };
}

// 逐台换、一台失败就停：那台服务器会自己换回旧证书，已换好的服务器不动
export async function* replaceCert(
  cfg: Config,
  source: CertSource | { kind: 'cloud'; id: string },
  { check = false, force = false, instances: selected }: ReplaceOptions,
): AsyncGenerator<[string, RunResult]> {
  const instances = replacementServers(cfg, selected);
  if (source.kind === 'cloud') {
    // 没配中转用的 bucket 就不要下载私钥。
    void cfg.oss;
    const { cloudSource } = await import('./cas.ts');
    source = await cloudSource(cfg, source.id);
  }
  // 私钥不能写进 RunCommand（执行记录里查得到命令内容），只能经 OSS 传；PFX 自带的密码常常很弱，挡不住读得到 bucket 的人。
  // aca 加密用的密钥和 PFX 密码一样随脚本走
  const pfx = source.kind === 'pfx' ? await uploadEncrypted(cfg, 'certs', source.bytes) : undefined;
  try {
    // 换证书前后各握手一遍所有绑定，绑定多、有的握手卡到超时时 300 秒不够
    const timeout = 1800;
    for (const [i, name] of instances.entries()) {
      const script = renderScript('certreplace', {
        URL: pfx ? await pfx.sign(name, 300) : '', KEY: pfx?.key ?? '',
        PASSWORD: source.kind === 'pfx' ? source.password : '', THUMBPRINT: source.kind === 'thumbprint' ? source.thumbprint : '',
        CHECK_ONLY: String(check), FORCE: String(force), TIMEOUT: String(timeout),
      }, [...CERT_LIBS, 'lock']);
      // 换到一半被 aca reboot 打断，这台服务器就换不回旧证书
      const held = check ? undefined : await targetLease(cfg, 'certs replace', { servers: [name] });
      let r: RunResult;
      try {
        r = await new Ecs(cfg, held).runPowerShell(name, script, timeout);
      } finally {
        await held?.release();
      }
      yield [name, r];
      if (r.status !== 'Success') throw new Error(`${name}: ${check ? 'check' : 'replace'} failed, ${instances.length - i - 1} remaining server(s) not processed`);
    }
  } finally {
    await pfx?.remove();
  }
}
