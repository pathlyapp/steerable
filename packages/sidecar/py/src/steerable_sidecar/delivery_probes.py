"""Network listener, UNIX domain socket, and CPU-only build probes for delivery."""

from __future__ import annotations

import os
import re
import socket
import stat
from collections.abc import Callable
from pathlib import Path

from steerable_agent_runtime.hooks import CompletionAction

# Instruction-named TCP services (qemu ``telnet 127.0.0.1 6665``, nginx
# on port 80). Not a listen-port retry for tasks that name no ports.
_TELNET_ADDR = re.compile(
    r"\btelnet\s+(\d{1,3}(?:\.\d{1,3}){3}|localhost)\s+(\d{1,5})\b",
    re.IGNORECASE,
)
_NGINX_PORT = re.compile(
    r"\bnginx\b[^\n]{0,80}\bon port\s+(\d{1,5})\b",
    re.IGNORECASE,
)
_LISTENING_PORT = re.compile(
    r"\blistening on port\s+(\d{1,5})\b",
    re.IGNORECASE,
)
_MAX_LISTEN_RETRIES = 4
# QEMU ``-serial telnet:...,server,nowait`` is a single client. Connecting
# to peek ``login:`` drains boot output; the hidden test then reads empty.
_PROC_TCP = Path("/proc/net/tcp")
_PROC_TCP6 = Path("/proc/net/tcp6")
_LISTEN_ST = "0A"
_TELNET_RETRY = (
    "The instruction names `telnet {host} {port}`. Nothing is listening "
    "on that port. Keep the VM running in the background "
    "(-daemonize / nohup) until the port is open; do not stop on a "
    "helper that exits after qemu starts."
)
_TELNET_PROXY_RETRY = (
    "The instruction names `telnet {host} {port}`. A userspace process "
    "({comm}) is listening there instead of the VM serial. Bind the "
    "hypervisor serial to that port directly (`-serial telnet:…`); a "
    "replay proxy will not run a live login."
)
_SCRIPT_LISTEN_COMM = re.compile(
    r"^(python(\d+(\.\d+)*)?|node(js)?|ruby|perl|bash|sh|dash|zsh|pytest)$",
    re.IGNORECASE,
)
_LISTEN_RETRY = (
    "The instruction names a service on port {port}. Nothing accepted a "
    "TCP connection there. Start it in the background and leave it running."
)
_MAX_SOCKET_RETRIES = 4
_SOCKET_RETRY = (
    "The instruction names `{path}` as a monitor socket. That path is not "
    "a UNIX socket. Start the VM with `-monitor unix:{path},server,nowait` "
    "(or equivalent) and leave it running; do not write a regular file "
    "there."
)
# "build for only CPU execution": CMakeCache / Makefile.config must enable
# CPU_ONLY. Not a hidden-test dump — the instruction names the constraint.
_CPU_ONLY_INSTRUCTION = re.compile(
    r"\bonly CPU\b|\bCPU-only\b|\bCPU only\b|\bCPU_ONLY\b",
    re.IGNORECASE,
)
_MAX_CPU_ONLY_RETRIES = 4
_CPU_ONLY_RETRY = (
    "The instruction requires a CPU-only build. {path} does not enable "
    "CPU_ONLY (CMakeCache `CPU_ONLY:BOOL=ON`, or Makefile.config "
    "`CPU_ONLY := 1`). Reconfigure that build."
)


def _socket_ready(path: str) -> bool:
    try:
        mode = Path(path).lstat().st_mode
    except OSError:
        return False
    return stat.S_ISSOCK(mode)


def _instruction_listen_targets(
    instruction: str,
) -> tuple[tuple[str, int, str], ...]:
    """Instruction-named TCP checks: ``(host, port, telnet|listen)``."""
    by_addr: dict[tuple[str, int], str] = {}
    for match in _TELNET_ADDR.finditer(instruction or ""):
        port = int(match.group(2))
        if 1 <= port <= 65535:
            by_addr[(match.group(1), port)] = "telnet"
    for match in _NGINX_PORT.finditer(instruction or ""):
        port = int(match.group(1))
        addr = ("127.0.0.1", port)
        if 1 <= port <= 65535 and addr not in by_addr:
            by_addr[addr] = "listen"
    for match in _LISTENING_PORT.finditer(instruction or ""):
        port = int(match.group(1))
        addr = ("127.0.0.1", port)
        if 1 <= port <= 65535 and addr not in by_addr:
            by_addr[addr] = "listen"
    return tuple((host, port, kind) for (host, port), kind in by_addr.items())


def _tcp_accepts(host: str, port: int, timeout: float = 2.0) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _proc_tcp_listening(port: int) -> bool:
    return bool(_proc_tcp_listen_inodes(port))


def _proc_tcp_listen_inodes(port: int) -> tuple[str, ...]:
    needle = f"{port:04X}"
    inodes: list[str] = []
    for path in (_PROC_TCP, _PROC_TCP6):
        try:
            text = path.read_text(encoding="ascii", errors="replace")
        except OSError:
            continue
        for line in text.splitlines()[1:]:
            parts = line.split()
            if len(parts) < 10 or parts[3] != _LISTEN_ST:
                continue
            local = parts[1]
            if local.rsplit(":", 1)[-1].upper() == needle:
                inodes.append(parts[9])
    return tuple(inodes)


def _is_script_listener(comm: str) -> bool:
    base = Path(comm).name
    if _SCRIPT_LISTEN_COMM.match(base):
        return True
    return base.lower().startswith("python")


def _tcp_listen_comm(port: int) -> str | None:
    inodes = _proc_tcp_listen_inodes(port)
    if not inodes:
        return None
    want = {f"socket:[{inode}]" for inode in inodes}
    try:
        # iterdir() is lazy: the OSError (containerized /proc denies pid 1)
        # raises on iteration, so materialize inside the try.
        pid_dirs = list(Path("/proc").iterdir())
    except OSError:
        return None
    for pid_dir in pid_dirs:
        if not pid_dir.name.isdigit():
            continue
        fd_dir = pid_dir / "fd"
        try:
            fds = list(fd_dir.iterdir())
        except OSError:
            continue
        for fd in fds:
            try:
                target = os.readlink(fd)
            except OSError:
                continue
            if target not in want:
                continue
            try:
                return (pid_dir / "comm").read_text(encoding="ascii").strip()
            except OSError:
                return None
    return None


def _telnet_status(host: str, port: int) -> tuple[str, str | None]:
    """``ready`` / ``closed`` / ``proxy``. Never connect on Linux."""
    if _PROC_TCP.is_file() or _PROC_TCP6.is_file():
        if not _proc_tcp_listening(port):
            return "closed", None
        comm = _tcp_listen_comm(port)
        if comm is not None and _is_script_listener(comm):
            return "proxy", comm
        return "ready", comm
    if _tcp_accepts(host, port):
        return "ready", None
    return "closed", None


def _telnet_port_ready(
    host: str,
    port: int,
    *,
    telnet_status_fn: Callable[[str, int], tuple[str, str | None]] = _telnet_status,
) -> bool:
    """True if the VM serial (not a userspace proxy) is listening.

    Never connect on Linux: QEMU serial telnet is one client, and a probe
    steals boot output from the verifier.
    """
    status, _comm = telnet_status_fn(host, port)
    return status == "ready"


def _cpu_only_meta_files() -> tuple[list[Path], list[Path]]:
    """Makefile.config and CMakeCache.txt under cwd and /app, depth 2."""
    makes: list[Path] = []
    caches: list[Path] = []
    seen: set[Path] = set()
    roots: list[Path] = []
    cwd = Path.cwd()
    if cwd.is_dir():
        roots.append(cwd)
    app = Path("/app")
    try:
        if app.is_dir() and app.resolve() != cwd.resolve():
            roots.append(app)
    except OSError:
        if app.is_dir():
            roots.append(app)

    def rec(current: Path, depth: int) -> None:
        if depth > 2:
            return
        try:
            children = list(current.iterdir())
        except OSError:
            return
        for child in children:
            try:
                if child.is_symlink():
                    continue
                if child.is_file() and child.name in {
                    "Makefile.config",
                    "CMakeCache.txt",
                }:
                    resolved = child.resolve()
                    if resolved in seen:
                        continue
                    seen.add(resolved)
                    if child.name == "Makefile.config":
                        makes.append(child)
                    else:
                        caches.append(child)
                elif child.is_dir() and child.name not in {".git", "node_modules"}:
                    rec(child, depth + 1)
            except OSError:
                continue

    for root in roots:
        rec(root, 0)
    return makes, caches


def find_cpu_only_failing_path(instruction: str) -> Path | None:
    if not _CPU_ONLY_INSTRUCTION.search(instruction or ""):
        return None
    makes, caches = _cpu_only_meta_files()
    if makes:
        for path in makes:
            try:
                text = path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            if "CPU_ONLY:=1" not in re.sub(r"\s+", "", text):
                return path
        return None
    for path in caches:
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        if "CPU_ONLY:BOOL=ON" not in text:
            return path
    return None


def listen_unsatisfied(
    instruction: str,
    *,
    telnet_status_fn: Callable[[str, int], tuple[str, str | None]] = _telnet_status,
    tcp_accepts_fn: Callable[[str, int], bool] = _tcp_accepts,
) -> bool:
    for host, port, kind in _instruction_listen_targets(instruction):
        if kind == "telnet":
            if not _telnet_port_ready(
                host, port, telnet_status_fn=telnet_status_fn
            ):
                return True
        elif not tcp_accepts_fn(host, port):
            return True
    return False


def build_listen_retry(
    instruction: str,
    *,
    telnet_status_fn: Callable[[str, int], tuple[str, str | None]] = _telnet_status,
    tcp_accepts_fn: Callable[[str, int], bool] = _tcp_accepts,
) -> CompletionAction | None:
    for host, port, kind in _instruction_listen_targets(instruction):
        if kind == "telnet":
            status, comm = telnet_status_fn(host, port)
            if status == "ready":
                continue
            if status == "proxy":
                message = _TELNET_PROXY_RETRY.format(
                    host=host, port=port, comm=comm or "unknown"
                )
            else:
                message = _TELNET_RETRY.format(host=host, port=port)
            return CompletionAction(
                kind="retry",
                message=message,
                reason="instruction_listen",
            )
        if tcp_accepts_fn(host, port):
            continue
        return CompletionAction(
            kind="retry",
            message=_LISTEN_RETRY.format(port=port),
            reason="instruction_listen",
        )
    return None


def build_socket_retry(
    sockets: tuple[str, ...],
    *,
    socket_ready_fn: Callable[[str], bool] = _socket_ready,
) -> CompletionAction | None:
    for path in sockets:
        if socket_ready_fn(path):
            continue
        return CompletionAction(
            kind="retry",
            message=_SOCKET_RETRY.format(path=path),
            reason="instruction_socket",
        )
    return None


def build_cpu_only_retry(path: Path | None) -> CompletionAction | None:
    if path is None:
        return None
    return CompletionAction(
        kind="retry",
        message=_CPU_ONLY_RETRY.format(path=path),
        reason="instruction_cpu_only",
    )
