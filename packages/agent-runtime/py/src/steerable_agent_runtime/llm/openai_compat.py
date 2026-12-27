"""OpenAI-compatible chat-completions provider.

Covers the OpenAI API itself plus any vendor that exposes a `/chat/completions`
endpoint matching the OpenAI v1 schema:

  * Ollama (`http://localhost:11434/v1`)
  * vLLM
  * SiliconFlow
  * DeepSeek
  * 万界 wanjiedata (OpenAI-compatible path)

The implementation is dependency-light: it uses `httpx` directly so end users do
not need to install the heavyweight `openai` SDK.
"""

from __future__ import annotations

import json
import logging
import os
from collections.abc import AsyncIterator, Iterable, Sequence
from dataclasses import dataclass
from typing import Any, Literal

from steerable_agent_protocol.generated import ToolCall

from ..model_info import (
    ReasoningEffortUnsupported,
    clamp_reasoning_effort,
)
from . import LLMMessage, LLMStreamChunk, LLMUsage
from .compat import OpenAICompatFlags
from .errors import (
    LLMError,
    classify_http_status,
    describe_transport_error,
    parse_retry_after_ms,
)
from .parts import ImagePart, TextPart
from .presets import ProviderPreset, preset_for
from .system_proxy import client_env_kwargs, egress_path
from .tool_call_args import parse_tool_call_arguments, replay_tool_call_arguments

logger = logging.getLogger(__name__)

_DEFAULT_STREAM_READ_SEC = 300.0
_DEFAULT_CONNECT_SEC = 30.0


def _timeout_sec(name: str, default: float) -> float:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    return value if value > 0 else default


def _glm_z_ai_host(base_url: str | None) -> bool:
    host = (base_url or "").lower()
    return "z.ai" in host or "bigmodel.cn" in host


def _openrouter_host(base_url: str | None) -> bool:
    return "openrouter.ai" in (base_url or "").lower()


def _z_ai_tool_choice_auto_only(model: str, base_url: str | None) -> bool:
    """Z.AI rejects ``tool_choice=required`` with HTTP 400 (must be auto)."""
    if _glm_z_ai_host(base_url):
        return True
    lowered = (model or "").lower()
    return _openrouter_host(base_url) and ("z-ai" in lowered or "glm" in lowered)


def _thinking_rejects_forced_tool_choice(model: str, base_url: str | None) -> bool:
    """Vendors whose thinking mode 400s ``tool_choice=required``.

    Z.AI does this on GLM (direct or OpenRouter). Alibaba/Qwen thinking
    returns ``The tool_choice parameter does not support being set to
    required or object in thinking mode`` (cheap-12 Qwen×steerable was
    12×0 until this path). DeepSeek thinking does the same on
    ``api.deepseek.com`` (host flag) and on OpenRouter (host flags do not
    apply).
    """
    if _z_ai_tool_choice_auto_only(model, base_url):
        return True
    lowered = (model or "").lower()
    return "qwen" in lowered or "deepseek" in lowered


def _env_flag(name: str) -> bool | None:
    raw = os.environ.get(name, "").strip().lower()
    if raw in {"1", "true", "yes", "on"}:
        return True
    if raw in {"0", "false", "no", "off"}:
        return False
    return None


def _openrouter_provider_prefs() -> dict[str, Any] | None:
    """Pin OpenRouter to named upstreams (Harbor TB: Z.ai, not Relace)."""
    raw = os.environ.get("STEERABLE_OPENROUTER_PROVIDER", "").strip()
    if not raw:
        return None
    order = [part.strip() for part in raw.split(",") if part.strip()]
    if not order:
        return None
    prefs: dict[str, Any] = {"order": order, "only": order}
    fallbacks = _env_flag("STEERABLE_OPENROUTER_ALLOW_FALLBACKS")
    if fallbacks is not None:
        prefs["allow_fallbacks"] = fallbacks
    require = _env_flag("STEERABLE_OPENROUTER_REQUIRE_PARAMETERS")
    if require is not None:
        prefs["require_parameters"] = require
    return prefs


def _stream_timeout():
    """Idle gap between SSE lines; ``Timeout(None)`` left hung thinks uncapped."""
    import httpx

    return httpx.Timeout(
        connect=_timeout_sec("STEERABLE_LLM_CONNECT_TIMEOUT_SEC", _DEFAULT_CONNECT_SEC),
        read=_timeout_sec(
            "STEERABLE_LLM_STREAM_READ_TIMEOUT_SEC", _DEFAULT_STREAM_READ_SEC
        ),
        write=30.0,
        pool=30.0,
    )


@dataclass(slots=True)
class OpenAICompatProvider:
    """OpenAI-compatible chat-completions provider.

    ``compat`` carries the vendor's divergences from the reference API as
    data (see ``llm.compat``); ``None`` selects the reference defaults.
    """

    name: str
    model: str
    base_url: str
    api_key: str | None = None
    default_temperature: float | None = None
    compat: OpenAICompatFlags | None = None
    #: Vendor-preset selection: ``"auto"`` matches ``llm.presets.preset_for``
    #: on (base_url, model); ``"off"`` disables the layer for this provider;
    #: a ``ProviderPreset`` instance pins that preset regardless of the
    #: registry (host settings UIs send an explicit choice this way).
    preset: ProviderPreset | Literal["auto", "off"] = "auto"
    #: Send this endpoint's requests direct even when the host declares a
    #: proxy. Set for a model service the user redirected after a proxy turned
    #: a working connection into a timeout; the proxy stays configured for
    #: everything else.
    force_direct: bool = False
    #: Per-request reasoning effort from the host's model picker; wins over
    #: ``STEERABLE_REASONING_EFFORT`` and the preset default. Explicitly
    #: requested effort is validated strict (``clamp_reasoning_effort``) —
    #: a level the model cannot honor fails the request instead of being
    #: silently dropped (EVALS 2.5.22).
    reasoning_effort: str | None = None
    #: Allow forwarding a recognized effort level for uncatalogued gateway
    #: models whose capabilities are unknown to the static catalog.
    allow_unknown_reasoning_effort: bool = False
    #: Optional stable session key for provider prompt-cache routing.
    prompt_cache_key: str | None = None
    #: Optional stable session identifier for gateways that route requests by
    #: the ``x-opencode-session`` header.
    opencode_session: str | None = None

    def __post_init__(self) -> None:
        if not self.base_url:
            raise ValueError("OpenAICompatProvider requires base_url")
        if self.compat is None:
            self.compat = OpenAICompatFlags()

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    def honors_forced_tool_choice(self) -> bool:
        """Whether ``tool_choice="required"`` reaches the wire unchanged.

        ``_build_body`` downgrades it to ``auto`` for vendors that reject the
        forced value, which makes a caller's gate a silent no-op. Callers that
        record the gate (the loop's ``hook_action``) ask first so the trace
        distinguishes a gate that held from one the vendor dropped.
        """
        compat = self.compat or OpenAICompatFlags()
        return compat.supports_forced_tool_choice and not (
            _thinking_rejects_forced_tool_choice(self.model, self.base_url)
        )

    async def complete(
        self,
        messages: Sequence[LLMMessage],
        *,
        tools: Iterable[dict[str, Any]] | None = None,
        temperature: float | None = None,
        max_tokens: int | None = None,
        **kwargs: Any,
    ) -> tuple[LLMMessage, LLMUsage]:
        import httpx  # local import — keeps the runtime importable without httpx

        body = self._build_body(
            messages=messages,
            tools=tools,
            temperature=temperature,
            max_tokens=max_tokens,
            stream=False,
            extra=kwargs,
        )
        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(60.0),
                **client_env_kwargs(self.base_url, force_direct=self.force_direct),
            ) as client:
                response = await client.post(
                    f"{self.base_url.rstrip('/')}/chat/completions",
                    headers=self._headers(),
                    json=body,
                )
                try:
                    response.raise_for_status()
                except httpx.HTTPStatusError as exc:
                    raise self._http_error(exc, body_text=response.text) from exc
                payload = response.json()
        except httpx.TransportError as exc:
            raise LLMError(
                f"{self.name}: transport error: {describe_transport_error(exc)}",
                kind="transport",
                provider=self.name,
                proxy=None if self.force_direct else egress_path(self.base_url).proxy,
            ) from exc

        choice = payload["choices"][0]
        message = choice["message"]
        out = LLMMessage.text_of(
            "assistant",
            message.get("content") or "",
            tool_calls=_decode_tool_calls(
                message.get("tool_calls"),
                finish_reason=choice.get("finish_reason"),
            ),
            reasoning=_reasoning_text(message, ("reasoning_content", "reasoning")),
            reasoning_details=_reasoning_details_list(message.get("reasoning_details")),
        )
        return out, _parse_usage(payload.get("usage") or {}, compat=self.compat)

    async def stream(  # type: ignore[override]
        self,
        messages: Sequence[LLMMessage],
        *,
        tools: Iterable[dict[str, Any]] | None = None,
        temperature: float | None = None,
        max_tokens: int | None = None,
        **kwargs: Any,
    ) -> AsyncIterator[LLMStreamChunk]:
        import httpx

        body = self._build_body(
            messages=messages,
            tools=tools,
            temperature=temperature,
            max_tokens=max_tokens,
            stream=True,
            extra=kwargs,
        )
        try:
            async with (
                httpx.AsyncClient(
                    timeout=_stream_timeout(),
                    **client_env_kwargs(self.base_url, force_direct=self.force_direct),
                ) as client,
                client.stream(
                    "POST",
                    f"{self.base_url.rstrip('/')}/chat/completions",
                    headers=self._headers(),
                    json=body,
                ) as response,
            ):
                try:
                    response.raise_for_status()
                except httpx.HTTPStatusError as exc:
                    await response.aread()
                    raise self._http_error(exc, body_text=response.text) from exc
                assembler = _OpenAIToolCallAssembler()
                reasoning_assembler = _OpenAIReasoningDetailsAssembler()
                async for line in response.aiter_lines():
                    if not line:
                        continue
                    if line.startswith(":"):  # comment/keepalive
                        continue
                    if line.startswith("data:"):
                        line = line[5:].strip()
                    if line == "[DONE]":
                        merged_details = reasoning_assembler.flush()
                        if merged_details:
                            yield LLMStreamChunk(reasoning_details=merged_details)
                        for call in assembler.flush():
                            yield LLMStreamChunk(tool_call_delta=call)
                        return
                    try:
                        chunk = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    assembler.observe(chunk)
                    reasoning_assembler.observe(chunk)
                    parsed = _parse_stream_chunk(chunk, compat=self.compat)
                    if parsed is None:
                        continue
                    # Fragments are assembled above; do not dispatch per chunk.
                    if parsed.tool_call_delta is not None or parsed.reasoning_details is not None:
                        parsed = LLMStreamChunk(
                            content_delta=parsed.content_delta,
                            reasoning_delta=parsed.reasoning_delta,
                            finish_reason=parsed.finish_reason,
                            usage=parsed.usage,
                            raw=parsed.raw,
                        )
                    if (
                        parsed.content_delta
                        or parsed.reasoning_delta
                        or parsed.finish_reason
                        or parsed.usage is not None
                    ):
                        yield parsed
                merged_details = reasoning_assembler.flush()
                if merged_details:
                    yield LLMStreamChunk(reasoning_details=merged_details)
                for call in assembler.flush():
                    yield LLMStreamChunk(tool_call_delta=call)
        except httpx.TransportError as exc:
            raise LLMError(
                f"{self.name}: transport error: {describe_transport_error(exc)}",
                kind="transport",
                provider=self.name,
                proxy=None if self.force_direct else egress_path(self.base_url).proxy,
            ) from exc

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    def _http_error(self, exc: Any, *, body_text: str) -> LLMError:
        """Classify an httpx status failure into the error taxonomy."""
        status = exc.response.status_code
        kind = classify_http_status(status, body_text)
        snippet = (body_text or "").strip().replace("\n", " ")[:300]
        headers = getattr(exc.response, "headers", None) or {}
        retry_after = parse_retry_after_ms(headers.get("retry-after"))
        return LLMError(
            f"{self.name}: HTTP {status} ({kind})"
            + (f": {snippet}" if snippet else ""),
            kind=kind,
            status_code=status,
            provider=self.name,
            retry_after_ms=retry_after,
        )

    def _headers(self) -> dict[str, str]:
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        referer = os.environ.get("STEERABLE_HTTP_REFERER", "").strip()
        if referer:
            headers["HTTP-Referer"] = referer
        title = os.environ.get("STEERABLE_HTTP_TITLE", "").strip()
        if title:
            headers["X-Title"] = title
        if self.opencode_session:
            headers["x-opencode-session"] = self.opencode_session
        return headers

    def _build_body(
        self,
        *,
        messages: Sequence[LLMMessage],
        tools: Iterable[dict[str, Any]] | None,
        temperature: float | None,
        max_tokens: int | None,
        stream: bool,
        extra: dict[str, Any],
    ) -> dict[str, Any]:
        compat = self.compat or OpenAICompatFlags()
        # Vendor-documented optimal parameters (llm.presets): defaults filled
        # only where the caller left the field unset — explicit per-request
        # fields, host extra kwargs, and default_temperature always win, and
        # compat flags still gate what may be sent at all. The provider's
        # `preset` field selects the source: auto-match, off, or pinned.
        if self.preset == "off":
            preset = None
        elif self.preset == "auto":
            preset = preset_for(self.base_url, self.model)
        else:
            preset = self.preset
        body: dict[str, Any] = {
            "model": self.model,
            "messages": [_encode_message(m, compat=compat) for m in messages],
            "stream": stream,
        }
        if stream and compat.supports_usage_in_streaming:
            # OpenAI-streaming sends no usage by default; without the final
            # usage chunk both budget accounting (loop consumes chunk.usage)
            # and usage calibration are blind. Supported by OpenAI, Ollama,
            # vLLM, DeepSeek; strict vendors flag out via compat.
            body["stream_options"] = {"include_usage": True}
        eff_temperature = temperature if temperature is not None else self.default_temperature
        if eff_temperature is None and preset is not None:
            eff_temperature = preset.temperature
        if eff_temperature is not None and compat.supports_temperature:
            body["temperature"] = eff_temperature
        eff_max_tokens = max_tokens
        if eff_max_tokens is None and preset is not None:
            eff_max_tokens = preset.max_tokens
        if eff_max_tokens is not None:
            body[compat.max_tokens_field] = eff_max_tokens
        if tools is not None:
            tools_list = list(tools)
            if tools_list:
                body["tools"] = tools_list
        extra_clean = dict(extra)
        cache_retention = extra_clean.pop("cache_retention", None)
        body.update(extra_clean)
        if compat.supports_prompt_cache_key and cache_retention != "none":
            if self.prompt_cache_key and "prompt_cache_key" not in body:
                body["prompt_cache_key"] = self.prompt_cache_key
        else:
            body.pop("prompt_cache_key", None)
        if preset is not None:
            # Fill-only-when-absent: anything in ``extra`` already won above.
            if preset.top_p is not None and "top_p" not in body:
                body["top_p"] = preset.top_p
            for key, value in preset.extra_body.items():
                if key not in body:
                    body[key] = value
        # ``tool_choice=required`` downgrade (see honors_forced_tool_choice):
        # the wire must send auto for these vendors or the trial dies on round
        # 0 (failed-prev 33335200327, cheap-12 Qwen×steerable 34439098611).
        # The caller's ``hook_action`` carries ``honored: false`` here, so a
        # forced turn that the vendor dropped stays distinguishable in traces.
        if body.get("tool_choice") == "required" and not (
            self.honors_forced_tool_choice()
        ):
            body["tool_choice"] = "auto"
        # W6-8: clamp the requested reasoning effort to a level the model
        # actually supports (structured ModelInfo replaces the raw env
        # passthrough). A model with no reasoning knob gets no parameter at
        # all — sending one would be an unsupported-field error on strict
        # APIs. Precedence: the host's per-request pick, then the env var,
        # then the preset's documented default. The compat gate runs FIRST:
        # a vendor that rejects the field outright (Moonshot thinking 400s
        # on reasoning_effort) must drop it silently, not fail. Otherwise an
        # explicit request is strict: an effort the resolved catalog entry
        # cannot honor raises instead of being silently dropped
        # (EVALS 2.5.22).
        requested_effort = (
            self.reasoning_effort
            or os.environ.get("STEERABLE_REASONING_EFFORT", "")
            or (preset.reasoning_effort if preset is not None else "")
        )
        effort: str | None = None
        if requested_effort and compat.supports_reasoning_effort:
            try:
                effort = clamp_reasoning_effort(
                    self.model,
                    requested_effort,
                    provider=self.name,
                    base_url=self.base_url,
                    strict=True,
                    allow_unknown=self.allow_unknown_reasoning_effort,
                )
            except ReasoningEffortUnsupported as exc:
                raise LLMError(
                    f"{self.name}: {exc}",
                    kind="invalid_request",
                    provider=self.name,
                ) from exc
        if effort:
            # GLM-5.3 default is ``max``; ``high`` is a downgrade. TB uses max.
            if "reasoning_effort" not in body:
                body["reasoning_effort"] = effort
            # OpenRouter documents ``reasoning.effort``; some providers ignore
            # the Z.AI ``reasoning_effort`` pass-through.
            if _openrouter_host(self.base_url) and "reasoning" not in body:
                # ``exclude: false`` keeps thinking tokens in the response so
                # we can round-trip ``reasoning_details`` after tool turns.
                body["reasoning"] = {"effort": effort, "exclude": False}
        if _openrouter_host(self.base_url) and "provider" not in body:
            prefs = _openrouter_provider_prefs()
            if prefs:
                body["provider"] = prefs
        if _glm_z_ai_host(self.base_url) and "thinking" not in body:
            # Forced-on for GLM-5.3; omitting is fine, disabling 400s.
            body["thinking"] = {"type": "enabled"}
            if stream:
                body["tool_stream"] = True
        return body


# ---------------------------------------------------------------------------
# Wire-format helpers (kept pure functions for unit-testability)
# ---------------------------------------------------------------------------


class _OpenAIToolCallAssembler:
    """Concatenate streamed ``function.arguments`` strings, then json.loads.

    OpenAI-compatible SSE sends one tool-call object per index; ``arguments``
    is a JSON *string* split across chunks. Parsing each fragment drops the
    command.
    """

    def __init__(self) -> None:
        self._buf: dict[int, dict[str, str]] = {}
        self._finish_reason: str | None = None

    def observe(self, chunk: dict[str, Any]) -> None:
        choices = chunk.get("choices") or []
        if not choices:
            return
        first_choice = choices[0] if isinstance(choices[0], dict) else {}
        finish_reason = first_choice.get("finish_reason")
        if isinstance(finish_reason, str) and finish_reason:
            self._finish_reason = finish_reason
        delta = first_choice.get("delta") or {}
        for item in delta.get("tool_calls") or []:
            if not isinstance(item, dict):
                continue
            idx = int(item.get("index") or 0)
            slot = self._buf.setdefault(idx, {"id": "", "name": "", "arguments": ""})
            if item.get("id"):
                slot["id"] = str(item["id"])
            function = item.get("function") or {}
            if not isinstance(function, dict):
                continue
            if function.get("name"):
                slot["name"] += str(function["name"])
            raw_args = function.get("arguments")
            if isinstance(raw_args, str) and raw_args:
                slot["arguments"] += raw_args
            elif isinstance(raw_args, dict):
                slot["arguments"] = json.dumps(raw_args)

    def flush(self) -> list[ToolCall]:
        calls: list[ToolCall] = []
        finish_reason = self._finish_reason
        for idx in sorted(self._buf):
            slot = self._buf[idx]
            name = _sanitize_tool_name(slot["name"])
            if not name:
                continue
            arguments = parse_tool_call_arguments(
                slot["arguments"], finish_reason=finish_reason
            )
            calls.append(ToolCall(id=slot["id"], name=name, arguments=arguments))
        self._buf.clear()
        self._finish_reason = None
        return calls


class _OpenAIReasoningDetailsAssembler:
    """Merge streamed OpenRouter ``reasoning_details`` deltas into logical entries.

    OpenRouter streams ``reasoning.text`` and ``reasoning.summary`` token-by-token
    as one-element ``reasoning_details`` arrays per SSE chunk. Extending them
    unmerged into the assistant message causes OpenRouter to join every token
    entry with ``\\n`` on replay (degenerating GLM into newline loops) and
    inflates serialized wire bytes / token estimates ~18x.
    """

    def __init__(self) -> None:
        self._entries: list[Any] = []

    def observe(self, chunk: dict[str, Any]) -> None:
        choices = chunk.get("choices") or []
        if not choices:
            return
        first_choice = choices[0] if isinstance(choices[0], dict) else {}
        delta = first_choice.get("delta") or {}
        items = delta.get("reasoning_details")
        if not isinstance(items, list):
            return
        for item in items:
            self._append(item)

    def _append(self, item: Any) -> None:
        if not isinstance(item, dict):
            self._entries.append(item)
            return
        item_type = item.get("type")
        if self._entries and isinstance(self._entries[-1], dict):
            last = self._entries[-1]
            last_idx = last.get("index")
            cur_idx = item.get("index")
            same_index = last_idx is None or cur_idx is None or last_idx == cur_idx
            if same_index and item_type == "reasoning.text" and last.get("type") == "reasoning.text":
                last["text"] = f"{last.get('text') or ''}{item.get('text') or ''}"
                if item.get("signature") and not last.get("signature"):
                    last["signature"] = item["signature"]
                self._fill_common(last, item)
                return
            if same_index and item_type == "reasoning.summary" and last.get("type") == "reasoning.summary":
                last["summary"] = f"{last.get('summary') or ''}{item.get('summary') or ''}"
                self._fill_common(last, item)
                return
        entry = dict(item)
        if item_type == "reasoning.text" and entry.get("text") is None and entry.get("signature"):
            entry["text"] = ""
        self._entries.append(entry)

    @staticmethod
    def _fill_common(target: dict[str, Any], source: dict[str, Any]) -> None:
        if target.get("id") is None and source.get("id") is not None:
            target["id"] = source["id"]
        if not target.get("format") and source.get("format"):
            target["format"] = source["format"]
        if target.get("index") is None and source.get("index") is not None:
            target["index"] = source["index"]

    def flush(self) -> list[Any]:
        out = list(self._entries)
        self._entries.clear()
        return out




# Harmony-format special tokens (gpt-oss family) leak into the tool name
# field when a vendor's chat-completions shim only half-parses the format —
# observed in production as names like "json<|channel|>commentary" or
# "to=functions.exec_command<|channel|>commentary". A valid tool name never
# contains "<|", so everything from the first marker on is leak (including
# the channel word after it, e.g. "commentary"); harmony routing prefixes
# ("to=", "functions.") come off too. This recovers the intended name when
# the leak is partial; when the real name never reached the field (e.g. only
# the <|constrain|> value "json" remains) the residue is garbage that
# ToolRouter rejects with the full valid tool list.
_HARMONY_NAME_PREFIXES = ("to=", "functions.")


def _sanitize_tool_name(name: str) -> str:
    if "<|" not in name and not name.startswith(_HARMONY_NAME_PREFIXES):
        return name
    cleaned = name.split("<|", 1)[0]
    for prefix in _HARMONY_NAME_PREFIXES:
        cleaned = cleaned.removeprefix(prefix)
    cleaned = cleaned.strip()
    if cleaned != name:
        logger.warning("sanitized harmony-leaked tool name %r -> %r", name, cleaned)
    return cleaned


def _encode_content(message: LLMMessage) -> str | list[dict[str, Any]]:
    """Serialize content parts to the OpenAI wire shape.

    Text-only content uses the legacy string shorthand so existing
    conversations keep byte-identical wire bytes; any non-text part switches
    the message to the structured array form.
    """
    parts = message.content
    if all(isinstance(part, TextPart) for part in parts):
        return message.content_text
    out: list[dict[str, Any]] = []
    for part in parts:
        if isinstance(part, TextPart):
            out.append({"type": "text", "text": part.text})
        elif isinstance(part, ImagePart):
            url = (
                part.source
                if part.is_url
                else f"data:{part.media_type};base64,{part.source}"
            )
            out.append({"type": "image_url", "image_url": {"url": url}})
    return out


def _encode_message(
    message: LLMMessage, *, compat: OpenAICompatFlags | None = None
) -> dict[str, Any]:
    flags = compat or OpenAICompatFlags()
    out: dict[str, Any] = {"role": message.role, "content": _encode_content(message)}
    if message.name is not None:
        out["name"] = message.name
    if message.tool_call_id is not None:
        out["tool_call_id"] = message.tool_call_id
    if message.tool_calls:
        out["tool_calls"] = [
            {
                "id": tc.id,
                "type": "function",
                "function": {
                    "name": tc.name,
                    "arguments": json.dumps(replay_tool_call_arguments(tc.arguments)),
                },
            }
            for tc in message.tool_calls
        ]
    # OpenRouter: echo reasoning_details unmodified so GLM continues after
    # tools. Prefer the structured block; plaintext is the fallback. The
    # plaintext echo key is compat data: DeepSeek thinking mode 400s unless
    # the round-trip uses its own ``reasoning_content`` field.
    if message.reasoning_details:
        out["reasoning_details"] = message.reasoning_details
    elif message.reasoning:
        out[flags.reasoning_echo_field] = message.reasoning
    elif message.role == "assistant" and flags.echo_empty_reasoning_for_tool_calls:
        # DeepSeek thinking mode: **every** assistant message in the replayed
        # history must carry the reasoning key, not just tool-call rounds.
        # A round can legitimately emit no reasoning (a short final summary,
        # a narration-requested close-out, a cut/resumed draft); omitting the
        # key 400s the very next request with "The `reasoning_content` in the
        # thinking mode must be passed back to the API.". Send "" so the
        # key round-trips even when this particular round produced none.
        out[flags.reasoning_echo_field] = ""
    return out


def _decode_tool_calls(
    value: Any, *, finish_reason: str | None = None
) -> list[ToolCall] | None:
    if not value:
        return None
    out: list[ToolCall] = []
    for item in value:
        function = item.get("function") or {}
        arguments = parse_tool_call_arguments(
            function.get("arguments"), finish_reason=finish_reason
        )
        out.append(
            ToolCall(
                id=item.get("id") or "",
                name=_sanitize_tool_name(function.get("name") or ""),
                arguments=arguments,
            )
        )
    return out or None


def _resolve_path(obj: dict[str, Any], path: str) -> Any:
    """Resolve a dotted compat path (``a.b.c``) against a decoded JSON object."""
    cur: Any = obj
    for part in path.split("."):
        if not isinstance(cur, dict):
            return None
        cur = cur.get(part)
    return cur


def _parse_usage(
    usage: dict[str, Any], *, compat: OpenAICompatFlags | None = None
) -> LLMUsage:
    """Build LLMUsage from an OpenAI-compatible usage object.

    Cache hits come from OpenAI's ``prompt_tokens_details.cached_tokens``;
    DeepSeek reports them at the top level as ``prompt_cache_hit_tokens``
    instead. The lookup order is compat data (``cached_tokens_fields``), not
    hardcoded here. Providers without cache accounting yield zero.
    """
    flags = compat or OpenAICompatFlags()
    cached = 0
    for path in flags.cached_tokens_fields:
        value = _resolve_path(usage, path)
        if value:
            cached = int(value)
            break
    return LLMUsage(
        prompt_tokens=int(usage.get("prompt_tokens", 0) or 0),
        completion_tokens=int(usage.get("completion_tokens", 0) or 0),
        total_tokens=int(usage.get("total_tokens", 0) or 0),
        cached_prompt_tokens=cached,
    )


def _parse_stream_chunk(
    chunk: dict[str, Any], *, compat: OpenAICompatFlags | None = None
) -> LLMStreamChunk | None:
    flags = compat or OpenAICompatFlags()
    choices = chunk.get("choices") or []
    if not choices:
        usage = chunk.get("usage")
        if usage:
            return LLMStreamChunk(
                usage=_parse_usage(usage, compat=flags),
                raw=chunk,
            )
        return None

    choice = choices[0]
    delta = choice.get("delta") or {}
    finish_reason = choice.get("finish_reason")
    raw_content = delta.get("content")
    content = raw_content if raw_content else None
    reasoning = _reasoning_text(delta, flags.reasoning_delta_fields)
    tool_call_delta: ToolCall | None = None
    raw_tool_calls = delta.get("tool_calls")
    if raw_tool_calls:
        first = raw_tool_calls[0]
        function = first.get("function") or {}
        raw_args = function.get("arguments")
        arguments: Any = {}
        if isinstance(raw_args, dict):
            arguments = raw_args
        elif isinstance(raw_args, str) and raw_args:
            try:
                arguments = json.loads(raw_args)
            except json.JSONDecodeError:
                arguments = {}
        if not isinstance(arguments, dict):
            arguments = {}
        tool_call_delta = ToolCall(
            id=first.get("id") or "",
            name=_sanitize_tool_name(function.get("name") or ""),
            arguments=arguments,
        )
    # OpenRouter (and some other gateways) attach the usage object to a
    # final chunk that still carries a choices array — a duplicate finish
    # marker — instead of sending the OpenAI-style choices:[] usage chunk.
    # Parse it here too or the loop's token/cost accounting stays blind on
    # that wire (live-verified 2026-08-31: z-ai/glm-5.3-flash via OpenRouter
    # delivered usage exactly this way and scored zeros).
    usage = chunk.get("usage")
    return LLMStreamChunk(
        content_delta=content,
        reasoning_delta=reasoning,
        reasoning_details=_reasoning_details_list(delta.get("reasoning_details")),
        tool_call_delta=tool_call_delta,
        finish_reason=finish_reason,
        usage=_parse_usage(usage, compat=flags) if usage else None,
        raw=chunk,
    )


def _reasoning_details_list(value: Any) -> list[Any] | None:
    """Keep a non-empty ``reasoning_details`` array; otherwise omit."""
    if isinstance(value, list) and value:
        return list(value)
    return None


def _reasoning_text(delta: dict[str, Any], fields: tuple[str, ...]) -> str | None:
    """Read the reasoning delta from the first of ``fields`` present.

    Field names are compat data: DeepSeek uses ``reasoning_content``,
    OpenRouter GLM uses ``reasoning`` (see ``OpenAICompatFlags``).
    """
    raw: Any = None
    for field in fields:
        if delta.get(field) is not None:
            raw = delta[field]
            break
    if isinstance(raw, str) and raw:
        return raw
    if isinstance(raw, list):
        parts: list[str] = []
        for item in raw:
            if isinstance(item, str) and item:
                parts.append(item)
            elif isinstance(item, dict):
                text = item.get("text") or item.get("content")
                if text:
                    parts.append(str(text))
        return "".join(parts) or None
    return None
