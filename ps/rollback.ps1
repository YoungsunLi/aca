$deploys = @('__DEPLOYS__' -split "`n")
$name = '__NAME__'
$dir = '__DIR__'
$web = if ($dir) { $null } else { Get-AcaSite $name }
$root = if ($dir) { Get-AcaServiceRoot $name $dir } else { Get-AcaRoot $web }
$base = Get-AcaBase $web $root

$locks = @(Lock-AcaTarget $web $base)
try {
  $steps = @(Get-AcaBackups $base | Select-Object -Last $deploys.Count | ForEach-Object {
    $m = Read-AcaManifest $_.FullName
    $dirs = @($m.Rest | Where-Object { $_.StartsWith($acaDirTag) } | ForEach-Object { $_.Substring($acaDirTag.Length) })
    New-Object psobject -Property @{ Backup = $_.FullName; Id = $m.Id; Added = $m.Added; Dirs = $dirs }
  })
  [array]::Reverse($steps)
  # 计划和执行之间可能又发布过一次，那样该先退的是更新的那份备份
  if ((($steps | ForEach-Object Id) -join "`n") -ne ($deploys -join "`n")) { throw "$name was deployed again after this rollback was planned (newest backup: $($steps[0].Backup)); run rollback again" }
  $before, $wasRunning = Get-AcaInitialState $web $name
  $step = $steps[0]
  try {
    Stop-AcaTarget $web $name
    # 中间的版本不启动：停机更短，它们起不来也不会把回退卡在半路
    foreach ($step in $steps) {
      $manifest = Join-Path $step.Backup 'aca-manifest.txt'
      $files = @(Get-ChildItem -LiteralPath $step.Backup -Recurse -File | Where-Object { $_.FullName -ne $manifest })
      foreach ($f in $files) { Copy-AcaFile $f.FullName (Join-Path $root $f.FullName.Substring($step.Backup.Length + 1)) }
      foreach ($rel in $step.Added) {
        $p = Join-Path $root $rel
        if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force }
      }
      # 只删空的：发布之后放进去的东西不归回退管
      foreach ($rel in @($step.Dirs | Sort-Object Length -Descending)) {
        $p = Join-Path $root $rel
        if ((Test-Path -LiteralPath $p) -and -not @(Get-ChildItem -LiteralPath $p -Force)) { Remove-Item -LiteralPath $p -Force }
      }
      $counts = "restored $($files.Count) deleted $($step.Added.Count)"
      "Rolled back deploy $($step.Id): $counts"
      if ($step.Backup -ne $steps[-1].Backup) {
        # 弃不掉就停在这一份：留着它接着退更早的，下次回退会拿它把文件盖回较新的版本
        Move-AcaBackupToTrash $step.Backup
        Add-AcaLog $base "rollback $($step.Id) | $counts"
      }
    }
  } catch {
    Add-AcaLog $base "rollback $($step.Id) failed | $($_.Exception.Message)"
    throw
  } finally {
    $startErr = if ($wasRunning) { Start-AcaTarget $web $name } else { '' }
  }
  if ($startErr) {
    Add-AcaLog $base "rollback $($step.Id) files restored but start failed | $startErr"
    throw "Files restored, but $startErr"
  }
  $healthText, $broken = Get-AcaHealthChange $web $name $before 2
  Add-AcaLog $base "rollback $($step.Id) | $counts | $healthText"
  # 备份用过即弃，再次回退就会退到更早一次发布；最后这份弃不掉只是下次会重复同样的恢复，不算失败
  try { Move-AcaBackupToTrash $step.Backup } catch { "WARN: backup directory not removed, the next rollback will repeat this one: $($_.Exception.Message)" }
  Clear-AcaTrash $base
  if ($wasRunning -and $broken) { throw "Files restored, but $healthText; check this server before rolling back again" }
  "OK: $name rolled back to before deploy $($step.Id), $healthText"
} finally {
  foreach ($l in $locks) { $l.Close() }
}
