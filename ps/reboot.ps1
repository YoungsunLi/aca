# 发布、回退、换证书的脚本改东西时共享着服务器上的这把锁；aca 被杀之后它们还可能在跑，发的也可能是别的配置里的站点：
# 拿不到独占就不重启。锁留在变量里握到脚本退出，退出时随进程释放
$held = Lock-Aca (Join-Path $env:ProgramData 'aca-server') 'An aca deploy, rollback or certs replace is running on this server; retry after it finishes'
# 云助手客户端看到脚本以 3010 退出就重启服务器
exit 3010
