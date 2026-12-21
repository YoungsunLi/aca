import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import OSS from 'ali-oss';
import { type Config, instanceId, isManaged } from './config.ts';
import type { RunResult } from './ecs.ts';

// 每次都向凭证链要：STS 类凭证会过期，链会在快过期时换新的
async function options({ region, oss, credential }: Config, internal = false) {
  const { accessKeyId, accessKeySecret, securityToken } = await credential.getCredential();
  // SDK 优先用 endpoint，即使开了 internal；给 ECS 签 URL 时不能传公网域名
  const endpoint = !internal && oss.cname ? `https://${oss.cname}` : undefined;
  return {
    region: `oss-${region}`, bucket: oss.bucket, secure: true, authorizationV4: true, internal, endpoint, cname: !!endpoint,
    accessKeyId: accessKeyId!, accessKeySecret: accessKeySecret!, stsToken: securityToken,
  };
}

const versionOf = (res: OSS.NormalSuccessResponse): string | undefined => (res.headers as Record<string, string>)['x-oss-version-id'];

/**
 * 返回版本 ID：bucket 开了版本控制时，删除要带上它才删得掉这个版本，否则只是加一个删除标记。
 * timeout 默认按几百 MB 的包给，SDK 自己的默认 60 秒传不完
 */
export async function upload(cfg: Config, file: string | Buffer, objectName: string, timeout = 600_000): Promise<string | undefined> {
  const { res } = await new OSS({ ...await options(cfg), timeout }).put(objectName, file);
  return versionOf(res);
}

export async function download(cfg: Config, objectName: string): Promise<{ stream: Readable; versionId: string | undefined }> {
  const { stream, res } = await new OSS(await options(cfg)).getStream(objectName);
  return { stream, versionId: versionOf(res) };
}

export async function exists(cfg: Config, objectName: string): Promise<boolean> {
  try {
    await new OSS(await options(cfg)).head(objectName);
    return true;
  } catch (e) {
    if ((e as { status?: number }).status === 404) return false;
    throw e;
  }
}

/**
 * 试出来的是 ACL 和阻止公共访问叠加后的实际结果，比读 ACL 配置准。
 * 对象不存在时，过了权限这一关才轮得到 404
 */
export async function readableWithoutCredentials(cfg: Config, objectName: string): Promise<boolean> {
  // generateObjectUrl 不看 cname，不给 baseUrl 就会在自定义域名前再拼上 bucket 名
  const opts = await options(cfg);
  const url = new OSS(opts).generateObjectUrl(objectName, opts.endpoint);
  // 只取 1 个字节：试的可能是已经存在的包
  const res = await fetch(url, { headers: { Range: 'bytes=0-0' } })
    // fetch 连不上时只报一句 fetch failed，原因在 cause 里
    .catch((e: Error) => { throw new Error(`Reading ${url} without credentials failed: ${(e.cause as Error | undefined)?.message ?? e.message}`, { cause: e }); });
  const body = await res.text();
  const ec = res.headers.get('x-oss-ec');
  // 只认 bucket ACL（含阻止公共访问）和文件 ACL 的拒绝：被 bucket policy、防盗链挡下的，换个 Referer、User-Agent 可能就读得到
  if (ec === '0003-00000001' || ec === '0003-00000005') return false;
  if (res.ok || (res.status === 404 && !body.includes('<Code>NoSuchBucket</Code>'))) return true;
  throw new Error(`Reading ${url} without credentials got HTTP ${res.status}: ${/<Message>(.*?)<\/Message>/.exec(body)?.[1] ?? res.statusText}`);
}

/** SDK 没有 GetBucketPolicyStatus，借它的签名发请求 */
export async function policyIsPublic(cfg: Config): Promise<boolean> {
  const client = new OSS(await options(cfg)) as unknown as {
    _bucketRequestParams(method: string, bucket: string, subres: string): { successStatuses?: number[] };
    request(params: object): Promise<{ res: { data: Buffer } }>;
  };
  const params = client._bucketRequestParams('GET', cfg.oss.bucket, 'policyStatus');
  // 不设的话 SDK 把 403 也当成功返回，没权限就被当成了不公开
  params.successStatuses = [200];
  const { res } = await client.request(params).catch((e: Error) => { throw new Error(`Could not read the policy status of bucket ${cfg.oss.bucket} (aca needs oss:GetBucketPolicyStatus): ${e.message}`, { cause: e }); });
  return /<IsPublic>true<\/IsPublic>/.test(res.data.toString());
}

export async function remove(cfg: Config, objectName: string, versionId: string | undefined) {
  // SDK 支持 versionId，类型声明里没写
  await new OSS(await options(cfg)).delete(objectName, { versionId } as OSS.RequestOptions);
}

// 托管实例不一定能访问 OSS 内网；同地域 ECS 走内网免流量费。
export const serverNetwork = (cfg: Config, instance: string) => isManaged(instanceId(cfg.instances, instance)) ? 'public' : 'internal';

export async function signForServer(cfg: Config, instance: string, objectName: string, expires: number, method: 'GET' | 'PUT' = 'GET'): Promise<string> {
  const opts = await options(cfg, serverNetwork(cfg, instance) === 'internal');
  // SDK 能签出超过 OSS 上限的 URL，不能等脚本执行完上传输出时才发现
  const max = opts.stsToken ? 43_200 : 604_800;
  if (expires > max) throw new Error(`OSS V4 signed URLs for these credentials allow at most ${max} seconds; shorten --timeout with --output`);
  return new OSS(opts).signatureUrlV4(method, expires, undefined, objectName);
}

function encryptedObject(cfg: Config, kind: string) {
  const objectName = `${cfg.oss.prefix ?? ''}${kind}/${randomBytes(8).toString('hex')}.enc`;
  const removeObject = (versionId: string | undefined) => remove(cfg, objectName, versionId).catch((e: Error) => console.error(`WARN: could not delete ${objectName} from OSS: ${e.message}`));
  return { objectName, key: randomBytes(32), iv: randomBytes(16), removeObject };
}

export type OssVars = { URL: string; KEY: string; IV: string };

/**
 * 云助手的输出有上限，服务器上大块的内容经 OSS 回本机：脚本用 aca 这次生成的一次性密钥加密后上传，
 * aca 下载解密再把对象删掉，bucket 被别人读到也看不到内容。kind 是对象名里的一段，认得出是哪个命令传的。
 * 脚本没跑成、也没传上来时不返回 got
 */
export async function viaOss<T>(
  cfg: Config,
  instance: string,
  kind: string,
  expires: number,
  run: (vars: OssVars) => Promise<RunResult>,
  read: (stream: Readable) => Promise<T>,
): Promise<{ result: RunResult; got?: T }> {
  const { key, iv, objectName, removeObject } = encryptedObject(cfg, kind);
  const url = await signForServer(cfg, instance, objectName, expires, 'PUT');
  let versionId: string | undefined;
  try {
    const result = await run({ URL: url, KEY: key.toString('base64'), IV: iv.toString('base64') });
    try {
      // aca run -o 在 finally 里上传，脚本失败时失败前的输出也在
      if (result.status !== 'Success' && !await exists(cfg, objectName)) return { result };
      const got = await download(cfg, objectName);
      versionId = got.versionId;
      const plain = got.stream.pipe(createDecipheriv('aes-256-cbc', key, iv));
      // pipe 不把两头的下场连起来：下载断了要让读的那头收到错误，否则它一直等；
      // 读的那头出错（比如本地盘满了）要断掉下载，否则连接挂着，命令跑完也退不出来
      got.stream.on('error', (e: Error) => plain.destroy(e));
      plain.on('close', () => got.stream.destroy());
      return { result, got: await read(plain) };
    } catch (e) {
      // 失败前的输出是顺带取的，取不回也不能让 OSS 的错误盖掉脚本自己的结果
      if (result.status === 'Success') throw e;
      console.error(`WARN: could not fetch the output the script sent to OSS before failing: ${(e as Error).message}`);
      return { result };
    }
  } finally {
    // 脚本失败或轮询出错时也删一次：服务器那边可能已经传上去了
    await removeObject(versionId);
  }
}

export function sha256Stream() {
  const hash = createHash('sha256');
  const stream = new Transform({ transform(chunk: Buffer, _, done) { hash.update(chunk); done(null, chunk); } });
  return { hash, stream };
}

/** sha256 是明文的，服务器解密后按它核对。 */
export type Encrypted = { key: string; sha256: string; sign(instance: string, expires: number): Promise<string>; remove(): Promise<void> };

/**
 * 本机的文件或内容经 OSS 送到服务器：用一次性密钥加密后上传，bucket 被别人读到也看不到内容，IV 放在密文前 16 字节。
 * 先加密进本机的临时文件：大文件不进内存，上传出错 SDK 能从头重试。上传报错也删一次：请求超时时对象可能已经存上了；
 * aca 中途被杀才靠 bucket 的生命周期规则清理
 */
export async function uploadEncrypted(cfg: Config, kind: string, source: string | Buffer): Promise<Encrypted> {
  const { key, iv, objectName, removeObject } = encryptedObject(cfg, kind);
  const { hash, stream } = sha256Stream();
  const tmp = join(tmpdir(), `aca-${randomBytes(8).toString('hex')}.enc`);
  let versionId: string | undefined;
  try {
    const out = createWriteStream(tmp);
    out.write(iv);
    await pipeline(typeof source === 'string' ? createReadStream(source) : Readable.from([source]), stream, createCipheriv('aes-256-cbc', key, iv), out);
    versionId = await upload(cfg, tmp, objectName);
  } catch (e) {
    await removeObject(undefined);
    throw e;
  } finally {
    rmSync(tmp, { force: true });
  }
  return {
    key: key.toString('base64'), sha256: hash.digest('hex'),
    sign: (instance, expires) => signForServer(cfg, instance, objectName, expires),
    remove: () => removeObject(versionId),
  };
}

function time(value: string, what: string): number {
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw new Error(`OSS returned an unreadable ${what}: ${value}`);
  return t;
}

/**
 * 列出前缀下的对象，带上年龄（毫秒）：对象多旧只能用 OSS 自己的时钟比，本机可能差很远。
 * 每页拿自己那次响应的时间算，翻页慢了也不会把前面几页算老
 */
export async function list(cfg: Config, prefix: string): Promise<{ name: string; age: number }[]> {
  const oss = new OSS(await options(cfg));
  const objects = [];
  let marker: string | undefined;
  do {
    // marker 为 undefined 时 SDK 发出 marker=，却不把它算进 V4 签名
    const r = await oss.list({ prefix, ...(marker && { marker }), 'max-keys': 1000 }, {});
    const now = time((r.res.headers as Record<string, string>).date, 'response date');
    for (const o of r.objects ?? []) objects.push({ name: o.name, age: now - time(o.lastModified, `last-modified time for ${o.name}`) });
    marker = r.isTruncated ? r.nextMarker : undefined;
  } while (marker);
  return objects;
}

/** 对象不在了返回 undefined */
export async function readJson<T>(cfg: Config, objectName: string): Promise<T | undefined> {
  try {
    return JSON.parse((await new OSS(await options(cfg)).get(objectName)).content.toString()) as T;
  } catch (e) {
    if ((e as { status?: number }).status === 404) return undefined;
    throw e;
  }
}
