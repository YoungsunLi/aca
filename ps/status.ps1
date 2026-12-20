$name = '__NAME__'
$web, $root, $base = Get-AcaTarget $name '__DIR__'
"$(if ($web) { 'Site' } else { 'Service' }) $name is $(Get-AcaState $web $name)"
$newest = Get-AcaNewestFile $web $root
if ($newest) { "Newest file: $($newest.FullName.Substring($root.Length + 1))  $($newest.LastWriteTime.ToString('yyyy-MM-dd HH:mm'))" } else { 'No files found' }
$log = "$base.aca-log.txt"
if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log | Select-Object -Last 5 } else { 'No aca deploy log yet' }
