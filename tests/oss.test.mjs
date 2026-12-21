import assert from 'node:assert/strict';
import test from 'node:test';
import OSS from 'ali-oss';
import { targetLease } from '../dist/lease.js';
import { exists, list, readableWithoutCredentials, signForServer, viaOss } from '../dist/oss.js';

function fixture(t, cname, securityToken) {
  const keys = { accessKeyId: 'test', accessKeySecret: 'test', securityToken };
  const cfg = { region: 'cn-beijing', instances: {}, oss: { bucket: 'example-bucket', cname }, credential: { getCredential: async () => keys } };
  const probe = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 403, headers: { 'x-oss-ec': '0003-00000001' } }));
  // 只替换 HTTP 传输，保留 SDK 对 URL 和签名的处理
  const pages = [];
  const request = t.mock.method(new OSS(keys).urllib, 'request', async (url, { method }) => {
    const headers = { date: new Date().toUTCString() };
    const data = method === 'GET' ? Buffer.from(`<ListBucketResult>${pages.shift()}</ListBucketResult>`) : undefined;
    return { status: method === 'DELETE' ? 204 : 200, headers, res: { headers }, data };
  });
  return { cfg, probe, request, pages };
}

for (const cname of [undefined, 'files.example.com']) {
  test(`signed requests and anonymous probes use the same ${cname ? 'custom' : 'default'} HTTPS domain`, async (t) => {
    const { cfg, probe, request } = fixture(t, cname);
    const key = 'deploy/a+b c.zip';
    await exists(cfg, key);
    await readableWithoutCredentials(cfg, key);
    const [url, { headers }] = request.mock.calls[0].arguments;
    assert.equal(url, `https://${cname ?? 'example-bucket.oss-cn-beijing.aliyuncs.com'}/deploy/a%2Bb%20c.zip`);
    assert.equal(probe.mock.calls[0].arguments[0], url);
    assert.match(headers.authorization, /^OSS4-HMAC-SHA256 Credential=test\/\d{8}\/cn-beijing\/oss\/aliyun_v4_request,/);
  });
}

test('lease listings omit the marker on the first page and send it on the next', async (t) => {
  const { cfg, request, pages } = fixture(t, 'files.example.com');
  pages.push('<IsTruncated>true</IsTruncated><NextMarker>a+b</NextMarker>', '<IsTruncated>false</IsTruncated>');
  await list(cfg, 'lease/');
  assert.deepEqual(request.mock.calls.map(({ arguments: [url] }) => new URL(url).searchParams.get('marker')), [null, 'a+b']);
});

test('a listing missing the new lease stops acquisition and releases the claim', async (t) => {
  const { cfg, request, pages } = fixture(t, 'files.example.com');
  pages.push('<IsTruncated>false</IsTruncated>');
  await assert.rejects(targetLease(cfg, 'reboot', { restart: 'i-test' }), /missing the lease/);
  const calls = request.mock.calls.map((c) => c.arguments);
  assert.deepEqual(calls.map(([, opts]) => opts.method), ['PUT', 'GET', 'DELETE']);
  assert.equal(calls[0][0], calls[2][0]);
});

for (const [token, max] of [[undefined, 604800], ['temporary', 43200]]) {
  test(`output timeouts above ${max}s with ${token ? 'STS' : 'long-term credentials'} stop before execution`, async (t) => {
    const { cfg, request } = fixture(t, undefined, token);
    await assert.rejects(viaOss(cfg, 'mi-test', 'run', max + 1, assert.fail, assert.fail), new RegExp(`${max} seconds`));
    assert.equal(request.mock.callCount(), 0);
  });
}

for (const [instance, cname, host] of [
  ['mi-1', undefined, 'example-bucket.oss-cn-beijing.aliyuncs.com'],
  ['office', 'files.example.com', 'files.example.com'],
  ['mi-alias', 'files.example.com', 'example-bucket.oss-cn-beijing-internal.aliyuncs.com'],
]) {
  test(`V4 downloads and uploads for ${instance} use ${host}`, async (t) => {
    const { cfg } = fixture(t, cname);
    cfg.instances = { office: 'mi-1', 'mi-alias': 'i-2' };
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const get = new URL(await signForServer(cfg, instance, 'a/b', 300));
    const put = new URL(await signForServer(cfg, instance, 'a/b', 300, 'PUT'));
    for (const url of [get, put]) {
      assert.equal(url.origin + url.pathname, `https://${host}/a/b`);
      assert.equal(url.searchParams.get('x-oss-signature-version'), 'OSS4-HMAC-SHA256');
      assert.equal(url.searchParams.get('x-oss-expires'), '300');
    }
    assert.notEqual(get.searchParams.get('x-oss-signature'), put.searchParams.get('x-oss-signature'));
  });
}
