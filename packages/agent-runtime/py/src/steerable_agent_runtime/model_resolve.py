"""Three-tier catalog resolution (W5.2.1 / Phase 29): exact → scoped → prefix.

Reads from the active ``CatalogSnapshot`` (bundled snapshot, validated host
cache when no older than bundled, plus optional local overrides) and supports
hot-reloading without restarting the sidecar process.

1. **exact** — ``provider/model`` is a catalog key verbatim.
2. **scoped** — the model id alone, resolved within the named provider's
   namespace (``openai`` + ``gpt-5.5`` → ``openai/gpt-5.5``).
3. **prefix** — longest catalog-key prefix of the model id, only when the
   match clears a minimum length so ``gpt-5`` cannot claim ``gpt-5.5``'s
   entry by accident.

Every result carries its ``source`` so the caller can emit an observability
event when resolution fell through to the conservative default (W5.2.3).
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from .model_catalog import (
    MIN_VALID_MODELS,
    MIN_VALID_PROVIDERS,
    CatalogProvenance,
    CatalogSnapshot,
    load_catalog_snapshot,
)

_log = logging.getLogger(__name__)

ResolveSource = Literal["exact", "scoped", "prefix", "leaf"]

#: Minimum model-id length a prefix match may claim. Below this, prefixes
#: are too greedy ("gpt-5" claiming "gpt-5.5-20251001"'s entry).
MIN_PREFIX_CHARS = 6

#: Active in-memory catalog snapshot. Swapped atomically by
#: ``reload_model_catalog``; readers grab one reference per call.
_active_snapshot: CatalogSnapshot = load_catalog_snapshot()


def get_active_catalog() -> CatalogSnapshot:
    """Return the currently active immutable catalog snapshot."""
    return _active_snapshot


def get_catalog_provenance() -> CatalogProvenance:
    """Return provenance metadata for the currently active catalog snapshot."""
    return _active_snapshot.provenance


def reload_model_catalog(
    *,
    cache_path: str | Path | None = None,
    overrides_path: str | Path | None = None,
    min_models: int = MIN_VALID_MODELS,
    min_providers: int = MIN_VALID_PROVIDERS,
) -> CatalogProvenance:
    """Hot-reload the active catalog from disk and invalidate gateway caches.

    Also forwards the reload to the PyO3 native extension when available so
    Python and Rust CoreLoop stay on the exact same snapshot.
    """
    global _active_snapshot
    snapshot = load_catalog_snapshot(
        cache_path=cache_path,
        overrides_path=overrides_path,
        min_models=min_models,
        min_providers=min_providers,
    )
    _active_snapshot = snapshot

    # Clear the 60s gateway listing cache so the next models.list re-joins
    # against the newly loaded snapshot immediately.
    from .gateway_catalog import clear_gateway_cache

    clear_gateway_cache()

    # Best-effort sync to Rust CoreLoop when the PyO3 native extension exposes
    # reload_model_catalog (older native wheels lack it and fall back cleanly).
    try:
        import steerable_agent_runtime_native as native

        reload_fn = getattr(native, "reload_model_catalog", None)
        if callable(reload_fn):
            reload_fn(
                str(cache_path) if cache_path is not None else None,
                str(overrides_path) if overrides_path is not None else None,
            )
    except Exception as exc:
        _log.debug("native catalog reload skipped: %s", exc)

    return snapshot.provenance


@dataclass(frozen=True, slots=True)
class CatalogHit:
    key: str
    context_window: int
    input_modalities: tuple[str, ...]
    tool_format: str
    reasoning_levels: tuple[str, ...]
    source: ResolveSource
    output_modalities: tuple[str, ...] = ("text",)


def _entry(
    snapshot: CatalogSnapshot, key: str, source: ResolveSource
) -> CatalogHit:
    context, modalities, tool_format, reasoning = snapshot.models[key]
    output_modalities = snapshot.output_modalities.get(key, ("text",))
    return CatalogHit(
        key=key,
        context_window=context,
        input_modalities=modalities,
        tool_format=tool_format,
        reasoning_levels=reasoning,
        source=source,
        output_modalities=output_modalities,
    )


def resolve_in_catalog(provider: str | None, model: str) -> CatalogHit | None:
    """Resolve a model against the active catalog; None = truly unknown."""
    if not model:
        return None
    snapshot = _active_snapshot
    models = snapshot.models

    # Tier 1: exact "provider/model".
    if provider:
        exact_key = f"{provider}/{model}"
        if exact_key in models:
            return _entry(snapshot, exact_key, "exact")
    if "/" in model and model in models:
        # The model string already carries its provider ("openai/gpt-5.5").
        return _entry(snapshot, model, "exact")

    # Tier 2: bare id within the named provider's namespace — gateways
    # namespace upstream vendors ("glm-5.3-flash" under openrouter resolves
    # "openrouter/z-ai/glm-5.3-flash" by final-segment match).
    if provider:
        prefix = f"{provider}/"
        scoped = [
            key
            for key in models
            if key.startswith(prefix) and key[len(prefix) :].rsplit("/", 1)[-1] == model
        ]
        if scoped:
            return _entry(snapshot, sorted(scoped)[0], "scoped")

    # Tier 3: longest-prefix fallback, SAME provider only. Cross-provider
    # prefix is never offered: another vendor's deployment has different
    # facts (302ai's deepseek-reasoner lists no reasoning knob; first-party
    # does). Bare model ids without provider context fall through to the
    # legacy table, observably.
    if not provider:
        return None
    best: str | None = None
    best_len = 0
    for key in models:
        key_provider, _, model_id = key.partition("/")
        if key_provider != provider:
            continue
        if len(model_id) < MIN_PREFIX_CHARS or len(model_id) <= best_len:
            continue
        if model.startswith(model_id):
            best = key
            best_len = len(model_id)
    if best is not None:
        return _entry(snapshot, best, "prefix")
    return None


def resolve_leaf_cross_provider(model: str) -> CatalogHit | None:
    """Cross-provider final-segment join — the gateway-id tier.

    A gateway-namespaced id (``openai/qwen/qwen3.8-27b`` on a private
    gateway) carries a *wire* namespace that says nothing about the serving
    catalog namespace (``openrouter/qwen/qwen3.8-27b``), so every
    same-provider tier misses. The leaf (``qwen3.8-27b``) is matched across
    all providers by exact, case-insensitive equality — never by prefix.
    """
    if not model:
        return None
    leaf = model.rsplit("/", 1)[-1].lower()
    leaf = leaf.split(":", 1)[0]
    if not leaf:
        return None
    snapshot = _active_snapshot
    models = snapshot.models
    hits = [key for key in models if key.rsplit("/", 1)[-1].lower() == leaf]
    if not hits:
        return None

    def _rank(key: str) -> tuple[bool, int, str]:
        context, _modalities, _tool_format, reasoning = models[key]
        return (not reasoning, context, key)

    return _entry(snapshot, sorted(hits, key=_rank)[0], "leaf")


@dataclass(frozen=True, slots=True)
class ProviderEndpoint:
    """What the catalog knows about a provider's wire endpoint (W5.3.1).

    ``api_base_url`` is None for providers whose SDK default applies
    (models.dev omits the field for first-party endpoints).
    """

    provider: str
    api_base_url: str | None
    env_vars: tuple[str, ...]


def provider_endpoint(provider: str) -> ProviderEndpoint | None:
    """Catalog endpoint facts for a provider; None = provider not catalogued."""
    row = _active_snapshot.providers.get(provider)
    if row is None:
        return None
    api, env = row
    return ProviderEndpoint(provider=provider, api_base_url=api, env_vars=env)


#: Sidecar factory kinds the host settings picker maps onto. Catalog ids
#: not in this table (and whose models are not all Anthropic-format) speak
#: OpenAI-compatible chat completions.
_WIRE_KIND_BY_PROVIDER: dict[str, str] = {
    "anthropic": "anthropic",
    "google": "google",
    "google-vertex": "google",
    "google-vertex-anthropic": "anthropic",
    "xai": "openai-responses",
}

#: models.dev omits ``api`` for first-party SDKs. Host pickers still need a
#: fillable URL so the user is not dropped into a blank field for OpenAI /
#: Anthropic / Gemini / Groq / xAI.
_SDK_DEFAULT_BASE_URLS: dict[str, str] = {
    "openai": "https://api.openai.com/v1",
    "anthropic": "https://api.anthropic.com",
    "google": "https://generativelanguage.googleapis.com",
    "groq": "https://api.groq.com/openai/v1",
    "xai": "https://api.x.ai/v1",
}

#: First-party default model ids that lag in models.dev snapshots (DeepSeek's
#: live ``GET /models`` serves ``deepseek-flash`` as its default model).
_PROVIDER_PRIMARY_MODELS: dict[str, tuple[str, ...]] = {
    "deepseek": ("deepseek-flash",),
}


def _wire_kind(provider_id: str, api: str | None, formats: set[str]) -> str:
    mapped = _WIRE_KIND_BY_PROVIDER.get(provider_id)
    if mapped:
        return mapped
    if api and "/anthropic" in api.lower():
        return "anthropic"
    if formats and formats <= {"anthropic"}:
        return "anthropic"
    return "openai_compat"


def describe_catalog_providers() -> list[dict[str, Any]]:
    """Host settings pickers: one row per catalogued serving provider."""
    snapshot = _active_snapshot
    models_by_provider: dict[str, list[str]] = {}
    formats_by_provider: dict[str, set[str]] = {}
    for key, row in snapshot.models.items():
        provider_id, _, model_id = key.partition("/")
        if not provider_id or not model_id:
            continue
        _context, _modalities, tool_format, _reasoning = row
        if tool_format == "none":
            continue
        models_by_provider.setdefault(provider_id, []).append(model_id)
        formats_by_provider.setdefault(provider_id, set()).add(tool_format)

    described: list[dict[str, Any]] = []
    for provider_id in sorted(snapshot.providers):
        api, env_vars = snapshot.providers[provider_id]
        models = models_by_provider.get(provider_id, [])
        if not models:
            continue
        formats = formats_by_provider.get(provider_id, set())
        primary = _PROVIDER_PRIMARY_MODELS.get(provider_id, ())
        ordered_models = [*primary, *(m for m in sorted(models) if m not in primary)]
        described.append(
            {
                "id": provider_id,
                "apiBaseUrl": api or _SDK_DEFAULT_BASE_URLS.get(provider_id),
                "envVars": list(env_vars),
                "wireKind": _wire_kind(provider_id, api, formats),
                "models": ordered_models,
            }
        )
    return described


def catalog_provider_for_base_url(base_url: str | None) -> str | None:
    """The catalog provider serving ``base_url``, matched by URL host."""
    if not base_url:
        return None
    host = base_url.split("://", 1)[-1].split("/", 1)[0].split(":", 1)[0].lower()
    if not host:
        return None
    for provider, (api, _env) in _active_snapshot.providers.items():
        if not api:
            continue
        api_host = api.split("://", 1)[-1].split("/", 1)[0].split(":", 1)[0].lower()
        if api_host == host:
            return provider
    return None
