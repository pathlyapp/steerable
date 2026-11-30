"""Parse, validate, and replay potentially truncated or malformed tool-call JSON arguments.

When an LLM hits ``max_tokens`` (``finish_reason == "length"``) mid-tool-call,
OpenAI-compatible and Responses SSE streams end with an incomplete JSON string
in ``function.arguments``. Coercing that decode failure to ``{}`` destroys all
truncation evidence: downstream schema validation then reports
``missing required argument 'path'``, and wire replay echoes ``"{}"`` back to
the model as its own prior call — causing an infinite 8k-token retry loop.

Instead, unparseable or non-object tool arguments are tagged under the reserved
key ``_steerable_invalid_arguments`` so:
1. Pre-dispatch validation rejects the call with ``effect='none'`` *before*
   prompting the user for approval or invoking any handler, naming max-token
   truncation explicitly when ``finish_reason == "length"``.
2. Next-round message encoders serialize a compact, valid JSON marker object
   rather than ``"{}"`` or 30 KB of broken JSON.
"""

from __future__ import annotations

import json
import re
from typing import Any

INVALID_TOOL_ARGUMENTS_KEY = "_steerable_invalid_arguments"

_TARGET_FIELD_RE = re.compile(r'"(?:path|file|target)"\s*:\s*"')
_PREVIEW_LIMIT = 240


def _extract_partial_target_hint(raw: str) -> str | None:
    """Best-effort extract ``path``/``file``/``target`` from a truncated JSON object."""
    match = _TARGET_FIELD_RE.search(raw)
    if match is None:
        return None
    idx = match.end()
    chars: list[str] = []
    while idx < len(raw) and len(chars) < _PREVIEW_LIMIT:
        ch = raw[idx]
        if ch == '"':
            break
        if ch == "\\":
            if idx + 1 >= len(raw):
                break
            nxt = raw[idx + 1]
            escape_map = {'"': '"', "\\": "\\", "/": "/", "n": "\n", "r": "\r", "t": "\t"}
            chars.append(escape_map.get(nxt, nxt))
            idx += 2
            continue
        chars.append(ch)
        idx += 1
    hint = "".join(chars).strip()
    return hint or None


def _looks_truncated_json(raw: str, exc: json.JSONDecodeError, finish_reason: str | None) -> bool:
    if finish_reason in ("length", "max_tokens", "max_output_tokens"):
        return True
    stripped = raw.rstrip()
    if not stripped:
        return False
    # Unterminated string or error at the very tail of a non-trivially sized payload.
    if "Unterminated string" in exc.msg and len(stripped) >= 64:
        return True
    if exc.pos >= max(len(stripped) - 2, 1) and len(stripped) >= 256 and not stripped.endswith("}"):
        return True
    return False


def parse_tool_call_arguments(
    raw: Any,
    *,
    finish_reason: str | None = None,
) -> dict[str, Any]:
    """Decode wire tool-call ``arguments`` into a ``dict``, preserving parse/truncation metadata."""
    if raw is None or raw == "":
        return {}
    if isinstance(raw, dict):
        return raw
    if not isinstance(raw, str):
        return {
            INVALID_TOOL_ARGUMENTS_KEY: {
                "error": f"expected JSON object or string, got {type(raw).__name__}",
                "truncated": finish_reason in ("length", "max_tokens", "max_output_tokens"),
                "rawLength": 0,
                "rawPreview": repr(raw)[:_PREVIEW_LIMIT],
                **({"finishReason": finish_reason} if finish_reason else {}),
            }
        }
    if not raw.strip():
        return {}
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        truncated = _looks_truncated_json(raw, exc, finish_reason)
        meta: dict[str, Any] = {
            "error": f"{exc.msg} (char {exc.pos})",
            "truncated": truncated,
            "rawLength": len(raw),
            "rawPreview": raw[:_PREVIEW_LIMIT],
        }
        if finish_reason:
            meta["finishReason"] = finish_reason
        target_hint = _extract_partial_target_hint(raw)
        if target_hint:
            meta["targetHint"] = target_hint
        return {INVALID_TOOL_ARGUMENTS_KEY: meta}

    if isinstance(parsed, dict):
        return parsed

    return {
        INVALID_TOOL_ARGUMENTS_KEY: {
            "error": f"expected JSON object, got {type(parsed).__name__}",
            "truncated": finish_reason in ("length", "max_tokens", "max_output_tokens"),
            "rawLength": len(raw),
            "rawPreview": raw[:_PREVIEW_LIMIT],
            **({"finishReason": finish_reason} if finish_reason else {}),
        }
    }


def replay_tool_call_arguments(arguments: dict[str, Any] | None) -> dict[str, Any]:
    """Return valid, compact JSON-object arguments safe to echo in provider message history."""
    if not arguments:
        return {}
    if INVALID_TOOL_ARGUMENTS_KEY not in arguments:
        return arguments
    meta = arguments.get(INVALID_TOOL_ARGUMENTS_KEY)
    if not isinstance(meta, dict):
        return {"_invalidArguments": True}
    replay: dict[str, Any] = {
        "_invalidArguments": True,
        "_truncated": bool(meta.get("truncated")),
        "rawChars": int(meta.get("rawLength") or 0),
    }
    target_hint = meta.get("targetHint")
    if isinstance(target_hint, str) and target_hint:
        replay["targetHint"] = target_hint
    return replay


def format_invalid_tool_arguments_error(
    tool_name: str,
    arguments: dict[str, Any] | None,
) -> tuple[str, str] | None:
    """Return ``(error_code, actionable_message)`` when ``arguments`` carries a parse/truncation marker."""
    if not isinstance(arguments, dict) or INVALID_TOOL_ARGUMENTS_KEY not in arguments:
        return None
    meta = arguments.get(INVALID_TOOL_ARGUMENTS_KEY)
    if not isinstance(meta, dict):
        return (
            "invalid_tool_arguments",
            f"Tool call '{tool_name}' arguments could not be parsed as a JSON object.",
        )
    raw_len = int(meta.get("rawLength") or 0)
    err_detail = str(meta.get("error") or "incomplete JSON")
    finish_reason = str(meta.get("finishReason") or "length")
    target_hint = meta.get("targetHint")
    target_clause = f" (target: {target_hint!r})" if isinstance(target_hint, str) and target_hint else ""
    if meta.get("truncated"):
        return (
            "tool_arguments_truncated",
            f"Tool call '{tool_name}'{target_clause} arguments were cut off mid-JSON because "
            f"this response reached the model output token limit "
            f"(finish_reason={finish_reason!r}, {raw_len} chars; {err_detail}). "
            f"Do NOT retry the same large tool call — split the output into smaller files/edits, "
            f"or write a compact generator script instead of inlining a huge payload in one call.",
        )
    preview = str(meta.get("rawPreview") or "")
    return (
        "invalid_tool_arguments",
        f"Tool call '{tool_name}'{target_clause} arguments were not valid JSON object "
        f"({raw_len} chars; {err_detail}; preview={preview!r}). "
        f"Emit well-formed JSON object arguments; if the payload is large, split it into smaller calls.",
    )
