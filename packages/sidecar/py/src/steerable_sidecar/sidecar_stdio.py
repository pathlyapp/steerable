"""Stdio JSON-RPC framing helpers and wire payload coercion for the sidecar."""

from __future__ import annotations

import asyncio
import os
import sys
import threading
import uuid
from typing import Any

from steerable_agent_protocol.generated import ToolCall
from steerable_agent_runtime.llm import (
    ContentPart,
    ImagePart,
    LLMMessage,
    TextPart,
)
from steerable_agent_runtime.transport.stdio_jsonrpc import JsonRpcError

# asyncio's default 64 KiB StreamReader limit kills the read loop with
# LimitOverrunError the moment a single JSON-RPC frame exceeds it — a large
# reverse-channel tool result (e.g. a file read) or a long conversation's
# chat.stream request crosses it easily, and the turn then dies silently
# (host sees a hang, no trace). 16 MiB stays bounded while covering
# realistic frames.
STDIO_STREAM_LIMIT = 16 * 1024 * 1024
READY_PREFIX = "__SIDECAR_READY__:"

#: ``trace.fetch`` event cap. ~50k events ≈ 12 MB of JSON — comfortably inside
#: the host's fetch deadline and MySQL's default ``max_allowed_packet`` (64 MB),
#: while still covering all but the longest runs whole. Override per call with
#: ``maxEvents`` or globally with ``STEERABLE_TRACE_FETCH_MAX_EVENTS`` (``0``
#: disables the cap and restores the old unbounded fetch).
_DEFAULT_TRACE_FETCH_MAX_EVENTS = 50_000


class _ThreadedStdoutWriter:
    """Duck-typed stdout writer for the Windows stdio fallback.

    Matches the surface the JSON-RPC server/transport actually use:
    synchronous ``write(bytes)`` plus optional ``drain()`` / ``close()`` /
    ``is_closing()``. A lock keeps frames ordered when the event loop and a
    reverse-call path write concurrently; every frame is flushed immediately
    (line-delimited JSON-RPC). A blocking write backpressures the event loop
    directly — acceptable here because the host always drains stdout.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._closing = False

    def write(self, data: bytes) -> int:
        with self._lock:
            if self._closing:
                raise RuntimeError("stdio writer is closed")
            out = sys.stdout.buffer
            written = out.write(data)
            out.flush()
            return written if written is not None else len(data)

    async def drain(self) -> None:
        return None

    def close(self) -> None:
        with self._lock:
            self._closing = True
            try:
                sys.stdout.buffer.flush()
            except Exception:
                pass

    def is_closing(self) -> bool:
        return self._closing


def _connect_stdio_threaded() -> tuple[asyncio.StreamReader, Any]:
    """Windows stdio transport: blocking stdin reader thread + sync writer.

    A daemon thread runs blocking ``readline()`` on stdin and feeds a
    ``StreamReader`` via ``call_soon_threadsafe``; EOF (parent closed the
    pipe) surfaces as ``feed_eof`` so the serve loop shuts down normally.
    No flow control on the read side — the host sends one request frame at a
    time, so the buffer cannot grow unboundedly in practice.
    """
    loop = asyncio.get_running_loop()
    reader: asyncio.StreamReader = asyncio.StreamReader(limit=STDIO_STREAM_LIMIT)

    def _pump_stdin() -> None:
        # 用裸 fd 读而非 sys.stdin.buffer：解释器退出时会关闭带锁的
        # BufferedReader，守护线程若正阻塞在它的锁上，finalization 会抛
        # "_enter_buffered_busy" fatal error。os.read 不持有该锁；fd 被
        # 关闭后 read 返回错误，按 EOF 处理即可。StreamReader 自行重组行。
        try:
            while True:
                chunk = os.read(0, 65536)
                if not chunk:
                    loop.call_soon_threadsafe(reader.feed_eof)
                    return
                loop.call_soon_threadsafe(reader.feed_data, chunk)
        except Exception:
            # stdin broken/closed: surface as EOF so the serve loop exits.
            try:
                loop.call_soon_threadsafe(reader.feed_eof)
            except RuntimeError:
                pass  # event loop already closed

    threading.Thread(
        target=_pump_stdin, name="sidecar-stdin-pump", daemon=True
    ).start()
    return reader, _ThreadedStdoutWriter()


async def connect_stdio() -> tuple[asyncio.StreamReader, Any]:
    if sys.platform == "win32":
        # ProactorEventLoop 的 connect_read/write_pipe 要求 IOCP 可关联
        # 句柄；被 Node/Electron spawn 的子进程继承的是普通匿名管道句柄
        # （控制台句柄亦然），注册即 OSError [WinError 6]，且读侧可能在
        # connect 成功后才在回调里异步崩。SelectorEventLoop 在 Windows 上
        # 根本不支持管道，因此走线程泵兜底（见 _connect_stdio_threaded）。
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


async def maybe_drain(writer: Any) -> None:
    drain = getattr(writer, "drain", None)
    if drain is None:
        return
    result = drain()
    if asyncio.iscoroutine(result):
        await result


def _approval_prompt_chat_id(params: dict[str, Any]) -> str | None:
    """Chat the approval card belongs to.

    A background task streams under ``task:<id>`` while the user stays in
    the parent conversation (``toolContext.chatId``). Otherwise the stream
    ``chatId`` is that conversation.
    """
    tool_context = params.get("toolContext")
    if isinstance(tool_context, dict):
        raw = tool_context.get("chatId")
        if isinstance(raw, str) and raw:
            return raw
    raw = params.get("chatId")
    if isinstance(raw, str) and raw:
        return raw
    return None


def _require_params(params: Any) -> dict[str, Any]:
    if not isinstance(params, dict):
        raise JsonRpcError(
            "params must be an object", code=-32602, kind="invalid_params"
        )
    return params


def _iso_now() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).isoformat()


def _new_session_id() -> str:
    return f"sess_{uuid.uuid4().hex}"


def _new_call_id() -> str:
    return f"call_{uuid.uuid4().hex}"


def _new_stream_id() -> str:
    return f"str_{uuid.uuid4().hex}"


def _coerce_part(item: Any) -> ContentPart:
    """Coerce one wire ``ContentPart`` (spec/chat/ContentPart.schema.json).

    The wire part is authoritative when ``parts`` is present on a
    ChatMessage; ``content`` is then just its text projection.
    """
    if not isinstance(item, dict):
        raise JsonRpcError(
            "each part must be an object", code=-32602, kind="invalid_params"
        )
    kind = item.get("type")
    if kind == "text":
        return TextPart(str(item.get("text") or ""))
    if kind == "image":
        url = item.get("url")
        if url:
            return ImagePart.from_url(
                str(url), media_type=str(item.get("mediaType") or "image/png")
            )
        data = item.get("data")
        if data:
            return ImagePart.from_base64(
                str(data), media_type=str(item.get("mediaType") or "image/png")
            )
        raise JsonRpcError(
            "image part needs url or data", code=-32602, kind="invalid_params"
        )
    raise JsonRpcError(
        f"invalid part type: {kind!r}", code=-32602, kind="invalid_params"
    )


def _coerce_messages(items: Any) -> list[LLMMessage]:
    if not isinstance(items, list):
        raise JsonRpcError(
            "messages must be a list", code=-32602, kind="invalid_params"
        )
    out: list[LLMMessage] = []
    for entry in items:
        if not isinstance(entry, dict):
            raise JsonRpcError(
                "each message must be an object", code=-32602, kind="invalid_params"
            )
        role = entry.get("role")
        if role not in {"system", "user", "assistant", "tool"}:
            raise JsonRpcError(
                f"invalid role: {role!r}", code=-32602, kind="invalid_params"
            )
        tool_calls = _coerce_tool_calls(entry.get("toolCalls"))
        reasoning = entry.get("reasoning")
        if reasoning is None:
            reasoning = entry.get("reasoningContent")
        if reasoning is not None and not isinstance(reasoning, str):
            raise JsonRpcError(
                "reasoning must be a string", code=-32602, kind="invalid_params"
            )
        reasoning_details = entry.get("reasoningDetails")
        if reasoning_details is not None and not isinstance(reasoning_details, list):
            raise JsonRpcError(
                "reasoningDetails must be a list", code=-32602, kind="invalid_params"
            )
        wire_parts = entry.get("parts")
        if wire_parts is not None:
            if not isinstance(wire_parts, list):
                raise JsonRpcError(
                    "parts must be a list", code=-32602, kind="invalid_params"
                )
            out.append(
                LLMMessage(
                    role=role,  # type: ignore[arg-type]
                    content=[_coerce_part(p) for p in wire_parts],
                    name=entry.get("name"),
                    tool_call_id=entry.get("toolCallId"),
                    tool_calls=tool_calls,
                    reasoning=reasoning,
                    reasoning_details=reasoning_details,
                )
            )
            continue
        out.append(
            LLMMessage.text_of(
                role,  # type: ignore[arg-type]
                str(entry.get("content", "")),
                name=entry.get("name"),
                tool_call_id=entry.get("toolCallId"),
                tool_calls=tool_calls,
                reasoning=reasoning,
                reasoning_details=reasoning_details,
            )
        )
    return out


def _coerce_tool_calls(items: Any) -> list[ToolCall] | None:
    """Validate the host-echoed assistant ``toolCalls`` array."""
    if items is None:
        return None
    if not isinstance(items, list):
        raise JsonRpcError(
            "toolCalls must be a list", code=-32602, kind="invalid_params"
        )
    out: list[ToolCall] = []
    for item in items:
        if not isinstance(item, dict):
            raise JsonRpcError(
                "each toolCalls entry must be an object",
                code=-32602,
                kind="invalid_params",
            )
        arguments = item.get("arguments")
        if not isinstance(arguments, dict):
            arguments = {}
        out.append(
            ToolCall(
                id=str(item.get("id") or ""),
                name=str(item.get("name") or ""),
                arguments=arguments,
            )
        )
    return out or None


def _model_tool(tool: Any) -> Any:
    """Drop approval metadata before the provider sees the tool list.

    ``mode``, ``approvalCategory``, ``idempotent``, and ``checkpoint`` are
    host-to-sidecar fields. Provider APIs reject unknown tool keys.
    """
    if not isinstance(tool, dict):
        return tool
    strip_keys = ("mode", "approvalCategory", "idempotent", "checkpoint")
    cleaned = {
        key: value
        for key, value in tool.items()
        if key not in strip_keys
    }
    function = cleaned.get("function")
    if isinstance(function, dict):
        cleaned["function"] = {
            key: value
            for key, value in function.items()
            if key not in strip_keys
        }
    return cleaned


def _build_provider_kwargs(params: dict[str, Any]) -> dict[str, Any]:
    kwargs: dict[str, Any] = {}
    if (tools := params.get("tools")) is not None:
        kwargs["tools"] = (
            [_model_tool(tool) for tool in tools] if isinstance(tools, list) else tools
        )
    if (temp := params.get("temperature")) is not None:
        kwargs["temperature"] = float(temp)
    if (max_tokens := params.get("maxTokens")) is not None:
        kwargs["max_tokens"] = int(max_tokens)
    extra = params.get("providerOptions") or {}
    if isinstance(extra, dict):
        kwargs.update(extra)
    return kwargs


def _use_coreloop(params: dict[str, Any]) -> bool:
    """Flag resolution for the CoreLoop chat path."""
    flag = params.get("useCoreLoop")
    if flag is not None:
        return bool(flag)
    return os.environ.get("STEERABLE_SIDECAR_CORELOOP", "").strip().lower() in {
        "1",
        "true",
        "yes",
    }


def _last_message_content(
    messages: list[LLMMessage], role: str, *, tail: int | None = None
) -> str:
    """Content of the last message with ``role``."""
    for message in reversed(messages):
        if message.role == role and message.content_text:
            content = message.content_text
            return content[-tail:] if tail else content
    return ""


def _trace_fetch_max_events(params: dict[str, Any]) -> int | None:
    """Resolve the ``trace.fetch`` event cap; None means unbounded."""
    raw: Any = params.get("maxEvents")
    if raw is None:
        raw = os.environ.get("STEERABLE_TRACE_FETCH_MAX_EVENTS")
    if raw is None:
        return _DEFAULT_TRACE_FETCH_MAX_EVENTS
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return _DEFAULT_TRACE_FETCH_MAX_EVENTS
    return None if value <= 0 else value
