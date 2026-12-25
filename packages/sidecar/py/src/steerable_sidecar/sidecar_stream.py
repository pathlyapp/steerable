"""Chat streaming, cancellation, steering, compaction, fork, and CoreLoop execution."""

from __future__ import annotations

import asyncio
import logging
import sys
from typing import Any, Literal

from steerable_agent_runtime import (
    DEFAULT_SHELL_TOOLS,
    AgentTree,
    AntiHallucinationConfig,
    AntiHallucinationHooks,
    ApprovalExecutor,
    AutoApprover,
    ChainHooks,
    ChildNoticeHooks,
    CoreLoop,
    FilesystemSkillProvider,
    JsonApprovalStore,
    LoopHooks,
    McpClient,
    McpError,
    OrchestrationConfig,
    OrchestrationExecutor,
    ReasoningEffortUnsupported,
    RequiredDelegationGate,
    RouterToolExecutor,
    SandboxedToolExecutor,
    SkillExecutor,
    SkillHooks,
    StaticWorldStateSection,
    SubagentConfig,
    SubagentExecutor,
    SubagentRegistry,
    TeamTaskBoard,
    TodoCompletionGate,
    TodoPlanningNudge,
    TodoProgressNudge,
    TraceRecorder,
    WorldStateHooks,
    close_dangling_tool_calls,
    create_mcp_client,
    fork_record,
    load_history_transcript,
    mcp_invoker,
    orchestration_tool_descriptors,
    register_mcp_catalog,
    select_catalog,
    select_pinned_loadable,
    skill_tool_descriptor,
    subagent_tool_descriptor,
    team_tool_descriptors,
)
from steerable_agent_runtime.llm import LLMMessage, LLMProvider
from steerable_agent_runtime.resume import project_transcript
from steerable_agent_runtime.transport.stdio_jsonrpc import (
    JsonRpcError,
    StdioJsonRpcTransport,
)

from .host_tools import HostApprover, HostAskUserHandler, HostToolExecutor
from .sandbox import select_exec_backend
from .sidecar_acp import (
    _TurnExecControl,
    _acp_bridge_for,
    _acp_engine_from_profile,
)
from .sidecar_harness import (
    _assemble_default_harness,
    _build_loop_config,
    _deliver_to_loop,
    _summarizer_for,
    _tree_report_of,
    _tree_spend,
)
from .sidecar_stdio import (
    _approval_prompt_chat_id,
    _build_provider_kwargs,
    _coerce_messages,
    _last_message_content,
    _model_tool,
    _new_stream_id,
    _require_params,
    _use_coreloop,
)
from .stream_chunks import RawChunkBridgeHooks

logger = logging.getLogger("steerable_sidecar")

_AUTO_APPROVED_HOST_CONTROL_TOOLS = (
    "get_goal",
    "create_goal",
    "update_goal",
    "loop_create",
    "loop_list",
    "loop_stop",
)

#: Grace window between a cooperative cancel (loop.cancel()) and the
#: hard-cancel backstop. The loop normally winds down within one await
#: point; 5s covers a slow final history flush without masking a wedge.
_CANCEL_GRACE_S = 5.0


def _resolve_select_exec_backend() -> Any:
    sidecar_mod = sys.modules.get("steerable_sidecar.sidecar")
    return getattr(sidecar_mod, "select_exec_backend", select_exec_backend)


def _resolve_orchestration_config() -> Any:
    sidecar_mod = sys.modules.get("steerable_sidecar.sidecar")
    return getattr(sidecar_mod, "OrchestrationConfig", OrchestrationConfig)


async def handle_chat_stream(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    """Start a streaming chat-completion run.

    Returns ``{"streamId": "..."}`` immediately. Chunks arrive as
    ``stream.chunk`` notifications with ``{"streamId", "delta"}``;
    completion is signalled by ``stream.done`` with ``{"streamId",
    "finishReason", "usage"}``. Errors mid-stream are emitted as
    ``stream.error``.
    """
    params = _require_params(params)
    if sidecar._transport is None:
        raise JsonRpcError("transport not ready", code=-32099, kind="internal")
    try:
        provider = sidecar._llm_provider_factory(params)
    except Exception as exc:  # surface as RPC error before scheduling task
        raise JsonRpcError(
            f"failed to construct LLM provider: {exc}",
            code=-32602,
            kind="invalid_params",
        ) from exc

    stream_id = params.get("streamId") or _new_stream_id()
    messages = _coerce_messages(params.get("messages") or [])
    # W7-1: resume=true continues the durable record's interrupted turn
    # instead of opening a new one. The record's projected transcript
    # becomes the loop seed verbatim — the host neither re-sends the last
    # user message nor fabricates a synthetic continuation prompt, and
    # the loop's seed reconciliation sees an exact extension of the
    # record, so no compaction.boundary is declared and the record
    # continues linearly. `messages` must be empty: the record is
    # authoritative and merging a second history would silently fork.
    if params.get("resume"):
        if not _use_coreloop(params):
            raise JsonRpcError(
                "resume requires useCoreLoop",
                code=-32602,
                kind="invalid_params",
            )
        if messages:
            raise JsonRpcError(
                "resume replays the durable record; messages must be empty",
                code=-32602,
                kind="invalid_params",
            )
        record_id = params.get("recordId") or params.get("chatId")
        if not record_id:
            raise JsonRpcError(
                "resume requires recordId (or chatId)",
                code=-32602,
                kind="invalid_params",
            )
        resumed = await load_history_transcript(
            sidecar.storage, str(record_id), for_manual_retry=True
        )
        if not resumed:
            raise JsonRpcError(
                f"record {record_id} has no history to resume",
                code=-32602,
                kind="invalid_params",
            )
        messages = close_dangling_tool_calls(resumed)
        if params.get("toolsViaHost"):
            await sidecar._seed_host_read_state(str(record_id))
        if (
            params.get("systemPrompt") is not None
            and messages
            and messages[0].role == "system"
        ):
            messages = messages[1:]

    system_prompt = params.get("systemPrompt")
    if system_prompt is not None:
        if messages and messages[0].role == "system":
            raise JsonRpcError(
                "systemPrompt param and a system message in messages are "
                "mutually exclusive",
                code=-32602,
                kind="invalid_params",
            )
        from steerable_agent_runtime import (
            SystemPromptFragment,
            render_fragment_capped,
        )

        messages.insert(
            0, render_fragment_capped(SystemPromptFragment(str(system_prompt)))
        )

    transport = sidecar._transport
    use_coreloop = _use_coreloop(params)
    content_mode = params.get("contentMode", "all")
    if content_mode not in ("all", "final"):
        raise JsonRpcError(
            "contentMode must be 'all' or 'final'",
            code=-32602,
            kind="invalid_params",
        )
    if content_mode == "final" and not use_coreloop:
        raise JsonRpcError(
            "contentMode 'final' requires useCoreLoop",
            code=-32602,
            kind="invalid_params",
        )
    mcp_param = params.get("mcp")
    if (
        isinstance(mcp_param, list)
        and not params.get("toolsViaHost")
        and sidecar._loop_hooks_factory is None
    ):
        for index, server in enumerate(mcp_param):
            if not isinstance(server, dict):
                raise JsonRpcError(
                    f"mcp[{index}] must be an object",
                    code=-32602,
                    kind="invalid_params",
                )
            try:
                create_mcp_client(server)
            except McpError as exc:
                raise JsonRpcError(
                    f"mcp[{index}]: {exc}",
                    code=-32602,
                    kind="invalid_params",
                ) from exc
    if use_coreloop:
        task = asyncio.create_task(
            sidecar._run_chat_stream_coreloop_guarded(
                provider, messages, params, stream_id, transport
            )
        )
    else:
        kwargs = _build_provider_kwargs(params)
        task = asyncio.create_task(
            sidecar._run_chat_stream(provider, messages, kwargs, stream_id, transport)
        )
    sidecar._streams[stream_id] = task
    return {"streamId": stream_id}


async def handle_chat_cancel(sidecar: Any, params: dict[str, Any] | None) -> None:
    params = _require_params(params)
    stream_id = params.get("streamId")
    if not stream_id:
        raise JsonRpcError("streamId required", code=-32602, kind="invalid_params")
    loop = sidecar._coreloops.get(stream_id)
    if loop is not None:
        loop.cancel()
        task = sidecar._streams.get(stream_id)
        if task is not None and not task.done():
            watchdog = asyncio.ensure_future(
                sidecar._hard_cancel_after(task, stream_id)
            )
            sidecar._cancel_watchdogs.add(watchdog)
            watchdog.add_done_callback(sidecar._cancel_watchdogs.discard)
        return
    task = sidecar._streams.pop(stream_id, None)
    if task is not None and not task.done():
        task.cancel()


async def hard_cancel_after(
    _sidecar: Any, task: asyncio.Task[None], stream_id: str
) -> None:
    """Backstop for cooperative cancel: if the loop has not finished
    within the grace window, cancel the task outright."""
    await asyncio.sleep(_CANCEL_GRACE_S)
    if not task.done():
        logger.warning(
            "stream %s did not wind down within %.0fs of cancel; hard-cancelling",
            stream_id,
            _CANCEL_GRACE_S,
        )
        task.cancel()


async def handle_chat_fork(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    """Start a new CoreLoop stream seeded from a recorded trace or durable record."""
    params = _require_params(params)
    if sidecar._transport is None:
        raise JsonRpcError("transport not ready", code=-32099, kind="internal")
    stream_id = params.get("streamId") or _new_stream_id()
    source_record = params.get("recordId")
    if source_record is not None:
        until_seq = params.get("untilSeq")
        try:
            fork = await fork_record(
                sidecar.storage,
                str(source_record),
                until_seq=int(until_seq) if until_seq is not None else None,
                new_record_id=f"{source_record}:fork:{stream_id}",
            )
        except KeyError:
            raise JsonRpcError(
                f"record not found: {source_record}",
                code=-32004,
                kind="invalid_request",
            ) from None
        seed = list(fork.messages)
        params = {**params, "recordId": fork.point.record_id}
    else:
        trace_id = params.get("traceId")
        if not trace_id:
            raise JsonRpcError(
                "traceId or recordId required", code=-32602, kind="invalid_params"
            )
        events = await sidecar.storage.list_events(str(trace_id))
        if not events:
            raise JsonRpcError(
                f"trace not found: {trace_id}", code=-32004, kind="invalid_request"
            )
        events.sort(key=lambda e: getattr(e, "sequence", 0))
        until = params.get("untilSequence")
        seed = project_transcript(
            events, until_sequence=int(until) if until is not None else None
        )
    seed.extend(_coerce_messages(params.get("messages") or []))

    try:
        provider = sidecar._llm_provider_factory(params)
    except Exception as exc:
        raise JsonRpcError(
            f"failed to construct LLM provider: {exc}",
            code=-32602,
            kind="invalid_params",
        ) from exc

    transport = sidecar._transport
    task = asyncio.create_task(
        sidecar._run_chat_stream_coreloop_guarded(
            provider, seed, params, stream_id, transport
        )
    )
    sidecar._streams[stream_id] = task
    return {"streamId": stream_id, "seedMessages": len(seed)}


async def handle_chat_steer(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    """Inject a user message into a running CoreLoop turn."""
    params = _require_params(params)
    stream_id = params.get("streamId")
    content = params.get("content")
    if not stream_id or not isinstance(content, str) or not content.strip():
        raise JsonRpcError(
            "streamId and non-empty content required",
            code=-32602,
            kind="invalid_params",
        )
    loop = sidecar._coreloops.get(stream_id)
    if loop is None:
        return {"ok": False, "reason": "stream_not_active"}
    policy = params.get("execPolicy")
    if policy in ("full", "workspace"):
        control = sidecar._exec_controls.get(stream_id)
        if control is not None:
            control.apply(str(policy))
    loop.steer(content)
    return {"ok": True}


async def handle_chat_compact(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    """Manually compact a running CoreLoop turn's transcript."""
    params = _require_params(params)
    stream_id = params.get("streamId")
    if not stream_id:
        raise JsonRpcError("streamId required", code=-32602, kind="invalid_params")
    loop = sidecar._coreloops.get(stream_id)
    if loop is None:
        return {"ok": False, "reason": "stream_not_active"}
    focus = params.get("focus")
    keep_head = params.get("keepHeadTurns")
    keep_tail = params.get("keepTailMessages")
    loop.request_compact(
        focus=str(focus) if isinstance(focus, str) and focus.strip() else None,
        keep_head_turns=int(keep_head) if isinstance(keep_head, int) else None,
        keep_tail_messages=int(keep_tail) if isinstance(keep_tail, int) else None,
    )
    return {"ok": True}


async def run_chat_stream(
    sidecar: Any,
    provider: LLMProvider,
    messages: list[LLMMessage],
    kwargs: dict[str, Any],
    stream_id: str,
    transport: StdioJsonRpcTransport,
) -> None:
    try:
        iterator = provider.stream(messages, **kwargs)
        async for chunk in iterator:
            payload: dict[str, Any] = {"streamId": stream_id}
            if chunk.content_delta is not None:
                payload["delta"] = chunk.content_delta
            if chunk.reasoning_delta is not None:
                payload["reasoningDelta"] = chunk.reasoning_delta
            if chunk.tool_call_delta is not None:
                payload["toolCall"] = chunk.tool_call_delta.model_dump(
                    exclude_none=True
                )
            if chunk.finish_reason is not None:
                payload["finishReason"] = chunk.finish_reason
            if chunk.usage is not None:
                payload["usage"] = {
                    "promptTokens": chunk.usage.prompt_tokens,
                    "completionTokens": chunk.usage.completion_tokens,
                    "totalTokens": chunk.usage.total_tokens,
                }
            await transport.emit_notification("stream.chunk", payload)
        await transport.emit_notification(
            "stream.done", {"streamId": stream_id, "ok": True}
        )
    except asyncio.CancelledError:
        await transport.emit_notification(
            "stream.done", {"streamId": stream_id, "ok": False, "cancelled": True}
        )
    except Exception as exc:
        logger.exception("chat stream %s failed", stream_id)
        await transport.emit_notification(
            "stream.error",
            {
                "streamId": stream_id,
                "kind": exc.__class__.__name__,
                "message": str(exc),
            },
        )
    finally:
        sidecar._streams.pop(stream_id, None)


async def run_chat_stream_coreloop_guarded(
    sidecar: Any,
    provider: LLMProvider,
    messages: list[LLMMessage],
    params: dict[str, Any],
    stream_id: str,
    transport: StdioJsonRpcTransport,
) -> None:
    """Catch setup-phase failures the inner catch-all cannot reach."""
    try:
        await sidecar._run_chat_stream_coreloop(
            provider, messages, params, stream_id, transport
        )
    except asyncio.CancelledError:
        raise
    except Exception as exc:  # last line before a stranded host
        logger.exception("coreloop chat stream %s failed during setup", stream_id)
        try:
            await transport.emit_notification(
                "stream.error",
                {
                    "streamId": stream_id,
                    "kind": exc.__class__.__name__,
                    "message": str(exc),
                },
            )
        except Exception:  # noqa: BLE001 — transport already broken
            logger.warning("stream.error emit failed for %s", stream_id)


async def run_chat_stream_coreloop(
    sidecar: Any,
    provider: LLMProvider,
    messages: list[LLMMessage],
    params: dict[str, Any],
    stream_id: str,
    transport: StdioJsonRpcTransport,
) -> None:
    """CoreLoop-backed chat stream (flag-gated — see ``_use_coreloop``)."""
    mcp_clients: list[McpClient] = []
    mcp_param = params.get("mcp")
    if (
        isinstance(mcp_param, list)
        and mcp_param
        and not params.get("toolsViaHost")
        and sidecar._loop_hooks_factory is None
    ):
        for index, server in enumerate(mcp_param):
            name = str(server.get("name") or f"mcp{index}")
            client = create_mcp_client(server)
            await client.start()
            mcp_clients.append(client)
            catalog = await client.list_tools()
            register_mcp_catalog(
                sidecar.tools,
                server=name,
                tools=catalog,
                invoker=mcp_invoker(client),
            )

    if sidecar._loop_hooks_factory is not None:
        hooks: LoopHooks = sidecar._loop_hooks_factory(params)
        tool_selection: Any = None
    else:
        default_harness = _assemble_default_harness(
            params, summarizer=_summarizer_for(provider)
        )
        hooks = default_harness.hooks
        tool_selection = default_harness.tool_selection

    from .todo_tools import todo_store

    hooks = ChainHooks(hooks, TodoCompletionGate(todo_store()))
    if sidecar.tools.get("todo_write") is not None:
        hooks = ChainHooks(hooks, TodoPlanningNudge(todo_store()))
        hooks = ChainHooks(hooks, TodoProgressNudge(todo_store()))

    tools = params.get("tools")
    from steerable_agent_runtime.approval import declared_resolver as _declared_resolver

    approval_resolve = _declared_resolver(tools if isinstance(tools, list) else None)
    if isinstance(tools, list):
        tools = [_model_tool(tool) for tool in tools]
    if tools is not None and tool_selection is not None:
        try:
            tools = tool_selection.select(list(tools))
        except ValueError as exc:
            logger.error("chat stream %s rejected: %s", stream_id, exc)
            await transport.emit_notification(
                "stream.error",
                {
                    "streamId": stream_id,
                    "kind": exc.__class__.__name__,
                    "message": str(exc),
                },
            )
            sidecar._streams.pop(stream_id, None)
            return

    ah = params.get("antiHallucination")
    if ah:
        ah_opts = ah if isinstance(ah, dict) else {}
        tool_context = params.get("toolContext") or {}
        grounding_mode_raw = ah_opts.get("groundingMode")
        grounding_mode = (
            grounding_mode_raw
            if grounding_mode_raw in ("always", "heuristic", "off")
            else "always"
        )
        hooks = ChainHooks(
            AntiHallucinationHooks(
                provider,
                AntiHallucinationConfig(
                    mode=tool_context.get("mode"),
                    user_question=_last_message_content(messages, "user"),
                    last_assistant_tail=_last_message_content(
                        messages, "assistant", tail=400
                    ),
                    max_retries=int(ah_opts.get("maxRetries") or 2),
                    tools_available=bool(params.get("tools")),
                    enable_routing=bool(ah_opts.get("enableRouting", True)),
                    enable_deferred=bool(ah_opts.get("enableDeferred", True)),
                    enable_grounding=bool(ah_opts.get("enableGrounding", True)),
                    grounding_mode=grounding_mode,
                ),
            ),
            hooks,
        )

    executor: Any = (
        HostToolExecutor(
            sidecar.server, tool_context=params.get("toolContext") or None
        )
        if params.get("toolsViaHost")
        else RouterToolExecutor(sidecar.tools)
    )

    exec_control = _TurnExecControl(
        chat_id=_approval_prompt_chat_id(params)
        or (str(params["chatId"]) if isinstance(params.get("chatId"), str) else None)
    )
    exec_sandbox = params.get("execSandbox")
    if isinstance(exec_sandbox, dict) and exec_sandbox.get("enabled"):
        sandbox_roots = [str(r) for r in exec_sandbox.get("writableRoots") or []]
        sandbox_network = bool(exec_sandbox.get("network"))
        sandbox_allowed_hosts = list(exec_sandbox.get("allowedHosts") or [])
        sandbox_shell = str(exec_sandbox.get("shell") or "/bin/sh")
        exec_control.sandbox_spec = {
            "writable_roots": list(sandbox_roots),
            "network": sandbox_network,
            "allowed_hosts": sandbox_allowed_hosts,
            "shell": sandbox_shell,
            "host_spawn": bool(exec_sandbox.get("hostSpawn")),
        }
        exec_control.active = True
        backend = _resolve_select_exec_backend()(
            writable_roots=sandbox_roots,
            network=sandbox_network,
            allowed_hosts=sandbox_allowed_hosts or None,
            shell=sandbox_shell,
        )
        if backend is None and exec_sandbox.get("hostSpawn"):
            from .host_spawn import HostSpawnExecutor

            executor = HostSpawnExecutor(
                executor,
                sidecar.server,
                policy={
                    "writableRoots": list(sandbox_roots),
                    "network": sandbox_network,
                    "allowedHosts": sandbox_allowed_hosts,
                },
                shell_tools=(
                    exec_sandbox["tools"]
                    if exec_sandbox.get("tools") is not None
                    else DEFAULT_SHELL_TOOLS
                ),
                command_arg=str(exec_sandbox.get("commandArg") or "command"),
            )
            exec_control.sandbox = executor
        else:
            executor = SandboxedToolExecutor(
                executor,
                backend,
                shell_tools=(
                    exec_sandbox["tools"]
                    if exec_sandbox.get("tools") is not None
                    else DEFAULT_SHELL_TOOLS
                ),
                command_arg=str(exec_sandbox.get("commandArg") or "command"),
                require_full=bool(exec_sandbox.get("requireFull")),
                require_backend=bool(exec_sandbox.get("requireBackend")),
            )
            exec_control.sandbox = executor

    approval = params.get("approval")
    if isinstance(approval, dict) and approval.get("mode") in ("auto", "host"):
        timeout_ms = approval.get("timeoutMs")
        store_path = approval.get("storePath")
        approver: Any
        approval_chat_id = _approval_prompt_chat_id(params)
        policy_path = approval.get("policyPath")
        raw_exec_policy = approval.get("execPolicy") or (
            exec_sandbox.get("policy") if isinstance(exec_sandbox, dict) else None
        )
        initial_exec_policy: Literal["workspace", "full"] = (
            "full" if raw_exec_policy == "full" else "workspace"
        )
        raw_roots = approval.get("writableRoots")
        if (
            not raw_roots
            and isinstance(exec_sandbox, dict)
            and exec_sandbox.get("enabled")
        ):
            raw_roots = exec_sandbox.get("writableRoots")
        writable_roots = (
            [str(root) for root in (raw_roots or []) if root]
            if approval["mode"] == "host"
            else []
        )
        raw_base = approval.get("pathBase")
        path_base = (
            str(raw_base)
            if isinstance(raw_base, str) and raw_base.strip()
            else None
        )

        def _sandbox_enforced() -> bool:
            approver_inst = exec_control.approver
            return bool(getattr(approver_inst, "_sandbox_enforced", False))

        def _host_approver(amendment_sink: Any | None = None) -> Any:
            host = HostApprover(
                sidecar.server,
                amendment_sink=amendment_sink,
                chat_id=approval_chat_id,
                sandbox_enforced=_sandbox_enforced,
            )
            from steerable_agent_runtime.approval import WorkspaceAutoApprover

            approver_inst = WorkspaceAutoApprover(
                host,
                writable_roots,
                sandbox_enforced=bool(
                    isinstance(exec_sandbox, dict) and exec_sandbox.get("enabled")
                ),
                exec_policy=initial_exec_policy,
                auto_allow_tools=_AUTO_APPROVED_HOST_CONTROL_TOOLS,
                path_base=path_base,
            )
            exec_control.approver = approver_inst
            return approver_inst

        if policy_path:
            from steerable_agent_runtime import (
                JsonApprovalPolicyStore,
                PolicyApprover,
            )

            policy_store = JsonApprovalPolicyStore(str(policy_path))
            live_policy = policy_store.load()

            def _amendment_sink(rule: Any) -> None:
                live_policy.add(rule)
                policy_store.add_rule(rule)

            base = (
                AutoApprover()
                if approval["mode"] == "auto"
                else _host_approver(_amendment_sink)
            )
            approver = PolicyApprover(base, live_policy)
        elif approval["mode"] == "auto":
            approver = AutoApprover()
        else:
            approver = _host_approver()
        from steerable_agent_runtime.approval import compute_policy_digest

        raw_net = (
            exec_sandbox.get("allowedHosts")
            if isinstance(exec_sandbox, dict)
            else None
        )
        allowed_hosts = (
            [str(h) for h in raw_net if h] if isinstance(raw_net, list) else []
        )
        raw_policy_roots = approval.get("policyRoots")
        digest_roots = (
            [str(root) for root in raw_policy_roots if root]
            if isinstance(raw_policy_roots, list)
            else writable_roots
        )
        policy_digest = (
            approval.get("policyDigest")
            if isinstance(approval.get("policyDigest"), str)
            and approval["policyDigest"].strip()
            else compute_policy_digest(
                approval_mode=str(approval.get("mode") or "host"),
                sandbox_enforced=bool(
                    isinstance(exec_sandbox, dict) and exec_sandbox.get("enabled")
                ),
                writable_roots=digest_roots,
                allowed_hosts=allowed_hosts,
            )
        )
        session_cache = sidecar._approval_session(
            approval_chat_id or params.get("chatId")
        )
        raw_pending = approval.get("pendingReconciliations")
        if isinstance(raw_pending, dict):
            session_cache.sync_pending_reconciliations(
                {
                    str(k): str(v)
                    for k, v in raw_pending.items()
                    if isinstance(k, str) and isinstance(v, str)
                }
            )
        executor = ApprovalExecutor(
            executor,
            approver,
            session=session_cache,
            store=JsonApprovalStore(store_path, policy_digest=policy_digest)
            if store_path
            else None,
            timeout_s=(float(timeout_ms) / 1000.0) if timeout_ms else None,
            resolve=approval_resolve,
        )

    child_local_names: list[str] = []
    if sidecar.tools.get("todo_write") is not None:
        from steerable_agent_runtime import todo_write_tool_descriptor

        from .run_code import RunCodeBoundExecutor

        child_local_names.append("todo_write")
        tools = [*(tools or []), todo_write_tool_descriptor()]
        executor = RunCodeBoundExecutor(
            executor,
            router=sidecar.tools,
            local_names=child_local_names,
        )

    loop_config = _build_loop_config(params)
    tree_spend = _tree_spend()
    parent_loop_holder: list[CoreLoop] = []
    parent_projection = lambda: (  # noqa: E731
        parent_loop_holder[0].history.projection if parent_loop_holder else []
    )
    parent_route = lambda: (  # noqa: E731
        (
            str(getattr(parent_loop_holder[0]._provider, "model", "") or "") or None,
            str(params.get("reasoningEffort") or "") or None,
        )
        if parent_loop_holder
        else (None, None)
    )

    def _orchestration_provider_factory(
        model: str | None, reasoning_effort: str | None
    ) -> LLMProvider:
        overridden = {**params}
        if model is not None:
            overridden["model"] = model
        if reasoning_effort is not None:
            overridden["reasoningEffort"] = reasoning_effort
        return sidecar._llm_provider_factory(overridden)

    subagent_param = params.get("subagent", True)
    subagent_executor: SubagentExecutor | None = None
    if subagent_param:
        subagent_opts = subagent_param if isinstance(subagent_param, dict) else {}
        tool_filter = (
            frozenset(str(t) for t in subagent_opts.get("toolFilter"))
            if isinstance(subagent_opts.get("toolFilter"), list)
            else None
        )
        registry = None
        profiles = subagent_opts.get("profiles")
        if isinstance(profiles, dict) and profiles:
            registry = SubagentRegistry()
            for name, profile_opts in profiles.items():
                p = profile_opts if isinstance(profile_opts, dict) else {}
                engine_spec, engine_permission = _acp_engine_from_profile(
                    str(name), p.get("engine")
                )
                p_filter = (
                    frozenset(str(t) for t in p.get("toolFilter"))
                    if isinstance(p.get("toolFilter"), list)
                    else None
                )
                registry.register(
                    str(name),
                    SubagentConfig(
                        max_rounds=int(
                            p.get("maxRounds", loop_config.max_rounds)
                        ),
                        max_tool_errors=int(
                            p.get("maxToolErrors", loop_config.max_tool_errors)
                        ),
                        tool_filter=p_filter,
                        model=(
                            str(p["model"]) if p.get("model") is not None else None
                        ),
                        reasoning_effort=(
                            str(p["reasoningEffort"])
                            if p.get("reasoningEffort") is not None
                            else None
                        ),
                        concurrent=bool(p.get("concurrent", False)),
                        fork_context=bool(p.get("forkContext", False)),
                        system_prompt=(
                            str(p["systemPrompt"])
                            if p.get("systemPrompt") is not None
                            else None
                        ),
                        description=(
                            str(p["description"])
                            if p.get("description") is not None
                            else SubagentConfig().description
                        ),
                        acp_engine=engine_spec,
                        acp_permission=engine_permission,
                        acp_tool_bridge=None,
                    ),
                )

        def _subagent_provider_factory(
            model: str | None, reasoning_effort: str | None
        ) -> LLMProvider:
            overridden = {**params}
            if model is not None:
                overridden["model"] = model
            if reasoning_effort is not None:
                overridden["reasoningEffort"] = reasoning_effort
                if model is None:
                    overridden["_strictUnknownReasoningEffort"] = True
            try:
                return sidecar._llm_provider_factory(overridden)
            except ReasoningEffortUnsupported as exc:
                if (
                    model is None
                    and reasoning_effort is not None
                    and exc.reason in ("no_reasoning_knob", "unknown_model")
                ):
                    fallback = {**params}
                    fallback.pop("reasoningEffort", None)
                    fallback.pop("reasoning_effort", None)
                    return sidecar._llm_provider_factory(fallback)
                raise

        subagent_executor = SubagentExecutor(
            executor,
            provider,
            SubagentConfig(
                tool_filter=tool_filter,
                max_parallel=int(subagent_opts.get("maxParallel", 4)),
                max_rounds=int(
                    subagent_opts.get("maxRounds", loop_config.max_rounds)
                ),
                max_tool_errors=int(
                    subagent_opts.get(
                        "maxToolErrors", loop_config.max_tool_errors
                    )
                ),
            ),
            registry=registry,
            provider_factory=_subagent_provider_factory,
            history_store=sidecar.storage,
            record_id_prefix=(
                params.get("recordId") or params.get("chatId") or None
            ),
            tools=list(tools or []),
            event_sink=lambda kind, data: sidecar._emit_child_event(
                transport, stream_id, kind, data
            ),
            parent_projection=parent_projection,
            acp_tool_bridge=_acp_bridge_for(executor),
        )
        executor = subagent_executor
        tools = [
            *(tools or []),
            subagent_tool_descriptor(registry=registry, fork_available=True),
        ]
        required_profiles = [
            str(name) for name in subagent_opts.get("requiredProfiles") or []
        ]
        if required_profiles:
            hooks = ChainHooks(
                RequiredDelegationGate(
                    required_profiles,
                    tool_name=SubagentConfig().tool_name,
                ),
                hooks,
            )

    world_state = params.get("worldState")
    if isinstance(world_state, dict) and world_state:
        hooks = ChainHooks(
            WorldStateHooks(
                [
                    StaticWorldStateSection(str(key), value)
                    for key, value in world_state.items()
                ]
            ),
            hooks,
        )

    skills_param = params.get("skills")
    if (
        isinstance(skills_param, dict)
        and skills_param.get("mode", "layered") != "eager"
    ):
        roots = [str(r) for r in skills_param.get("roots") or []]
        conditions = set(skills_param.get("conditions") or [])
        exclude = list(skills_param.get("exclude") or [])
        pinned = list(skills_param.get("pinned") or [])
        ignore_conditions = bool(skills_param.get("ignoreConditions"))
        if roots:
            skill_provider = FilesystemSkillProvider(roots)
            visible_catalog = select_catalog(
                skill_provider.list(), conditions, exclude, ignore_conditions
            )
            pinned_loadable = select_pinned_loadable(
                skill_provider.list(), pinned, exclude
            )
            catalog = select_catalog(
                skill_provider.list(),
                conditions,
                exclude,
                ignore_conditions,
                pinned,
            )
            if visible_catalog or pinned_loadable:
                if catalog:
                    hooks = ChainHooks(
                        SkillHooks(
                            skill_provider,
                            conditions=conditions,
                            exclude=exclude,
                            ignore_conditions=ignore_conditions,
                            pinned=pinned,
                        ),
                        hooks,
                    )
                executor = SkillExecutor(
                    executor,
                    skill_provider,
                    conditions=conditions,
                    exclude=exclude,
                    ignore_conditions=ignore_conditions,
                    pinned=pinned,
                )
                tools = [*(tools or []), skill_tool_descriptor()]

    orchestration_param = params.get("orchestration")
    orchestration: OrchestrationExecutor | None = None
    team_tree: AgentTree | None = None
    team_board: TeamTaskBoard | None = None
    if (
        isinstance(orchestration_param, dict)
        and orchestration_param
        and not orchestration_param.get("enabled")
    ):
        logger.warning(
            "orchestration config passed without enabled:true; the six "
            "orchestration tools stay off (delegate_subagent is the "
            "default multi-agent surface). Set orchestration.enabled=true "
            "to opt into agent_spawn/send/wait/close/list/interrupt."
        )
    if isinstance(orchestration_param, dict) and orchestration_param.get("enabled"):
        orch_cls = _resolve_orchestration_config()
        orch_config = orch_cls(
            max_depth=int(orchestration_param.get("maxDepth", 1)),
            max_parallel=int(orchestration_param.get("maxParallel", 4)),
            child_max_rounds=int(
                orchestration_param.get("childMaxRounds", loop_config.max_rounds)
            ),
            child_max_tool_errors=int(
                orchestration_param.get(
                    "childMaxToolErrors", loop_config.max_tool_errors
                )
            ),
            fork_turns=(
                int(orchestration_param["forkTurns"])
                if isinstance(orchestration_param.get("forkTurns"), int)
                else None
            ),
        )
        if orchestration_param.get("team", True):
            team_tree = AgentTree()
            team_board = TeamTaskBoard()
        orchestration = OrchestrationExecutor(
            executor,
            provider,
            orch_config,
            tools=list(tools or []),
            event_sink=lambda kind, data: sidecar._emit_child_event(
                transport, stream_id, kind, data
            ),
            registry=sidecar._children_registry,
            history_store=sidecar.storage,
            parent_record_id=(
                params.get("recordId") or params.get("chatId") or None
            ),
            parent_projection=parent_projection,
            parent_route=parent_route,
            provider_factory=_orchestration_provider_factory,
            spend=tree_spend,
            tree=team_tree,
            team_board=team_board,
        )
        if subagent_executor is not None:
            subagent_executor.attach_pool(orchestration.pool)
        executor = orchestration
        tools = [
            *(tools or []),
            *orchestration_tool_descriptors(orch_config),
        ]
        if team_board is not None:
            tools = [*(tools or []), *team_tool_descriptors(orch_config)]

    local_names: list[str] = []
    if sidecar.tools.get("run_code") is not None:
        from .run_code import run_code_tool_descriptor

        local_names.append("run_code")
        tools = [*(tools or []), run_code_tool_descriptor()]
    if sidecar.tools.get("todo_write") is not None:
        local_names.append("todo_write")
    if sidecar.tools.get("run_js") is not None:
        from .ptc_js import run_js_tool_descriptor, wait_js_tool_descriptor

        local_names.extend(["run_js", "wait_js"])
        tools = [
            *(tools or []),
            run_js_tool_descriptor(),
            wait_js_tool_descriptor(),
        ]
    if params.get("askUser"):
        from steerable_agent_runtime import make_ask_user_tool

        ask_fn = make_ask_user_tool(HostAskUserHandler(sidecar.server))
        meta = ask_fn.__steerable_tool_meta__
        if sidecar.tools.get(meta["name"]) is None:
            sidecar.tools.register(
                ask_fn,
                name=meta["name"],
                mode=meta["mode"],
                description=meta["description"],
                schema=meta["schema"],
                require_consent=meta["require_consent"],
                concurrency_safe=meta["concurrency_safe"],
                exposure=meta["exposure"],
            )
        local_names.append(meta["name"])
        tools = [
            *(tools or []),
            {
                "type": "function",
                "function": {
                    "name": meta["name"],
                    "description": meta["description"],
                    "parameters": meta["schema"],
                },
            },
        ]
    if local_names:
        from .run_code import RunCodeBoundExecutor

        executor = RunCodeBoundExecutor(
            executor, router=sidecar.tools, local_names=local_names
        )

    if params.get("streamRawChunks"):
        hooks = ChainHooks(hooks, RawChunkBridgeHooks(transport, stream_id))
    if orchestration is not None:
        hooks = ChainHooks(hooks, ChildNoticeHooks(orchestration.pool))
    loop = CoreLoop(
        provider,
        executor,
        loop_config,
        hooks=hooks,
        history_store=sidecar.storage,
        record_id=params.get("recordId") or params.get("chatId"),
    )
    if orchestration is not None:
        parent_loop_holder.append(loop)
        if team_tree is not None:
            team_tree.register_root(
                lambda message, target=loop: _deliver_to_loop(target, message)
            )
        if params.get("chatId"):
            sidecar._pools[str(params["chatId"])] = orchestration.pool

    recorder = TraceRecorder(sidecar.storage, chat_id=params.get("chatId"))
    sidecar._coreloops[stream_id] = loop
    sidecar._exec_controls[stream_id] = exec_control
    final_content_only = params.get("contentMode") == "final"
    pending_content: list[str] = []
    parent_charged = False
    empty_turn_retries = 0
    provider_name = getattr(provider, "name", None) or params.get("provider")
    from .egress_ask import bind_turn_chat_id, reset_turn_chat_id

    raw_chat_id = params.get("chatId")
    chat_id_str = raw_chat_id if isinstance(raw_chat_id, str) else None
    chat_token = bind_turn_chat_id(chat_id_str)
    try:
        async for event in recorder.tee(
            loop.run(
                messages,
                tools=tools,
                chat_id=params.get("chatId"),
            )
        ):
            if (
                event.kind == "hook_action"
                and event.data.get("action") == "retry"
                and event.data.get("reason")
                in ("empty_turn_recovery", "generic_empty_turn_recovery")
            ):
                empty_turn_retries += 1
            if final_content_only:
                if event.kind == "llm_request":
                    pending_content.clear()
                elif event.kind == "content_delta":
                    pending_content.append(str(event.data.get("delta") or ""))
                    continue
                elif event.kind == "tool_call_start":
                    pending_content.clear()
                elif event.kind == "error":
                    pending_content.clear()
                elif event.kind == "completion":
                    if event.data.get("status") == "executing":
                        pending_content.clear()
                    elif pending_content:
                        await transport.emit_notification(
                            "stream.chunk",
                            {
                                "streamId": stream_id,
                                "delta": "".join(pending_content),
                            },
                        )
                        pending_content.clear()
            if (
                not parent_charged
                and event.kind == "completion"
                and event.data.get("status") != "executing"
            ):
                parent_charged = True
                tree_spend.record(loop.last_run_usage, agent="parent")
            await sidecar._emit_loop_event(
                transport,
                stream_id,
                event,
                recorder.trace_id,
                model=params.get("model"),
                provider=(
                    provider_name if isinstance(provider_name, str) else None
                ),
                chat_id=chat_id_str,
                empty_turn_retries=empty_turn_retries,
                on_empty_turn_diagnostic=sidecar._record_empty_turn_diagnostic,
                hooks=hooks,
                tree_report=(lambda: _tree_report_of(tree_spend)),
                child_usage=(
                    orchestration.pool.children_usage
                    if orchestration is not None
                    else (
                        subagent_executor.pool.children_usage
                        if subagent_executor is not None
                        else None
                    )
                ),
            )
    except asyncio.CancelledError:
        await transport.emit_notification(
            "stream.done",
            {
                "streamId": stream_id,
                "ok": False,
                "cancelled": True,
                "traceId": recorder.trace_id,
            },
        )
    except Exception as exc:
        logger.exception("coreloop chat stream %s failed", stream_id)
        await transport.emit_notification(
            "stream.error",
            {
                "streamId": stream_id,
                "kind": exc.__class__.__name__,
                "message": str(exc),
                "traceId": recorder.trace_id,
            },
        )
    finally:
        if not parent_charged:
            tree_spend.record(loop.last_run_usage, agent="parent")
        reset_turn_chat_id(chat_token)
        sidecar._coreloops.pop(stream_id, None)
        sidecar._exec_controls.pop(stream_id, None)
        for client in mcp_clients:
            await client.aclose()
        if orchestration is not None:
            await orchestration.shutdown()
        elif subagent_executor is not None:
            await subagent_executor.shutdown()
        if orchestration is not None and params.get("chatId"):
            if sidecar._pools.get(str(params["chatId"])) is orchestration.pool:
                sidecar._pools.pop(str(params["chatId"]), None)
        await recorder.finalize()
        sidecar._streams.pop(stream_id, None)
