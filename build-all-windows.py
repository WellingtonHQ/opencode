#!/usr/bin/env python3
"""Build the CLI and the desktop installer on Windows.

This is the workhorse behind build-all-windows.bat (which owns the
single-instance lock and the --clean handling). It doctor's the toolchain
so the build works out of the box on a fresh machine, then runs the build
steps:

  - pinned bun (downloaded into %LOCALAPPDATA%\\opencode-build-tools if missing)
  - pinned zig (same, for the PTY daemon build)
  - rustup: the toolchain pinned by packages/desktop/rust-toolchain.toml and
    its wasm32-unknown-unknown target
  - wasm-bindgen CLI at the exact Cargo.lock version (cargo install if missing
    or stale; web.ps1 refuses a mismatch)
  - node_modules symlink repair: bun installs packages through symlinks into
    its .bun store. Windows 11 blocks traversal of symlinks created by
    untrusted processes, and bun is one, so a broken or freshly installed
    node_modules can fail with "untrusted mount point" / "Cannot find module"
    even though every file is present. The links are recreated through
    PowerShell (a trusted creator) from a manifest this script writes.

Then it builds, in order: bun install, the PTY daemon, the Rune web bundle
(packages/desktop/scripts/web.ps1), the CLI with the web UI embedded, and the
desktop installer (packages/desktop/apps/installer/scripts/package.ps1).

Nothing is installed and nothing is restarted by this script. Run
install-all-windows.bat afterwards.

Python 3.10+ standard library only; no pip dependencies.
"""

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
LOCAL_TOOLS = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "opencode-build-tools"
BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)
ZIG_VERSION = "0.16.0"  # pinned by packages/process-daemon/README.md


def log(msg=""):
    print(msg, flush=True)


def fail(msg):
    log()
    log(f"ERROR: {msg}")
    sys.exit(1)


def run(cmd, cwd=None, env=None, capture=False):
    """Run a command, streaming its output unless capture is set. A missing
    executable comes back as exit code 127 instead of a traceback. A
    transient Access-denied at launch - typically an antivirus scanning the
    exe - is retried a few times before failing."""
    attempt = 0
    while True:
        try:
            if capture:
                r = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True)
                return r.returncode, (r.stdout or "").strip()
            r = subprocess.run(cmd, cwd=cwd, env=env)
            return r.returncode, ""
        except FileNotFoundError:
            return 127, ""
        except PermissionError:
            attempt += 1
            if attempt >= 4:
                fail(
                    f"access denied launching {cmd[0]}. An antivirus may be "
                    f"scanning the file; wait a minute and re-run, or add the "
                    f"folder to its exclusions."
                )
            log(f"access denied launching {cmd[0]} - retrying in 5s (attempt {attempt})")
            time.sleep(5)


def download(url, dest):
    log(f"Downloading {url}")
    req = urllib.request.Request(url, headers={"User-Agent": BROWSER_UA})
    with urllib.request.urlopen(req, timeout=60) as resp, open(dest, "wb") as f:
        shutil.copyfileobj(resp, f)


def pinned_dir_for(arch):
    LOCAL_TOOLS.mkdir(parents=True, exist_ok=True)
    return LOCAL_TOOLS


def bun_arch():
    return "aarch64" if os.environ.get("PROCESSOR_ARCHITECTURE", "").upper() == "ARM64" else "x64"


def zig_arch():
    return "aarch64" if bun_arch() == "aarch64" else "x86_64"


def ensure_bun(env):
    """Return the bun exe to use: the system bun if it matches the pin, otherwise
    the pinned release downloaded into %LOCALAPPDATA%."""
    pkg = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    pm = pkg.get("packageManager", "")
    m = re.match(r"^bun@([0-9]+[.][0-9]+[.][0-9]+)$", pm)
    if not m:
        fail(f"could not read a bun version from packageManager in package.json - got {pm!r}")
    version = m.group(1)

    code, out = run(["bun", "--version"], env=env, capture=True)
    if code == 0 and out == version:
        log(f"bun {version} (system)")
        return Path(shutil.which("bun"))

    log(f"=== bun {version} required; system bun is {out or 'missing'} ===")
    bun_dir = LOCAL_TOOLS / f"bun-{version}-windows-{bun_arch()}"
    bun_exe = bun_dir / "bun.exe"
    if not bun_exe.exists():
        bun_dir.mkdir(parents=True, exist_ok=True)
        zip_path = LOCAL_TOOLS / f"bun-{version}-windows-{bun_arch()}.zip"
        url = (
            "https://github.com/oven-sh/bun/releases/download/bun-v"
            + version
            + f"/bun-windows-{bun_arch()}.zip"
        )
        download(url, zip_path)
        with zipfile.ZipFile(zip_path) as zf:
            names = [n for n in zf.namelist() if n.endswith("bun.exe")]
            if not names:
                fail(f"the bun download did not contain bun.exe: {url}")
            with zf.open(names[0]) as src, open(bun_exe, "wb") as dst:
                shutil.copyfileobj(src, dst)
        zip_path.unlink(missing_ok=True)

    code, out = run([str(bun_exe), "--version"], env=env, capture=True)
    if code != 0 or out != version:
        fail(
            f"{bun_exe} reports {out or 'no version'}, expected {version}. "
            f"Delete {bun_dir} and re-run."
        )
    env["PATH"] = str(bun_dir) + os.pathsep + env.get("PATH", "")
    log(f"bun {version} ({bun_dir})")
    return bun_exe


def ensure_zig(env):
    """Return the zig exe to use for the PTY daemon build."""
    code, out = run(["zig", "version"], env=env, capture=True)
    if code == 0 and out == ZIG_VERSION:
        log(f"zig {ZIG_VERSION} (system)")
        return Path(shutil.which("zig"))

    log(f"=== zig {ZIG_VERSION} required; system zig is {out or 'missing'} ===")
    zig_dir = LOCAL_TOOLS / f"zig-{ZIG_VERSION}-windows-{bun_arch()}"
    zig_exe = zig_dir / "zig.exe"
    # The ghostty build inside the PTY daemon needs the full zig distribution
    # (zig.exe plus its lib/ directory); a bare zig.exe fails with "unable to
    # find zig installation directory".
    if not zig_exe.exists() or not (zig_dir / "lib").is_dir():
        if zig_dir.exists():
            shutil.rmtree(zig_dir, ignore_errors=True)
        zip_path = LOCAL_TOOLS / f"zig-{ZIG_VERSION}-windows-{bun_arch()}.zip"
        url = f"https://ziglang.org/download/{ZIG_VERSION}/zig-{zig_arch()}-windows-{ZIG_VERSION}.zip"
        download(url, zip_path)
        stage = Path(tempfile.mkdtemp(prefix="opencode-zig-stage-"))
        try:
            with zipfile.ZipFile(zip_path) as zf:
                zf.extractall(stage)
            top = next(iter(stage.iterdir()))
            zig_dir.mkdir(parents=True, exist_ok=True)
            for item in top.iterdir():
                shutil.move(str(item), str(zig_dir / item.name))
        finally:
            zip_path.unlink(missing_ok=True)
            shutil.rmtree(stage, ignore_errors=True)

    code, out = run([str(zig_exe), "version"], env=env, capture=True)
    if code != 0 or out != ZIG_VERSION:
        fail(
            f"{zig_exe} reports {out or 'no version'}, expected {ZIG_VERSION}. "
            f"Delete {zig_dir} and re-run."
        )
    env["PATH"] = str(zig_dir) + os.pathsep + env.get("PATH", "")
    log(f"zig {ZIG_VERSION} ({zig_dir})")
    return zig_exe


def dist_guard():
    """A process running from packages\\cli\\dist locks that directory on Windows and
    breaks the build's cleanup, so fail fast with a clear hint."""
    ps = (
        "Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'opencode*' -and "
        "$_.CommandLine -like '*\\packages\\cli\\dist*' } | "
        "Select-Object -ExpandProperty ProcessId"
    )
    code, out = run(["powershell", "-NoProfile", "-Command", ps], capture=True)
    pids = [line.strip() for line in out.splitlines() if line.strip().isdigit()]
    if pids:
        fail(
            "process " + ", ".join(pids) + " is running from packages\\cli\\dist. "
            "Stop the background service first (opencode service stop), then re-run."
        )


def build_version():
    # Unique per run: the desktop stages its private CLI under a version-named
    # folder and reuses an existing stage with the same version, so rebuilding
    # with the same version would silently ship the old CLI.
    return "0.0.0-dev-" + time.strftime("%Y%m%d%H%M%S")


STANDARD_CHANNELS = ("latest", "dev", "beta", "next")


def cli_channel(cli_env):
    """The channel the CLI build bakes in. Mirrors
    packages/script/src/index.ts: the OPENCODE_CHANNEL env var wins, then a
    non-preview OPENCODE_VERSION means "latest", then the current git branch
    (sanitized), then "detached"."""
    ch = cli_env.get("OPENCODE_CHANNEL")
    if ch:
        return ch
    v = cli_env.get("OPENCODE_VERSION", "")
    if v and not v.startswith("0.0.0-"):
        return "latest"
    branch = subprocess.run(
        ["git", "branch", "--show-current"], cwd=ROOT, capture_output=True, text=True
    ).stdout.strip()
    if not branch:
        return "detached"
    channel = re.sub(r"[^a-zA-Z0-9._-]", "-", branch)
    return channel if re.match(r"^[a-zA-Z0-9]", channel) else f"branch-{channel}"


def service_filename(channel):
    """The registration file the channel's CLI writes. Mirrors
    packages/cli/src/services/service-config.ts filename(): the standard
    channels share service.json, any other channel gets service-<channel>.json."""
    if channel in STANDARD_CHANNELS:
        return "service.json"
    return "service-" + re.sub(r"[^a-zA-Z0-9._-]", "-", channel) + ".json"


def rust_doctor():
    """Ensure rustup has the toolchain pinned by rust-toolchain.toml and the
    wasm32-unknown-unknown target the web build needs."""
    code, out = run(["rustc", "--version"], capture=True)
    if code != 0:
        fail("rustc was not found. Install Rust with rustup (https://rustup.rs) and re-run.")
    log(f"{out}")

    toml_path = ROOT / "packages" / "desktop" / "rust-toolchain.toml"
    text = toml_path.read_text(encoding="utf-8")
    m = re.search(r'^\s*channel\s*=\s*"([^"]+)"', text, re.M)
    if not m:
        fail(f"could not read channel from {toml_path}")
    channel = m.group(1)
    m = re.search(r"^\s*components\s*=\s*\[([^\]]*)\]", text, re.M)
    components = re.findall(r'"([^"]+)"', m.group(1)) if m else []

    code, out = run(["rustup", "toolchain", "list"], capture=True)
    if channel not in out:
        log(f"=== Installing Rust toolchain {channel} ===")
        cmd = ["rustup", "toolchain", "install", channel]
        for c in components:
            cmd += ["--component", c]
        code, _ = run(cmd)
        if code != 0:
            fail(f"rustup toolchain install {channel} failed")

    code, out = run(
        ["rustup", "target", "add", "wasm32-unknown-unknown", "--toolchain", channel],
        capture=True,
    )
    if code != 0:
        fail(f"rustup target add wasm32-unknown-unknown failed: {out}")
    log(f"rust toolchain {channel} with wasm32-unknown-unknown target: ready")


def wasm_bindgen_doctor():
    """Ensure the wasm-bindgen CLI matches Cargo.lock's wasm-bindgen version;
    web.ps1 throws on a mismatch, so install the exact version if needed."""
    lock_path = ROOT / "packages" / "desktop" / "Cargo.lock"
    m = re.search(r'^name = "wasm-bindgen"\nversion = "([^"]+)"', lock_path.read_text(encoding="utf-8"), re.M)
    if not m:
        fail(f"could not read the wasm-bindgen version from {lock_path}")
    want = m.group(1)

    code, out = run(["wasm-bindgen", "--version"], capture=True)
    have = out.replace("wasm-bindgen ", "").strip() if code == 0 else ""
    if have == want:
        log(f"wasm-bindgen {have}: matches Cargo.lock")
        return

    log(f"=== wasm-bindgen {have or 'missing'} does not match Cargo.lock's {want}: installing ===")
    code, _ = run(["cargo", "install", "wasm-bindgen-cli", "--version", want, "--locked"])
    if code != 0:
        fail(f"cargo install wasm-bindgen-cli --version {want} --locked failed")

    code, out = run(["wasm-bindgen", "--version"], capture=True)
    if code != 0 or out.replace("wasm-bindgen ", "").strip() != want:
        fail(
            f"wasm-bindgen still reports {out if code == 0 else 'not found'}, expected {want}. "
            f"Check that %USERPROFILE%\\.cargo\\bin is on PATH."
        )
    log(f"wasm-bindgen {want}: installed")


def find_node_modules_dirs(root):
    """Every node_modules directory in the repo. None of them is descended
    into here (each is walked separately for its symlinks), and build-output
    trees are skipped."""
    dirs = []
    for dirpath, dirnames, _ in os.walk(root, followlinks=False):
        if "node_modules" in dirnames:
            dirs.append(Path(dirpath) / "node_modules")
        dirnames[:] = [d for d in dirnames if d not in (".git", "target", "dist", "node_modules")]
    return dirs


def collect_links(nm):
    """Every symlink under one node_modules directory, as [link, target]
    pairs with absolute targets."""
    links = []
    for dirpath, dirnames, filenames in os.walk(nm, followlinks=False):
        for entry in list(dirnames) + list(filenames):
            full = Path(dirpath) / entry
            if not full.is_symlink():
                continue
            target = os.readlink(full)
            if not os.path.isabs(target):
                target = os.path.normpath(os.path.join(dirpath, target))
            links.append([str(full), target])
    return links


def link_blocked(link, target):
    """True if traversing the link fails, which on Windows 11 means the
    untrusted-mount-point block. A link to a plain file is never blocked."""
    if os.path.isfile(target):
        return False
    try:
        with os.scandir(link) as it:
            next(it, None)
        return False
    except OSError:
        return True


def audit_node_modules(root):
    """Walk every node_modules directory and classify its symlinks. Returns
    (total, blocked) where blocked is the list of [link, target] pairs that
    cannot be traversed."""
    total = 0
    blocked = []
    for nm in find_node_modules_dirs(root):
        for link, target in collect_links(nm):
            total += 1
            if link_blocked(link, target):
                blocked.append([link, target])
    return total, blocked


def probe_node_modules(root):
    """True if every node_modules symlink is traversable, False if any is
    blocked, None if there are no node_modules directories at all."""
    total, blocked = audit_node_modules(root)
    if total == 0:
        return None
    return len(blocked) == 0


REPAIR_PS = """
param([Parameter(Mandatory)][string]$Manifest)
$ErrorActionPreference = 'Stop'
$pairs = Get-Content -Raw -LiteralPath $Manifest | ConvertFrom-Json
$fixed = 0
foreach ($p in $pairs) {
  $link = [string]$p[0]
  $target = [string]$p[1]
  if (Test-Path -LiteralPath $link) {
    Remove-Item -LiteralPath $link -Force
  }
  $parent = Split-Path -Parent $link
  if (-not (Test-Path -LiteralPath $parent)) {
    New-Item -ItemType Directory -Force -Path $parent | Out-Null
  }
  New-Item -ItemType SymbolicLink -Path $link -Target $target -Force | Out-Null
  $fixed++
  if ($fixed % 2000 -eq 0) { Write-Output ("recreated $fixed of $($pairs.Count) so far") }
}
Write-Output ("recreated $fixed of $($pairs.Count) blocked symlinks")
"""


def repair_node_modules(root):
    """Recreate the blocked node_modules symlinks through PowerShell. Windows
    11 blocks traversal of symlinks created by untrusted processes (bun is
    one), but PowerShell is a trusted creator, so links it recreates work for
    Node, bun, and cargo alike. Returns the number of links recreated."""
    total, blocked = audit_node_modules(root)
    if not blocked:
        return 0

    if not shutil.which("pwsh"):
        fail(
            "pwsh (PowerShell 7) is required for symlink repair. Install it from "
            "https://aka.ms/powershell and re-run."
        )
    log(f"=== Repairing {len(blocked)} of {total} node_modules symlinks through pwsh ===")
    tmp = tempfile.mkdtemp(prefix="opencode-symlink-repair-")
    try:
        manifest = Path(tmp) / "links.json"
        manifest.write_text(json.dumps(blocked), encoding="utf-8")
        ps1 = Path(tmp) / "repair.ps1"
        ps1.write_text(REPAIR_PS, encoding="utf-8")
        # pwsh (PowerShell 7), not powershell (5.1): on this machine 5.1 lacks the
        # symlink-creation privilege (needs elevation or Developer Mode), while
        # pwsh creates the links fine.
        code, _ = run(["pwsh", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(ps1), "-Manifest", str(manifest)])
        if code != 0:
            fail(
                "symlink repair failed. If pwsh cannot create symbolic links, "
                "enable Developer Mode (Settings > Privacy & security > For developers) "
                "or run the build elevated, then re-run."
            )
        return len(blocked)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def workspace_link_pairs(root):
    """Desired (link, target) pairs for linking each workspace package into the
    root node_modules from its packages/<dir> directory."""
    pkgs = root / "packages"
    pairs = []
    if not pkgs.is_dir():
        return pairs
    for d in sorted(pkgs.iterdir()):
        pj = d / "package.json"
        if not d.is_dir() or not pj.is_file():
            continue
        try:
            name = json.loads(pj.read_text(encoding="utf-8")).get("name")
        except (OSError, json.JSONDecodeError):
            continue
        if not name:
            continue
        pairs.append((root / "node_modules" / name, d))
    return pairs


def clean_node_modules(root):
    """Remove every node_modules directory so bun installs into a clean tree.
    bun on Windows fails with EEXIST when it finds pre-existing workspace
    symlinks, and it mismanages a partially repaired tree, so a clean install
    is the reliable path."""
    removed = 0
    for nm in find_node_modules_dirs(root):
        shutil.rmtree(nm, ignore_errors=True)
        removed += 1
    if removed:
        log(f"removed {removed} node_modules directories")
    return removed


def fixup_workspace_links(root):
    """Create the workspace symlinks bun did not create. bun on Windows leaves
    some workspace packages unlinked in the root node_modules, so imports of
    them fail to resolve."""
    created = 0
    for link, target in workspace_link_pairs(root):
        if link.is_symlink() or link.exists():
            continue
        link.parent.mkdir(parents=True, exist_ok=True)
        os.symlink(target, link)
        created += 1
    if created:
        log(f"created {created} missing workspace symlinks")
    return created


def run_step(name, cmd, cwd=None, env=None, repair_on_failure=False):
    log(f"=== {name} ===")
    for attempt in (1, 2):
        code, _ = run(cmd, cwd=cwd, env=env)
        if code == 0:
            return
        if attempt == 1 and repair_on_failure and probe_node_modules(ROOT) is False:
            log(f"step {name} failed (exit {code}); node_modules symlinks are blocked - repairing and retrying")
            repair_node_modules(ROOT)
            continue
        fail(f"step {name} failed (exit {code})")


def main():
    env = dict(os.environ)

    code, _ = run(["pwsh", "--version"], capture=True)
    if code != 0:
        fail("pwsh (PowerShell 7) was not found. Install it from https://aka.ms/powershell and re-run.")

    bun_exe = ensure_bun(env)
    dist_guard()

    version = build_version()
    log(f"=== Build version {version} ===")

    rust_doctor()
    wasm_bindgen_doctor()
    clean_node_modules(ROOT)

    run_step(
        "Install dependencies",
        [str(bun_exe), "install", "--frozen-lockfile"],
        env=env,
        repair_on_failure=True,
    )
    # A fresh install creates its own symlinks; make sure they are traversable
    # before any step resolves packages through them, and add the workspace
    # links bun did not create.
    if probe_node_modules(ROOT) is False:
        repair_node_modules(ROOT)
    fixup_workspace_links(ROOT)

    zig_exe = ensure_zig(env)
    env["OPENCODE_ZIG_CPU"] = "baseline"
    pty_dist = ROOT / "packages" / "process-daemon" / "target" / "release"
    pty_bin = pty_dist / "opencode-pty.exe"
    run_step("Build the PTY daemon", ["cargo", "build", "--release"], cwd=ROOT / "packages" / "process-daemon", env=env)
    if not pty_bin.exists():
        fail(f"the daemon build did not produce {pty_bin}")
    env["OPENCODE_PTY_BIN"] = str(pty_bin)
    log(f"PTY daemon built: {pty_bin}")
    sha = hashlib.sha256(pty_bin.read_bytes()).hexdigest()
    LOCAL_TOOLS.mkdir(parents=True, exist_ok=True)
    (LOCAL_TOOLS / "opencode-pty.sha256").write_text(sha, encoding="utf-8")

    run_step(
        "Build the Rune web bundle",
        ["pwsh", "-NoProfile", "-File", str(ROOT / "packages" / "desktop" / "scripts" / "web.ps1"), "-NoServe"],
        cwd=ROOT / "packages" / "desktop",
        env=env,
    )
    web_out = ROOT / "packages" / "desktop" / "target" / "web"
    if not web_out.is_dir():
        fail("the web build did not produce packages\\desktop\\target\\web")
    log(f"Web bundle built: {web_out}")

    cli_dist = ROOT / "packages" / "cli" / "dist" / "cli-windows-x64-baseline"
    cli_bin = cli_dist / "bin" / "opencode.exe"
    cli_env = dict(env)
    cli_env["OPENCODE_TARGET"] = "windows-x64-baseline"
    # Pin the CLI's baked-in version to this build's version; without it the
    # CLI build falls back to OPENCODE_VERSION inherited from the environment
    # (e.g. the running service), which would stamp a stale version.
    cli_env["OPENCODE_VERSION"] = version
    run_step(
        "Build the CLI",
        [str(bun_exe), "run", "build", "--skip-install"],
        cwd=ROOT / "packages" / "cli",
        env=cli_env,
        repair_on_failure=True,
    )
    if not cli_bin.exists():
        fail(f"the CLI build did not produce {cli_bin}")
    log(f"CLI built: {cli_bin}")

    desktop_out = ROOT / "packages" / "desktop" / "dist"
    desktop_env = dict(env)
    desktop_env["OPENCODE_RUNE_VERSION"] = version
    desktop_env["OPENCODE_RUNE_BUILD_CHANNEL"] = "dev"
    desktop_env["OPENCODE_RUNE_CLI_BIN"] = str(cli_bin)
    # The desktop app discovers the background service by a build-time
    # filename (opencode-kit's option_env! OPENCODE_RUNE_SERVICE_FILE, default
    # service.json). Point it at the registration the CLI actually writes
    # (service-<channel>.json for non-standard channels), the same way
    # nix/desktop.nix does for prod; without it the app never finds the
    # service and retries starting its own every ~20s.
    service_file = service_filename(cli_channel(cli_env))
    desktop_env["OPENCODE_RUNE_SERVICE_FILE"] = service_file
    log(f"Desktop service registration file: {service_file}")
    # option_env! is not part of cargo's fingerprint, so a changed value would
    # not recompile opencode-kit on a non-clean build. Clear the crate's
    # fingerprints to force it.
    for profile in ("debug", "release"):
        fp = ROOT / "packages" / "desktop" / "target" / profile / ".fingerprint"
        if fp.is_dir():
            for d in fp.glob("opencode-kit-*"):
                shutil.rmtree(d, ignore_errors=True)
    run_step(
        "Build and package the desktop",
        ["pwsh", "-NoProfile", "-File", str(ROOT / "packages" / "desktop" / "apps" / "installer" / "scripts" / "package.ps1"),
         "-Out", str(desktop_out), "-Profile", "dev"],
        cwd=ROOT / "packages" / "desktop",
        env=desktop_env,
    )
    installer = desktop_out / f"OpenCode-Rune-{version}-windows-x64-setup.exe"
    if not installer.exists():
        fail(f"the desktop build did not produce {installer}")
    (desktop_out / "opencode-cli.version").write_text(version, encoding="utf-8")
    log(f"Desktop installer built: {installer}")

    log()
    log("=== Build complete ===")
    log(f"Desktop installer: {installer}")
    log(f"CLI binary:        {cli_bin}")
    log(f"Build version:     {version}")
    log()
    log("Nothing was installed and nothing was restarted. To install the CLI and")
    log("the desktop app, and to optionally restart the background server, run:")
    log("  install-all-windows.bat")


if __name__ == "__main__":
    main()
