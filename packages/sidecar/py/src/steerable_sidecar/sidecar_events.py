"""LoopEvent wire projection, preview marker recovery, and empty-turn diagnostics."""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Callable
from typing import Any

from steerable_agent_runtime import estimate_cost_usd
from steerable_agent_runtime.transport.stdio_jsonrpc import StdioJsonRpcTransport

logger = logging.getLogger("steerable_sidecar")

_EVIDENCE_BOOL_KEYS = (
    "responseReceived",
    "finalTextPresent",
    "reasoningPresent",
    "toolCallsPresent",
    "rawToolCallsPresent",
    "normalizedToolCallsPresent",
    "transportInterrupted",
    "parseFailed",
)


def _object_after_key(text: str, key: str) -> dict[str, Any] | None:
    needle = f'"{key}"'
    decoder = json.JSONDecoder()
    start = 0
    while True:
        found = text.find(needle, start)
        if found < 0:
            return None
        colon = text.find(":", found + len(needle))
        if colon < 0:
            return None
        index = colon + 1
        while index < len(text) and text[index] in " \t\r\n":
            index += 1
        try:
            value, _end = decoder.raw_decode(text, index)
        except json.JSONDecodeError:
            start = found + len(needle)
            continue
        if isinstance(value, dict):
            return value
        start = found + len(needle)


def _markers_from_result_preview(
    preview: Any,
) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    """Sandbox and approval objects embedded in a tool-result preview."""
    if not isinstance(preview, str) or not preview.startswith("{"):
        return None, None
    try:
        parsed = json.loads(preview)
    except json.JSONDecodeError:
        return (
            _object_after_key(preview, "_sandbox"),
            _object_after_key(preview, "_approval"),
        )
    if not isinstance(parsed, dict):
        return None, None
    body = parsed.get("data")
    if not isinstance(body, dict):
        return None, None
    sandbox = body.get("_sandbox")
    approval = body.get("_approval")
    return (
        sandbox if isinstance(sandbox, dict) else None,
        approval if isinstance(approval, dict) else None,
    )


def _hook_wall_state(hooks: Any | None) -> dict[str, Any] | None:
    """Structured pre-wrap-up wall from ``hooks.wall_state()``, when available."""
    probe = getattr(hooks, "wall_state", None)
    if not callable(probe):
        return None
    try:
        state = probe()
    except Exception:  # noqa: BLE001 — reporting must never break the stream
        logger.exception("hook_wall_state_failed")
        return None
    if state is None:
        return None
    status = getattr(state, "status", None)
    if not isinstance(status, str) or not status:
        return None
    failure_kind = getattr(state, "failure_kind", None)
    original_round = getattr(state, "original_round", None)
    return {
        "status": status,
        "failureKind": (
            failure_kind if isinstance(failure_kind, str) and failure_kind else None
        ),
        "originalRound": (
            int(original_round) if isinstance(original_round, int) else None
        ),
    }


def _hook_wall_status(hooks: Any | None) -> str | None:
    """Pre-wrap-up terminal status a ``before_completion`` hook swallowed."""
    probe = getattr(hooks, "wall_status", None)
    if not callable(probe):
        return None
    try:
        status = probe()
    except Exception:  # noqa: BLE001 — reporting must never break the stream
        logger.exception("hook_wall_status_failed")
        return None
    return status if isinstance(status, str) and status else None


def _hook_wall_failure_kind(hooks: Any | None) -> str | None:
    """Pre-wrap-up failure kind paired with ``_hook_wall_status``, or None."""
    probe = getattr(hooks, "wall_failure_kind", None)
    if not callable(probe):
        return None
    try:
        kind = probe()
    except Exception:  # noqa: BLE001 — reporting must never break the stream
        logger.exception("hook_wall_failure_kind_failed")
        return None
    return kind if isinstance(kind, str) and kind else None


def _sanitize_completion_evidence(raw: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {
        key: bool(raw.get(key, False))
        for key in _EVIDENCE_BOOL_KEYS
        if key in raw
    }
    finish = raw.get("finishReason")
    out["finishReason"] = (
        str(finish)[:64] if isinstance(finish, str) and finish else None
    )
    return out


def _summarize_empty_turn_events(
    *,
    trace_id: str,
    events: list[Any],
    chat_id: str | None = None,
) -> dict[str, Any]:
    """Reduce stored trace events into a sanitized empty-turn diagnostic summary."""
    retry_count = 0
    model: str | None = None
    last_llm: dict[str, Any] = {}
    terminal: dict[str, Any] = {}
    for event in events:
        kind = getattr(event, "kind", "")
        payload = getattr(event, "payload", None)
        if not isinstance(payload, dict):
            payload = getattr(event, "data", None)
        data = payload if isinstance(payload, dict) else {}
        if kind == "stage_start" and isinstance(data.get("model"), str):
            model = data["model"]
        elif kind == "llm_response":
            last_llm = data
        elif (
            kind == "hook_action"
            and data.get("action") == "retry"
            and data.get("reason")
            in ("empty_turn_recovery", "generic_empty_turn_recovery")
        ):
            retry_count += 1
        elif kind == "completion" and data.get("status") != "executing":
            terminal = data
    raw_ev = terminal.get("evidence")
    evidence = (
        _sanitize_completion_evidence(raw_ev)
        if isinstance(raw_ev, dict)
        else _sanitize_completion_evidence(last_llm)
        if last_llm
        else None
    )
    finish_reason = (
        evidence.get("finishReason")
        if evidence and evidence.get("finishReason")
        else terminal.get("finishReason") or last_llm.get("finishReason")
    )
    round_idx = terminal.get("round", last_llm.get("round"))
    original_round = terminal.get("originalRound")
    failure_kind = terminal.get("failureKind")
    return {
        "traceId": trace_id,
        **({"chatId": chat_id} if chat_id else {}),
        "status": terminal.get("status") or "unknown",
        "failureKind": (
            failure_kind if isinstance(failure_kind, str) and failure_kind else None
        ),
        **({"model": model} if model else {}),
        **({"round": int(round_idx)} if isinstance(round_idx, int) else {}),
        **(
            {"originalRound": int(original_round)}
            if isinstance(original_round, int)
            else {}
        ),
        "retryCount": retry_count,
        **(
            {"finishReason": str(finish_reason)[:64]}
            if isinstance(finish_reason, str) and finish_reason
            else {}
        ),
        **({"evidence": evidence} if evidence else {}),
    }


def emit_child_event(
    transport: StdioJsonRpcTransport,
    stream_id: str,
    kind: str,
    data: dict[str, Any],
) -> None:
    """Forward a child-lifecycle event from the agent pool."""
    task = asyncio.ensure_future(
        transport.emit_notification(
            "agent.child", {"streamId": stream_id, "kind": kind, **data}
        )
    )
    task.add_done_callback(
        lambda t: (
            t.exception()
            and logger.warning("child event emit failed: %s", t.exception())
        )
    )


async def emit_loop_event(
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
    kind = event.kind
    data = event.data
    if kind == "content_delta":
        await transport.emit_notification(
            "stream.chunk", {"streamId": stream_id, "delta": data["delta"]}
        )
    elif kind == "reasoning_delta":
        await transport.emit_notification(
            "stream.chunk", {"streamId": stream_id, "reasoningDelta": data["delta"]}
        )
    elif kind == "stream_restart":
        await transport.emit_notification(
            "stream.chunk",
            {
                "streamId": stream_id,
                "restart": {
                    "reason": data.get("reason") or "retry",
                    "round": data.get("round"),
                    "attempt": data.get("attempt"),
                },
            },
        )
    elif kind == "tool_call_start":
        await transport.emit_notification(
            "stream.chunk",
            {
                "streamId": stream_id,
                "toolCall": {
                    "id": data["id"],
                    "name": data["name"],
                    "arguments": data.get("arguments") or {},
                },
            },
        )
    elif kind in ("tool_call_result", "tool_error"):
        payload: dict[str, Any] = {
            "id": data["id"],
            "name": data["name"],
            "success": data.get("success", False),
        }
        if "durationMs" in data:
            payload["durationMs"] = data["durationMs"]
        if "error" in data:
            payload["error"] = data["error"]
        if "resultPreview" in data:
            payload["resultPreview"] = data["resultPreview"]
        if "sandbox" in data:
            payload["sandbox"] = data["sandbox"]
        if "approval" in data:
            payload["approval"] = data["approval"]
        if "sandbox" not in payload or "approval" not in payload:
            lifted_sandbox, lifted_approval = _markers_from_result_preview(
                data.get("resultPreview")
            )
            if "sandbox" not in payload and lifted_sandbox is not None:
                payload["sandbox"] = lifted_sandbox
            if "approval" not in payload and lifted_approval is not None:
                payload["approval"] = lifted_approval
        await transport.emit_notification(
            "stream.chunk", {"streamId": stream_id, "toolResult": payload}
        )
    elif kind in ("soft_timeout", "budget_exhausted"):
        await transport.emit_notification(
            "stream.chunk",
            {"streamId": stream_id, "notice": {"kind": kind, **data}},
        )
    elif kind == "hook_action":
        await transport.emit_notification(
            "stream.chunk",
            {"streamId": stream_id, "notice": {"kind": "hook_action", **data}},
        )
    elif kind == "steer":
        await transport.emit_notification(
            "stream.chunk",
            {
                "streamId": stream_id,
                "notice": {"kind": "steer", "content": data.get("content", "")},
            },
        )
    elif kind == "error":
        await transport.emit_notification(
            "stream.error",
            {
                "streamId": stream_id,
                "kind": "LoopError",
                "message": data["message"],
                **({"traceId": trace_id} if trace_id else {}),
                **(
                    {"errorKind": data.get("kind")}
                    if data.get("kind")
                    else {}
                ),
                **{
                    field: data[field]
                    for field in ("proxy", "attempts", "statusCode")
                    if data.get(field) is not None
                },
            },
        )
    elif kind == "completion" and data.get("status") == "executing":
        await transport.emit_notification(
            "stream.chunk",
            {
                "streamId": stream_id,
                "notice": {
                    "kind": "round_end",
                    "status": "executing",
                    "round": data.get("round"),
                },
            },
        )
    elif kind == "completion" and data.get("status") != "executing":
        status = data["status"]
        reason = data["reason"]
        wall_state = _hook_wall_state(hooks)
        wall_status = (
            wall_state["status"]
            if wall_state is not None
            else _hook_wall_status(hooks)
        )
        wall_failure_kind: str | None = (
            wall_state.get("failureKind") if wall_state is not None else None
        )
        wall_original_round: int | None = (
            wall_state.get("originalRound") if wall_state is not None else None
        )
        if status == "completed" and wall_status is not None:
            status = wall_status
            if wall_failure_kind is None:
                wall_failure_kind = _hook_wall_failure_kind(hooks)
            reason = (
                f"{reason or 'wrapped up'} [wall={wall_status}; "
                "narration round answered, task not finished]"
            )
        done: dict[str, Any] = {
            "streamId": stream_id,
            "ok": status == "completed",
            "status": status,
            "reason": reason,
            **({"traceId": trace_id} if trace_id else {}),
        }
        failure_kind = data.get("failureKind") or wall_failure_kind
        raw_evidence = data.get("evidence")
        sanitized_evidence = (
            _sanitize_completion_evidence(raw_evidence)
            if isinstance(raw_evidence, dict)
            else None
        )
        round_idx = data.get("round")
        original_round = data.get("originalRound")
        if original_round is None and wall_original_round is not None:
            original_round = wall_original_round
        finish_reason = (
            sanitized_evidence.get("finishReason")
            if sanitized_evidence is not None
            and sanitized_evidence.get("finishReason")
            else data.get("finishReason")
        )
        safe_finish = (
            str(finish_reason)[:64]
            if isinstance(finish_reason, str) and finish_reason
            else None
        )
        diag_block: dict[str, Any] = {
            **(
                {"provider": provider}
                if isinstance(provider, str) and provider
                else {}
            ),
            **({"model": model} if isinstance(model, str) and model else {}),
            **({"round": int(round_idx)} if isinstance(round_idx, int) else {}),
            **(
                {"originalRound": int(original_round)}
                if isinstance(original_round, int)
                else {}
            ),
            **(
                {"retryCount": int(empty_turn_retries)}
                if empty_turn_retries > 0
                else {}
            ),
            **({"finishReason": safe_finish} if safe_finish else {}),
            **({"evidence": sanitized_evidence} if sanitized_evidence else {}),
        }
        if status == "failed" and isinstance(failure_kind, str) and failure_kind:
            done["failure"] = {
                "errorKind": failure_kind,
                **diag_block,
            }
        if status in ("failed", "budget_exhausted") or empty_turn_retries > 0:
            done["diagnostics"] = {
                "status": status,
                **(
                    {"failureKind": failure_kind}
                    if isinstance(failure_kind, str) and failure_kind
                    else {}
                ),
                **({"traceId": trace_id} if trace_id else {}),
                **diag_block,
                "retryCount": int(empty_turn_retries),
            }
        is_empty_turn_diag = (
            isinstance(failure_kind, str)
            and failure_kind
            in (
                "empty_model_turn",
                "provider_empty_stream",
                "provider_tool_call_normalization",
            )
        ) or empty_turn_retries > 0
        if is_empty_turn_diag and on_empty_turn_diagnostic is not None:
            on_empty_turn_diagnostic(
                chat_id,
                {
                    "status": status,
                    "failureKind": (
                        failure_kind
                        if isinstance(failure_kind, str) and failure_kind
                        else None
                    ),
                    "traceId": trace_id,
                    "chatId": chat_id,
                    **diag_block,
                    "retryCount": int(empty_turn_retries),
                },
            )
        if status == "cancelled":
            done["cancelled"] = True
        usage = data.get("usage")
        if isinstance(usage, dict):
            done["usage"] = usage
            cost = estimate_cost_usd(
                model,
                int(usage.get("promptTokens") or 0),
                int(usage.get("completionTokens") or 0),
            )
            if cost is not None:
                done["usage"] = {**usage, "costUsd": cost}
        if child_usage is not None:
            entries, unknown = child_usage()
            if entries:
                totals = {
                    key: sum(int(entry[key]) for entry in entries)
                    for key in ("promptTokens", "completionTokens", "totalTokens")
                }
                done["usage"] = {
                    **(done.get("usage") or {}),
                    "childPromptTokens": totals["promptTokens"],
                    "childCompletionTokens": totals["completionTokens"],
                    "childTotalTokens": totals["totalTokens"],
                    "children": entries,
                    **({"unknownUsageChildren": unknown} if unknown else {}),
                }
            elif unknown:
                done["usage"] = {
                    **(done.get("usage") or {}),
                    "unknownUsageChildren": unknown,
                }
        if tree_report is not None:
            tree = tree_report()
            if tree is not None:
                done["treeUsage"] = tree
        await transport.emit_notification("stream.done", done)
