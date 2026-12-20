# 重启独占服务器锁，发布、回退和换证书共享它，避免操作中途被重启打断
$acaServerLock = Join-Path $env:ProgramData 'aca-server'

# 句柄由调用方在 finally 里关闭；被云助手强杀时随进程释放，不会留下死锁，文件本身留着无妨。
# lb.ts 认默认的报错原文：锁被占时不把服务器放回负载均衡
function Lock-Aca($path, $busy = 'Another aca operation is modifying this site or service; retry after it finishes', $shared = $false) {
  try { [IO.File]::Open("$path.aca-lock", 'OpenOrCreate', $(if ($shared) { 'Read' } else { 'ReadWrite' }), $(if ($shared) { 'Read' } else { 'None' })) } catch {
    $e = $_.Exception.InnerException
    # 0x80070020 = ERROR_SHARING_VIOLATION，其它 IO 错误（没权限、路径不存在）原样抛出去
    if ($e -is [IO.IOException] -and $e.HResult -eq -2147024864) { throw $busy }
    throw
  }
}
