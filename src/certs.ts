import { existsSync, readFileSync } from 'node:fs';
import { type Config, instancesById } from './config.ts';
import { Ecs, inParallel, preparePowerShell, records, type RunResult } from './ecs.ts';
import { targetLease } from './lease.ts';
import { uploadEncrypted } from './oss.ts';
import { renderScript } from './ps.ts';

/** days：握手不上时没有证书，也就没有剩余天数 */
type CertCheck ={ instance: string; site: string; binding: string; expires: string; days?: number; name: string; thumbprint: string; status: string };
export type CertSource = { kind: 'pfx'; bytes: Buffer; password: string } | { kind: 'thumbprint'; thumbprint: string };
export type ReplaceOptions = { check?: boolean; force?: boolean };

// 剩不到 30 天就报：留出买证书、逐台换的时间
const WARN_DAYS = 30;
const ROW = /^(.+?)\t(\S+)\t(?:([0-9A-F]{40})\t(\S+)\t(-?\d+)\t(.*?)\t(True|False)|ERROR\t(.*))$/;

// 查和换都覆盖登记站点所在服务器上的所有站点：没登记的站点一样在用这些证书
const certInstances = (cfg: Config) => [...instancesById(cfg.instances, Object.values(cfg.sites).flatMap((s) => s.instances)).values()];

export async function checkCerts(cfg: Config): Promise<{ checks: CertCheck[]; failures: string[] }> {
  const instances = certInstances(cfg);
  const checks: CertCheck[] = [];
  const failures: string[] = [];
  if (!instances.length) return { checks, failures };

  const ecs = new Ecs(cfg);
  const script = preparePowerShell(renderScript('certs', {}, ['tls', 'certcommon']));
  // 一次向所有服务器发 RunCommand 容易触发同地域的 API 限流
  const results = await inParallel(cfg, instances, (instance) => ecs.runPowerShell(instance, script, 300).catch((e: Error) => e), 4);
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
export async function* replaceCert(cfg: Config, source: CertSource, { check = false, force = false }: ReplaceOptions): AsyncGenerator<[string, RunResult]> {
  // 私钥不能写进 RunCommand（执行记录里查得到命令内容），只能经 OSS 传；PFX 自带的密码常常很弱，挡不住读得到 bucket 的人。
  // aca 加密用的密钥和 PFX 密码一样随脚本走
  const pfx = source.kind === 'pfx' ? await uploadEncrypted(cfg, 'certs', source.bytes) : undefined;
  try {
    const instances = certInstances(cfg);
    // 换证书前后各握手一遍所有绑定，绑定多、有的握手卡到超时时 300 秒不够
    const timeout = 1800;
    for (const [i, name] of instances.entries()) {
      const script = renderScript('certreplace', {
        URL: pfx ? await pfx.sign(300) : '', KEY: pfx?.key ?? '',
        PASSWORD: source.kind === 'pfx' ? source.password : '', THUMBPRINT: source.kind === 'thumbprint' ? source.thumbprint : '',
        CHECK_ONLY: String(check), FORCE: String(force), TIMEOUT: String(timeout),
      }, ['tls', 'certcommon']);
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
