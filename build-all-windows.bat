@echo off
setlocal EnableExtensions

rem === Single-instance lock ================================================
rem Two concurrent runs race on the shared dist directories and can package a
rem half-written build (for example an empty out\renderer). install-all-windows
rem uses the same lock, so a build and an install can never run at once. The
rem lock is removed on every exit path; a lock left behind by a killed run is
rem stale and is cleaned up here once it is older than 45 minutes (longer than
rem any build or install takes), so a crashed run can never block the next
rem one. Kept flat, in no parenthesized block: a block is parsed and its
rem variables expanded before any of its lines run, so a value set inside it
rem is not visible to later lines of the same block.
set "LOCK=%TEMP%\opencode-build-all.%USERNAME%.lock"
set "LOCK_STALE="
if not exist "%LOCK%" goto :lock_free
for /f "delims=" %%s in ('powershell -NoProfile -Command "if (((Get-Date) - (Get-Item -LiteralPath '%LOCK%').LastWriteTime) -gt [TimeSpan]::FromMinutes(45)) { 'stale' }"') do set "LOCK_STALE=%%s"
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

rem === Arguments =============================================================
rem --clean: delete the build-artifact directories before building, forcing a
rem full recompile (the cargo cache, the CLI output, and the desktop installer
rem output). A clean build is slow: the wasm step recompiles every Rust crate.
rem Only a process running the exe from packages\cli\dist blocks this (a running
rem process locks its own exe on Windows); the normal background service runs
rem from the installed location and does not.
set "DO_CLEAN="
if /i "%~1"=="--clean" (
    set "DO_CLEAN=1"
    goto :args_done
)
if not "%~1"=="" (
    echo ERROR: unknown argument %~1
    echo Usage: build-all-windows.bat [--clean]
    goto :fail
)
:args_done
if defined DO_CLEAN (
    echo === Clean build: removing build artifacts ===
    rmdir /s /q "%~dp0packages\desktop\target" 2>nul
    rmdir /s /q "%~dp0packages\cli\dist" 2>nul
    rmdir /s /q "%~dp0packages\desktop\dist" 2>nul
    if exist "%~dp0packages\desktop\target" (
        echo ERROR: could not remove packages\desktop\target.
        echo A process may be locking it. Stop any server running from
        echo packages\cli\dist, then re-run.
        goto :fail
    )
    echo Build artifacts removed.
)

rem ============================================================================
rem Build the CLI (with its embedded web UI) and the desktop app installer in
rem one pass. Nothing is installed and nothing is restarted by this script.
rem
rem Usage:
rem   build-all-windows.bat            build the CLI and the desktop installer
rem   build-all-windows.bat --clean    clean build: remove the build-artifact
rem                                    directories first, forcing a full recompile
rem
rem Run install-all-windows.bat afterwards to install the CLI and the desktop
rem app, and to optionally restart the background server.
rem
rem Everything after the lock and clean is orchestrated by build-all-windows.py
rem (Python 3, standard library only). It doctor's the toolchain first, so the
rem build works out of the box on a machine that is missing pieces:
rem
rem   - pinned bun and zig (downloaded into %LOCALAPPDATA%\opencode-build-tools
rem     when the system copy is missing or the wrong version)
rem   - rustup's toolchain pinned by packages\desktop\rust-toolchain.toml and
rem     its wasm32-unknown-unknown target
rem   - the wasm-bindgen CLI at Cargo.lock's exact version (web.ps1 refuses a
rem     mismatch; the doctor cargo-installs the right one)
rem   - node_modules symlinks: Windows 11 blocks traversal of symlinks created
rem     by untrusted processes, and bun is one. A broken node_modules then
rem     fails with "untrusted mount point" / "Cannot find module" even though
rem     every file is present; the doctor recreates the links through
rem     PowerShell, which is a trusted creator
rem
rem Then it builds, in order: bun install, the PTY daemon (zig), the Rune web
rem bundle (packages\desktop\scripts\web.ps1), the CLI with the web UI
rem embedded, and the desktop installer
rem (packages\desktop\apps\installer\scripts\package.ps1). See the py file's
rem header for the full story of each step.
rem
rem Building never restarts anything. The install script restarts the server
rem unless run with --no-restart.
rem ============================================================================

rem === Delegate to Python =====================================================
set "PY="
for /f "delims=" %%p in ('where python 2^>nul') do if not defined PY set "PY=%%p"
if not defined PY (
    echo ERROR: Python 3 is required by build-all-windows.py and was not found on PATH.
    echo Install Python 3 ^(https://www.python.org/downloads/^) and re-run.
    goto :fail
)
"%PY%" "%~dp0build-all-windows.py"
if errorlevel 1 goto :fail
goto :done

:done
del "%LOCK%" >nul 2>nul
endlocal
exit /b 0

:fail
del "%LOCK%" >nul 2>nul
exit /b 1
