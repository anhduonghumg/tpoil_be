$ErrorActionPreference = 'Stop'
$stage = 'D:\code\tpoil\backend\tmp\invoice-worker'
$root = 'D:\code\tpoil\frontend'
$manifest = Get-Content -LiteralPath "$stage\fix-manifest.json" -Raw | ConvertFrom-Json
foreach ($entry in $manifest) { if ((Get-FileHash -LiteralPath (Join-Path $root $entry.file)).Hash -ne $entry.hash) { throw "File changed: $($entry.file)" } }
foreach ($entry in $manifest) { Copy-Item -LiteralPath (Join-Path $stage $entry.file) -Destination (Join-Path $root $entry.file) }
Write-Output 'Updated invoice list refresh on background batch completion'
