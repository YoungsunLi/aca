import assert from 'node:assert/strict';
import test from 'node:test';
import $Ecs from '@alicloud/ecs20140526';
import { Ecs } from '../dist/ecs.js';

function fixture(t, code) {
  const cause = Object.assign(new Error('request denied'), { code });
  t.mock.method($Ecs.default.prototype, 'startTerminalSessionWithOptions', async () => { throw cause; });
  const ecs = new Ecs({ region: 'cn-guangzhou', instances: { web: 'i-test' }, credential: {} });
  return { ecs, cause };
}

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
