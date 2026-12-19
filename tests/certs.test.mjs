import assert from 'node:assert/strict';
import test from 'node:test';
import { checkCerts } from '../dist/certs.js';
import { Ecs } from '../dist/ecs.js';

function fixture(t, sites) {
  const calls = [];
  let active = 0;
  let peak = 0;
  const credential = { async getCredential() { await Promise.resolve(); calls.push('credential'); } };
  const cfg = { region: 'cn-beijing', instances: { web: 'i-1' }, sites, credential };
  t.mock.method(Ecs.prototype, 'runPowerShell', async (instance) => {
    calls.push(instance);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    if (instance === 'i-offline') throw new Error('offline');
    if (instance === 'i-failed') return { status: 'Failed', output: 'script failed' };
    const days = instance === 'i-soon' ? 3 : 60;
    const row = `site\t*:443:example.com\t${'A'.repeat(40)}\t2027-01-01\t${days}\texample.com\tTrue`;
    return { status: 'Success', output: `${row}\t${row.length}`, dropped: 0 };
  });
  return { calls, get peak() { return peak; }, check: () => checkCerts(cfg) };
}

test('waits for credentials, checks up to four servers at once and sorts by urgency', async (t) => {
  const instances = ['web', 'i-2', 'i-3', 'i-4'];
  const f = fixture(t, { a: { instances }, b: { instances: ['i-1', 'i-soon'] } });
  const { checks, failures } = await f.check();
  assert.deepEqual(f.calls, ['credential', ...instances, 'i-soon']);
  assert.equal(f.peak, 4);
  assert.deepEqual(checks.map((c) => c.instance), ['i-soon', ...instances]);
  assert.equal(checks[0].status, 'expiring');
  assert.deepEqual(failures, []);
});

test('API errors and script failures do not hide other servers’ certificates', async (t) => {
  const { check } = fixture(t, { a: { instances: ['i-offline', 'i-web', 'i-failed'] } });
  const { checks, failures } = await check();
  assert.deepEqual(checks.map((c) => c.instance), ['i-web']);
  assert.deepEqual(failures, ['i-offline: offline', 'i-failed: script failed']);
});

test('does not fetch credentials when no sites are configured', async (t) => {
  const { check, calls } = fixture(t, {});
  assert.deepEqual(await check(), { checks: [], failures: [] });
  assert.deepEqual(calls, []);
});
