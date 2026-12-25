"""ACP subagent profile parsers, tool bridge, and per-turn exec sandbox control."""

from __future__ import annotations

import os
import sys
from collections.abc import Mapping
from typing import Any

from steerable_agent_runtime import (
    AcpEngineSpec,
    AcpPermissionPolicy,
    AcpToolBridge,
    AcpUnavailable,
    SandboxedToolExecutor,
)
from steerable_agent_runtime.transport.stdio_jsonrpc import JsonRpcError

from .sandbox import select_exec_backend


def _resolve_select_exec_backend():
    sidecar_mod = sys.modules.get("steerable_sidecar.sidecar")
    return getattr(sidecar_mod, "select_exec_backend", select_exec_backend)


class _TurnExecControl:
    """Live command-sandbox and writable-root switch for one running turn.

    The composer can change workspace / full access after the stream has
    started, and session directory grants (``chat.grant_roots``) can widen
    writable roots mid-turn without restarting the stream.
    """

    def __init__(self, *, chat_id: str | None = None) -> None:
        self.chat_id: str | None = (
            chat_id if isinstance(chat_id, str) and chat_id else None
        )
        self.sandbox: Any = None
        self.approver: Any = None
        self.sandbox_spec: dict[str, Any] | None = None
        self.active: bool = False

    def apply(self, policy: str) -> None:
        active = policy != "full"
        self.active = active
        sandbox = self.sandbox
        if sandbox is not None:
            sandbox.set_active(active)
        approver = self.approver
        if approver is not None:
            approver.set_sandbox_enforced(active)
            set_policy = getattr(approver, "set_exec_policy", None)
            if callable(set_policy):
                set_policy("full" if policy == "full" else "workspace")

    def add_writable_roots(self, roots: list[str]) -> list[str]:
        cleaned = [r.strip() for r in roots if isinstance(r, str) and r.strip()]
        if not cleaned:
            return []
        approver = self.approver
        if approver is not None:
            add_fn = getattr(approver, "add_writable_roots", None)
            if callable(add_fn):
                add_fn(cleaned)
        spec = self.sandbox_spec
        if spec is not None:
            current = list(spec.get("writable_roots") or [])
            seen = {
                os.path.normcase(os.path.realpath(os.path.expanduser(r)))
                for r in current
            }
            for item in cleaned:
                key = os.path.normcase(os.path.realpath(os.path.expanduser(item)))
                if key not in seen:
                    seen.add(key)
                    current.append(item)
            spec["writable_roots"] = current
            sandbox = self.sandbox
            if isinstance(sandbox, SandboxedToolExecutor):
                select_fn = _resolve_select_exec_backend()
                new_backend = select_fn(
                    writable_roots=current,
                    network=bool(spec.get("network")),
                    allowed_hosts=spec.get("allowed_hosts") or None,
                    shell=str(spec.get("shell") or "/bin/sh"),
                )
                sandbox.set_backend(new_backend)
            elif sandbox is not None:
                add_spawn_roots = getattr(sandbox, "add_writable_roots", None)
                if callable(add_spawn_roots):
                    add_spawn_roots(cleaned)
            return current
        return list(getattr(approver, "writable_roots", cleaned))

    def wrap_command(self, command: str) -> dict[str, Any]:
        if not self.active or self.sandbox_spec is None:
            return {
                "wrapped": False,
                "command": command,
                "sandbox": {"backend": "none", "enforcement": "none"},
            }
        sandbox = self.sandbox
        if isinstance(sandbox, SandboxedToolExecutor):
            backend = getattr(sandbox, "_backend", None)
            if backend is not None:
                wrapped = backend.wrap_command(command)
                return {
                    "wrapped": True,
                    "command": wrapped,
                    "sandbox": {
                        "backend": backend.name,
                        "enforcement": backend.enforcement,
                    },
                }
        if self.sandbox_spec.get("host_spawn"):
            return {
                "wrapped": False,
                "command": command,
                "hostSpawn": True,
                "policy": {
                    "writableRoots": list(self.sandbox_spec.get("writable_roots") or []),
                    "network": bool(self.sandbox_spec.get("network")),
                    "allowedHosts": list(self.sandbox_spec.get("allowed_hosts") or []),
                },
                "sandbox": {"backend": "host-spawn", "enforcement": "partial"},
            }
        return {
            "wrapped": False,
            "command": command,
            "sandbox": {"backend": "none", "enforcement": "none"},
        }


def _acp_bridge_for(executor: Any) -> AcpToolBridge:
    """A file/terminal bridge that runs ACP requests through the parent's tools."""

    async def invoke(name: str, arguments: dict[str, Any]) -> Any:
        from steerable_agent_protocol.generated import ToolCall
        from steerable_agent_runtime.loop import LoopContext

        result = await executor.execute(
            ToolCall(id=f"acp-{name}", name=name, arguments=arguments),
            LoopContext(),
        )
        if not getattr(result, "success", False):
            raise AcpUnavailable(
                f"{name} was refused: {getattr(result, 'error', None) or 'no reason reported'}"
            )
        return result

    async def read_text_file(
        path: str, line: int | None, limit: int | None
    ) -> str:
        result = await invoke(
            "local_read_file",
            {
                "path": path,
                **({"offset": line} if isinstance(line, int) else {}),
                **({"limit": limit} if isinstance(limit, int) else {}),
            },
        )
        return str(getattr(result, "message", "") or "")

    async def write_text_file(path: str, content: str) -> None:
        await invoke("local_write_file", {"path": path, "content": content})

    async def create_terminal(
        command: str, args: list[str], env: Mapping[str, str] | None
    ) -> Any:
        argv = " ".join([command, *args]).strip()
        result = await invoke("local_exec_shell", {"command": argv})
        return {
            "terminalId": f"acp-{abs(hash(argv)) % 100000}",
            "output": str(getattr(result, "message", "") or ""),
        }

    return AcpToolBridge(
        read_text_file=read_text_file,
        write_text_file=write_text_file,
        create_terminal=create_terminal,
    )


def _acp_engine_from_profile(
    name: str, raw: Any
) -> tuple[AcpEngineSpec | None, AcpPermissionPolicy | None]:
    """One profile's `engine` block → the spec and policy that drive it."""
    if raw is None:
        return None, None
    if not isinstance(raw, dict):
        raise JsonRpcError(
            f"profile {name!r}: engine must be an object",
            code=-32602,
            kind="invalid_params",
        )
    kind = raw.get("kind")
    if kind != "acp":
        raise JsonRpcError(
            f"unsupported_engine: only \"acp\" is supported; got {kind!r} "
            f"(profile {name!r})",
            code=-32602,
            kind="unsupported_engine",
        )
    command = str(raw.get("command") or "").strip()
    if not command:
        raise JsonRpcError(
            f"profile {name!r}: engine.command is required for an acp engine",
            code=-32602,
            kind="invalid_params",
        )
    args = raw.get("args")
    env = raw.get("env")
    timeout = raw.get("timeoutSeconds")
    spec = AcpEngineSpec(
        command=command,
        args=tuple(str(a) for a in args) if isinstance(args, list) else (),
        env=(
            {str(k): str(v) for k, v in env.items()}
            if isinstance(env, dict)
            else {}
        ),
        cwd=str(raw["cwd"]) if raw.get("cwd") else None,
        timeout_s=float(timeout) if isinstance(timeout, (int, float)) else 1800.0,
    )
    return spec, _acp_permission_from_profile(name, raw.get("permission"))


def _acp_permission_from_profile(
    name: str, raw: Any
) -> AcpPermissionPolicy:
    """One profile's `engine.permission` → the fixed policy for that engine."""
    if raw is None:
        return AcpPermissionPolicy()
    decisions = ("allow", "reject")
    if isinstance(raw, str):
        if raw not in decisions:
            raise JsonRpcError(
                f"profile {name!r}: engine.permission must be \"allow\" or "
                f"\"reject\"; got {raw!r}",
                code=-32602,
                kind="invalid_params",
            )
        return AcpPermissionPolicy(default=raw)  # type: ignore[arg-type]
    if not isinstance(raw, dict):
        raise JsonRpcError(
            f"profile {name!r}: engine.permission must be a string or an object",
            code=-32602,
            kind="invalid_params",
        )
    default = raw.get("default", "reject")
    if default not in decisions:
        raise JsonRpcError(
            f"profile {name!r}: engine.permission.default must be \"allow\" or "
            f"\"reject\"; got {default!r}",
            code=-32602,
            kind="invalid_params",
        )
    by_kind_raw = raw.get("byKind")
    by_kind: dict[str, str] = {}
    if isinstance(by_kind_raw, dict):
        for kind, decision in by_kind_raw.items():
            if decision not in decisions:
                raise JsonRpcError(
                    f"profile {name!r}: engine.permission.byKind[{kind!r}] must "
                    f"be \"allow\" or \"reject\"; got {decision!r}",
                    code=-32602,
                    kind="invalid_params",
                )
            by_kind[str(kind)] = decision
    return AcpPermissionPolicy(default=default, by_kind=by_kind)  # type: ignore[arg-type]
