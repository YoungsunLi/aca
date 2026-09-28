# 站点开着不等于应用池开着：应用池里的程序接连崩溃，IIS 会停掉应用池
function Get-AcaState($web, $name) {
  if (-not $web) { return [string](Get-AcaService $name).Status }
  if ($web.State -ne 'Started') { return $web.State }
  $pool = (Get-WebAppPoolState -Name $web.applicationPool).Value
  if ($pool -ne 'Started') { return "Started, app pool $pool" }
  "Started, home $(Format-AcaHome (Get-AcaHomeStatus $web 1))"
}
