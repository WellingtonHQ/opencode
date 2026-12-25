@echo off
setlocal EnableExtensions

rem === Single-instance lock ================================================
rem Shared with build-all-windows.bat: a build and an install can never run at
rem once, and two installs can't race on the installer and the service. The
rem lock is removed on every exit path; a lock left behind by a killed run is
rem stale and is cleaned up here once it is older than 45 minutes (longer than
rem any build or install takes), so a crashed run can never block the next
rem one. Kept flat, in no parenthesized block: a block is parsed and its
rem variables expanded before any of its lines run, so a value set inside it
rem is not visible to later lines of the same block.
set "LOCK=%TEMP%\opencode-build-all.%USERNAME%.lock"
set "LOCK_STALE="
if not exist "%LOCK%" goto :lock_free
for /f "delims=" %%s in ('powershell -NoProfile -Command "if (((Get-Date) - (Get-Item -LiteralPath \"%LOCK%\").LastWriteTime) -gt [TimeSpan]::FromMinutes(45)) { \"stale\" }"') do set "LOCK_STALE=%%s"
if defined LOCK_STALE goto :lock_stale
goto :lock_taken
:lock_stale
del "%LOCK%" >nul 2>nul
goto :lock_free
:lock_taken
echo ERROR: a build or install is already in progress ^(lock: %LOCK%^).
echo If nothing is actually running, delete that file and re-run.
exit /b 1
:lock_free
echo %date% %time% > "%LOCK%"

rem ============================================================================
rem Install everything build-all-windows.bat produced:
rem   1. the CLI binary into %USERPROFILE%\.opencode\bin
rem   2. the desktop app (runs the setup installer silently: it closes the
rem      app if it is still open, then relaunches it)
rem   3. stop and restart the background server so the phone's web app picks
rem      up the new interface, then verify it
rem
rem Usage:
rem   install-all-windows.bat               install everything and restart
rem                                           the background server
rem   install-all-windows.bat --no-desktop  skip the desktop app install
rem   install-all-windows.bat --no-restart  skip the server stop and restart
rem
rem A running background service is stopped before the CLI file is replaced
rem (a running exe locks its own file on Windows). The desktop app can respawn
rem the service a moment after a stop, so the stop and the copy retry: this
rem can run while the desktop app is open. The service is restarted at the
rem end, unless --no-restart is given.
rem
rem Run build-all-windows.bat first. This script installs and restarts; it
rem builds nothing.
rem ============================================================================

rem === Arguments ==============================================================
set "INSTALL_DESKTOP=1"
set "RESTART_SERVICE=1"
:parse_args
if "%~1"=="" goto :args_done
if /i "%~1"=="--no-desktop" goto :arg_known
if /i "%~1"=="--no-restart" goto :arg_known
echo ERROR: unknown argument %~1 (use --no-desktop or --no-restart)
goto :fail
:arg_known
if /i "%~1"=="--no-desktop" set "INSTALL_DESKTOP="
if /i "%~1"=="--no-restart" set "RESTART_SERVICE="
shift
goto :parse_args
:args_done
if not defined INSTALL_DESKTOP echo Skipping: desktop app install
if not defined RESTART_SERVICE echo Skipping: server stop and restart

set "CLI_DIST=%~dp0packages\cli\dist\cli-windows-x64-baseline"
set "CLI_BIN=%CLI_DIST%\bin\opencode.exe"
set "CLI_PKG=%CLI_DIST%\package.json"
set "DESKTOP_CLI_VERSION_FILE=%~dp0packages\desktop\dist\opencode-cli.version"
rem The newest setup package in the dist folder: the version in its name is
rem unique per build-all-windows.bat run.
set "INSTALLER="
for /f "delims=" %%f in ('dir /b /o-d "%~dp0packages\desktop\dist\OpenCode-Rune-*-windows-x64-setup.exe" 2^>nul') do (
    if not defined INSTALLER (
        set "INSTALLER=%~dp0packages\desktop\dist\%%f"
        goto :installer_found
    )
)
:installer_found

rem === Pre-flight checks ======================================================
if not exist "%CLI_BIN%" (
    echo ERROR: no built CLI at %CLI_BIN%. Run build-all-windows.bat first.
    goto :fail
)
if not exist "%INSTALLER%" (
    echo ERROR: no desktop installer at %INSTALLER%. Run build-all-windows.bat first.
    goto :fail
)

rem The desktop installer must bundle the same CLI version as the one being
rem installed: on start, the desktop adopts a running server that matches its
rem bundled CLI version, and replaces one that does not.
set "CLI_VERSION="
for /f "delims=" %%v in ('powershell -NoProfile -Command "(Get-Content -LiteralPath '%CLI_PKG%' -Raw | ConvertFrom-Json).version"') do set "CLI_VERSION=%%v"
set "DESKTOP_CLI_VERSION="
for /f "delims=" %%v in ('type "%DESKTOP_CLI_VERSION_FILE%" 2^>nul') do set "DESKTOP_CLI_VERSION=%%v"
if not defined CLI_VERSION (
    echo ERROR: could not read the CLI version from %CLI_PKG%
    goto :fail
)
if not defined DESKTOP_CLI_VERSION (
    echo ERROR: could not read the bundled CLI version from %DESKTOP_CLI_VERSION_FILE%
    goto :fail
)
if not "%CLI_VERSION%"=="%DESKTOP_CLI_VERSION%" (
    echo ERROR: CLI version %CLI_VERSION% does not match the desktop's bundled
    echo CLI version %DESKTOP_CLI_VERSION%. Run build-all-windows.bat to build
    echo both in the same pass.
    goto :fail
)
echo Build version: %CLI_VERSION%

rem === Stop the running background service ====================================
rem Stop every serve --service process, not just one: the background service
rem and the desktop app's bundled CLI can both run one, and a survivor keeps
rem the old version serving (or locks the CLI file) through the copy below.
rem The desktop app can respawn the service a moment after a stop, so the
rem stop runs several stop-and-wait passes and the copy below retries it:
rem running this with the desktop app open is fine.
rem The stop script must keep stdout machine-readable: for /f captures it into
rem %SURVIVORS%, so human messages go to stderr.
set "SURVIVORS="
for /f "delims=" %%s in ('powershell -NoProfile -ExecutionPolicy Bypass -Command "$w = { Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'opencode*' -and $_.CommandLine -like '*serve --service*' } | Select-Object -ExpandProperty ProcessId }; foreach ($i in 1..4) { $w.Invoke() | ForEach-Object { [Console]::Error.WriteLine('Stopping the running background service (pid ' + $_ + ').'); Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 750 }; $w.Invoke()"') do set "SURVIVORS=%%s"
if defined SURVIVORS (
    echo ERROR: a background service ^(pid %SURVIVORS%^) keeps respawning.
    echo Close the desktop app and re-run.
    goto :fail
)

rem === 1. Install the CLI =====================================================
rem A locked copy means the desktop respawned the service in the stop window:
rem stop again and retry instead of failing.
if not exist "%USERPROFILE%\.opencode\bin" mkdir "%USERPROFILE%\.opencode\bin" || goto :fail
set /a COPY_ATTEMPT=0
:copy_cli
set /a COPY_ATTEMPT+=1
copy /y "%CLI_BIN%" "%USERPROFILE%\.opencode\bin\" >nul 2>&1
if not errorlevel 1 goto :copy_done
if %COPY_ATTEMPT% geq 3 goto :copy_fail
echo The CLI file is locked ^(copy attempt %COPY_ATTEMPT%^); stopping the service and retrying.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$w = { Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'opencode*' -and $_.CommandLine -like '*serve --service*' } | Select-Object -ExpandProperty ProcessId }; foreach ($i in 1..4) { $w.Invoke() | ForEach-Object { [Console]::Error.WriteLine('Stopping the running background service (pid ' + $_ + ').'); Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 750 }; $w.Invoke()" >nul
goto :copy_cli
:copy_fail
echo ERROR: could not copy the CLI into %USERPROFILE%\.opencode\bin.
echo A running process keeps locking the file. Close the desktop app and re-run.
goto :fail
:copy_done
echo CLI installed: %USERPROFILE%\.opencode\bin\opencode.exe
echo %PATH% | findstr /i "%USERPROFILE%\.opencode\bin" >nul
if errorlevel 1 (
    echo WARNING: %USERPROFILE%\.opencode\bin is not in your PATH.
    echo Add the directory to your PATH to run "opencode" from any terminal
)

rem Verify the CLI embedded the locally built PTY daemon: the build records
rem the daemon's sha256, and the embedding stores that hash inside the CLI.
rem No match means the @opencode/pty npm prebuild was embedded instead.
set "PTY_SHA_FILE=%LOCALAPPDATA%\opencode-build-tools\opencode-pty.sha256"
rem Flat lines on purpose: percent vars inside a parenthesized block expand
rem at parse time, before the lines below run, so the errorlevel capture and
rem the check only work outside a block.
if not exist "%PTY_SHA_FILE%" (
    echo WARNING: no recorded PTY daemon sha256; skipping the daemon embed check
    goto :pty_skip
)
set "PTY_SHA="
for /f "delims=" %%h in ('type "%PTY_SHA_FILE%"') do set "PTY_SHA=%%h"
rem ReadAllBytes can fail while antivirus has the large binary locked, so
rem the read retries. The sha is ascii hex, so a string IndexOf over the
rem ascii-decoded bytes is exact and fast. Progress goes to stdout (the
rem install log).
powershell -NoProfile -ExecutionPolicy Bypass -Command "$bytes = $null; foreach ($a in 1..10) { try { $bytes = [IO.File]::ReadAllBytes($env:CLI_BIN); break } catch { Write-Output ('pty read attempt ' + $a + ' failed: ' + $_.Exception.Message); Start-Sleep -Milliseconds 3000 } }; if ($null -eq $bytes) { Write-Output 'pty verify: FAILED read (exit 2)'; exit 2 }; Write-Output ('pty verify: read ' + $bytes.Length + ' bytes'); $sha = $env:PTY_SHA; if ([string]::IsNullOrEmpty($sha)) { Write-Output 'pty verify: FAILED empty sha (exit 3)'; exit 3 }; $text = [Text.Encoding]::ASCII.GetString($bytes); $f = $text.IndexOf($sha, [StringComparison]::Ordinal); Write-Output ('pty verify: sha search done, found=' + $f); if ($f -lt 0) { Write-Output 'pty verify: FAILED not found (exit 1)'; exit 1 }"
set "PTY_VERIFY_ERROR=%errorlevel%"
if not "%PTY_VERIFY_ERROR%"=="0" (
    echo ERROR: the built CLI does not embed the locally built PTY daemon.
    echo Re-run build-all-windows.bat with its daemon step and re-install.
    goto :fail
)
echo PTY daemon embed verified
:pty_skip

rem === 2. Install the desktop app ============================================
if not defined INSTALL_DESKTOP goto :skip_desktop
echo.
echo Installing the desktop app. The installer runs silently: it closes the
echo app if it is still open, then relaunches it.
start /wait "" "%INSTALLER%" --silent --desktop-shortcut --launch
if errorlevel 1 (
    echo WARNING: the desktop installer did not complete successfully
) else (
    echo Desktop app installed
)
:skip_desktop

rem === 3. Restart the background server ======================================
rem "opencode service restart" starts the freshly installed CLI as the
rem registered service. The address, port and credentials come from the user
rem environment, so clients reconnect without re-authenticating.
if not defined RESTART_SERVICE goto :done

echo.
echo Restarting the background server.

rem Start the service from the installed CLI, not from the build output: a
rem service running from packages\cli\dist locks that directory on Windows
rem and breaks the next build.
set "OPENCODE_VERSION=%CLI_VERSION%"
"%USERPROFILE%\.opencode\bin\opencode.exe" service restart
if errorlevel 1 (
    echo ERROR: opencode service restart failed
    goto :fail
)

rem === 4. Verify the new server ==============================================
rem Reads the registration file, checks it is on the expected port, authenticates
rem against /api/info, checks the running version, and fetches the web UI shell
rem plus its entry script. The credential is used only inside PowerShell and
rem never printed.
rem The shell can lag the API for a moment right after a restart, so the
rem fetch gets five passes.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference = 'Stop'; $dir = Join-Path $env:USERPROFILE '.local\state\opencode'; $port = $env:OPENCODE_SERVER_PORT; if (-not $port) { $port = '42351' }; $want = 'http://127.0.0.1:' + $port; $reg = $null; foreach ($p in 1..20) { $reg = (Get-ChildItem $dir -Filter 'service*.json' -ErrorAction SilentlyContinue | ForEach-Object { try { Get-Content $_.FullName -Raw | ConvertFrom-Json } catch { $null } } | Where-Object { $_ -and $_.url -eq $want } | Select-Object -First 1).FullName; if ($reg) { break }; Start-Sleep -Milliseconds 1500 }; if (-not $reg) { throw ('no service registration for ' + $want + ' in ' + $dir) }; $info = Get-Content $reg -Raw | ConvertFrom-Json; $expectedPort = $env:OPENCODE_SERVER_PORT; if ($expectedPort -and ([uri]$info.url).Port -ne [int]$expectedPort) { throw ('server is on port ' + ([uri]$info.url).Port + ', expected ' + $expectedPort) }; $cred = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes($info.username + ':' + $info.password)); $h = @{ Authorization = 'Basic ' + $cred }; $api = Invoke-WebRequest -Uri ($info.url + '/api/info') -Headers $h -UseBasicParsing; $server = $api.Content | ConvertFrom-Json; if ($server.version -ne $env:OPENCODE_VERSION) { throw ('server version ' + $server.version + ' does not match ' + $env:OPENCODE_VERSION) }; if ($server.pid -ne $info.pid) { throw 'server process does not match the registration' }; $m = $null; foreach ($i in 1..5) { $shell = Invoke-WebRequest -Uri $info.url -Headers $h -UseBasicParsing; $m = [regex]::Match($shell.Content, '<script[^>]*\bsrc=' + [char]34 + '([^' + [char]34 + ']+)' + [char]34); if ($m.Success) { break }; Start-Sleep -Milliseconds 1500 }; if (-not $m.Success) { throw 'web UI shell names no entry script' }; $entry = Invoke-WebRequest -Uri ([uri]::new([uri]$info.url, $m.Groups[1].Value).AbsoluteUri) -Headers $h -UseBasicParsing; if ([int]$entry.Content.Length -eq 0) { throw 'web UI entry script is empty' }; Write-Output ('server ' + $server.version + ' at ' + $info.url + ' is serving the new web UI')"
set "VERIFY_ERROR=%errorlevel%"
if not "%VERIFY_ERROR%"=="0" (
    echo ERROR: the server restarted but verification failed
    goto :fail
)

echo.
echo The phone now reaches the new web UI. If it still looks old, force a
echo reload of the page (the web app can cache its interface).

rem === 5. Wake the agent session that launched this install (if any) =======
rem An agent session that started this install was interrupted by the service
rem stop above. Its conversation is durable server-side, so one enqueued
rem prompt wakes it to read this log and report. OPENCODE_SESSION_ID is in
rem the environment only when an agent launched the install; without it this
rem step is a no-op.
if not defined OPENCODE_SESSION_ID goto :wake_done
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference = 'Stop'; $dir = Join-Path $env:USERPROFILE '.local\state\opencode'; $port = $env:OPENCODE_SERVER_PORT; if (-not $port) { $port = '42351' }; $want = 'http://127.0.0.1:' + $port; $reg = $null; foreach ($p in 1..20) { $reg = (Get-ChildItem $dir -Filter 'service*.json' -ErrorAction SilentlyContinue | ForEach-Object { try { Get-Content $_.FullName -Raw | ConvertFrom-Json } catch { $null } } | Where-Object { $_ -and $_.url -eq $want } | Select-Object -First 1).FullName; if ($reg) { break }; Start-Sleep -Milliseconds 1500 }; if (-not $reg) { throw ('no service registration for ' + $want + ' in ' + $dir) }; $info = Get-Content $reg -Raw | ConvertFrom-Json; $cred = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes($info.username + ':' + $info.password)); $h = @{ Authorization = 'Basic ' + $cred }; $log = $env:TEMP + '\opencode\install-all.log'; $msg = 'The unattended desktop reinstall you launched has finished. Read the install log at ' + $log + ' and report whether the desktop install, the service restart, and the server verification succeeded.'; $body = @{ text = $msg } | ConvertTo-Json -Compress; Invoke-WebRequest -Uri ($info.url + '/api/session/' + $env:OPENCODE_SESSION_ID + '/prompt') -Method Post -Headers $h -Body $body -ContentType 'application/json' -UseBasicParsing | Out-Null; Write-Output ('wake prompt sent to session ' + $env:OPENCODE_SESSION_ID)"
set "WAKE_ERROR=%errorlevel%"
if not "%WAKE_ERROR%"=="0" (
    echo WARNING: could not send the wake prompt to session %OPENCODE_SESSION_ID%
)
:wake_done
if defined INSTALL_DESKTOP goto :done
echo.
echo NOTE: the desktop app was not updated. The previously installed desktop
echo app bundles the older CLI and would replace the server with it if started.
goto :done

:done
del "%LOCK%" >nul 2>nul
endlocal
exit /b 0

:fail
del "%LOCK%" >nul 2>nul
exit /b 1
