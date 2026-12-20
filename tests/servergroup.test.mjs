import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import timers from 'node:timers/promises';
import $Alb from '@alicloud/alb20200616';
import $Nlb from '@alicloud/nlb20220430';
import { Lb } from '../dist/lb.js';
import { AlbGroup, NlbGroup } from '../dist/servergroup.js';

function fixture(t, Group, health) {
  const dir = mkdtempSync(join(os.tmpdir(), 'aca-lb-'));
  t.mock.method(os, 'homedir', () => dir);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.reset();
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  });

  const client = (Group === AlbGroup ? $Alb : $Nlb).default.prototype;
  const serverGroupId = 'sgp-test';
  const servers = ['i-1', 'i-2'].map((serverId) => ({ serverId, serverType: 'Ecs', weight: 80, port: 80, status: 'Available' }));
  const listeners = Array.from({ length: 6 }, (_, i) => ({ listenerId: `ls-${i}`, listenerStatus: 'Running', serverGroupId }));
  t.mock.method(client, 'listServerGroups', async () => ({ body: { serverGroups: [{ relatedLoadBalancerIds: ['lb-test'] }] } }));
  t.mock.method(client, 'listServerGroupServers', async () => ({ body: { servers } }));
  if (Group === NlbGroup) t.mock.method(client, 'listLoadBalancers', async () => ({ body: { loadBalancers: [{ crossZoneEnabled: true }] } }));
  t.mock.method(client, 'listListeners', async () => ({ body: { listeners } }));
  const query = t.mock.method(client, 'getListenerHealthStatus', health);
  const weights = [];
  t.mock.method(client, 'updateServerGroupServersAttribute', async (req) => {
    const [{ weight }] = req.servers;
    servers[0].weight = weight;
    weights.push(weight);
  });
  const credential = { getCredential: async () => ({ accessKeyId: 'test', accessKeySecret: 'test' }) };
  const group = new Group({ region: 'cn-beijing', credential }, serverGroupId);
  return { group, lb: new Lb(group, 'test', {}), weights, query };
}

test('ALB checks listeners in parallel within a bound and includes later pages of forwarding rules', async (t) => {
  let active = 0, peak = 0;
  const { group } = fixture(t, AlbGroup, async ({ listenerId, nextToken }) => {
    peak = Math.max(peak, ++active);
    await timers.setImmediate();
    active--;
    if (listenerId !== 'ls-5') return { body: {} };
    if (!nextToken) return { body: { nextToken: 'last' } };
    const info = { serverGroupId: 'sgp-test', healthCheckEnabled: 'on', nonNormalServers: [{ serverId: 'i-2', port: 80 }] };
    return { body: { ruleHealthStatus: [{ serverGroupInfos: [info] }] } };
  });
  assert.equal(await group.othersServing('i-1', await group.members()), false);
  assert.ok(peak > 1 && peak <= 5);
});

test('NLB shares the ten requests per second across both checks', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', Date.now);
  const { group, query } = fixture(t, NlbGroup, async () => ({ body: {} }));
  const members = await group.members();
  await group.othersServing('i-1', members);
  const recheck = group.othersServing('i-1', members);
  await timers.setImmediate();
  t.mock.timers.tick(999);
  await timers.setImmediate();
  assert.equal(query.mock.callCount(), 10);
  t.mock.timers.tick(1);
  assert.equal(await recheck, true);
  assert.equal(query.mock.callCount(), 12);
});

for (const after of [false, true]) {
  test(`a failed listener check ${after ? 'restores the original weight' : 'leaves weights untouched'}`, async (t) => {
    const failure = new Error('health query failed');
    const { lb, weights, query } = fixture(t, AlbGroup, async ({ listenerId, nextToken }) => {
      if (after && !weights.length) return { body: {} };
      if (listenerId === 'ls-1') throw failure;
      await timers.setImmediate();
      return { body: { nextToken: nextToken ? undefined : 'more' } };
    });
    await assert.rejects(lb.takeOut('i-1'), failure);
    assert.deepEqual(weights, after ? [0, 80] : []);
    const sent = query.mock.callCount();
    await timers.setImmediate();
    assert.equal(query.mock.callCount(), sent);
  });
}
