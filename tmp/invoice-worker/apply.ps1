$ErrorActionPreference = 'Stop'
$stage = 'D:\code\tpoil\backend\tmp\invoice-worker'
$root = 'D:\code\tpoil\frontend'
$manifest = Get-Content -LiteralPath "$stage\manifest.json" -Raw | ConvertFrom-Json
$newFile = 'src/features/sales/ui/InvoiceBatchProgress.tsx'
foreach ($entry in $manifest) { if ((Get-FileHash -LiteralPath (Join-Path $root $entry.file)).Hash -ne $entry.hash) { throw "File changed: $($entry.file)" } }
if (Test-Path -LiteralPath (Join-Path $root $newFile)) { throw 'New progress file already exists' }
foreach ($entry in $manifest) {
  $backup = Join-Path "$stage\before" $entry.file
  New-Item -ItemType Directory -Path (Split-Path -Parent $backup) -Force | Out-Null
  Copy-Item -LiteralPath (Join-Path $root $entry.file) -Destination $backup
  Copy-Item -LiteralPath (Join-Path $stage $entry.file) -Destination (Join-Path $root $entry.file)
}
Copy-Item -LiteralPath (Join-Path $stage $newFile) -Destination (Join-Path $root $newFile)
Write-Output 'Applied backend-owned invoice batch UI'
