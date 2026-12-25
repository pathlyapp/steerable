"""Session management, durable history branching/compaction, and metadata RPC handlers."""

from __future__ import annotations

import json
import logging
import os
import sys
from typing import Any

from steerable_agent_protocol.generated import AgentSession, ToolCall
from steerable_agent_runtime import (
    BudgetExhaustedError,
    FamilyTreeNode,
    FilesystemSkillProvider,
    HistorySeed,
    PluginLoadError,
    PluginStateError,
    PolicyDeniedError,
    SkillDefinition,
    StorageError,
    ToolDispatchError,
    branch_label,
    entry_from_dict,
    export_metrics,
    export_trace,
    family_tree,
    fork_record,
    lineage,
    resolve_compaction_policy,
    resolve_fork_seq,
    select_skills,
    skill_to_dict,
)
from steerable_agent_runtime.llm import LLMMessage
from steerable_agent_runtime.transport.stdio_jsonrpc import JsonRpcError

from .file_edit import EditError, EditOp, apply_edits
from .sandbox import select_exec_backend
from .sidecar_acp import _TurnExecControl
from .sidecar_events import _summarize_empty_turn_events
from .sidecar_harness import _DEFAULT_HARNESS_SPEC_PATH
from .sidecar_stdio import (
    _iso_now,
    _new_call_id,
    _new_session_id,
    _require_params,
    _trace_fetch_max_events,
)

logger = logging.getLogger("steerable_sidecar")


async def handle_session_create(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    params = _require_params(params)
    session = AgentSession(
        sessionId=params.get("sessionId") or _new_session_id(),
        userId=params.get("userId") or "local",
        chatId=params["chatId"],
        currentStage=params.get("currentStage", "plan"),
        isActive=True,
        createdAt=_iso_now(),
        updatedAt=_iso_now(),
        scenario=params.get("scenario", "agent-entry"),
        stageData=params.get("stageData"),
        projectId=params.get("projectId"),
    )
    try:
        stored = await sidecar.storage.upsert_session(session)
    except StorageError as exc:
        raise JsonRpcError(str(exc), code=-32011, kind="internal") from exc
    return stored.model_dump(exclude_none=True)


async def handle_session_resume(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    params = _require_params(params)
    session_id = params.get("sessionId")
    if not session_id:
        raise JsonRpcError("sessionId required", code=-32602, kind="invalid_params")
    session = await sidecar.storage.get_session(session_id)
    if session is None:
        raise JsonRpcError(
            f"session not found: {session_id}", code=-32004, kind="invalid_request"
        )
    return session.model_dump(exclude_none=True)


async def seed_host_read_state(sidecar: Any, record_id: str) -> None:
    """Push the record's read-before-write evidence to the host."""
    from steerable_agent_runtime.history import (
        HistoryItem,
        HistorySeed,
        entry_from_dict,
    )

    from .workspace_tools import read_file_state_from_messages

    try:
        raw_entries = await sidecar.storage.list_history(record_id)
    except Exception as exc:  # noqa: BLE001 — seeding is best-effort
        logger.warning("read_state seed scan failed for %s: %s", record_id, exc)
        return
    messages: list[LLMMessage] = []
    for raw in raw_entries:
        try:
            entry = entry_from_dict(raw)
        except Exception as exc:  # noqa: BLE001 — skip entries this build cannot read
            logger.debug("skipping unreadable history entry: %s", exc)
            continue
        if isinstance(entry, HistoryItem):
            messages.append(entry.message)
        elif isinstance(entry, HistorySeed):
            messages.extend(entry.messages)
    state = read_file_state_from_messages(messages)
    if not state:
        return
    try:
        await sidecar.server.call("read_state.seed", {"state": state}, timeout=10)
    except Exception as exc:  # noqa: BLE001 — best-effort; see docstring
        logger.warning("read_state.seed push failed for %s: %s", record_id, exc)


async def handle_session_list(
    sidecar: Any, params: dict[str, Any] | None
) -> list[dict[str, Any]]:
    params = params or {}
    sessions = await sidecar.storage.list_sessions(
        user_id=params.get("userId"),
        chat_id=params.get("chatId"),
        active_only=bool(params.get("activeOnly", False)),
    )
    return [s.model_dump(exclude_none=True) for s in sessions]


async def handle_tool_invoke(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    params = _require_params(params)
    try:
        call = ToolCall(
            id=params.get("id") or _new_call_id(),
            name=params["name"],
            arguments=params.get("arguments") or {},
        )
    except KeyError as exc:
        raise JsonRpcError(
            f"missing argument: {exc.args[0]}", code=-32602, kind="invalid_params"
        ) from exc
    try:
        result = await sidecar.tools.dispatch(
            call,
            consent_granted=bool(params.get("consentGranted", False)),
            context=params.get("context"),
        )
    except PolicyDeniedError as exc:
        raise JsonRpcError(
            exc.message, code=-32020, kind="policy_denied", data=exc.data
        ) from exc
    except BudgetExhaustedError as exc:
        raise JsonRpcError(
            exc.message, code=-32021, kind="budget_exhausted", data=exc.data
        ) from exc
    except ToolDispatchError as exc:
        raise JsonRpcError(
            exc.message, code=-32030, kind="tool_failed", data=exc.data
        ) from exc
    return result.model_dump(exclude_none=True)


async def handle_workspace_apply_edits(
    _sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    """Pure structured-edit algorithm on caller-supplied content."""
    params = _require_params(params)
    content = params.get("content")
    if not isinstance(content, str):
        raise JsonRpcError(
            "workspace.apply_edits: `content` (string) is required",
            code=-32602,
            kind="invalid_params",
        )
    raw_edits = params.get("edits")
    if not isinstance(raw_edits, list):
        raise JsonRpcError(
            "workspace.apply_edits: `edits` (array) is required",
            code=-32602,
            kind="invalid_params",
        )
    ops = [
        EditOp(
            old_text=str(e.get("oldText", "")), new_text=str(e.get("newText", ""))
        )
        for e in raw_edits
        if isinstance(e, dict)
    ]
    file_path = str(params.get("filePath") or "file")
    try:
        result = apply_edits(content, ops, file_path=file_path)
    except EditError as exc:
        raise JsonRpcError(
            str(exc), code=-32030, kind="edit_failed", data={"code": exc.code}
        ) from exc
    return {
        "content": result.content,
        "diff": result.diff,
        "applied": len(result.matches),
        "matches": [
            {
                "level": m.level,
                "startLine": m.start_line,
                "oldLineCount": m.old_line_count,
            }
            for m in result.matches
        ],
    }


async def handle_skills_list(
    _sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    """Parse + select skills from host-supplied roots."""
    params = _require_params(params)
    roots_raw = params.get("roots")
    if not isinstance(roots_raw, list):
        raise JsonRpcError(
            "skills.list: `roots` (array of paths) is required",
            code=-32602,
            kind="invalid_params",
        )
    roots = [str(r) for r in roots_raw]
    conditions = set(params.get("conditions") or [])
    exclude = list(params.get("exclude") or [])
    ignore_conditions = bool(params.get("ignoreConditions"))
    provider = FilesystemSkillProvider(roots)
    definitions = [d for d in provider.list() if isinstance(d, SkillDefinition)]
    selected = select_skills(definitions, conditions, exclude, ignore_conditions)
    return {"skills": [skill_to_dict(d) for d in selected]}


async def handle_trace_fetch(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    params = _require_params(params)
    trace_id = params.get("traceId")
    if not trace_id:
        raise JsonRpcError("traceId required", code=-32602, kind="invalid_params")
    trace = await sidecar.storage.get_trace(trace_id)
    if trace is None:
        raise JsonRpcError(
            f"trace not found: {trace_id}", code=-32004, kind="invalid_request"
        )
    spans = await sidecar.storage.list_spans(trace_id)
    events = await sidecar.storage.list_events(trace_id)
    total_events = len(events)
    max_events = _trace_fetch_max_events(params)
    truncated = max_events is not None and total_events > max_events
    if truncated and max_events is not None:
        head = max(0, max_events // 4)
        events = [*events[:head], *events[-(max_events - head) :]]
    payload: dict[str, Any] = {
        "trace": trace.model_dump(exclude_none=True),
        "spans": [s.model_dump(exclude_none=True) for s in spans],
        "events": [e.model_dump(exclude_none=True) for e in events],
    }
    if truncated:
        payload["eventsTotal"] = total_events
        payload["eventsTruncated"] = True
    return payload


async def handle_trace_export(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    """Export a stored trace to an OTLP/HTTP collector (W6-6)."""
    params = _require_params(params)
    trace_id = params.get("traceId")
    endpoint = params.get("endpoint")
    if not trace_id:
        raise JsonRpcError("traceId required", code=-32602, kind="invalid_params")
    if not endpoint:
        raise JsonRpcError("endpoint required", code=-32602, kind="invalid_params")
    privacy_mode = params.get("privacyMode", "metadata")
    if privacy_mode not in ("full", "metadata"):
        raise JsonRpcError(
            f"invalid privacyMode: {privacy_mode}",
            code=-32602,
            kind="invalid_params",
        )
    trace = await sidecar.storage.get_trace(trace_id)
    if trace is None:
        raise JsonRpcError(
            f"trace not found: {trace_id}", code=-32004, kind="invalid_request"
        )
    spans = await sidecar.storage.list_spans(trace_id)
    events = await sidecar.storage.list_events(trace_id)
    try:
        status = export_trace(
            trace,
            spans,
            events,
            str(endpoint),
            privacy_mode=privacy_mode,
            service_name=str(params.get("serviceName") or "steerable-agent"),
        )
    except Exception as exc:  # collector unreachable / non-2xx
        raise JsonRpcError(
            f"trace export failed: {exc}", code=-32603, kind="internal"
        ) from exc
    return {"status": status, "traceId": trace_id, "privacyMode": privacy_mode}


def record_empty_turn_diagnostic(
    sidecar: Any, chat_id: str | None, summary: dict[str, Any]
) -> None:
    kind = summary.get("failureKind")
    if isinstance(kind, str) and kind:
        sidecar._empty_turn_counts[kind] = (
            sidecar._empty_turn_counts.get(kind, 0) + 1
        )
    elif summary.get("retryCount", 0) > 0:
        sidecar._empty_turn_counts["recovered_empty_turn"] = (
            sidecar._empty_turn_counts.get("recovered_empty_turn", 0) + 1
        )
    sidecar._last_empty_turn = summary
    if isinstance(chat_id, str) and chat_id:
        sidecar._empty_turn_by_chat[chat_id] = summary
        sidecar._empty_turn_by_chat.move_to_end(chat_id)
        while len(sidecar._empty_turn_by_chat) > 128:
            sidecar._empty_turn_by_chat.popitem(last=False)


async def handle_diagnostics_empty_turn(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    """Read-only sanitized diagnostic query for empty-turn classifications (P2-03)."""
    query = params if isinstance(params, dict) else {}
    trace_id = query.get("traceId")
    chat_id = query.get("chatId")
    if isinstance(trace_id, str) and trace_id:
        trace = await sidecar.storage.get_trace(trace_id)
        if trace is None:
            raise JsonRpcError(
                f"trace not found: {trace_id}", code=-32004, kind="invalid_request"
            )
        events = await sidecar.storage.list_events(trace_id)
        summary = _summarize_empty_turn_events(
            trace_id=trace_id,
            events=events,
            chat_id=chat_id if isinstance(chat_id, str) else None,
        )
        return {
            "latest": summary,
            "countsByKind": dict(sidecar._empty_turn_counts),
        }
    if isinstance(chat_id, str) and chat_id:
        return {
            "latest": sidecar._empty_turn_by_chat.get(chat_id),
            "countsByKind": dict(sidecar._empty_turn_counts),
        }
    return {
        "latest": sidecar._last_empty_turn,
        "countsByKind": dict(sidecar._empty_turn_counts),
    }


async def handle_metrics_export(
    _sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    """POST turn-outcome counters to a collector's ``/v1/metrics`` (R4)."""
    params = _require_params(params)
    samples = params.get("samples")
    endpoint = params.get("endpoint")
    if not isinstance(samples, list) or not samples:
        raise JsonRpcError("samples required", code=-32602, kind="invalid_params")
    if not endpoint:
        raise JsonRpcError("endpoint required", code=-32602, kind="invalid_params")
    cleaned: list[dict[str, Any]] = []
    for sample in samples:
        if not isinstance(sample, dict):
            raise JsonRpcError(
                "each sample must be an object", code=-32602, kind="invalid_params"
            )
        cleaned.append(sample)
    try:
        status = export_metrics(
            cleaned,
            str(endpoint),
            service_name=str(params.get("serviceName") or "steerable-agent"),
        )
    except Exception as exc:  # collector unreachable / non-2xx
        raise JsonRpcError(
            f"metrics export failed: {exc}", code=-32603, kind="internal"
        ) from exc
    return {"status": status, "metrics": len(cleaned)}


async def handle_config_get(
    sidecar: Any,
    params: dict[str, Any] | None,
    *,
    sidecar_version: str,
    protocol_version: str,
) -> dict[str, Any]:
    base = {
        "logLevel": sidecar.config.log_level,
        "gracePeriodSeconds": sidecar.config.grace_period_seconds,
        "version": sidecar_version,
        "protocolVersion": protocol_version,
    }
    if isinstance(params, dict) and params.get("merged"):
        from steerable_agent_runtime import resolve_config

        resolved = resolve_config(
            {
                "log_level": sidecar.config.log_level,
                "grace_period_seconds": sidecar.config.grace_period_seconds,
                "storage_path": sidecar.config.storage_path,
            }
        )
        base["merged"] = resolved.describe()
    return base


async def handle_config_set(sidecar: Any, params: dict[str, Any] | None) -> None:
    params = _require_params(params)
    log_level = params.get("logLevel")
    if log_level is not None:
        sidecar.config.log_level = str(log_level)
        logging.getLogger().setLevel(sidecar.config.log_level)


async def handle_compat_describe(
    _sidecar: Any, _params: dict[str, Any] | None
) -> dict[str, Any]:
    """Serve the compat-flag wire vocabulary to host settings UIs."""
    from steerable_agent_runtime.llm import describe_compat_flags

    return {"flags": describe_compat_flags()}


async def handle_sandbox_describe(
    _sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    r"""Report the per-exec enforcement this host can actually reach.

    ``execSandbox.requireFull`` refuses every command whose backend
    reports short of ``full``, and with egress open only Seatbelt can
    reach ``full`` (it pins per host); bwrap and Landlock have no
    per-host pinning.
    anchor: packages/sidecar/py/src/steerable_sidecar/sandbox.py :: Windows\w*(ExecBackend|Rewriter)
    Windows has no rewriter backend at all. A host
    that decides ``requireFull`` from its own platform guess therefore
    denies every shell call on the platforms it guessed wrong about.
    Probing with the ``network`` / ``allowedHosts`` the turn will send
    returns the enforcement that turn would get, so the host can pick a
    posture it can satisfy and disclose the real one.

    ``writableRoots`` is deliberately not consulted: every backend
    derives ``enforcement`` from egress alone, so the answer is exact
    rather than an approximation, and probing cannot fail on a root that
    does not exist yet.
    """
    params = params or {}
    sidecar_mod = sys.modules.get("steerable_sidecar.sidecar")
    select_fn = getattr(sidecar_mod, "select_exec_backend", select_exec_backend)
    backend = select_fn(
        network=bool(params.get("network")),
        allowed_hosts=params.get("allowedHosts") or None,
        shell=str(params.get("shell") or "/bin/sh"),
    )
    if backend is None:
        return {"backend": "none", "enforcement": "none"}
    return {"backend": backend.name, "enforcement": backend.enforcement}


def require_plugin_registry(sidecar: Any) -> Any:
    """The plugin registry, or an RPC error when the subsystem is unwired."""
    if sidecar.plugin_registry is None:
        raise JsonRpcError(
            "plugin subsystem is not wired on this sidecar",
            code=-32602,
            kind="invalid_params",
        )
    return sidecar.plugin_registry


def plugin_record_dict(record: Any) -> dict[str, Any]:
    return {
        "name": record.name,
        "origin": record.origin,
        "tools": list(record.tools),
        "enabled": record.enabled,
        "reloadable": record.reloadable,
    }


async def handle_plugin_list(
    sidecar: Any, _params: dict[str, Any] | None
) -> dict[str, Any]:
    registry = sidecar._require_plugin_registry()
    return {
        "plugins": [
            sidecar._plugin_record_dict(record) for record in registry.plugins()
        ]
    }


async def handle_plugin_enable(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    registry = sidecar._require_plugin_registry()
    name = str(_require_params(params).get("name") or "")
    try:
        registry.enable(name)
    except PluginStateError as exc:
        raise JsonRpcError(str(exc), code=-32602, kind="invalid_params") from exc
    return {"plugin": sidecar._plugin_record_dict(registry.get(name))}


async def handle_plugin_disable(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    registry = sidecar._require_plugin_registry()
    name = str(_require_params(params).get("name") or "")
    try:
        registry.disable(name)
    except PluginStateError as exc:
        raise JsonRpcError(str(exc), code=-32602, kind="invalid_params") from exc
    return {"plugin": sidecar._plugin_record_dict(registry.get(name))}


async def handle_plugin_reload(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    registry = sidecar._require_plugin_registry()
    name = str(_require_params(params).get("name") or "")
    try:
        registry.reload(name)
    except (PluginStateError, PluginLoadError) as exc:
        raise JsonRpcError(str(exc), code=-32602, kind="invalid_params") from exc
    return {"plugin": sidecar._plugin_record_dict(registry.get(name))}


async def handle_plugin_tools_describe(
    sidecar: Any, _params: dict[str, Any] | None
) -> dict[str, Any]:
    """Descriptors for every tool an enabled plugin has on the router."""
    registry = sidecar._require_plugin_registry()
    tools: list[dict[str, Any]] = []
    for record in registry.plugins():
        if not record.enabled:
            continue
        for name in record.tools:
            tool = sidecar.tools.get(name)
            if tool is None:
                continue
            tools.append(
                {
                    "name": tool.name,
                    "description": tool.description,
                    "schema": tool.schema,
                    "mode": tool.mode,
                    "exposure": tool.exposure,
                    "requireConsent": tool.require_consent,
                    "concurrencySafe": tool.concurrency_safe,
                    "plugin": record.name,
                }
            )
    return {"tools": tools}


async def handle_presets_describe(
    _sidecar: Any, _params: dict[str, Any] | None
) -> dict[str, Any]:
    from steerable_agent_runtime.llm import describe_provider_presets

    return {"presets": describe_provider_presets()}


async def handle_presets_resolve(
    _sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    from steerable_agent_runtime.llm import preset_for

    params = params or {}
    preset = preset_for(params.get("baseUrl"), params.get("model"))
    return {"preset": preset.to_dict() if preset is not None else None}


async def handle_catalog_describe(
    _sidecar: Any, _params: dict[str, Any] | None
) -> dict[str, Any]:
    from steerable_agent_runtime.model_resolve import describe_catalog_providers

    return {"providers": describe_catalog_providers()}


async def handle_catalog_status(
    _sidecar: Any, _params: dict[str, Any] | None
) -> dict[str, Any]:
    from steerable_agent_runtime.model_resolve import get_catalog_provenance

    return get_catalog_provenance().to_dict()


async def handle_catalog_reload(
    _sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    from steerable_agent_runtime.model_resolve import reload_model_catalog

    params = params or {}
    cache_path = params.get("cachePath")
    overrides_path = params.get("overridesPath")
    provenance = reload_model_catalog(
        cache_path=(
            str(cache_path) if isinstance(cache_path, str) and cache_path else None
        ),
        overrides_path=(
            str(overrides_path)
            if isinstance(overrides_path, str) and overrides_path
            else None
        ),
    )
    return provenance.to_dict()


async def handle_models_list(
    _sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    """Serve the gateway's live model catalog to host model pickers."""
    from steerable_agent_runtime import (
        REASONING_EFFORT_ORDER,
        register_gateway_models,
    )
    from steerable_agent_runtime.gateway_catalog import (
        GatewayCatalogError,
        fetch_gateway_models,
        filter_catalog_rows_by_capability,
        merge_with_catalog,
    )

    params = params or {}
    base_url = params.get("baseUrl") or os.environ.get("STEERABLE_BASE_URL", "")
    api_key = params.get("apiKey") or os.environ.get("STEERABLE_API_KEY", "")
    provider = params.get("provider")
    capability = params.get("capability")
    if not base_url:
        raise JsonRpcError(
            "models.list requires baseUrl (or STEERABLE_BASE_URL)",
            code=-32602,
            kind="invalid_params",
        )
    try:
        refresh = bool(params.get("refresh"))
        listing = await fetch_gateway_models(
            str(base_url),
            str(api_key) or None,
            provider=str(provider) if provider else None,
            **({"ttl_sec": 0} if refresh else {}),
        )
    except GatewayCatalogError as exc:
        return {"models": [], "catalogStatus": "offline", "error": str(exc)}
    rows = merge_with_catalog(listing.entries, base_url=str(base_url))
    register_gateway_models(row.info for row in rows)
    filtered = filter_catalog_rows_by_capability(
        rows, str(capability) if isinstance(capability, str) else None
    )
    return {
        "models": [
            {
                "id": row.id,
                "name": row.name,
                "window": row.info.context_window,
                "modalities": sorted(row.info.modalities),
                "outputModalities": sorted(row.info.output_modalities),
                "reasoningLevels": [
                    level
                    for level in REASONING_EFFORT_ORDER
                    if level in row.info.reasoning_levels
                ],
                "pricing": (
                    {
                        "promptPerMtok": row.prompt_price_per_mtok,
                        "completionPerMtok": row.completion_price_per_mtok,
                    }
                    if row.prompt_price_per_mtok is not None
                    or row.completion_price_per_mtok is not None
                    else None
                ),
                "joinedFrom": row.joined_from,
                "capabilities": (
                    "known" if row.joined_from is not None else "unknown"
                ),
            }
            for row in filtered
        ],
        "catalogStatus": "stale" if listing.stale else "live",
        "fetchedAt": listing.fetched_at,
        "current": {
            "model": os.environ.get("STEERABLE_MODEL") or None,
            "reasoningEffort": os.environ.get("STEERABLE_REASONING_EFFORT")
            or None,
        },
    }


async def handle_harness_describe(
    _sidecar: Any, _params: dict[str, Any] | None
) -> dict[str, Any]:
    from steerable_agent_runtime.harness_spec import (
        describe_harness_registry,
        load_harness_spec,
    )

    sidecar_mod = sys.modules.get("steerable_sidecar.sidecar")
    spec_path = getattr(
        sidecar_mod, "_DEFAULT_HARNESS_SPEC_PATH", _DEFAULT_HARNESS_SPEC_PATH
    )
    default_spec = load_harness_spec(spec_path)
    return {
        "default": default_spec.describe(),
        "available": describe_harness_registry(),
    }


async def handle_session_fork(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    """Fork a durable record WITHOUT running a turn (Wave 5)."""
    params = _require_params(params)
    source_record = params.get("recordId")
    if not source_record:
        raise JsonRpcError("recordId required", code=-32602, kind="invalid_params")
    until_seq = params.get("untilSeq")
    user_index = params.get("beforeUserIndex")
    if until_seq is None and user_index is not None:
        until_seq = await resolve_fork_seq(
            sidecar.storage, str(source_record), user_index=int(user_index)
        )
        if until_seq is None:
            raise JsonRpcError(
                f"user message index {user_index} not addressable in "
                f"record: {source_record}",
                code=-32004,
                kind="invalid_request",
            )
    if until_seq is None and params.get("beforeLastUser"):
        until_seq = await resolve_fork_seq(
            sidecar.storage, str(source_record), before_last_user=True
        )
        if until_seq is None:
            raise JsonRpcError(
                f"no user message to fork before: {source_record}",
                code=-32004,
                kind="invalid_request",
            )
    try:
        fork = await fork_record(
            sidecar.storage,
            str(source_record),
            until_seq=int(until_seq) if until_seq is not None else None,
            new_record_id=(
                str(params["newRecordId"]) if params.get("newRecordId") else None
            ),
            label=str(params["label"]) if params.get("label") else None,
        )
    except KeyError:
        raise JsonRpcError(
            f"record not found: {source_record}",
            code=-32004,
            kind="invalid_request",
        ) from None
    point = fork.point
    return {
        "recordId": point.record_id,
        "sourceRecordId": point.source_record_id,
        "sourceUntilSeq": point.source_until_seq,
        "label": point.label,
        "seedMessages": len(fork.messages),
    }


async def handle_session_branches(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    """Branch-family view of a record (Wave 5)."""
    params = _require_params(params)
    record_id = params.get("recordId")
    if not record_id:
        raise JsonRpcError("recordId required", code=-32602, kind="invalid_params")
    chain = await lineage(sidecar.storage, str(record_id))
    children: list[dict[str, Any]] = []
    for candidate in await sidecar.storage.list_history_records():
        if candidate == record_id:
            continue
        first = await sidecar.storage.list_history(candidate, limit=1)
        if not first:
            continue
        entry = entry_from_dict(first[0])
        if isinstance(entry, HistorySeed) and entry.source_record_id == record_id:
            children.append(
                {
                    "recordId": candidate,
                    "sourceRecordId": record_id,
                    "sourceUntilSeq": entry.source_until_seq,
                    "label": branch_label(list(entry.messages)),
                }
            )
    return {
        "lineage": [
            {
                "recordId": point.record_id,
                "sourceRecordId": point.source_record_id,
                "sourceUntilSeq": point.source_until_seq,
                "label": point.label,
                "depth": point.depth,
            }
            for point in chain
        ],
        "children": children,
    }


async def handle_session_tree(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    """Full branch family containing a record (session-tree view)."""
    params = _require_params(params)
    record_id = params.get("recordId")
    if not record_id:
        raise JsonRpcError("recordId required", code=-32602, kind="invalid_params")
    try:
        family = await family_tree(sidecar.storage, str(record_id))
    except KeyError:
        raise JsonRpcError(
            f"record not found: {record_id}",
            code=-32004,
            kind="invalid_request",
        ) from None
    except ValueError as exc:
        raise JsonRpcError(
            str(exc), code=-32004, kind="invalid_request"
        ) from None

    def node_to_dict(node: FamilyTreeNode) -> dict[str, Any]:
        return {
            "recordId": node.record_id,
            "sourceRecordId": node.source_record_id,
            "sourceUntilSeq": node.source_until_seq,
            "label": node.label,
            "depth": node.depth,
            "children": [node_to_dict(child) for child in node.children],
        }

    return {
        "recordId": str(record_id),
        "tree": node_to_dict(family.root),
        "nodeCount": family.node_count,
        "truncated": family.truncated,
    }


async def handle_session_messages(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    """Projected transcript of a history record (W1.2.1)."""
    from steerable_agent_runtime.resume import load_history_items

    params = _require_params(params)
    record_id = params.get("recordId")
    if not record_id:
        raise JsonRpcError("recordId required", code=-32602, kind="invalid_params")
    items = await load_history_items(sidecar.storage, str(record_id))
    if items is None:
        raise JsonRpcError(
            f"record not found: {record_id}", code=-32004, kind="invalid_request"
        )
    messages = []
    for item in items:
        content = (
            "".join(
                getattr(part, "text", "")
                for part in item.message.content
                if getattr(part, "type", None) == "text"
            )
            if isinstance(item.message.content, list)
            else str(item.message.content)
        )
        messages.append(
            {"seq": item.seq, "role": item.message.role, "content": content}
        )
    return {"recordId": str(record_id), "messages": messages}


async def handle_session_compact(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    """Authoritatively compact a durable session record in ``sessions.db`` (Phase 10 R3)."""
    from steerable_agent_runtime import (
        CompactionHooks,
        ContextManager,
        LoopContext,
        close_dangling_tool_calls,
        estimate_tokens,
        estimate_wire_bytes,
    )
    from steerable_agent_runtime.history import entry_to_dict
    from steerable_agent_runtime.loop import _apply_rewrite
    from steerable_agent_runtime.resume import load_history_items
    from steerable_agent_runtime.tokens import (
        resolve_context_window,
        resolve_max_request_bytes,
    )

    params = _require_params(params)
    record_id = str(params.get("recordId") or "").strip()
    if not record_id:
        raise JsonRpcError("recordId required", code=-32602, kind="invalid_params")

    items = await load_history_items(sidecar.storage, record_id)
    if items is None:
        return {
            "recordId": record_id,
            "recordExists": False,
            "compacted": 0,
            "preTokens": 0,
            "postTokens": 0,
            "preBytes": 0,
            "postBytes": 0,
            "messages": [],
        }

    transcript = close_dangling_tool_calls([it.message for it in items])
    model = params.get("model")
    max_ctx = resolve_context_window(
        model,
        explicit=int(params.get("maxContextTokens") or 0) or None,
        provider=params.get("provider"),
        base_url=params.get("baseUrl"),
    )
    max_req_bytes = resolve_max_request_bytes(
        int(params.get("maxRequestBytes") or 0) or None
    )
    summarizer: Any | None = None
    if params.get("apiKey") or params.get("provider"):
        try:
            summarizer = sidecar._llm_provider_factory(params)
        except Exception:
            summarizer = None

    pre_tokens = estimate_tokens(transcript, model=model)
    pre_bytes = estimate_wire_bytes(transcript)
    last_rows = await sidecar.storage.list_history(record_id, limit=1, reverse=True)
    last_seq = int(last_rows[0]["seq"]) if last_rows else -1
    manager = ContextManager(
        list(transcript),
        token_model=model,
        first_seq=last_seq + 1,
    )
    manager.mark_persisted_prefix(len(transcript))

    storage_ref = sidecar.storage

    class _SessionCompactJournal:
        async def open_bracket(
            self,
            *,
            compaction_id: str,
            reason: str,
            action: str,
            span_start_index: int,
            span_end_index: int,
            pre_tokens: int | None = None,
        ) -> None:
            manager.record_compaction_start(
                compaction_id=compaction_id,
                reason=reason,
                action=action,
                span_start_index=span_start_index,
                span_end_index=span_end_index,
                pre_tokens=pre_tokens,
            )
            pending = manager.drain_pending()
            if pending:
                await storage_ref.append_history(
                    record_id, [entry_to_dict(e) for e in pending]
                )

        async def record_summary(
            self,
            *,
            compaction_id: str,
            summary_text: str,
        ) -> None:
            manager.record_compaction_summary(
                compaction_id=compaction_id,
                summary_text=summary_text,
            )
            pending = manager.drain_pending()
            if pending:
                await storage_ref.append_history(
                    record_id, [entry_to_dict(e) for e in pending]
                )

    policy = resolve_compaction_policy(model=model, max_context_tokens=max_ctx)
    hooks = CompactionHooks(
        max_context_tokens=max_ctx,
        max_request_bytes=max_req_bytes,
        model=model,
        summarizer=summarizer,
        journal=_SessionCompactJournal(),
        **policy.as_params(),
    )
    focus_raw = params.get("focus")
    keep_head = params.get("keepHeadTurns")
    keep_tail = params.get("keepTailMessages")
    ctx = LoopContext(chat_id=record_id)
    action = await hooks.compact_now(
        transcript,
        ctx,
        focus=(
            str(focus_raw)
            if isinstance(focus_raw, str) and focus_raw.strip()
            else None
        ),
        keep_head_turns=int(keep_head) if isinstance(keep_head, int) else None,
        keep_tail_messages=int(keep_tail) if isinstance(keep_tail, int) else None,
    )
    compacted_count = 0
    summary_text = ""
    if action.rewrite is not None:
        compacted_msgs = list(action.rewrite.messages)
        compacted_count = max(1, len(transcript) - len(compacted_msgs) + 1)
        if action.rewrite.bracket is not None:
            summary_text = action.rewrite.bracket.summary_text
        _apply_rewrite(manager, action.rewrite)
        pending = manager.drain_pending()
        if pending:
            await sidecar.storage.append_history(
                record_id, [entry_to_dict(e) for e in pending]
            )

    final_items = manager.projection_items
    final_msgs = [it.message for it in final_items]
    post_tokens = estimate_tokens(final_msgs, model=model)
    post_bytes = estimate_wire_bytes(final_msgs)
    projected = []
    for item in final_items:
        text = (
            "".join(
                getattr(part, "text", "")
                for part in item.message.content
                if getattr(part, "type", None) == "text"
            )
            if isinstance(item.message.content, list)
            else str(item.message.content)
        )
        projected.append(
            {"seq": item.seq, "role": item.message.role, "content": text}
        )
    return {
        "recordId": record_id,
        "recordExists": True,
        "compacted": compacted_count,
        "preTokens": pre_tokens,
        "postTokens": post_tokens,
        "preBytes": pre_bytes,
        "postBytes": post_bytes,
        "summaryText": summary_text,
        "messages": projected,
    }


async def handle_session_context_status(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    """Return live token & wire-byte budget metrics for a durable session (Phase 10 R3)."""
    from steerable_agent_runtime import estimate_tokens, estimate_wire_bytes
    from steerable_agent_runtime.resume import load_history_items
    from steerable_agent_runtime.tokens import (
        resolve_context_window,
        resolve_max_request_bytes,
    )

    params = _require_params(params)
    record_id = str(params.get("recordId") or "").strip()
    if not record_id:
        raise JsonRpcError("recordId required", code=-32602, kind="invalid_params")

    model = params.get("model")
    max_ctx = resolve_context_window(
        model,
        explicit=int(params.get("maxContextTokens") or 0) or None,
        provider=params.get("provider"),
        base_url=params.get("baseUrl"),
    )
    max_req_bytes = resolve_max_request_bytes(
        int(params.get("maxRequestBytes") or 0) or None
    )
    items = await load_history_items(sidecar.storage, record_id)
    if items is None:
        return {
            "recordId": record_id,
            "recordExists": False,
            "estimatedTokens": 0,
            "maxContextTokens": max_ctx,
            "estimatedBytes": 0,
            "maxRequestBytes": max_req_bytes,
            "messageCount": 0,
            "compactionCount": 0,
        }
    transcript = [it.message for it in items]
    all_rows = await sidecar.storage.list_history(record_id, limit=500, reverse=True)
    compaction_count = sum(1 for r in all_rows if r.get("entry") == "boundary")
    return {
        "recordId": record_id,
        "recordExists": True,
        "estimatedTokens": estimate_tokens(transcript, model=model),
        "maxContextTokens": max_ctx,
        "estimatedBytes": estimate_wire_bytes(transcript),
        "maxRequestBytes": max_req_bytes,
        "messageCount": len(transcript),
        "compactionCount": compaction_count,
    }


def disabled_license_payload() -> dict[str, Any]:
    return {
        "enforced": False,
        "state": "disabled",
        "errorCode": None,
        "message": None,
        "licenseId": None,
        "customer": None,
        "product": None,
        "features": [],
        "notBefore": None,
        "notAfter": None,
        "graceDays": None,
        "daysRemaining": None,
        "graceDaysRemaining": None,
        "maxUsers": None,
        "maxConcurrentRuns": None,
        "activeConcurrentRuns": 0,
        "deploymentId": None,
    }


async def handle_license_status(
    sidecar: Any, _params: dict[str, Any] | None
) -> dict[str, Any]:
    try:
        import steerable_agent_runtime_native as native

        fn = getattr(native, "license_status", None)
        if callable(fn):
            return json.loads(fn())
    except Exception:
        pass
    return sidecar._disabled_license_payload()


async def handle_license_reload(
    sidecar: Any, _params: dict[str, Any] | None
) -> dict[str, Any]:
    try:
        import steerable_agent_runtime_native as native

        fn = getattr(native, "license_reload", None)
        if callable(fn):
            return json.loads(fn())
    except Exception:
        pass
    return sidecar._disabled_license_payload()


async def handle_license_verify(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    params = _require_params(params)
    raw = (
        params.get("content")
        if params.get("content") is not None
        else params.get("raw")
    )
    if not isinstance(raw, str) or not raw.strip():
        raise JsonRpcError("content required", code=-32602, kind="invalid_params")
    try:
        import steerable_agent_runtime_native as native

        fn = getattr(native, "license_verify", None)
        if callable(fn):
            return json.loads(fn(raw))
    except Exception:
        pass
    return sidecar._disabled_license_payload()


async def handle_children_interrupt(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    """Cooperatively interrupt one running child of a chat's live turn."""
    params = params or {}
    chat_id = str(params.get("chatId") or "").strip()
    child_id = str(params.get("childId") or "").strip()
    if not chat_id or not child_id:
        raise JsonRpcError(
            "chatId and childId are required",
            code=-32602,
            kind="invalid_params",
        )
    pool = sidecar._pools.get(chat_id)
    if pool is None:
        return {"interrupted": False, "reason": "no live turn for this chat"}
    interrupted = bool(pool.interrupt(child_id))
    return {
        "interrupted": interrupted,
        **({"reason": "not running"} if not interrupted else {}),
    }


async def child_answer_preview(
    sidecar: Any, record_id: str, limit: int
) -> str | None:
    """The child's last assistant text, truncated."""
    from steerable_agent_runtime.resume import load_history_items

    try:
        items = await load_history_items(sidecar.storage, record_id)
    except Exception:  # noqa: BLE001 — a preview is never worth a failure
        return None
    if not items:
        return None
    for item in reversed(items):
        if item.message.role != "assistant":
            continue
        text = item.message.content_text.strip()
        if not text:
            continue
        return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"
    return None


async def handle_children_list(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    """Every child agent this sidecar has recorded for one parent."""
    params = params or {}
    include_finished = params.get("includeFinished", True) is not False
    parent = params.get("parentRecordId") or params.get("recordId")
    preview_chars = params.get("answerPreviewChars")
    preview_len = int(preview_chars) if isinstance(preview_chars, int) else 0
    prefix = params.get("prefix")

    if parent:
        views = await sidecar._children_registry.list_for_parent(
            str(parent), include_finished=include_finished
        )
    else:
        views = await sidecar._children_registry.list_all(
            prefix=str(prefix) if prefix else None
        )
        if not include_finished:
            views = [view for view in views if not view.record.terminal]

    children: list[dict[str, Any]] = []
    for view in views:
        preview = None
        if preview_len > 0:
            preview = await sidecar._child_answer_preview(
                view.record.record_id, preview_len
            )
        children.append(view.to_wire(answer_preview=preview))
    return {
        "parentRecordId": str(parent) if parent else None,
        "children": children,
    }


async def handle_chat_grant_roots(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    """Hot-grant additional writable roots to active turns of ``chatId``."""
    params = _require_params(params)
    chat_id = params.get("chatId")
    raw_roots = params.get("roots")
    if not isinstance(chat_id, str) or not chat_id.strip():
        raise JsonRpcError("chatId required", code=-32602, kind="invalid_params")
    if not isinstance(raw_roots, list):
        raise JsonRpcError("roots list required", code=-32602, kind="invalid_params")
    cleaned = [
        str(r).strip() for r in raw_roots if isinstance(r, str) and r.strip()
    ]
    updated = 0
    effective: list[str] = list(cleaned)
    for control in list(sidecar._exec_controls.values()):
        if control.chat_id == chat_id:
            effective = control.add_writable_roots(cleaned)
            updated += 1
    return {"ok": True, "updatedStreams": updated, "roots": effective}


async def handle_sandbox_wrap(
    sidecar: Any, params: dict[str, Any] | None
) -> dict[str, Any]:
    """Wrap a host-executed command in the active turn's OS sandbox."""
    params = _require_params(params)
    command = params.get("command")
    if not isinstance(command, str) or not command.strip():
        raise JsonRpcError(
            "non-empty command required", code=-32602, kind="invalid_params"
        )
    stream_id = params.get("streamId")
    chat_id = params.get("chatId")
    target: _TurnExecControl | None = None
    if isinstance(stream_id, str) and stream_id:
        target = sidecar._exec_controls.get(stream_id)
    if target is None and isinstance(chat_id, str) and chat_id:
        for control in reversed(list(sidecar._exec_controls.values())):
            if control.chat_id == chat_id:
                target = control
                break
    if target is None:
        return {
            "wrapped": False,
            "command": command,
            "sandbox": {"backend": "none", "enforcement": "none"},
        }
    return target.wrap_command(command)
