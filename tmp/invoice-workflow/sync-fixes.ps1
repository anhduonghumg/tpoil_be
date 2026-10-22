$ErrorActionPreference = 'Stop'
$stage = 'D:\code\tpoil\backend\tmp\invoice-workflow'
$root = 'D:\code\tpoil\frontend'
$manifest = Get-Content -LiteralPath "$stage\fix-manifest.json" -Raw | ConvertFrom-Json
foreach ($entry in $manifest) {
  $target = Join-Path $root $entry.file
  if ($entry.hash) { if ((Get-FileHash -LiteralPath $target).Hash -ne $entry.hash) { throw "File changed: $($entry.file)" } }
  elseif (Test-Path -LiteralPath $target) { throw "New file exists: $($entry.file)" }
}
foreach ($entry in $manifest) { Copy-Item -LiteralPath (Join-Path $stage $entry.file) -Destination (Join-Path $root $entry.file) }
Write-Output 'Updated verified frontend fixes'
