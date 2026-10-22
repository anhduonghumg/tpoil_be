$ErrorActionPreference = 'Stop'
$projectRoot = 'D:\code\tpoil'
$reportRoot = Join-Path $projectRoot 'backend\tmp\node-security-update'
$nodeRoot = 'C:\Users\Duong\AppData\Local\nvm\v22.23.4'
$nodeExe = Join-Path $nodeRoot 'node.exe'
$npmCli = Join-Path $nodeRoot 'node_modules\npm\bin\npm-cli.js'
if ((& $nodeExe --version) -ne 'v22.23.4') { throw 'Unexpected Node runtime' }
& $nodeExe (Join-Path $reportRoot 'check-runtime.cjs')
if ($LASTEXITCODE -ne 0) { throw 'Runtime check failed' }
$check = Get-Content -LiteralPath (Join-Path $reportRoot 'runtime-check.json') -Raw | ConvertFrom-Json
if ($check.jobs.processing -or $check.jobs.pending -or $check.jobs.redisActive -or $check.invoices.pendingIssue -or $check.invoices.recentIssuanceStarted) {
    throw 'There is active work; services were not stopped.'
}
$services = @(
    @{ Id = 32704; Key = 'web'; Pattern = 'npm-cli\.js"?\s+run\s+start:web(?:\s|$)'; Directory = 'backend'; Arguments = @('run', 'start:web') },
    @{ Id = 30880; Key = 'worker'; Pattern = 'npm-cli\.js"?\s+run\s+start:worker(?:\s|$)'; Directory = 'backend'; Arguments = @('run', 'start:worker') },
    @{ Id = 34644; Key = 'frontend'; Pattern = 'npm-cli\.js"?\s+run\s+dev(?:\s|$)'; Directory = 'frontend'; Arguments = @('run', 'dev', '--', '--host', '0.0.0.0', '--port', '5173', '--strictPort') }
)
foreach ($service in $services) {
    $existing = Get-CimInstance Win32_Process -Filter "ProcessId = $($service.Id)"
    if (!$existing -or $existing.CommandLine -notmatch $service.Pattern -or $existing.ExecutablePath -notlike 'C:\nvm4w\nodejs\*') {
        throw "Unexpected process for $($service.Key); no services were stopped."
    }
}
foreach ($service in $services) {
    & taskkill.exe /PID $service.Id /T /F
    if ($LASTEXITCODE -ne 0) { throw "Could not stop $($service.Key)" }
}
$started = @()
foreach ($service in $services) {
    $process = Start-Process -FilePath $nodeExe -ArgumentList (@($npmCli) + $service.Arguments) -WorkingDirectory (Join-Path $projectRoot $service.Directory) -WindowStyle Hidden -RedirectStandardOutput (Join-Path $reportRoot "$($service.Key).stdout.log") -RedirectStandardError (Join-Path $reportRoot "$($service.Key).stderr.log") -PassThru
    $started += [pscustomobject]@{ service = $service.Key; processId = $process.Id; node = 'v22.23.4'; executable = $nodeExe; startedAt = (Get-Date).ToString('o') }
}
$started | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath (Join-Path $reportRoot 'services.json') -Encoding UTF8
$started | Select-Object service,processId,node | Format-Table -AutoSize
