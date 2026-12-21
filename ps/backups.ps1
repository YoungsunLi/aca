$null, $null, $base = Get-AcaTarget '__NAME__' '__DIR__'
$idPattern = '\d{8}T\d{6}Z'
$gaps = @{}
if (Test-Path -LiteralPath "$base.aca-pruned") {
  foreach ($id in (Get-Content -LiteralPath "$base.aca-pruned")) {
    if ($id -match "^$idPattern$") { $gaps[$id] = 'pruned' }
  }
}
$log = [ordered]@{}
$lines = if (Test-Path -LiteralPath "$base.aca-log.txt") { Get-Content -LiteralPath "$base.aca-log.txt" }
foreach ($line in $lines) {
  # Get-Date 的时间分隔符随系统区域变化；只匹配第一个 | 后的操作，避免把 -m 里的内容当成记录。
  if ($line -notmatch "^\d{4}-\d\d-\d\d [^|]+ \| (deploy|rollback) ($idPattern) (\||failed|copy failed|files overwritten|files restored)") { continue }
  $action, $id, $result = $matches[1,2,3]
  if ($action -eq 'deploy') {
    $log[$id] = $line
    # deploy failed 可能还没做备份；copy failed 和回退失败都说明有过备份，只有回退成功才会用掉它。
    if ($result -eq 'failed') { continue }
  } elseif ($result -eq '|') {
    $gaps.Remove($id)
    continue
  }
  if (!$gaps[$id]) { $gaps[$id] = 'missing' }
}
# 回退靠这份列表，输出超过云助手的上限就退不了；记录只是给人看的，给它一个额度，备份太多时较旧的不带。
# 额度按 UTF-8 算：云助手客户端把输出转成 UTF-8 之后才按字节数截断
$room = 12KB
$available = @{}
Get-AcaBackups $base | Sort-Object Name -Descending | ForEach-Object {
  $m = Read-AcaManifest $_.FullName
  $available[$m.Id] = $true
  # 清理是先记录再改名，改名失败的备份还在，不算清理掉了。
  $gaps.Remove($m.Id)
  $files = @(Get-ChildItem -LiteralPath $_.FullName -Recurse -File)
  $entry = $log[$m.Id]
  $room -= [Text.Encoding]::UTF8.GetByteCount("$entry")
  if ($room -lt 0) { $entry = '' }
  $m.Id + '|' + ($files.Count - 1) + '|' + $m.Added.Count + '|' + ($files | Measure-Object Length -Sum).Sum + '|' + $entry
}
# 发布 ID 取自发起发布的电脑，时钟不准时先发的 ID 反而更大。按日志顺序看，缺口之前的备份也不能用。
$missing = $gaps.Keys | Sort-Object | Select-Object -Last 1
if ($missing) {
  $blockedThrough = $missing
  $maxAvailable = ''
  foreach ($id in $log.Keys) {
    if ($available[$id] -and $id -gt $maxAvailable) { $maxAvailable = $id }
    if ($gaps[$id] -and $maxAvailable -gt $blockedThrough) { $blockedThrough = $maxAvailable; $missing = $id }
  }
  $gaps[$missing] + '|' + $missing + '|' + $blockedThrough
}
