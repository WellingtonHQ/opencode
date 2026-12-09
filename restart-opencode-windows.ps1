param(
  [switch]$WhatIf
)

$ErrorActionPreference = 'Stop'

# Refresh persistent Windows settings instead of relying on the terminal's stale environment.
$machine = [Environment]::GetEnvironmentVariables('Machine')
$user = [Environment]::GetEnvironmentVariables('User')
foreach ($source in @($machine, $user)) {
  foreach ($name in $source.Keys) {
    if ($name -ieq 'Path') { continue }
    [Environment]::SetEnvironmentVariable($name, $source[$name], 'Process')
  }
}
[Environment]::SetEnvironmentVariable('Path', (@($machine['Path'], $user['Path']) | Where-Object { $_ }) -join ';', 'Process')

$cli = Join-Path $env:USERPROFILE '.opencode\bin\opencode.exe'
$desktop = Join-Path $env:LOCALAPPDATA 'Programs\@opencode-aidesktop\OpenCode Dev.exe'
if (-not (Test-Path -LiteralPath $cli -PathType Leaf)) { throw "OpenCode CLI not found: $cli" }
if (-not (Test-Path -LiteralPath $desktop -PathType Leaf)) { throw "OpenCode Desktop not found: $desktop" }

$processes = @(Get-CimInstance Win32_Process -Filter "Name = 'OpenCode Dev.exe'" | Where-Object { $_.ExecutablePath -ieq $desktop })
Write-Host "Desktop processes to close: $($processes.Count)"
Write-Host 'The desktop will be force-closed, and the background service restarted.'
Write-Host 'Active agent runs and persistent terminals may be interrupted.'
if ($WhatIf) {
  Write-Host 'Preview only: no processes were stopped or started.'
  exit 0
}

$deadline = [DateTime]::UtcNow.AddSeconds(10)
$stopErrors = @()
$desktopMayBeRunning = $false
while ($processes.Count) {
  # Stop the parent first so it cannot replace a child while shutdown is in progress.
  # Stop-Process can hang on a wedged process, so bound each attempt to 3 seconds.
  $ids = @($processes.ProcessId)
  $processes | Sort-Object { if ($_.ParentProcessId -in $ids) { 1 } else { 0 } } | ForEach-Object {
    $processId = $_.ProcessId
    try {
      Stop-Process -Id $processId -Force -ErrorAction Stop -Wait -Timeout 3
    } catch {
      $stopErrors += "PID ${processId}: $($_.Exception.Message)"
    }
  }
  Start-Sleep -Milliseconds 250
  $processes = @(Get-CimInstance Win32_Process -Filter "Name = 'OpenCode Dev.exe'" | Where-Object { $_.ExecutablePath -ieq $desktop })
  if ($processes.Count -and [DateTime]::UtcNow -ge $deadline) {
    $details = ($stopErrors | Select-Object -Unique) -join '; '
    if (-not $details) { $details = 'Windows did not report an error when stopping them.' }
    Write-Warning "Could not verify that OpenCode Desktop processes stopped: $($processes.ProcessId -join ', '). $details Continuing with the restart."
    $desktopMayBeRunning = $true
    break
  }
}

& $cli service restart
if ($LASTEXITCODE -ne 0) { throw 'OpenCode background service restart failed. Desktop was not started.' }
Start-Process -FilePath $desktop
if ($desktopMayBeRunning) {
  Write-Warning 'Desktop launch was requested, but an existing process may prevent a fresh start with the refreshed environment.'
} else {
  Write-Host 'OpenCode Desktop was started with the refreshed environment.'
}
