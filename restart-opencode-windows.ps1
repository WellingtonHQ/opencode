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

if ($processes.Count) {
  $processes | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  # Stop-Process can return before Windows has finished terminating the processes.
  Wait-Process -Id @($processes.ProcessId) -Timeout 10 -ErrorAction SilentlyContinue
  $remaining = @(Get-CimInstance Win32_Process -Filter "Name = 'OpenCode Dev.exe'" | Where-Object { $_.ExecutablePath -ieq $desktop })
  if ($remaining.Count) { throw 'OpenCode Desktop is still running. Close it and try again.' }
}

& $cli service restart
if ($LASTEXITCODE -ne 0) { throw 'OpenCode background service restart failed. Desktop was not started.' }
Start-Process -FilePath $desktop
Write-Host 'OpenCode Desktop was started with the refreshed environment.'
