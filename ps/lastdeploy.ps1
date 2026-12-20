$null, $null, $base = Get-AcaTarget '__SITE__' ''
$log = "$base.aca-log.txt"
if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log | Select-Object -Last 1 }
