"""Phase 29 (R2 / R5): three-tier model catalog loading, anti-downgrade, and hot reload."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from steerable_agent_runtime.gateway_catalog import (
    _cache as gateway_cache,
    GatewayListing,
    GatewayModel,
)
from steerable_agent_runtime.model_catalog import (
    SCHEMA_VERSION,
    load_bundled_catalog,
)
from steerable_agent_runtime.model_resolve import (
    get_catalog_provenance,
    reload_model_catalog,
    resolve_in_catalog,
    resolve_leaf_cross_provider,
)


def _sample_cache_payload(
    *,
    generated_at: str,
    extra_models: dict | None = None,
    schema_version: int = SCHEMA_VERSION,
) -> dict:
    models = {
        "acme/next-gen-9": [
            512_000,
            ["image", "text"],
            "openai",
            ["low", "medium", "high"],
        ],
        "anthropic/claude-sonnet-5-5": [
            1_000_000,
            ["image", "pdf", "text"],
            "anthropic",
            ["low", "medium", "high", "xhigh", "max"],
        ],
    }
    if extra_models:
        models.update(extra_models)
    return {
        "schemaVersion": schema_version,
        "generatedAt": generated_at,
        "upstreamSha256": "a" * 64,
        "sourceUrl": "https://mirror.example/models.json",
        "etag": '"v42"',
        "models": models,
        "providers": {
            "acme": ["https://api.acme.example/v1", ["ACME_API_KEY"]],
            "anthropic": [None, ["ANTHROPIC_API_KEY"]],
        },
    }


@pytest.fixture(autouse=True)
def _restore_bundled_catalog(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("STEERABLE_MODEL_CATALOG_CACHE_PATH", raising=False)
    monkeypatch.delenv("STEERABLE_MODEL_CATALOG_OVERRIDES_PATH", raising=False)
    reload_model_catalog()
    yield
    monkeypatch.delenv("STEERABLE_MODEL_CATALOG_CACHE_PATH", raising=False)
    monkeypatch.delenv("STEERABLE_MODEL_CATALOG_OVERRIDES_PATH", raising=False)
    reload_model_catalog()


def test_newer_valid_cache_replaces_bundled_and_clears_gateway_cache(
    tmp_path: Path,
) -> None:
    cache_file = tmp_path / "model-catalog.json"
    cache_file.write_text(
        json.dumps(_sample_cache_payload(generated_at="2099-01-01T00:00:00+00:00")),
        encoding="utf-8",
    )
    gateway_cache["https://example.invalid/v1"] = (
        0.0,
        GatewayListing(
            entries=(
                GatewayModel(
                    id="next-gen-9",
                    name="next-gen-9",
                    context_window=None,
                    max_output_tokens=None,
                    input_modalities=(),
                    prompt_price_per_mtok=None,
                    completion_price_per_mtok=None,
                    supported_parameters=(),
                ),
            ),
            fetched_at=0.0,
            stale=False,
        ),
    )

    prov = reload_model_catalog(cache_path=cache_file, min_models=2, min_providers=2)
    assert prov.source == "cache"
    assert prov.etag == '"v42"'
    assert prov.model_count == 2
    assert prov.fallback_reason is None
    assert gateway_cache == {}

    hit = resolve_in_catalog("acme", "next-gen-9")
    assert hit is not None
    assert hit.context_window == 512_000
    assert hit.reasoning_levels == ("low", "medium", "high")

    leaf = resolve_leaf_cross_provider("private-gw/next-gen-9")
    assert leaf is not None
    assert leaf.key == "acme/next-gen-9"


def test_older_cache_rejected_by_anti_downgrade_guard(tmp_path: Path) -> None:
    cache_file = tmp_path / "old-catalog.json"
    cache_file.write_text(
        json.dumps(_sample_cache_payload(generated_at="2020-01-01T00:00:00+00:00")),
        encoding="utf-8",
    )

    prov = reload_model_catalog(cache_path=cache_file, min_models=2, min_providers=2)
    assert prov.source == "bundled"
    assert prov.fallback_reason == "cache_older_than_bundled"
    assert prov.model_count == load_bundled_catalog().provenance.model_count
    assert resolve_in_catalog("acme", "next-gen-9") is None


@pytest.mark.parametrize(
    "content",
    [
        "{not json",
        json.dumps({"schemaVersion": 99, "generatedAt": "2099-01-01T00:00:00Z"}),
        json.dumps(
            {
                "schemaVersion": 1,
                "generatedAt": "2099-01-01T00:00:00Z",
                "upstreamSha256": "b" * 64,
                "models": {},
                "providers": {},
            }
        ),
    ],
)
def test_invalid_or_empty_cache_falls_back_to_bundled(
    tmp_path: Path, content: str
) -> None:
    cache_file = tmp_path / "bad-catalog.json"
    cache_file.write_text(content, encoding="utf-8")

    prov = reload_model_catalog(cache_path=cache_file)
    assert prov.source == "bundled"
    assert prov.fallback_reason == "cache_invalid"
    assert get_catalog_provenance().source == "bundled"


def test_local_overrides_alias_of_and_explicit_entries(tmp_path: Path) -> None:
    overrides_file = tmp_path / "model-catalog-overrides.json"
    overrides_file.write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "models": {
                    "corp-gw/claude-prod": {
                        "aliasOf": "anthropic/claude-sonnet-5-5",
                    },
                    "local/my-finetune-32b": {
                        "contextWindow": 131_072,
                        "modalities": ["text", "image"],
                        "toolFormat": "openai",
                        "reasoningLevels": ["high", "low"],
                    },
                    "corp-gw/dangling-alias": {
                        "aliasOf": "no-such-provider/no-such-model",
                    },
                },
            }
        ),
        encoding="utf-8",
    )

    prov = reload_model_catalog(overrides_path=overrides_file)
    assert prov.source == "bundled"
    assert prov.override_count == 2

    aliased = resolve_in_catalog("corp-gw", "claude-prod")
    assert aliased is not None
    assert aliased.context_window == 1_000_000
    assert "image" in aliased.input_modalities
    assert "max" in aliased.reasoning_levels

    leaf = resolve_leaf_cross_provider("any-prefix/claude-prod")
    assert leaf is not None
    assert leaf.key == "corp-gw/claude-prod"

    custom = resolve_in_catalog("local", "my-finetune-32b")
    assert custom is not None
    assert custom.context_window == 131_072
    assert custom.reasoning_levels == ("low", "high")
    assert resolve_in_catalog("corp-gw", "dangling-alias") is None
