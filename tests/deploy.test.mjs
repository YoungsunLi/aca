import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { renderBare } from '../dist/ps.js';

function fixture(t, onStop = '') {
  const cwd = mkdtempSync(join(tmpdir(), 'aca-deploy-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const site = join(cwd, 'site');
  const pkg = join(cwd, 'work', 'new');
  mkdirSync(site);
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(cwd, 'work', 'exclude.txt'), 'local');
  const id = '20260101T000000Z';
  const vars = {
    NAME: 'site', DIR: '', WORK: 'work', CHECK_ONLY: 'false', FORCE: 'false',
    DEPLOY_ID: id, DEPLOYS: id, PACKAGE: 'pkg', SHA256: 'hash', MESSAGE: '', KEEP: '5',
  };
  function run(command, status = 0) {
    const script = `
      $ErrorActionPreference = 'Stop'
      $env:TEMP = $PWD.Path
      ${renderBare('inspect', {}, ['target', 'hash', 'changes', 'after', 'release'])}
      function Get-Website { @{ name = 'site'; physicalPath = (Join-Path $PWD 'site') } }
      function Get-WebApplication {}
      function Lock-AcaTarget {}
      function Stop-AcaTarget {
        'stopping'
        if ('${command}' -eq 'deploy') { New-Item -ItemType Directory -Path "$root/assets" | Out-Null }
        ${onStop}
      }
      function Start-AcaTarget { '' }
      try { ${renderBare(command, vars)} } catch { $_.Exception.Message; exit 1 }
    `;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { cwd, encoding: 'utf8' });
    if (r.error) throw r.error;
    assert.equal(r.status, status, r.stderr || r.stdout);
    return r.stdout;
  }
  return { site, pkg, run };
}

for (const command of ['check', 'deploy']) {
  test(`${command} rejects file/directory conflicts before stopping the site`, { skip: process.platform !== 'win32' }, (t) => {
    const { site, pkg, run } = fixture(t);
    const [file, dir] = command === 'check' ? [pkg, site] : [site, pkg];
    writeFileSync(join(file, 'app'), 'file');
    mkdirSync(join(dir, 'app', 'bin'), { recursive: true });
    writeFileSync(join(dir, 'app', 'bin', 'data'), 'data');
    const output = run(command, 1);
    assert.match(output, /app is a (file|directory)/);
    assert.doesNotMatch(output, /stopping/);
  });
}

test('deploy and rollback distinguish overwritten, new and excluded files', { skip: process.platform !== 'win32' }, (t) => {
  const { site, pkg, run } = fixture(t);
  writeFileSync(join(site, 'home'), 'old');
  writeFileSync(join(site, 'local'), 'server');
  writeFileSync(join(pkg, 'home'), 'new');
  writeFileSync(join(pkg, 'local'), 'package');
  mkdirSync(join(pkg, 'assets', 'js'), { recursive: true });
  writeFileSync(join(pkg, 'assets', 'js', 'app.js'), 'app');
  assert.match(run('check'), /1 to overwrite, 1 new/);
  run('deploy');
  assert.equal(readFileSync(join(site, 'home'), 'utf8'), 'new');
  assert.equal(readFileSync(join(site, 'local'), 'utf8'), 'server');
  assert.ok(existsSync(join(site, 'assets', 'js', 'app.js')));
  run('rollback');
  assert.equal(readFileSync(join(site, 'home'), 'utf8'), 'old');
  assert.ok(!existsSync(join(site, 'assets', 'js')));
  assert.ok(existsSync(join(site, 'assets')));
});

test('deploy logs a copy failure after the backup is complete', { skip: process.platform !== 'win32' }, (t) => {
  const { site, pkg, run } = fixture(t, 'Remove-Item -LiteralPath (Join-Path $new "gone")');
  writeFileSync(join(site, 'home'), 'old');
  writeFileSync(join(pkg, 'home'), 'new');
  writeFileSync(join(pkg, 'gone'), 'added');
  run('deploy', 1);
  assert.equal(readFileSync(join(site, 'home'), 'utf8'), 'new');
  assert.match(readFileSync(`${site}.aca-log.txt`, 'utf8'), /deploy \S+ copy failed \|/);
});

test('check explains why a fully excluded package is empty', { skip: process.platform !== 'win32' }, (t) => {
  const { pkg, run } = fixture(t);
  writeFileSync(join(pkg, 'local'), 'package');
  assert.match(run('check', 1), /Excluded 1 files \(local\)[\s\S]*Package is empty/);
});
