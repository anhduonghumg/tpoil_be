$ErrorActionPreference = 'Stop'
$stage = 'D:\code\tpoil\backend\tmp\invoice-workflow'
$root = 'D:\code\tpoil\frontend'
$manifest = Get-Content -LiteralPath "$stage\manifest.json" -Raw | ConvertFrom-Json
$newFiles = @('src/features/sales/ui/InvoiceIssueWorkspace.tsx', 'src/features/sales/ui/BulkInvoiceIssueModal.tsx', 'src/features/sales/page/InvoiceChangeReviewPage.tsx')
foreach ($entry in $manifest) {
  $target = Join-Path $root $entry.file
  if ((Get-FileHash -LiteralPath $target).Hash -ne $entry.hash) { throw "File changed: $target" }
}
foreach ($file in $newFiles) { if (Test-Path -LiteralPath (Join-Path $root $file)) { throw "New file already exists: $file" } }
foreach ($entry in $manifest) {
  $backup = Join-Path "$stage\before" $entry.file
  New-Item -ItemType Directory -Path (Split-Path -Parent $backup) -Force | Out-Null
  Copy-Item -LiteralPath (Join-Path $root $entry.file) -Destination $backup
  Copy-Item -LiteralPath (Join-Path "$stage\src" $entry.file.Substring(4)) -Destination (Join-Path $root $entry.file)
}
foreach ($file in $newFiles) { Copy-Item -LiteralPath (Join-Path $stage $file) -Destination (Join-Path $root $file) }
Write-Output 'Applied invoice workflow frontend with verified backups'
