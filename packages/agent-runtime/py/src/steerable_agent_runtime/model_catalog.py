"""Built-in and runtime-reloadable model catalog loader (W5 / Phase 29).

Loads the canonical ``catalog_v1`` JSON snapshot shipped inside the package
(``model_catalog.json``) and layers:

1. Local user overrides (``model-catalog-overrides.json`` — highest priority,
   supporting ``aliasOf`` and explicit capability fields for private gateways);
2. Host-synced remote cache (``STEERABLE_MODEL_CATALOG_CACHE_PATH`` — adopted
   only when schema-valid and no older than the bundled snapshot);
3. Bundled package snapshot (offline baseline, always available).

Row formats match the legacy Python artifact verbatim:

- ``models``: ``provider/model_id`` ->
  ``(context_window, input_modalities, tool_format, reasoning_levels)``
- ``providers``: ``provider_id`` -> ``(api_base_url | None, env_vars)``
"""

from __future__ import annotations

import json
import logging
import os
from dataclasses import dataclass
from datetime import datetime, timezone
from importlib import resources
from pathlib import Path
from typing import Any, Literal, Mapping

_log = logging.getLogger(__name__)

SCHEMA_VERSION = 1
MIN_VALID_MODELS = 1000
MIN_VALID_PROVIDERS = 20

REASONING_EFFORT_ORDER: tuple[str, ...] = (
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
)
_VALID_REASONING_LEVELS = frozenset(REASONING_EFFORT_ORDER)
_VALID_TOOL_FORMATS = frozenset({"openai", "anthropic", "none"})

ModelRow = tuple[int, tuple[str, ...], str, tuple[str, ...]]
ProviderRow = tuple[str | None, tuple[str, ...]]


@dataclass(frozen=True, slots=True)
class CatalogProvenance:
    """Observable metadata for whichever catalog snapshot is currently active."""

    source: Literal["bundled", "cache"]
    generated_at: str
    upstream_sha256: str
    source_url: str | None
    etag: str | None
    cache_path: str | None
    overrides_path: str | None
    model_count: int
    provider_count: int
    override_count: int
    fallback_reason: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "source": self.source,
            "generatedAt": self.generated_at,
            "upstreamSha256": self.upstream_sha256,
            "sourceUrl": self.source_url,
            "etag": self.etag,
            "cachePath": self.cache_path,
            "overridesPath": self.overrides_path,
            "modelCount": self.model_count,
            "providerCount": self.provider_count,
            "overrideCount": self.override_count,
            "fallbackReason": self.fallback_reason,
        }


@dataclass(frozen=True, slots=True)
class CatalogSnapshot:
    """Immutable in-memory model catalog snapshot."""

    models: Mapping[str, ModelRow]
    providers: Mapping[str, ProviderRow]
    provenance: CatalogProvenance
    output_modalities: Mapping[str, tuple[str, ...]] = ()  # type: ignore[assignment]


def parse_iso_timestamp(value: str | None) -> datetime | None:
    """Parse an ISO-8601 timestamp into an aware UTC datetime."""
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _normalize_reasoning_levels(raw: Any) -> tuple[str, ...]:
    if not isinstance(raw, (list, tuple)):
        raise ValueError("reasoning_levels must be a list")
    seen: set[str] = set()
    for lv in raw:
        if not isinstance(lv, str) or lv not in _VALID_REASONING_LEVELS:
            raise ValueError(f"invalid reasoning level: {lv!r}")
        seen.add(lv)
    return tuple(lv for lv in REASONING_EFFORT_ORDER if lv in seen)


SUPPORTED_SCHEMA_VERSIONS = frozenset({1, 2})


def _validate_catalog_payload_with_outputs(
    payload: Any,
    *,
    min_models: int = MIN_VALID_MODELS,
    min_providers: int = MIN_VALID_PROVIDERS,
) -> tuple[
    dict[str, ModelRow],
    dict[str, ProviderRow],
    dict[str, Any],
    dict[str, tuple[str, ...]],
]:
    """Validate and project a ``catalog_v1`` or ``catalog_v2`` JSON object."""
    if not isinstance(payload, dict):
        raise ValueError("catalog payload must be a JSON object")
    if payload.get("schemaVersion") not in SUPPORTED_SCHEMA_VERSIONS:
        raise ValueError(f"unsupported schemaVersion: {payload.get('schemaVersion')!r}")
    generated_at = payload.get("generatedAt")
    if parse_iso_timestamp(generated_at) is None:
        raise ValueError(f"invalid generatedAt timestamp: {generated_at!r}")
    upstream_sha256 = payload.get("upstreamSha256")
    if not isinstance(upstream_sha256, str) or not upstream_sha256:
        raise ValueError("upstreamSha256 must be a non-empty string")

    raw_models = payload.get("models")
    raw_providers = payload.get("providers")
    if not isinstance(raw_models, dict) or len(raw_models) < min_models:
        raise ValueError(
            f"catalog models must be a map with at least {min_models} entries"
        )
    if not isinstance(raw_providers, dict) or len(raw_providers) < min_providers:
        raise ValueError(
            f"catalog providers must be a map with at least {min_providers} entries"
        )

    models: dict[str, ModelRow] = {}
    output_modalities_map: dict[str, tuple[str, ...]] = {}
    for key, row in raw_models.items():
        if not isinstance(key, str) or "/" not in key:
            raise ValueError(f"invalid model key: {key!r}")
        if not isinstance(row, (list, tuple)) or len(row) not in (4, 5):
            raise ValueError(f"invalid model row for {key!r}")
        context, raw_modalities, tool_format, raw_reasoning = row[:4]
        if len(row) == 5:
            raw_out = row[4]
            if not isinstance(raw_out, (list, tuple)) or not raw_out:
                raise ValueError(f"empty output_modalities for {key!r}")
            out_mods = tuple(
                sorted(m for m in raw_out if isinstance(m, str) and m)
            )
            if not out_mods:
                raise ValueError(f"empty output_modalities for {key!r}")
        else:
            out_mods = ("text",)
        has_non_text_output = any(m != "text" for m in out_mods)
        if (
            isinstance(context, bool)
            or not isinstance(context, int)
            or context < 0
            or (context == 0 and not has_non_text_output)
        ):
            raise ValueError(f"invalid context_window for {key!r}: {context!r}")
        if not isinstance(raw_modalities, (list, tuple)) or not raw_modalities:
            raise ValueError(f"empty modalities for {key!r}")
        modalities = tuple(
            sorted(m for m in raw_modalities if isinstance(m, str) and m)
        )
        if not modalities:
            raise ValueError(f"empty modalities for {key!r}")
        if not isinstance(tool_format, str) or tool_format not in _VALID_TOOL_FORMATS:
            raise ValueError(f"invalid tool_format for {key!r}: {tool_format!r}")
        reasoning = _normalize_reasoning_levels(raw_reasoning)
        models[key] = (context, modalities, tool_format, reasoning)
        output_modalities_map[key] = out_mods

    providers: dict[str, ProviderRow] = {}
    for provider_id, row in raw_providers.items():
        if not isinstance(provider_id, str) or not provider_id:
            raise ValueError(f"invalid provider id: {provider_id!r}")
        if not isinstance(row, (list, tuple)) or len(row) != 2:
            raise ValueError(f"invalid provider row for {provider_id!r}")
        api, raw_env = row
        if api is not None and not isinstance(api, str):
            raise ValueError(f"invalid provider api for {provider_id!r}")
        if not isinstance(raw_env, (list, tuple)):
            raise ValueError(f"invalid provider env for {provider_id!r}")
        env = tuple(sorted(e for e in raw_env if isinstance(e, str) and e))
        providers[provider_id] = (api, env)

    meta = {
        "generatedAt": str(generated_at),
        "upstreamSha256": upstream_sha256,
        "sourceUrl": (
            payload.get("sourceUrl")
            if isinstance(payload.get("sourceUrl"), str)
            else None
        ),
        "etag": payload.get("etag") if isinstance(payload.get("etag"), str) else None,
    }
    return models, providers, meta, output_modalities_map


def validate_catalog_payload(
    payload: Any,
    *,
    min_models: int = MIN_VALID_MODELS,
    min_providers: int = MIN_VALID_PROVIDERS,
) -> tuple[dict[str, ModelRow], dict[str, ProviderRow], dict[str, Any]]:
    """Validate and project a ``catalog_v1`` / ``catalog_v2`` JSON object into typed dicts."""
    models, providers, meta, _outputs = _validate_catalog_payload_with_outputs(
        payload, min_models=min_models, min_providers=min_providers
    )
    return models, providers, meta


def _find_alias_target(
    base_models: Mapping[str, ModelRow], target: str
) -> ModelRow | None:
    if target in base_models:
        return base_models[target]
    leaf = target.rsplit("/", 1)[-1].split(":", 1)[0].lower()
    if not leaf:
        return None
    hits = [
        key for key in base_models if key.rsplit("/", 1)[-1].lower() == leaf
    ]
    if not hits:
        return None
    hits.sort(key=lambda k: (not base_models[k][3], base_models[k][0], k))
    return base_models[hits[0]]


def _apply_local_overrides(
    models: dict[str, ModelRow],
    providers: dict[str, ProviderRow],
    output_modalities_map: dict[str, tuple[str, ...]],
    overrides_path: Path,
) -> int:
    try:
        raw = json.loads(overrides_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        _log.warning("failed to read model catalog overrides %s: %s", overrides_path, exc)
        return 0
    if not isinstance(raw, dict):
        _log.warning("model catalog overrides %s must be a JSON object", overrides_path)
        return 0
    version = raw.get("schemaVersion", SCHEMA_VERSION)
    if version not in SUPPORTED_SCHEMA_VERSIONS:
        _log.warning(
            "unsupported overrides schemaVersion %r in %s", version, overrides_path
        )
        return 0
    raw_models = raw.get("models")
    if not isinstance(raw_models, dict):
        return 0

    applied = 0
    for raw_key, patch in raw_models.items():
        if not isinstance(raw_key, str) or not raw_key.strip() or not isinstance(patch, dict):
            _log.warning("skipping invalid override entry %r", raw_key)
            continue
        key = raw_key.strip()
        if "/" not in key:
            key = f"custom/{key}"
        alias_of = patch.get("aliasOf") or patch.get("alias_of")
        base_row: ModelRow | None = None
        base_output: tuple[str, ...] | None = None
        if isinstance(alias_of, str) and alias_of.strip():
            base_row = _find_alias_target(models, alias_of.strip())
            if base_row is None:
                _log.warning(
                    "override %r aliasOf %r did not match any catalog entry; skipping",
                    key,
                    alias_of,
                )
                continue
            if alias_of.strip() in output_modalities_map:
                base_output = output_modalities_map[alias_of.strip()]
        elif key in models:
            base_row = models[key]
            base_output = output_modalities_map.get(key)

        raw_out = patch.get("outputModalities", patch.get("output_modalities"))
        if raw_out is None:
            out_mods = base_output if base_output is not None else ("text",)
        elif isinstance(raw_out, (list, tuple)) and raw_out:
            out_mods = tuple(sorted(m for m in raw_out if isinstance(m, str) and m))
            if not out_mods:
                _log.warning("override %r has empty outputModalities; skipping", key)
                continue
        else:
            _log.warning("override %r has invalid outputModalities; skipping", key)
            continue
        has_non_text_output = any(m != "text" for m in out_mods)

        context = patch.get("contextWindow", patch.get("context_window"))
        if context is None:
            context = base_row[0] if base_row is not None else (0 if has_non_text_output else None)
        if (
            isinstance(context, bool)
            or not isinstance(context, int)
            or context < 0
            or (context == 0 and not has_non_text_output)
        ):
            _log.warning("override %r missing valid contextWindow; skipping", key)
            continue

        raw_modalities = patch.get("modalities")
        if raw_modalities is None:
            modalities = base_row[1] if base_row is not None else ("text",)
        elif isinstance(raw_modalities, (list, tuple)) and raw_modalities:
            modalities = tuple(
                sorted(m for m in raw_modalities if isinstance(m, str) and m)
            )
            if not modalities:
                _log.warning("override %r has empty modalities; skipping", key)
                continue
        else:
            _log.warning("override %r has invalid modalities; skipping", key)
            continue

        tool_format = patch.get("toolFormat", patch.get("tool_format"))
        if tool_format is None:
            tool_format = base_row[2] if base_row is not None else ("none" if context == 0 else "openai")
        if not isinstance(tool_format, str) or tool_format not in _VALID_TOOL_FORMATS:
            _log.warning("override %r has invalid toolFormat %r; skipping", key, tool_format)
            continue

        raw_reasoning = patch.get("reasoningLevels", patch.get("reasoning_levels"))
        if raw_reasoning is None:
            reasoning = base_row[3] if base_row is not None else ()
        else:
            try:
                reasoning = _normalize_reasoning_levels(raw_reasoning)
            except ValueError as exc:
                _log.warning("override %r invalid reasoningLevels (%s); skipping", key, exc)
                continue

        models[key] = (context, modalities, tool_format, reasoning)
        output_modalities_map[key] = out_mods
        provider_id = key.split("/", 1)[0]
        if provider_id not in providers:
            providers[provider_id] = (None, ())
        applied += 1
    return applied


_BUNDLED_SNAPSHOT: CatalogSnapshot | None = None


def load_bundled_catalog() -> CatalogSnapshot:
    """Load and cache the bundled ``model_catalog.json`` shipped with this package."""
    global _BUNDLED_SNAPSHOT
    if _BUNDLED_SNAPSHOT is not None:
        return _BUNDLED_SNAPSHOT
    raw_text = (
        resources.files(__package__)
        .joinpath("model_catalog.json")
        .read_text(encoding="utf-8")
    )
    models, providers, meta, outputs = _validate_catalog_payload_with_outputs(
        json.loads(raw_text)
    )
    _BUNDLED_SNAPSHOT = CatalogSnapshot(
        models=models,
        providers=providers,
        output_modalities=outputs,
        provenance=CatalogProvenance(
            source="bundled",
            generated_at=meta["generatedAt"],
            upstream_sha256=meta["upstreamSha256"],
            source_url=meta["sourceUrl"],
            etag=meta["etag"],
            cache_path=None,
            overrides_path=None,
            model_count=len(models),
            provider_count=len(providers),
            override_count=0,
            fallback_reason=None,
        ),
    )
    return _BUNDLED_SNAPSHOT


def load_catalog_snapshot(
    *,
    cache_path: str | Path | None = None,
    overrides_path: str | Path | None = None,
    min_models: int = MIN_VALID_MODELS,
    min_providers: int = MIN_VALID_PROVIDERS,
) -> CatalogSnapshot:
    """Load the active catalog snapshot using the 3-tier resolution policy.

    Priority (highest to lowest):
    1. Local overrides (``overrides_path`` / ``STEERABLE_MODEL_CATALOG_OVERRIDES_PATH``)
    2. Synced cache (``cache_path`` / ``STEERABLE_MODEL_CATALOG_CACHE_PATH``) —
       accepted only when schema-valid AND ``generatedAt >= bundled.generatedAt``
    3. Bundled package snapshot
    """
    bundled = load_bundled_catalog()
    resolved_cache = (
        Path(cache_path)
        if cache_path is not None
        else (
            Path(os.environ["STEERABLE_MODEL_CATALOG_CACHE_PATH"])
            if os.environ.get("STEERABLE_MODEL_CATALOG_CACHE_PATH")
            else None
        )
    )
    resolved_overrides = (
        Path(overrides_path)
        if overrides_path is not None
        else (
            Path(os.environ["STEERABLE_MODEL_CATALOG_OVERRIDES_PATH"])
            if os.environ.get("STEERABLE_MODEL_CATALOG_OVERRIDES_PATH")
            else None
        )
    )

    models = dict(bundled.models)
    providers = dict(bundled.providers)
    output_modalities = dict(bundled.output_modalities)
    source: Literal["bundled", "cache"] = "bundled"
    generated_at = bundled.provenance.generated_at
    upstream_sha256 = bundled.provenance.upstream_sha256
    source_url = bundled.provenance.source_url
    etag = bundled.provenance.etag
    fallback_reason: str | None = None

    if resolved_cache is not None:
        if not resolved_cache.exists():
            fallback_reason = "cache_missing"
        else:
            try:
                raw_cache = json.loads(resolved_cache.read_text(encoding="utf-8"))
                (
                    cache_models,
                    cache_providers,
                    cache_meta,
                    cache_outputs,
                ) = _validate_catalog_payload_with_outputs(
                    raw_cache,
                    min_models=min_models,
                    min_providers=min_providers,
                )
            except (OSError, json.JSONDecodeError, ValueError) as exc:
                _log.warning(
                    "ignoring invalid model catalog cache %s: %s", resolved_cache, exc
                )
                fallback_reason = "cache_invalid"
            else:
                bundled_ts = parse_iso_timestamp(bundled.provenance.generated_at)
                cache_ts = parse_iso_timestamp(cache_meta["generatedAt"])
                if bundled_ts is not None and (cache_ts is None or cache_ts < bundled_ts):
                    _log.info(
                        "ignoring model catalog cache %s (%s) older than bundled (%s)",
                        resolved_cache,
                        cache_meta["generatedAt"],
                        bundled.provenance.generated_at,
                    )
                    fallback_reason = "cache_older_than_bundled"
                else:
                    models = cache_models
                    providers = cache_providers
                    output_modalities = cache_outputs
                    source = "cache"
                    generated_at = cache_meta["generatedAt"]
                    upstream_sha256 = cache_meta["upstreamSha256"]
                    source_url = cache_meta["sourceUrl"]
                    etag = cache_meta["etag"]

    override_count = 0
    applied_overrides_path: str | None = None
    if resolved_overrides is not None and resolved_overrides.exists():
        applied_overrides_path = str(resolved_overrides)
        override_count = _apply_local_overrides(
            models, providers, output_modalities, resolved_overrides
        )

    return CatalogSnapshot(
        models=models,
        providers=providers,
        output_modalities=output_modalities,
        provenance=CatalogProvenance(
            source=source,
            generated_at=generated_at,
            upstream_sha256=upstream_sha256,
            source_url=source_url,
            etag=etag,
            cache_path=str(resolved_cache) if resolved_cache is not None else None,
            overrides_path=applied_overrides_path,
            model_count=len(models),
            provider_count=len(providers),
            override_count=override_count,
            fallback_reason=fallback_reason,
        ),
    )


# Backward-compatible module-level exports backed by the bundled baseline.
_initial = load_bundled_catalog()
GENERATED_AT: str = _initial.provenance.generated_at
UPSTREAM_SHA256: str = _initial.provenance.upstream_sha256
MODEL_ENTRIES: dict[str, ModelRow] = dict(_initial.models)
PROVIDER_ENTRIES: dict[str, ProviderRow] = dict(_initial.providers)
