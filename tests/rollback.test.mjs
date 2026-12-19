import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { outOfLb } from '../dist/lb.js';
import { renderBare } from '../dist/ps.js';

async function rollback(t, before, after) {
  const cwd = mkdtempSync(join(tmpdir(), 'aca-rollback-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const site = join(cwd, 'site');
  const backup = `${site}.bak-20260101-000000`;
  const id = '20260101T000000Z';
  mkdirSync(site);
  mkdirSync(backup);
  writeFileSync(join(backup, 'aca-manifest.txt'), id);
  writeFileSync(join(site, 'home'), String(before));
  writeFileSync(join(backup, 'home'), String(after));
  const script = `
    $ErrorActionPreference = 'Stop'
    ${renderBare('release', {}, ['target', 'inspect'])}
    function Get-Website { @{ physicalPath = (Join-Path $PWD 'site'); bindings = @{ Collection = @(
      @{ protocol = 'http'; bindingInformation = '*:80:app.example' }
      @{ protocol = 'https'; bindingInformation = '*:443:app.example' }
    ) } } }
    function Lock-AcaTarget {}
    function Stop-Website {}
    function Get-WebAppPoolState { @{ Value = 'Stopped' } }
    function Start-AcaTarget {}
    function Start-Sleep {}
    function Invoke-AcaHome($binding) {
      if ($binding.protocol -eq 'https') { return 200 }
      $code = [int](Get-Content -LiteralPath (Join-Path $PWD 'site/home'))
      if ($code) { return $code, 'https://app.example/' }
      0
    }
    try { ${renderBare('rollback', { NAME: 'site', DIR: '', DEPLOYS: id })} }
    catch { $_.Exception.Message; exit 1 }
  `;
  const actions = [];
  const lb = { takeOut: async () => ({ putBack: async () => actions.push('putBack'), leaveOut: () => actions.push('leaveOut') }) };
  const run = async () => {
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { cwd, encoding: 'utf8' });
    if (result.error) throw result.error;
    assert.equal(existsSync(backup), false, result.stderr || result.stdout);
    return { status: result.status === 0 ? 'Success' : 'Failed', exitCode: result.status, output: result.stdout, dropped: 0 };
  };
  const [[, result]] = await Array.fromAsync(outOfLb(lb, 'web1', run));
  return { ...result, actions };
}

for (const [before, after, failure] of [[302, 500, '500'], [200, 0, 'unreachable'], [500, 500], [500, 200]]) {
  test(`rollback: HTTP ${before} -> ${after || 'unreachable'}, HTTPS 200`, { skip: process.platform !== 'win32' }, async (t) => {
    const { exitCode, output, actions } = await rollback(t, before, after);
    assert.equal(exitCode, failure ? 1 : 0, output);
    assert.deepEqual(actions, [failure ? 'leaveOut' : 'putBack']);
    if (failure) assert.ok(output.includes(`Files restored, but home ${failure} (before: 200)`), output);
    else assert.match(output, /OK: site rolled back/);
  });
}
