import assert from 'node:assert/strict';
import test from 'node:test';
import $Slb from '@alicloud/slb20140515';
import { ClbGroup } from '../dist/clb.js';

function fixture(t, id) {
  const client = $Slb.default.prototype;
  const backendServer = [{ type: 'ecs', serverId: 'i-2', weight: 100, port: 8080 }];
  const describe = async () => ({ body: { loadBalancerId: 'lb-test', backendServers: { backendServer } } });
  t.mock.method(client, 'describeLoadBalancerAttribute', describe);
  t.mock.method(client, 'describeVServerGroupAttribute', describe);
  const listeners = [{ status: 'running', listenerProtocol: 'http', listenerPort: 80, backendServerPort: 8000, HTTPListenerConfig: { healthCheck: 'on' } }];
  t.mock.method(client, 'describeLoadBalancerListeners', async () => ({ body: { listeners } }));
  t.mock.method(client, 'describeRules', async () => ({ body: { rules: { rule: [{ VServerGroupId: 'rsp-test', listenerSync: 'on' }] } } }));
  const health = { serverId: 'i-2', protocol: 'http', listenerPort: 80, serverHealthStatus: 'normal' };
  t.mock.method(client, 'describeHealthStatus', async ({ loadBalancerId }) => {
    assert.equal(loadBalancerId, 'lb-test');
    return { body: { backendServers: { backendServer: [health] } } };
  });
  return { group: new ClbGroup({ region: 'cn-beijing', credential: {} }, id), health };
}

for (const [id, port, other] of [['lb-test', 8000, 8080], ['rsp-test', 8080, 8000]]) {
  test(`${id} checks the backend port of its own group when the listener also forwards by rule`, async (t) => {
    const { group, health } = fixture(t, id);
    const members = await group.members();
    health.port = other;
    assert.equal(await group.othersServing('i-1', members), false);
    health.port = port;
    assert.equal(await group.othersServing('i-1', members), true);
  });
}
