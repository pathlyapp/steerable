"""LLM provider factory, calibration singleton, recording, and cache-control wrappers."""

from __future__ import annotations

import os
import sys
from typing import TYPE_CHECKING, Any, Literal

from steerable_agent_runtime.llm import LLMProvider

if TYPE_CHECKING:
    from steerable_agent_runtime.llm import ProviderPreset

_shared_calibration: Any | None = None
_shared_calibration_path: str | None = None


def _calibration_owner() -> Any:
    """Store singleton state on ``steerable_sidecar.sidecar`` when loaded so monkeypatch targets work."""
    return sys.modules.get("steerable_sidecar.sidecar") or sys.modules[__name__]


def _get_shared_calibration() -> Any:
    """Process-level UsageCalibration singleton."""
    owner = _calibration_owner()
    current = getattr(owner, "_shared_calibration", None)
    if current is None:
        from steerable_agent_runtime import UsageCalibration

        path = os.environ.get("STEERABLE_TOKEN_CALIBRATION_PATH") or os.path.join(
            os.path.expanduser("~"), ".steerable", "token-calibration.json"
        )
        current = UsageCalibration.load(path)
        current.register_factors()
        owner._shared_calibration = current
        owner._shared_calibration_path = path
    return current


def _flush_shared_calibration() -> None:
    owner = _calibration_owner()
    cal = getattr(owner, "_shared_calibration", None)
    path = getattr(owner, "_shared_calibration_path", None)
    if cal is not None and path is not None:
        try:
            cal.save(path)
        except OSError:
            pass  # shutdown flush is best-effort; periodic flushes already ran


def _wrap_with_calibration(provider: LLMProvider) -> LLMProvider:
    """Wrap the provider so every request records estimated-vs-observed usage."""
    flag = os.environ.get("STEERABLE_TOKEN_CALIBRATION", "1").strip().lower()
    if flag in {"0", "false", "no", "off"}:
        return provider
    from steerable_agent_runtime import CalibratingProvider

    cal = _get_shared_calibration()
    owner = _calibration_owner()
    return CalibratingProvider(
        provider,
        cal,
        persist_path=getattr(owner, "_shared_calibration_path", None),
    )


def _wrap_with_recording(provider: LLMProvider) -> LLMProvider:
    """Wrap the provider so every outbound request lands in a JSONL record."""
    path = os.environ.get("STEERABLE_REQUEST_RECORD_PATH", "").strip()
    if not path:
        return provider
    from steerable_agent_runtime import JsonlRequestSink, RecordingProvider

    return RecordingProvider(provider, JsonlRequestSink(path))


def _wrap_with_cache_control(provider: LLMProvider) -> LLMProvider:
    """Emit prompt-cache breakpoints (Wave 4, W4-4) — default-on."""
    flag = os.environ.get("STEERABLE_CACHE_CONTROL", "1").strip().lower()
    if flag in {"0", "false", "no", "off"}:
        return provider
    from steerable_agent_runtime import CacheControlProvider

    ttl = os.environ.get("STEERABLE_PROMPT_CACHE_TTL", "").strip().lower()
    retention = "long" if ttl in {"1h", "3600", "3600s", "long"} else "short"
    return CacheControlProvider(provider, retention=retention)


def _catalog_base_url(provider_kind: str) -> str | None:
    """The catalog's api base URL for a first-party provider kind."""
    from steerable_agent_runtime.model_resolve import provider_endpoint

    endpoint = provider_endpoint(provider_kind)
    return endpoint.api_base_url if endpoint else None


def _resolve_preset_param(
    params: dict[str, Any],
) -> ProviderPreset | Literal["auto", "off"]:
    """Map the host's ``presets`` chat param onto the provider's ``preset`` field."""
    from steerable_agent_runtime.llm import ProviderPreset

    raw = params.get("presets")
    if raw is None:
        return "auto"
    if not isinstance(raw, dict):
        raise TypeError("presets param must be an object")
    override = raw.get("override")
    if override is not None:
        if not isinstance(override, dict):
            raise TypeError("presets.override must be an object")
        return ProviderPreset.from_dict(override)
    return "auto" if raw.get("enabled", True) else "off"


def default_llm_provider_factory(params: dict[str, Any]) -> LLMProvider:
    """Construct an LLMProvider from a chat-stream request payload."""
    provider_kind = (params.get("provider") or "").strip().lower()
    model = params.get("model")
    if not model:
        raise ValueError("model is required")
    base_url = params.get("baseUrl") or params.get("base_url")
    api_key = params.get("apiKey") or params.get("api_key") or ""

    reasoning_effort = params.get("reasoningEffort") or params.get(
        "reasoning_effort"
    )
    allow_unknown_effort = not bool(params.get("_strictUnknownReasoningEffort"))
    if reasoning_effort:
        from steerable_agent_runtime import clamp_reasoning_effort

        clamp_reasoning_effort(
            str(model),
            str(reasoning_effort),
            provider=provider_kind or None,
            base_url=base_url,
            strict=True,
            allow_unknown=allow_unknown_effort,
        )

    direct_connection = bool(params.get("directConnection"))

    session_id = params.get("recordId") or params.get("chatId")
    opencode_session = (
        str(session_id).strip()
        if isinstance(session_id, str) and session_id.strip()
        else None
    )

    explicit_cache_key = params.get("promptCacheKey") or params.get("prompt_cache_key")
    if isinstance(explicit_cache_key, str) and explicit_cache_key.strip():
        prompt_cache_key: str | None = explicit_cache_key.strip()
    elif opencode_session:
        import hashlib

        digest = hashlib.sha256(
            f"{opencode_session}\0{model}".encode("utf-8")
        ).hexdigest()[:24]
        prompt_cache_key = f"steerable:{digest}"
    else:
        prompt_cache_key = None

    if provider_kind in {"openai", "openai_compat", "openai-compatible", "ollama"}:
        from steerable_agent_runtime.llm import (
            OpenAICompatFlags,
            OpenAICompatProvider,
            compat_for_base_url,
        )

        if provider_kind == "ollama":
            base_url = (base_url or "http://127.0.0.1:11434").rstrip("/")
            if not base_url.endswith("/v1"):
                base_url = f"{base_url}/v1"

        resolved_base_url = (
            base_url or _catalog_base_url(provider_kind) or "https://api.openai.com/v1"
        )
        compat_param = params.get("compat")
        compat = (
            OpenAICompatFlags.from_dict(compat_param)
            if isinstance(compat_param, dict)
            else compat_for_base_url(resolved_base_url)
        )
        return _wrap_with_recording(
            _wrap_with_calibration(
                OpenAICompatProvider(
                    name=provider_kind or "openai_compat",
                    base_url=resolved_base_url,
                    api_key=api_key,
                    model=str(model),
                    compat=compat,
                    preset=_resolve_preset_param(params),
                    reasoning_effort=(
                        str(reasoning_effort) if reasoning_effort else None
                    ),
                    allow_unknown_reasoning_effort=allow_unknown_effort,
                    prompt_cache_key=prompt_cache_key,
                    opencode_session=opencode_session,
                    force_direct=direct_connection,
                )
            )
        )
    if provider_kind in {"anthropic", "claude"}:
        from steerable_agent_runtime.llm import AnthropicProvider

        return _wrap_with_recording(
            _wrap_with_calibration(
                _wrap_with_cache_control(
                    AnthropicProvider(
                        name=provider_kind or "anthropic",
                        api_key=api_key,
                        model=str(model),
                        base_url=base_url,
                    )
                )
            )
        )
    if provider_kind in {"openai-responses", "openai_responses", "responses", "xai"}:
        from steerable_agent_runtime.llm import OpenAIResponsesProvider

        resolved_base_url = (
            base_url
            or ("https://api.x.ai/v1" if provider_kind == "xai" else None)
            or "https://api.openai.com/v1"
        )
        return _wrap_with_recording(
            _wrap_with_calibration(
                OpenAIResponsesProvider(
                    name=provider_kind or "openai-responses",
                    base_url=resolved_base_url,
                    api_key=api_key,
                    model=str(model),
                    preset=_resolve_preset_param(params),
                    reasoning_effort=(
                        str(reasoning_effort) if reasoning_effort else None
                    ),
                    allow_unknown_reasoning_effort=allow_unknown_effort,
                    prompt_cache_key=prompt_cache_key,
                    opencode_session=opencode_session,
                    force_direct=direct_connection,
                )
            )
        )
    if provider_kind in {"google", "gemini", "google-genai", "google_genai"}:
        from steerable_agent_runtime.llm import GoogleGenAIProvider

        return _wrap_with_recording(
            _wrap_with_calibration(
                GoogleGenAIProvider(
                    name=provider_kind or "google",
                    base_url=base_url or "https://generativelanguage.googleapis.com",
                    api_key=api_key,
                    model=str(model),
                    preset=_resolve_preset_param(params),
                    force_direct=direct_connection,
                )
            )
        )

    raise ValueError(f"unknown provider: {provider_kind!r}")
