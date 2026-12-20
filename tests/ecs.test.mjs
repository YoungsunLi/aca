import assert from 'node:assert/strict';
import test from 'node:test';
import $Ecs from '@alicloud/ecs20140526';
import { Ecs } from '../dist/ecs.js';

function fixture(t, code) {
  const cause = Object.assign(new Error('request denied'), { code });
  t.mock.method($Ecs.default.prototype, 'startTerminalSessionWithOptions', async () => { throw cause; });
  const credential = { getCredential: async () => ({ accessKeyId: 'test', accessKeySecret: 'test' }) };
  const ecs = new Ecs({ region: 'cn-guangzhou', instances: { web: 'i-test' }, credential });
  t.mock.method($Ecs.default.prototype, 'runCommand', async () => ({ body: {} }));
  const poll = t.mock.method($Ecs.default.prototype, 'describeInvocationResults', assert.fail);
  const managed = t.mock.method($Ecs.default.prototype, 'describeManagedInstances', assert.fail);
  return { ecs, cause, poll, managed };
}

test('listManagedInstances follows pagination and keeps offline servers', async (t) => {
  const { ecs, managed } = fixture(t);
  const first = { instanceId: 'mi-1', connected: true };
  const last = { instanceId: 'mi-2', connected: false };
  managed.mock.mockImplementationOnce(async () => ({ body: { instances: [first], nextToken: 'next' } }));
  managed.mock.mockImplementationOnce(async ({ regionId, nextToken }) => {
    assert.equal(regionId, 'cn-guangzhou');
    assert.equal(nextToken, 'next');
    return { body: { instances: [last] } };
  }, 1);
  assert.deepEqual(await ecs.listManagedInstances(), [first, last]);
});

test('runPowerShell does not poll unrelated commands when RunCommand omits invokeId', async (t) => {
  const { ecs, poll } = fixture(t);
  await assert.rejects(ecs.runPowerShell('web', 'Get-Date', 60), /no invokeId for web; the script may still be running/);
  assert.equal(poll.mock.callCount(), 0);
});

for (const [code, hint] of [['InvalidOperation.SecurityGroupRuleDenied', true], ['Forbidden.RAM', false]]) {
  test(`startTerminalSession ${hint ? 'adds' : 'omits'} the account setting hint for ${code}`, async (t) => {
    const { ecs, cause } = fixture(t, code);
    await assert.rejects(ecs.startTerminalSession('web', 3389), (e) => {
      assert.equal(e.cause, cause);
      assert.match(e.message, /web \(i-test\): request denied/);
      assert.equal(e.message.includes('Check that Session Manager is enabled'), hint);
      return true;
    });
  });
}
