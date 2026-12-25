"""Sidecar core: wires the runtime adapters into a JSON-RPC server.

Methods (see spec/sidecar/README.md for the full catalog):

  system.ping              -> SidecarHealth
  system.shutdown          -> null
  system.shutdown_now      -> null
  agent.session.create     -> AgentSession
  agent.session.resume     -> AgentSession
  agent.session.list       -> AgentSession[]
  agent.session.fork       -> BranchPoint  (fork a record, no turn run)
  agent.session.branches   -> { lineage, children } (branch-family view)
  agent.session.tree       -> { recordId, tree, nodeCount, truncated }
  agent.chat.stream        -> { streamId } (chunks pushed via `stream.chunk`,
                                            terminator via `stream.done`)
  agent.chat.cancel        -> null         (best-effort cancel of an in-flight stream)
  tool.list                -> ToolDescriptor[]
  tool.invoke              -> ToolResult
  workspace.apply_edits    -> { content, diff, applied, matches }
  skills.list              -> { skills }
  trace.fetch              -> { trace, spans, events }
  trace.export             -> { status, traceId, privacyMode }
  config.get / config.set
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import platform
import sys
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from steerable_agent_protocol.generated import SidecarHealth
from steerable_agent_runtime import (
    CoreLoop,
    OrchestrationConfig,
    SessionApprovalCache,
    ToolRouter,
)
from steerable_agent_runtime.llm import LLMMessage, LLMProvider
from steerable_agent_runtime.storage import InMemoryStorage, StorageAdapter
from steerable_agent_runtime.transport.stdio_jsonrpc import (
    JsonRpcServer,
    StdioJsonRpcTransport,
    encode_frame,
)

from . import sidecar_sessions, sidecar_stream
from ._version import __version__ as SIDECAR_VERSION
from .sandbox import select_exec_backend
from .sidecar_acp import (
    _TurnExecControl,
    _acp_bridge_for,
    _acp_engine_from_profile,
    _acp_permission_from_profile,
)
from .sidecar_events import (
    _hook_wall_failure_kind,
    _hook_wall_state,
    _hook_wall_status,
    _markers_from_result_preview,
    _object_after_key,
    _sanitize_completion_evidence,
    _summarize_empty_turn_events,
    emit_child_event,
    emit_loop_event,
)
from .sidecar_harness import (
    _DEFAULT_HARNESS_SPEC_PATH,
    _assemble_default_harness,
    _build_loop_config,
    _default_harness_spec,
    _default_loop_hooks,
    _deliver_to_loop,
    _retry_params_from_env,
    _spill_directory,
    _summarizer_for,
    _tree_report_of,
    _tree_spend,
)
from .sidecar_provider import (
    _catalog_base_url,
    _flush_shared_calibration,
    _get_shared_calibration,
    _resolve_preset_param,
    _wrap_with_cache_control,
    _wrap_with_calibration,
    _wrap_with_recording,
    default_llm_provider_factory,
)
from .sidecar_stdio import (
    READY_PREFIX,
    STDIO_STREAM_LIMIT,
    _approval_prompt_chat_id,
    _build_provider_kwargs,
    _coerce_messages,
    _coerce_part,
    _coerce_tool_calls,
    _connect_stdio_threaded,
    _iso_now,
    _last_message_content,
    _model_tool,
    _new_call_id,
    _new_session_id,
    _new_stream_id,
    _require_params,
    _ThreadedStdoutWriter,
    _trace_fetch_max_events,
    _use_coreloop,
    maybe_drain,
)
from .sidecar_stream import _AUTO_APPROVED_HOST_CONTROL_TOOLS, _CANCEL_GRACE_S

logger = logging.getLogger("steerable_sidecar")

PROTOCOL_VERSION = "0.1.0"

#: Bound on per-chat session approval caches held by one sidecar.
_APPROVAL_SESSION_CACHE_CAP = 64

#: Shared calibration singleton state (owned here so test fixtures patching
#: ``steerable_sidecar.sidecar._shared_calibration*`` control provider state).
_shared_calibration: Any | None = None
_shared_calibration_path: str | None = None


@dataclass
class SidecarConfig:
    """Sidecar runtime configuration."""

    log_level: str = "INFO"
    quiet_stderr: bool = False
    grace_period_seconds: float = 5.0
    install_signal_handlers: bool = True
    initial_tools: list[Any] = field(default_factory=list)
    storage_path: str | None = None


class Sidecar:
    """In-process sidecar harness.

    The main entrypoint composes a `JsonRpcServer`, a default `ToolRouter`, an
    `InMemoryStorage`, and a `StdioJsonRpcTransport`. Embedders can swap any of
    these by setting the corresponding attribute before calling ``serve()``.
    """

    def __init__(
        self,
        *,
        config: SidecarConfig | None = None,
        storage: StorageAdapter | None = None,
        tools: ToolRouter | None = None,
        llm_provider_factory: Any | None = None,
        loop_hooks_factory: Any | None = None,
    ) -> None:
        self.config = config or SidecarConfig()
        if storage is not None:
            self.storage: StorageAdapter = storage
        elif self.config.storage_path:
            from steerable_agent_runtime.storage import SqliteStorage

            self.storage = SqliteStorage(self.config.storage_path)
        else:
            self.storage = InMemoryStorage()
        self.tools: ToolRouter = tools or ToolRouter()
        self.server = JsonRpcServer()
        self._llm_provider_factory = (
            llm_provider_factory or default_llm_provider_factory
        )
        self._loop_hooks_factory = loop_hooks_factory
        from steerable_agent_runtime.registry import ChildRegistry

        self._children_registry = ChildRegistry(self.storage)
        self._streams: dict[str, asyncio.Task[Any]] = {}
        self._pools: dict[str, Any] = {}
        self._coreloops: dict[str, CoreLoop] = {}
        self._exec_controls: dict[str, _TurnExecControl] = {}
        self._cancel_watchdogs: set[asyncio.Task[None]] = set()
        self._approval_sessions: OrderedDict[str, SessionApprovalCache] = OrderedDict()
        self._empty_turn_by_chat: OrderedDict[str, dict[str, Any]] = OrderedDict()
        self._last_empty_turn: dict[str, Any] | None = None
        self._empty_turn_counts: dict[str, int] = {}
        self._transport: StdioJsonRpcTransport | None = None
        self._started_ms = int(time.monotonic() * 1000)
        self._wall_started_ms = int(time.time() * 1000)
        self._shutdown_requested = asyncio.Event()
        self._serving = False
        self.plugin_registry: Any = None

        self._register_default_methods()
        for tool in self.config.initial_tools:
            self.tools.register(tool)

    def _approval_session(self, chat_id: Any) -> SessionApprovalCache:
        """Session-scope approval cache for one chat (LRU-bounded)."""
        key = str(chat_id) if chat_id else ""
        cache = self._approval_sessions.get(key)
        if cache is None:
            cache = SessionApprovalCache()
            self._approval_sessions[key] = cache
            while len(self._approval_sessions) > _APPROVAL_SESSION_CACHE_CAP:
                self._approval_sessions.popitem(last=False)
        else:
            self._approval_sessions.move_to_end(key)
        return cache

    # ------------------------------------------------------------------
    # Method registration
    # ------------------------------------------------------------------

    def _register_default_methods(self) -> None:
        register = self.server.register
        register("system.ping", self._handle_ping)
        register("system.shutdown", self._handle_shutdown)
        register("system.shutdown_now", self._handle_shutdown_now)
        register("agent.session.create", self._handle_session_create)
        register("agent.session.resume", self._handle_session_resume)
        register("agent.session.list", self._handle_session_list)
        register("tool.list", self._handle_tool_list)
        register("tool.invoke", self._handle_tool_invoke)
        register("workspace.apply_edits", self._handle_workspace_apply_edits)
        register("skills.list", self._handle_skills_list)
        register("trace.fetch", self._handle_trace_fetch)
        register("trace.export", self._handle_trace_export)
        register("diagnostics.empty_turn", self._handle_diagnostics_empty_turn)
        register("metrics.export", self._handle_metrics_export)
        register("config.get", self._handle_config_get)
        register("config.set", self._handle_config_set)
        register("compat.describe", self._handle_compat_describe)
        register("sandbox.describe", self._handle_sandbox_describe)
        register("sandbox.wrap", self._handle_sandbox_wrap)
        register("chat.grant_roots", self._handle_chat_grant_roots)
        register("plugin.list", self._handle_plugin_list)
        register("plugin.enable", self._handle_plugin_enable)
        register("plugin.disable", self._handle_plugin_disable)
        register("plugin.reload", self._handle_plugin_reload)
        register("plugin.tools.describe", self._handle_plugin_tools_describe)
        register("presets.describe", self._handle_presets_describe)
        register("presets.resolve", self._handle_presets_resolve)
        register("catalog.describe", self._handle_catalog_describe)
        register("catalog.status", self._handle_catalog_status)
        register("catalog.reload", self._handle_catalog_reload)
        register("models.list", self._handle_models_list)
        register("harness.describe", self._handle_harness_describe)
        register("agent.chat.stream", self._handle_chat_stream)
        register("agent.chat.cancel", self._handle_chat_cancel)
        register("agent.chat.steer", self._handle_chat_steer)
        register("agent.chat.compact", self._handle_chat_compact)
        register("agent.chat.fork", self._handle_chat_fork)
        register("agent.session.fork", self._handle_session_fork)
        register("agent.session.branches", self._handle_session_branches)
        register("agent.session.tree", self._handle_session_tree)
        register("agent.session.messages", self._handle_session_messages)
        register("agent.session.compact", self._handle_session_compact)
        register("agent.session.context_status", self._handle_session_context_status)
        register("license.status", self._handle_license_status)
        register("license.reload", self._handle_license_reload)
        register("license.verify", self._handle_license_verify)
        register("agent.children.list", self._handle_children_list)
        register("agent.children.interrupt", self._handle_children_interrupt)

    # ------------------------------------------------------------------
    # Entrypoint
    # ------------------------------------------------------------------

    async def serve(self) -> None:
        """Run the sidecar until shutdown is requested."""
        self._configure_logging()
        if self.config.install_signal_handlers:
            self._install_signal_handlers()

        ready = await self.snapshot_health()
        self._emit_ready_marker(ready)

        reader, writer = await self._connect_stdio()
        transport = StdioJsonRpcTransport(writer)
        self._transport = transport
        self.server.attach_writer(writer)
        await transport.emit_notification(
            "lifecycle.ready",
            {
                "version": SIDECAR_VERSION,
                "protocolVersion": PROTOCOL_VERSION,
                "pid": os.getpid(),
                "listenInfo": {"transport": "stdio"},
            },
        )

        self._serving = True
        in_flight: set[asyncio.Task[None]] = set()
        try:
            while not self._shutdown_requested.is_set():
                line_task = asyncio.ensure_future(reader.readline())
                shutdown_task = asyncio.ensure_future(self._shutdown_requested.wait())
                done, pending = await asyncio.wait(
                    {line_task, shutdown_task},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                for task in pending:
                    task.cancel()
                if shutdown_task in done:
                    break
                line = line_task.result()
                if not line:
                    break
                task = asyncio.ensure_future(self._process_line(line, writer))
                in_flight.add(task)
                task.add_done_callback(in_flight.discard)
        finally:
            if in_flight:
                await asyncio.gather(*in_flight, return_exceptions=True)
            await transport.emit_notification(
                "lifecycle.shutdown",
                {"reason": "normal" if self._shutdown_requested.is_set() else "eof"},
            )
            await transport.aclose()
            close = getattr(writer, "close", None)
            if close is not None:
                close()
            self._serving = False
            close_storage = getattr(self.storage, "close", None)
            if close_storage is not None:
                close_storage()

    async def _process_line(self, line: bytes, writer: Any) -> None:
        response = await self.server.handle_frame(line.decode("utf-8"))
        if response is None:
            return
        writer.write(encode_frame(response))
        await self._maybe_drain(writer)

    async def request_shutdown(self) -> None:
        self._shutdown_requested.set()

    async def snapshot_health(self) -> SidecarHealth:
        uptime = int(time.monotonic() * 1000) - self._started_ms
        return SidecarHealth(
            status="ok" if self._serving or self._started_ms else "starting",
            version=SIDECAR_VERSION,
            protocolVersion=PROTOCOL_VERSION,
            uptimeMs=max(0, uptime),
            pid=os.getpid(),
            pythonVersion=platform.python_version(),
            platform=f"{sys.platform}-{platform.machine()}",
            loadedTools=len(self.tools.list_tools()),
            activeTraces=0,
        )

    # ------------------------------------------------------------------
    # Method handlers
    # ------------------------------------------------------------------

    async def _handle_ping(self, _params: dict[str, Any] | None) -> dict[str, Any]:
        health = await self.snapshot_health()
        return health.model_dump(exclude_none=True)

    async def _handle_shutdown(self, _params: dict[str, Any] | None) -> None:
        _flush_shared_calibration()
        loop = asyncio.get_running_loop()
        loop.call_later(0.1, lambda: self._shutdown_requested.set())

    async def _handle_shutdown_now(self, _params: dict[str, Any] | None) -> None:
        _flush_shared_calibration()
        self._shutdown_requested.set()

    async def _handle_session_create(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_session_create(self, params)

    async def _handle_session_resume(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_session_resume(self, params)

    async def _seed_host_read_state(self, record_id: str) -> None:
        await sidecar_sessions.seed_host_read_state(self, record_id)

    async def _handle_session_list(
        self, params: dict[str, Any] | None
    ) -> list[dict[str, Any]]:
        return await sidecar_sessions.handle_session_list(self, params)

    async def _handle_tool_list(
        self, _params: dict[str, Any] | None
    ) -> list[dict[str, Any]]:
        return self.tools.describe()

    async def _handle_tool_invoke(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_tool_invoke(self, params)

    async def _handle_workspace_apply_edits(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_workspace_apply_edits(self, params)

    async def _handle_skills_list(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_skills_list(self, params)

    async def _handle_trace_fetch(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_trace_fetch(self, params)

    async def _handle_trace_export(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_trace_export(self, params)

    def _record_empty_turn_diagnostic(
        self, chat_id: str | None, summary: dict[str, Any]
    ) -> None:
        sidecar_sessions.record_empty_turn_diagnostic(self, chat_id, summary)

    async def _handle_diagnostics_empty_turn(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_diagnostics_empty_turn(self, params)

    async def _handle_metrics_export(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_metrics_export(self, params)

    async def _handle_config_get(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_config_get(
            self,
            params,
            sidecar_version=SIDECAR_VERSION,
            protocol_version=PROTOCOL_VERSION,
        )

    async def _handle_config_set(self, params: dict[str, Any] | None) -> None:
        await sidecar_sessions.handle_config_set(self, params)

    async def _handle_compat_describe(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_compat_describe(self, params)

    async def _handle_sandbox_describe(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_sandbox_describe(self, params)

    async def _handle_sandbox_wrap(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_sandbox_wrap(self, params)

    async def _handle_chat_grant_roots(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_chat_grant_roots(self, params)

    def _require_plugin_registry(self) -> Any:
        return sidecar_sessions.require_plugin_registry(self)

    @staticmethod
    def _plugin_record_dict(record: Any) -> dict[str, Any]:
        return sidecar_sessions.plugin_record_dict(record)

    async def _handle_plugin_list(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_plugin_list(self, params)

    async def _handle_plugin_enable(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_plugin_enable(self, params)

    async def _handle_plugin_disable(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_plugin_disable(self, params)

    async def _handle_plugin_reload(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_plugin_reload(self, params)

    async def _handle_plugin_tools_describe(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_plugin_tools_describe(self, params)

    async def _handle_presets_describe(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_presets_describe(self, params)

    async def _handle_presets_resolve(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_presets_resolve(self, params)

    async def _handle_catalog_describe(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_catalog_describe(self, params)

    async def _handle_catalog_status(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_catalog_status(self, params)

    async def _handle_catalog_reload(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_catalog_reload(self, params)

    async def _handle_models_list(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_models_list(self, params)

    async def _handle_harness_describe(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_harness_describe(self, params)

    async def _handle_chat_stream(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_stream.handle_chat_stream(self, params)

    async def _handle_chat_cancel(self, params: dict[str, Any] | None) -> None:
        await sidecar_stream.handle_chat_cancel(self, params)

    async def _hard_cancel_after(
        self, task: asyncio.Task[None], stream_id: str
    ) -> None:
        await sidecar_stream.hard_cancel_after(self, task, stream_id)

    async def _handle_chat_fork(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_stream.handle_chat_fork(self, params)

    async def _handle_chat_steer(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_stream.handle_chat_steer(self, params)

    async def _handle_chat_compact(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_stream.handle_chat_compact(self, params)

    async def _handle_session_fork(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_session_fork(self, params)

    async def _handle_session_branches(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_session_branches(self, params)

    async def _handle_session_tree(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_session_tree(self, params)

    async def _handle_session_messages(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_session_messages(self, params)

    async def _handle_session_compact(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_session_compact(self, params)

    async def _handle_session_context_status(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_session_context_status(self, params)

    @staticmethod
    def _disabled_license_payload() -> dict[str, Any]:
        return sidecar_sessions.disabled_license_payload()

    async def _handle_license_status(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_license_status(self, params)

    async def _handle_license_reload(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_license_reload(self, params)

    async def _handle_license_verify(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_license_verify(self, params)

    async def _handle_children_interrupt(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_children_interrupt(self, params)

    async def _child_answer_preview(
        self, record_id: str, limit: int
    ) -> str | None:
        return await sidecar_sessions.child_answer_preview(self, record_id, limit)

    async def _handle_children_list(
        self, params: dict[str, Any] | None
    ) -> dict[str, Any]:
        return await sidecar_sessions.handle_children_list(self, params)

    # ------------------------------------------------------------------
    # Stream runners & event forwarding
    # ------------------------------------------------------------------

    async def _run_chat_stream(
        self,
        provider: LLMProvider,
        messages: list[LLMMessage],
        kwargs: dict[str, Any],
        stream_id: str,
        transport: StdioJsonRpcTransport,
    ) -> None:
        await sidecar_stream.run_chat_stream(
            self, provider, messages, kwargs, stream_id, transport
        )

    async def _run_chat_stream_coreloop_guarded(
        self,
        provider: LLMProvider,
        messages: list[LLMMessage],
        params: dict[str, Any],
        stream_id: str,
        transport: StdioJsonRpcTransport,
    ) -> None:
        await sidecar_stream.run_chat_stream_coreloop_guarded(
            self, provider, messages, params, stream_id, transport
        )

    async def _run_chat_stream_coreloop(
        self,
        provider: LLMProvider,
        messages: list[LLMMessage],
        params: dict[str, Any],
        stream_id: str,
        transport: StdioJsonRpcTransport,
    ) -> None:
        await sidecar_stream.run_chat_stream_coreloop(
            self, provider, messages, params, stream_id, transport
        )

    def _emit_child_event(
        self,
        transport: StdioJsonRpcTransport,
        stream_id: str,
        kind: str,
        data: dict[str, Any],
    ) -> None:
        emit_child_event(transport, stream_id, kind, data)

    @staticmethod
    async def _emit_loop_event(
        transport: StdioJsonRpcTransport,
        stream_id: str,
        event: Any,
        trace_id: str | None = None,
        model: str | None = None,
        hooks: Any | None = None,
        tree_report: Callable[[], Any] | None = None,
        child_usage: Callable[[], tuple[list[dict[str, Any]], int]] | None = None,
        *,
        provider: str | None = None,
        chat_id: str | None = None,
        empty_turn_retries: int = 0,
        on_empty_turn_diagnostic: Callable[[str | None, dict[str, Any]], None]
        | None = None,
    ) -> None:
        await emit_loop_event(
            transport,
            stream_id,
            event,
            trace_id,
            model=model,
            hooks=hooks,
            tree_report=tree_report,
            child_usage=child_usage,
            provider=provider,
            chat_id=chat_id,
            empty_turn_retries=empty_turn_retries,
            on_empty_turn_diagnostic=on_empty_turn_diagnostic,
        )

    # ------------------------------------------------------------------
    # Plumbing
    # ------------------------------------------------------------------

    def _emit_ready_marker(self, health: SidecarHealth) -> None:
        if self.config.quiet_stderr:
            return
        payload = json.dumps(
            health.model_dump(exclude_none=True), separators=(",", ":")
        )
        sys.stderr.write(f"{READY_PREFIX}{payload}\n")
        sys.stderr.flush()

    def _configure_logging(self) -> None:
        logging.basicConfig(
            level=self.config.log_level,
            format="%(asctime)s | %(levelname)s | %(name)s | %(message)s",
            stream=sys.stderr,
        )

    def _install_signal_handlers(self) -> None:
        loop = asyncio.get_running_loop()
        try:
            import signal

            for sig in (signal.SIGINT, signal.SIGTERM):
                loop.add_signal_handler(sig, lambda: self._shutdown_requested.set())
        except (NotImplementedError, RuntimeError):
            pass

    @staticmethod
    async def _connect_stdio() -> tuple[asyncio.StreamReader, Any]:
        if sys.platform == "win32":
            return _connect_stdio_threaded()
        loop = asyncio.get_running_loop()
        reader = asyncio.StreamReader(limit=STDIO_STREAM_LIMIT)
        protocol = asyncio.StreamReaderProtocol(reader)
        await loop.connect_read_pipe(lambda: protocol, sys.stdin)
        transport, _ = await loop.connect_write_pipe(
            asyncio.streams.FlowControlMixin, sys.stdout
        )
        writer = asyncio.StreamWriter(transport, protocol, reader, loop)
        return reader, writer

    @staticmethod
    async def _maybe_drain(writer: Any) -> None:
        await maybe_drain(writer)


__all__ = [
    "PROTOCOL_VERSION",
    "READY_PREFIX",
    "SIDECAR_VERSION",
    "STDIO_STREAM_LIMIT",
    "OrchestrationConfig",
    "Sidecar",
    "SidecarConfig",
    "_AUTO_APPROVED_HOST_CONTROL_TOOLS",
    "_CANCEL_GRACE_S",
    "_DEFAULT_HARNESS_SPEC_PATH",
    "_ThreadedStdoutWriter",
    "_TurnExecControl",
    "_acp_bridge_for",
    "_acp_engine_from_profile",
    "_acp_permission_from_profile",
    "_approval_prompt_chat_id",
    "_assemble_default_harness",
    "_build_loop_config",
    "_build_provider_kwargs",
    "_catalog_base_url",
    "_coerce_messages",
    "_coerce_part",
    "_coerce_tool_calls",
    "_connect_stdio_threaded",
    "_default_harness_spec",
    "_default_loop_hooks",
    "_deliver_to_loop",
    "_flush_shared_calibration",
    "_get_shared_calibration",
    "_hook_wall_failure_kind",
    "_hook_wall_state",
    "_hook_wall_status",
    "_iso_now",
    "_last_message_content",
    "_markers_from_result_preview",
    "_model_tool",
    "_new_call_id",
    "_new_session_id",
    "_new_stream_id",
    "_object_after_key",
    "_require_params",
    "_resolve_preset_param",
    "_retry_params_from_env",
    "_sanitize_completion_evidence",
    "_spill_directory",
    "_summarize_empty_turn_events",
    "_summarizer_for",
    "_trace_fetch_max_events",
    "_tree_report_of",
    "_tree_spend",
    "_use_coreloop",
    "_wrap_with_cache_control",
    "_wrap_with_calibration",
    "_wrap_with_recording",
    "default_llm_provider_factory",
    "select_exec_backend",
]
