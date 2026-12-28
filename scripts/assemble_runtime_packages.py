#!/usr/bin/env python3
"""Assemble the per-platform runtime npm packages.

The published CLI has no framework checkout and no packaged ``python-runtime/``
directory, so the interpreter and the egress proxy ship as optional npm
dependencies keyed by platform: ``@steerable/runtime-<target>``. npm installs
the one whose ``os``/``cpu`` match the host, so a single ``npm install -g`` is
enough on every supported platform.

Inputs are the artifacts CI already builds and signs:

  * ``steerable-sidecar-<target>/``  (``sidecar-build.yml``)
  * ``steerable-egress-proxy-bin-<version>-<target>`` (Rust release asset)
  * ``rust-artifacts.lock.json`` (pins the engine version)

Each package carries a ``runtime.json`` descriptor with package-relative paths
and SHA-256 digests. ``packages/agent-shell/ts/src/sidecar/platform-runtime.ts``
is the only reader; it verifies the two executables on first use and every
declared file under ``doctor --deep``.

Usage:
  python scripts/assemble_runtime_packages.py \
      --sidecar-root artifacts --egress-root artifacts --out dist/runtime

  --dry-run assembles everything and reports sizes without writing package
  metadata, so a release rehearsal can run before the artifacts exist.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# target → (npm os, npm cpu)
PLATFORM_FIELDS: dict[str, tuple[str, str]] = {
    "darwin-arm64": ("darwin", "arm64"),
    "darwin-x64": ("darwin", "x64"),
    "linux-x64": ("linux", "x64"),
    "linux-arm64": ("linux", "arm64"),
    "win32-x64": ("win32", "x64"),
}

# Files worth hashing up front: the executables the boot path runs. Everything
# under these trees is still listed, so `--deep` can verify the whole bundle.
HASHED_EXECUTABLES = ("sidecarBinary", "sidecarPython", "runCodePython", "egressProxy", "winSpawnHelper")

DEFAULT_BUDGET_MB = 40


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def artifact_version(root: Path) -> str:
    lock = json.loads((root / "rust-artifacts.lock.json").read_text(encoding="utf-8"))
    version = lock.get("artifactVersion")
    if not isinstance(version, str) or not version:
        raise SystemExit("rust-artifacts.lock.json has no artifactVersion")
    return version


def package_version(root: Path) -> str:
    manifest = json.loads((root / "package.json").read_text(encoding="utf-8"))
    return str(manifest["version"])


def find_artifact(root: Path, stem: str, target: str) -> Path | None:
    """@returns A helper binary for one target, matched by name stem."""
    for path in sorted(root.glob(f"*{stem}*")):
        if path.is_file() and target in path.name:
            return path
    return None


def find_egress(egress_root: Path, version: str, target: str) -> Path | None:
    suffix = ".exe" if target == "win32-x64" else ""
    candidate = egress_root / f"steerable-egress-proxy-bin-{version}-{target}{suffix}"
    if candidate.is_file():
        return candidate
    # `fetch_verified_artifacts.py egress` writes the binary under the cache
    # directory name it prints; accept that layout too.
    for path in sorted(egress_root.glob(f"*{target}*")):
        if path.is_file() and path.name.startswith("steerable-egress-proxy"):
            return path
    return None


def restore_executable_bits(package_dir: Path) -> list[str]:
    """Re-applies the executable bit to everything that needs it.

    An npm tarball does not carry POSIX modes: `npm install` writes files as
    644, so the bundled interpreter and the console scripts under
    `python/bin/` arrive non-executable and every spawn fails with EACCES. The
    egress proxy kept its mode only because this script chmods it explicitly.

    Directories that hold executables by definition: the interpreter's `bin/`
    and the package's own `bin/`.
    """
    touched: list[str] = []
    for directory in sorted(package_dir.rglob("*")):
        if not directory.is_dir():
            continue
        if directory.name != "bin":
            continue
        for entry in sorted(directory.iterdir()):
            if entry.is_file():
                entry.chmod(entry.stat().st_mode | 0o755)
                touched.append(str(entry.relative_to(package_dir)))
    return touched


def declared_files(package_dir: Path) -> list[dict[str, str]]:
    """Every shipped file except the descriptor itself, with its digest."""
    rows: list[dict[str, str]] = []
    for path in sorted(package_dir.rglob("*")):
        if not path.is_file() or path.name == "runtime.json":
            continue
        rows.append({"path": path.relative_to(package_dir).as_posix(), "sha256": sha256_file(path)})
    return rows


def sidecar_binary(sidecar_root: Path, version: str, target: str) -> Path | None:
    """@returns The native Rust sidecar executable for ``target``, when present."""
    exe_name = "steerable-sidecar.exe" if target == "win32-x64" else "steerable-sidecar"
    suffix = ".exe" if target == "win32-x64" else ""
    for candidate in (
        sidecar_root / f"steerable-sidecar-{target}" / exe_name,
        sidecar_root / target / exe_name,
        sidecar_root / f"steerable-sidecar-{target}" / "bin" / exe_name,
        sidecar_root / f"steerable-sidecar-bin-{version}-{target}{suffix}",
    ):
        if candidate.is_file():
            return candidate
    for path in sorted(sidecar_root.glob(f"*{target}*")):
        if path.is_file() and path.name.startswith("steerable-sidecar"):
            return path
    return None


def sidecar_layout(bundle: Path) -> tuple[str, str]:
    """Relative interpreter paths inside a legacy Python sidecar bundle."""
    for python in ("python/bin/python3", "python/python3", "python/python.exe", "bin/python3"):
        if (bundle / python).is_file():
            return python, python
    raise SystemExit(
        f"sidecar bundle {bundle} has no python interpreter "
        "(looked for python/bin/python3, python/python3, python/python.exe, bin/python3)"
    )


def sidecar_bundle(sidecar_root: Path, target: str, version: str = "") -> Path | None:
    """@returns The native sidecar binary or legacy bundle directory for ``target``."""
    native = sidecar_binary(sidecar_root, version, target)
    if native is not None:
        return native
    for candidate in (sidecar_root / f"steerable-sidecar-{target}", sidecar_root / target):
        if candidate.is_dir():
            return candidate
    return None


def build_package(
    *,
    root: Path,
    target: str,
    sidecar_root: Path,
    egress_root: Path,
    out: Path,
    version: str,
    engine_version: str,
    budget_mb: int,
) -> dict:
    os_name, cpu = PLATFORM_FIELDS[target]

    package_dir = out / f"runtime-{target}"
    if package_dir.exists():
        shutil.rmtree(package_dir)
    package_dir.mkdir(parents=True)

    native_bin = sidecar_binary(sidecar_root, engine_version, target)
    sidecar_bin_relative: str | None = None
    sidecar_py_relative: str | None = None
    run_code_py_relative: str | None = None
    package_files: list[str] = ["runtime.json", "bin"]

    if native_bin is not None:
        bin_dir = package_dir / "bin"
        bin_dir.mkdir(exist_ok=True)
        sidecar_name = "steerable-sidecar.exe" if target == "win32-x64" else "steerable-sidecar"
        shutil.copy2(native_bin, bin_dir / sidecar_name)
        (bin_dir / sidecar_name).chmod(0o755)
        sidecar_bin_relative = f"bin/{sidecar_name}"
    else:
        bundle = sidecar_bundle(sidecar_root, target, engine_version)
        if bundle is None or not bundle.is_dir():
            raise SystemExit(f"missing sidecar binary or bundle for {target} (looked in {sidecar_root})")
        sidecar_python, run_code_python = sidecar_layout(bundle)
        shutil.copytree(bundle, package_dir / "python-runtime")
        sidecar_py_relative = f"python-runtime/{sidecar_python}"
        run_code_py_relative = f"python-runtime/{run_code_python}"
        package_files = ["runtime.json", "python-runtime", "bin"]

    # The Windows sidecar refuses to start without its spawn helper (it is the
    # only confinement the host has there), so a win32-x64 package without one
    # installs a CLI that cannot run a turn. Missing is reported, not fatal:
    # the Rust release does not publish the helper yet.
    helper_relative: str | None = None
    if target == "win32-x64":
        helper_source = find_artifact(egress_root, "win-spawn-helper", target)
        if helper_source is None:
            print(
                f"::warning::win32-x64 ships without win-spawn-helper.exe; "
                "the sidecar will refuse to start on Windows",
                file=sys.stderr,
            )
        else:
            bin_dir = package_dir / "bin"
            bin_dir.mkdir(exist_ok=True)
            shutil.copy2(helper_source, bin_dir / "win-spawn-helper.exe")
            helper_relative = "bin/win-spawn-helper.exe"

    egress = find_egress(egress_root, engine_version, target)
    egress_relative: str | None = None
    if egress is not None:
        bin_dir = package_dir / "bin"
        # The Windows helper may have created it already.
        bin_dir.mkdir(exist_ok=True)
        egress_name = "steerable-egress-proxy.exe" if target == "win32-x64" else "steerable-egress-proxy"
        shutil.copy2(egress, bin_dir / egress_name)
        (bin_dir / egress_name).chmod(0o755)
        egress_relative = f"bin/{egress_name}"

    # Do this before hashing: the digests cover file bytes, but the runtime
    # check also spawns these files, and a non-executable interpreter fails
    # only on a real install.
    executables = restore_executable_bits(package_dir)
    if not executables:
        raise SystemExit(f"{target}: no executables found under bin/; the bundle layout changed")

    total = sum(path.stat().st_size for path in package_dir.rglob("*") if path.is_file())
    total_mb = total / 1024 / 1024
    if total_mb > budget_mb:
        raise SystemExit(f"{target}: {total_mb:.1f} MB exceeds the {budget_mb} MB budget")

    descriptor = {
        "schemaVersion": 1,
        "target": target,
        "engineVersion": engine_version,
        "packageVersion": version,
        "sidecarBinary": sidecar_bin_relative,
        "sidecarPython": sidecar_py_relative,
        "runCodePython": run_code_py_relative,
        "egressProxy": egress_relative,
        "winSpawnHelper": helper_relative,
        "files": declared_files(package_dir),
    }
    (package_dir / "runtime.json").write_text(
        json.dumps(descriptor, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    (package_dir / "package.json").write_text(
        json.dumps(
            {
                "name": f"@steerable/runtime-{target}",
                "version": version,
                "description": f"Steerable runtime bundle for {target}: native Rust sidecar and egress proxy.",
                "license": "Apache-2.0",
                "homepage": "https://steerableframework.com/",
                "repository": {
                    "type": "git",
                    "url": "git+https://github.com/pathlyapp/steerable.git",
                    "directory": "packages/agent-shell/ts",
                },
                "os": [os_name],
                "cpu": [cpu],
                "files": package_files,
                "publishConfig": {"access": "public", "provenance": True},
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    return {
        "target": target,
        "package": f"@steerable/runtime-{target}",
        "sizeMb": round(total_mb, 1),
        "egressProxy": egress_relative is not None,
        "files": len(descriptor["files"]),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sidecar-root", type=Path, default=ROOT / "artifacts")
    parser.add_argument("--egress-root", type=Path, default=ROOT / "artifacts")
    parser.add_argument("--out", type=Path, default=ROOT / "dist" / "runtime")
    parser.add_argument("--version", default=None, help="npm package version; defaults to the repo version")
    parser.add_argument("--engine-version", default=None, help="Rust artifact version; defaults to the lock")
    parser.add_argument("--budget-mb", type=int, default=DEFAULT_BUDGET_MB)
    parser.add_argument(
        "--target",
        action="append",
        default=None,
        help="Build only this target (repeatable); defaults to every published target",
    )
    parser.add_argument("--dry-run", action="store_true", help="Assemble and report, then delete the output")
    args = parser.parse_args(argv)

    version = args.version or package_version(ROOT)
    engine_version = args.engine_version or artifact_version(ROOT)
    targets = args.target or list(PLATFORM_FIELDS)

    for target in targets:
        if target not in PLATFORM_FIELDS:
            raise SystemExit(f"unknown target {target}; known: {', '.join(PLATFORM_FIELDS)}")

    # Report every missing bundle at once. CI logs are read on failure, and one
    # target per run means one pipeline re-run per missing platform.
    absent = [
        target
        for target in targets
        if sidecar_bundle(args.sidecar_root, target, engine_version) is None
    ]
    if absent:
        print(f"::error::missing sidecar bundles for: {', '.join(absent)}", file=sys.stderr)
        print(f"  looked in {args.sidecar_root}", file=sys.stderr)
        print("  the release builds them with .github/workflows/sidecar-build.yml", file=sys.stderr)
        return 1

    args.out.mkdir(parents=True, exist_ok=True)
    reports = []
    for target in targets:
        reports.append(
            build_package(
                root=ROOT,
                target=target,
                sidecar_root=args.sidecar_root,
                egress_root=args.egress_root,
                out=args.out,
                version=version,
                engine_version=engine_version,
                budget_mb=args.budget_mb,
            )
        )
        report = reports[-1]
        egress = "with egress proxy" if report["egressProxy"] else "NO egress proxy"
        print(f"::notice title=runtime package {target}::{report['sizeMb']} MB, {egress}")
    print(json.dumps({"version": version, "engineVersion": engine_version, "packages": reports}, indent=2))

    if args.dry_run:
        shutil.rmtree(args.out, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
