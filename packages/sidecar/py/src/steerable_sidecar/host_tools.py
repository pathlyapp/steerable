"""Host-routed tool execution for the CoreLoop chat path.

In the desktop deployment the tools (shell, files, MCP) live in the Electron
host, not in the sidecar process. ``HostToolExecutor`` implements the
runtime's ``ToolExecutor`` port by forwarding each call to the host over the
A1 reverse JSON-RPC channel and coercing the reply back into a ``ToolResult``.

Selected per request with ``toolsViaHost: true``; without it the CoreLoop
path keeps using the sidecar-local registry (``RouterToolExecutor``).

Note: the framework ToolRouter's extras (unknown-tool suggestions, shell
safety gate) are bypassed on this path — the host's own router is expected to
enforce them (deeppath-agent's ToolRouter carries the same 61-rule set).
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from typing import Any, cast

from steerable_agent_protocol.generated import ToolCall, ToolResult
from steerable_agent_runtime import (
    LoopContext,
    classify_dangerous_prompt,
    suggest_safe_command_prefix,
)
from steerable_agent_runtime.approval import (
    APPROVAL_KINDS,
    ApprovalDecision,
    ApprovalKind,
    ApprovalRequest,
)
from steerable_agent_runtime.transport.stdio_jsonrpc import JsonRpcServer

logger = logging.getLogger(__name__)


class HostToolExecutor:
    """Route tool calls to the host via reverse-channel ``tool.invoke``."""

    def __init__(
        self,
        server: JsonRpcServer,
        *,
        method: str = "tool.invoke",
        timeout: float | None = None,
        tool_context: dict[str, Any] | None = None,
    ) -> None:
        self._server = server
        self._method = method
        self._timeout = timeout
        # Embedder-supplied context forwarded on every reverse call (e.g.
        # {"mode": "plan"} so the host can hard-block write tools).
        self._tool_context = tool_context

    def concurrency_safe(self, call: ToolCall) -> bool:
        """Host tools always run serially: the reverse channel executes in
        the Electron host, which owns the real side effects (shell, files)
        and serializes them itself."""
        return False

    async def execute(self, call: ToolCall, ctx: LoopContext) -> ToolResult:
        context: dict[str, Any] = {}
        if ctx.chat_id:
            context["chatId"] = ctx.chat_id
        if self._tool_context:
            context.update(self._tool_context)
        try:
            payload: Any = await self._server.call(
                self._method,
                {
                    "id": call.id,
                    "name": call.name,
                    "arguments": call.arguments or {},
                    "context": context or None,
                },
                timeout=self._timeout,
            )
        except Exception as exc:  # noqa: BLE001 — host failure surfaces as tool error
            logger.warning("host tool %s failed: %s", call.name, exc)
            return ToolResult(success=False, error=str(exc), needsFollowup=True)

        if isinstance(payload, dict) and "success" in payload:
            return _coerce_host_result(payload)
        return ToolResult(success=True, data={"value": payload})


class HostApprover:
    """Approver over the reverse channel: the host UI answers
    ``approval.request`` with ``{"kind": <variant>, "reason": "..."}``.

    Fails closed: an unreachable host or an invalid reply becomes a
    ``deny_once`` — never a hang, never an auto-allow.

    Amendments (W2.4.2): a reply may also carry
    ``{"amendment": {"decision": "allow"|"deny", "commandPrefix": [...]}}``
    — "and keep applying this to matching calls". With an ``amendment_sink``
    wired, the amendment becomes an ``ApprovalRule`` handed to the sink
    (which updates the live policy and persists it); without one the
    amendment is dropped with a warning (the decision itself still stands).
    """

    def __init__(
        self,
        server: JsonRpcServer,
        *,
        method: str = "approval.request",
        timeout: float | None = None,
        amendment_sink: Any | None = None,
        chat_id: str | None = None,
        sandbox_enforced: Callable[[], bool] | None = None,
    ) -> None:
        self._server = server
        self._method = method
        self._timeout = timeout
        self._amendment_sink = amendment_sink
        self._chat_id = chat_id if isinstance(chat_id, str) and chat_id else None
        # Read at approve time so a mid-turn full-access switch is visible.
        self._sandbox_enforced = sandbox_enforced

    async def approve(self, request: ApprovalRequest) -> ApprovalDecision:
        params: dict[str, Any] = {
            "toolName": request.tool_name,
            "arguments": request.arguments,
            "mode": request.mode,
            "category": request.category,
            "round": request.round_index,
        }
        if request.checkpoint == "outward":
            params["checkpoint"] = "outward"
        if self._chat_id:
            # The renderer only shows the card in the chat that asked.
            params["chatId"] = self._chat_id
        if self._sandbox_enforced is not None:
            # False: the card must not say writes outside the cwd are blocked.
            params["sandboxEnforced"] = bool(self._sandbox_enforced())
        dangerous_reason = classify_dangerous_prompt(
            request.tool_name, request.arguments
        )
        if dangerous_reason is not None:
            params["dangerousReason"] = dangerous_reason
        else:
            suggested_prefix = suggest_safe_command_prefix(
                request.tool_name, request.arguments
            )
            if suggested_prefix is not None:
                params["suggestedCommandPrefix"] = list(suggested_prefix)
        try:
            payload: Any = await self._server.call(
                self._method,
                params,
                timeout=self._timeout,
            )
        except Exception as exc:  # noqa: BLE001 — fail closed
            logger.warning("host approval request failed: %s", exc)
            return ApprovalDecision(
                "deny_once", f"host approval unavailable: {exc}"
            )
        kind = payload.get("kind") if isinstance(payload, dict) else None
        if not isinstance(kind, str) or kind not in APPROVAL_KINDS:
            logger.warning("host returned invalid approval decision: %r", payload)
            return ApprovalDecision(
                "deny_once", f"host returned an invalid approval decision: {kind!r}"
            )
        if isinstance(payload, dict) and "amendment" in payload:
            self._apply_amendment(request, payload.get("amendment"))
        return ApprovalDecision(
            cast(ApprovalKind, kind),  # validated against APPROVAL_KINDS above
            str(payload.get("reason") or ""),
        )

    def _apply_amendment(self, request: ApprovalRequest, amendment: Any) -> None:
        from steerable_agent_runtime import rule_from_amendment

        rule = rule_from_amendment(request, amendment)
        if rule is None:
            return
        if self._amendment_sink is None:
            logger.warning(
                "host sent an approval amendment but no amendment sink is "
                "wired; dropping it (decision stands): %r",
                amendment,
            )
            return
        try:
            self._amendment_sink(rule)
        except OSError as exc:
            # The decision stands; only the persistence failed. Surface it —
            # a silently dropped amendment re-asks the user next time.
            logger.warning("failed to persist approval amendment: %s", exc)


class HostAskUserHandler:
    """Answer ``ask_user`` over the reverse channel: the host UI renders the
    question card and replies to ``ask_user.request`` with ``{"answers":
    {id: value}}``.

    Fails open to an empty mapping: an unreachable host or a malformed reply
    records "no answer" so the loop moves on instead of hanging a turn on a
    card nobody can see.
    """

    def __init__(
        self,
        server: JsonRpcServer,
        *,
        method: str = "ask_user.request",
        timeout: float | None = None,
    ) -> None:
        self._server = server
        self._method = method
        self._timeout = timeout

    async def __call__(
        self,
        intro: str,
        questions: list[dict[str, Any]],
        context: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {"intro": intro, "questions": questions}
        chat_id = _chat_id_from_context(context)
        if chat_id:
            # The renderer only shows the card in the chat that asked.
            params["chatId"] = chat_id
        try:
            payload: Any = await self._server.call(
                self._method,
                params,
                timeout=self._timeout,
            )
        except Exception as exc:  # noqa: BLE001 — no answer beats a hung turn
            logger.warning("host ask_user request failed: %s", exc)
            return {}
        if isinstance(payload, dict) and isinstance(payload.get("answers"), dict):
            return dict(payload["answers"])
        logger.warning("host returned an invalid ask_user reply: %r", payload)
        return {}


def _chat_id_from_context(context: dict[str, Any] | None) -> str | None:
    """Read the owning chat from loop dispatch context.

    ``RunCodeBoundExecutor`` passes ``chat_id``; some callers use ``chatId``.
    """
    if not isinstance(context, dict):
        return None
    raw = context.get("chat_id") or context.get("chatId")
    if isinstance(raw, str) and raw:
        return raw
    return None


_KNOWN_RESULT_KEYS = frozenset(ToolResult.model_fields)


def _coerce_host_result(payload: dict[str, Any]) -> ToolResult:
    """Build a ``ToolResult`` from the host's reply.

    The desktop host's tool router returns flat result objects (e.g.
    ``LocalExecResult`` carries ``stdout`` / ``stderr`` / ``exitCode`` at the
    top level). ``ToolResult`` only has ``data`` for payloads, so unknown
    keys are folded into it — otherwise pydantic's default ``extra="ignore"``
    silently drops the command output and the model sees only
    ``{"success": true}``.
    """
    extras = {k: v for k, v in payload.items() if k not in _KNOWN_RESULT_KEYS}
    if extras:
        payload = {k: v for k, v in payload.items() if k in _KNOWN_RESULT_KEYS}
        data = payload.get("data")
        payload["data"] = {**extras, **data} if isinstance(data, dict) else extras
    return ToolResult(**payload)
