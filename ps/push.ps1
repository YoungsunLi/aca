$path = '__PATH__'
if (Test-Path -LiteralPath $path -PathType Container) { $path = Join-Path $path '__NAME__' }
# 已有的文件不覆盖：站点和服务的文件要用 aca deploy 改，才有备份、能回退
if (Test-Path -LiteralPath $path) { throw "Already exists on the server: $path" }
# 先写到同一目录下的临时文件、核对完再改名：被云助手强杀时 finally 不执行，留下的半截文件不能占着目标路径。
# 临时名要短：目标路径本来就长时，再加后缀会超出 Windows 的路径长度上限
$tmp = Join-Path (Split-Path $path) ".aca-$([guid]::NewGuid().ToString('N').Substring(0, 8))"
$out = [IO.File]::Open($tmp, 'CreateNew', 'Write', 'None')
try {
  $res = [Net.WebRequest]::Create('__URL__').GetResponse()
  try {
    $in = $res.GetResponseStream()
    # IV 是头 16 字节；网络流一次 Read 不一定读满，ReadBytes 会读到够数
    $iv = (New-Object IO.BinaryReader $in).ReadBytes(16)
    $plain = New-Object Security.Cryptography.CryptoStream($in, [Security.Cryptography.Aes]::Create().CreateDecryptor([Convert]::FromBase64String('__KEY__'), $iv), 'Read')
    # 边写边算哈希，几 GB 的文件也不用再读一遍
    $sha = [Security.Cryptography.SHA256]::Create()
    $hashing = New-Object Security.Cryptography.CryptoStream($out, $sha, 'Write')
    $plain.CopyTo($hashing)
    $hashing.FlushFinalBlock()
  } finally { $res.Close() }
  $out.Close()
  # 对 OSS 有写权限的人能在下载前把文件换掉
  if (([BitConverter]::ToString($sha.Hash) -replace '-') -ne '__SHA256__') { throw 'The downloaded file does not match the local SHA-256: the file on OSS was replaced' }
  # 目标已存在时 Move 报错，不覆盖
  [IO.File]::Move($tmp, $path)
} finally {
  $out.Close()
  Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
}
"Saved $path"
