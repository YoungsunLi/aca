# 预检查和停站前各算一次：轮到这台服务器发布时，文件和可用空间都可能变了。
function Get-AcaChanges($root, $new, $exclude) {
  $added = New-Object Collections.ArrayList
  $overwrite = New-Object Collections.ArrayList
  $older = New-Object Collections.ArrayList
  $excluded = New-Object Collections.ArrayList
  $dirs = New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  $need = 0L
  $newest = $null
  foreach ($f in Get-ChildItem -LiteralPath $new -Recurse -File) {
    $rel = $f.FullName.Substring($new.Length + 1)
    if ($exclude -and (Test-AcaExcluded $rel $exclude)) { [void]$excluded.Add($rel); continue }
    $need += $f.Length
    if (-not $newest -or $f.LastWriteTime -gt $newest.LastWriteTime) { $newest = $f }
    $path = "$root\$rel"
    if (Test-Path -LiteralPath $path) {
      $old = Get-Item -LiteralPath $path
      # Copy-Item 遇到同名目录会把文件复制进目录，回退也找不到这份文件。
      if ($old.PSIsContainer) { throw "The package has a file at $rel, but $path is a directory" }
      [void]$overwrite.Add($rel)
      $need += $old.Length
      if ($old.LastWriteTime -gt $f.LastWriteTime.AddMinutes(1)) { [void]$older.Add($rel) }
      continue
    }
    [void]$added.Add($rel)
    for ($d = [IO.Path]::GetDirectoryName($rel); $d -and -not $dirs.Contains($d); $d = [IO.Path]::GetDirectoryName($d)) {
      if ([IO.Directory]::Exists("$root\$d")) { break }
      if ([IO.File]::Exists("$root\$d")) { throw "The package needs a directory at $d, but $root\$d is a file" }
      [void]$dirs.Add($d)
    }
  }
  $free = (Get-PSDrive $root.Substring(0, 1)).Free
  if ($free -lt $need) { throw "Only $([int]($free / 1MB))MB free on drive $($root.Substring(0, 1)), not enough for backup plus overwrite (about $([int]($need / 1MB))MB needed)" }
  @{ Added = $added; Overwrite = $overwrite; Older = $older; Excluded = $excluded; Dirs = $dirs; Newest = $newest }
}
