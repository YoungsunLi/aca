# 每个目标一行，tab 分隔：序号、状态、最新文件的时间、最后一条发布记录；查不了的目标是 序号、ERROR: 原因。
# 按序号而不按名字对应：名字里 GBK 以外的字符回传时可能变成问号
$targets = @('__TARGETS__' -split "`n")
# 重启前后只比状态：翻目录找最新文件要时间，发布说明长了还会把输出撑过云助手的上限
$files = '__FILES__' -eq 'true'
for ($i = 0; $i -lt $targets.Count; $i++) {
  $name, $dir = $targets[$i] -split "`t"
  try {
    $web = if ($dir) { $null } else { Get-AcaSite $name }
    $root = if ($dir) { Get-AcaServiceRoot $name $dir } else { Get-AcaRoot $web }
    $state = Get-AcaState $web $name
    if (-not $files) { "$i`t$state"; continue }
    $newest = Get-AcaNewestFile $web $root
    $log = "$(Get-AcaBase $web $root).aca-log.txt"
    $last = if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log | Select-Object -Last 1 }
    # 按 tab 分列、按换行分行：-m 里写得进 tab，异常信息里可能有换行
    "$i`t$state`t$(if ($newest) { $newest.LastWriteTime.ToString('yyyy-MM-dd HH:mm') })`t$($last -replace "`t", ' ')"
  } catch { "$i`tERROR: $($_.Exception.Message -replace '\s+', ' ')" }
}
