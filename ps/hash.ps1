$acaSha = [Security.Cryptography.SHA256]::Create()
function Get-AcaHash($data) { [BitConverter]::ToString($acaSha.ComputeHash($data)) -replace '-' }
# 按流算，几 GB 的文件也不整个读进内存
function Get-AcaFileHash($path, $share = 'Read') {
  $s = [IO.File]::Open($path, 'Open', 'Read', $share)
  try { Get-AcaHash $s } finally { $s.Close() }
}
