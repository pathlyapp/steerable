#!/usr/bin/env python3
"""Generate the built-in model catalog JSON from models.dev (W5.1 / Phase 29).

Fetches ``https://models.dev/api.json`` (or reads a cached copy via
``--input``), applies our correction overlay, and writes normalized
``catalog_v1`` JSON to:

- ``packages/agent-runtime/py/src/steerable_agent_runtime/model_catalog.json``
- ``../keel/packages/agent-runtime/rs/src/model_catalog.json`` (when the sibling
  ``keel`` checkout exists and ``--no-keel`` is not passed)

Design notes:

- Build-time baseline, checked in, auditable: every build ships a complete
  offline snapshot pinning the fetch timestamp and upstream SHA-256.
- Runtime background sync (Node host) writes the exact same ``catalog_v1``
  schema to the user cache directory so Python and Rust runtimes reload one
  shared format without drift.
- The overlay (``scripts/model_catalog_overlay.json``) is corrections only:
  every entry must reference a model present in the upstream snapshot —
  a dangling correction fails generation loudly instead of rotting into
  dead code.
- ``--check`` validates that checked-in artifacts match fresh generation
  (or ``--check-sync`` validates offline parity between ``steerable`` and
  ``keel``).

models.dev data is MIT licensed (Copyright (c) 2025 models.dev).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUTPUT = (
    ROOT
    / "packages"
    / "agent-runtime"
    / "py"
    / "src"
    / "steerable_agent_runtime"
    / "model_catalog.json"
)
DEFAULT_KEEL_OUTPUT = (
    ROOT.parent
    / "keel"
    / "packages"
    / "agent-runtime"
    / "rs"
    / "src"
    / "model_catalog.json"
)
DEFAULT_OVERLAY = ROOT / "scripts" / "model_catalog_overlay.json"
UPSTREAM_URL = "https://models.dev/api.json"
SCHEMA_VERSION = 2

#: Keep in sync with ``model_info.REASONING_EFFORT_ORDER`` — the catalog
#: stores levels in this canonical order so the resolver can clamp by index.
REASONING_EFFORT_ORDER = ("minimal", "low", "medium", "high", "xhigh", "max")

TOOL_FORMAT_OPENAI = "openai"
TOOL_FORMAT_ANTHROPIC = "anthropic"
TOOL_FORMAT_NONE = "none"

#: Overlay fields recognized per model entry. Unknown fields fail generation
#: — a typo must not silently produce a no-op correction.
_OVERLAY_FIELDS = frozenset(
    {
        "context_window",
        "modalities",
        "output_modalities",
        "tool_format",
        "reasoning_levels",
        "remove",
        "reason",
    }
)

_LICENSE_SUMMARY = (
    "MIT — derived from https://github.com/anomalyco/models.dev "
    "(Copyright (c) 2025 models.dev)"
)


def _tool_format(provider_npm: str | None, tool_call: bool) -> str:
    """Derive the wire format from the provider's AI SDK package."""
    if not tool_call:
        return TOOL_FORMAT_NONE
    if provider_npm == "@ai-sdk/anthropic":
        return TOOL_FORMAT_ANTHROPIC
    return TOOL_FORMAT_OPENAI


def _reasoning_levels(model: dict) -> tuple[str, ...]:
    """Intersect upstream reasoning options with our canonical ordering."""
    if not model.get("reasoning"):
        return ()
    values: set[str] = set()
    for option in model.get("reasoning_options") or []:
        if isinstance(option, dict) and option.get("type") == "effort":
            values.update(str(v) for v in option.get("values") or [])
    return tuple(lv for lv in REASONING_EFFORT_ORDER if lv in values)


def build_entries(
    upstream: dict,
) -> tuple[dict[str, tuple], dict[str, tuple], int]:
    """Project the upstream snapshot into catalog rows.

    Returns ``(model_entries, provider_entries, skipped)``. Models without a
    positive integer context limit or non-empty input modalities are skipped.
    """
    models: dict[str, tuple] = {}
    providers: dict[str, tuple] = {}
    skipped = 0
    for provider_id in sorted(upstream):
        provider = upstream[provider_id]
        if not isinstance(provider, dict):
            continue
        providers[provider_id] = (
            provider.get("api"),
            tuple(sorted(str(e) for e in provider.get("env") or [])),
        )
        npm = provider.get("npm")
        for model_id in sorted(provider.get("models") or {}):
            model = provider["models"][model_id]
            if not isinstance(model, dict):
                continue
            limit = model.get("limit") or {}
            raw_context = limit.get("context")
            output_modalities = tuple(
                sorted(
                    str(m)
                    for m in (model.get("modalities") or {}).get("output") or []
                    if isinstance(m, str) and m
                )
            ) or ("text",)
            has_non_text_output = any(m != "text" for m in output_modalities)
            if isinstance(raw_context, bool) or not isinstance(raw_context, int):
                context = 0 if has_non_text_output else -1
            else:
                context = raw_context
            if context < 0 or (context == 0 and not has_non_text_output):
                skipped += 1
                continue
            modalities = tuple(
                sorted(
                    str(m)
                    for m in (model.get("modalities") or {}).get("input") or []
                    if isinstance(m, str) and m
                )
            )
            if not modalities:
                skipped += 1
                continue
            models[f"{provider_id}/{model_id}"] = (
                context,
                modalities,
                _tool_format(npm, bool(model.get("tool_call"))),
                _reasoning_levels(model),
                output_modalities,
            )
    return models, providers, skipped


def apply_overlay(models: dict[str, tuple], overlay: dict) -> int:
    """Apply correction entries; fail loud on dangling or unknown fields."""
    overrides = overlay.get("models") or {}
    if not isinstance(overrides, dict):
        raise ValueError("overlay 'models' must be an object")
    applied = 0
    for key, patch in sorted(overrides.items()):
        if not isinstance(patch, dict):
            raise ValueError(f"overlay entry {key!r} must be an object")
        unknown = set(patch) - _OVERLAY_FIELDS
        if unknown:
            raise ValueError(
                f"overlay entry {key!r} has unknown fields: {sorted(unknown)}"
            )
        if key not in models:
            raise ValueError(
                f"overlay entry {key!r} references a model absent from the "
                "upstream snapshot — remove or refresh the correction"
            )
        if patch.get("remove"):
            del models[key]
            applied += 1
            continue
        context, modalities, tool_format, reasoning, output_modalities = models[key]
        if "context_window" in patch:
            context = int(patch["context_window"])
        if "modalities" in patch:
            modalities = tuple(sorted(str(m) for m in patch["modalities"]))
        if "output_modalities" in patch:
            output_modalities = tuple(sorted(str(m) for m in patch["output_modalities"])) or ("text",)
        if "tool_format" in patch:
            tool_format = str(patch["tool_format"])
        if "reasoning_levels" in patch:
            requested = [str(lv) for lv in patch["reasoning_levels"]]
            bad = [lv for lv in requested if lv not in REASONING_EFFORT_ORDER]
            if bad:
                raise ValueError(
                    f"overlay entry {key!r} has unknown reasoning levels: {bad}"
                )
            reasoning = tuple(
                lv for lv in REASONING_EFFORT_ORDER if lv in set(requested)
            )
        models[key] = (context, modalities, tool_format, reasoning, output_modalities)
        applied += 1
    return applied


def render_payload(
    models: dict[str, tuple],
    providers: dict[str, tuple],
    *,
    fetched_at: str,
    upstream_sha256: str,
    source_url: str = UPSTREAM_URL,
    etag: str | None = None,
) -> dict:
    """Build the canonical ``catalog_v2`` JSON object."""
    return {
        "schemaVersion": SCHEMA_VERSION,
        "generatedAt": fetched_at,
        "upstreamSha256": upstream_sha256,
        "sourceUrl": source_url,
        "etag": etag,
        "license": _LICENSE_SUMMARY,
        "models": {
            key: [
                context,
                list(modalities),
                tool_format,
                list(reasoning),
                list(output_modalities),
            ]
            for key, (
                context,
                modalities,
                tool_format,
                reasoning,
                output_modalities,
            ) in sorted(models.items())
        },
        "providers": {
            key: [api, list(env)] for key, (api, env) in sorted(providers.items())
        },
    }


def render(
    models: dict[str, tuple],
    providers: dict[str, tuple],
    *,
    fetched_at: str,
    upstream_sha256: str,
    skipped: int = 0,
    overlay_applied: int = 0,
    source_url: str = UPSTREAM_URL,
    etag: str | None = None,
) -> str:
    """Render the canonical compact ``catalog_v1`` JSON artifact."""
    del skipped, overlay_applied  # kept in signature for caller compatibility
    payload = render_payload(
        models,
        providers,
        fetched_at=fetched_at,
        upstream_sha256=upstream_sha256,
        source_url=source_url,
        etag=etag,
    )
    return (
        json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        + "\n"
    )


def _structural_equal(a_text: str, b_text: str) -> bool:
    """Compare two catalog JSON blobs ignoring volatile ``generatedAt``/``etag``."""
    try:
        a = json.loads(a_text)
        b = json.loads(b_text)
    except json.JSONDecodeError:
        return False
    if not isinstance(a, dict) or not isinstance(b, dict):
        return False
    keys = ("schemaVersion", "upstreamSha256", "models", "providers")
    return all(a.get(k) == b.get(k) for k in keys)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--input",
        help="read a cached api.json instead of fetching (offline/reproducible)",
    )
    parser.add_argument("--output", default=str(DEFAULT_OUTPUT))
    parser.add_argument(
        "--keel-output",
        default=str(DEFAULT_KEEL_OUTPUT),
        help="path to sibling keel model_catalog.json (synced when parent exists)",
    )
    parser.add_argument(
        "--no-keel",
        action="store_true",
        help="skip syncing sibling keel model_catalog.json",
    )
    parser.add_argument("--overlay", default=str(DEFAULT_OVERLAY))
    parser.add_argument(
        "--check",
        action="store_true",
        help="fail if the checked-in artifact differs from a fresh generation",
    )
    parser.add_argument(
        "--check-sync",
        action="store_true",
        help="offline check that steerable and keel model_catalog.json are identical",
    )
    args = parser.parse_args(argv)

    output = Path(args.output)
    keel_output = Path(args.keel_output)

    if args.check_sync:
        if not output.exists():
            print(f"missing steerable catalog: {output}", file=sys.stderr)
            return 1
        if not args.no_keel and keel_output.parent.exists():
            if not keel_output.exists():
                print(f"missing keel catalog: {keel_output}", file=sys.stderr)
                return 1
            if output.read_text(encoding="utf-8") != keel_output.read_text(
                encoding="utf-8"
            ):
                print(
                    f"catalog drift between {output} and {keel_output} "
                    "(run scripts/generate_rust_model_catalog.py)",
                    file=sys.stderr,
                )
                return 1
        print(f"catalog in sync: {output}")
        return 0

    etag: str | None = None
    if args.input:
        raw = Path(args.input).read_bytes()
        fetched_at = datetime.fromtimestamp(
            Path(args.input).stat().st_mtime, tz=timezone.utc
        ).isoformat()
    else:
        # models.dev sits behind Cloudflare, which 403s urllib's default
        # User-Agent; identify as the repo's generator instead.
        request = urllib.request.Request(
            UPSTREAM_URL,
            headers={"User-Agent": "steerable-model-catalog-generator"},
        )
        with urllib.request.urlopen(request, timeout=60) as resp:
            raw = resp.read()
            etag = resp.headers.get("ETag")
        fetched_at = datetime.now(tz=timezone.utc).isoformat()
    upstream = json.loads(raw)
    if not isinstance(upstream, dict):
        print("upstream api.json is not an object", file=sys.stderr)
        return 1
    digest = hashlib.sha256(raw).hexdigest()

    overlay_path = Path(args.overlay)
    overlay = (
        json.loads(overlay_path.read_text(encoding="utf-8"))
        if overlay_path.exists()
        else {}
    )

    models, providers, skipped = build_entries(upstream)
    try:
        applied = apply_overlay(models, overlay)
    except ValueError as exc:
        print(f"overlay error: {exc}", file=sys.stderr)
        return 1

    artifact = render(
        models,
        providers,
        fetched_at=fetched_at,
        upstream_sha256=digest,
        skipped=skipped,
        overlay_applied=applied,
        source_url=UPSTREAM_URL,
        etag=etag,
    )

    if args.check:
        existing = output.read_text(encoding="utf-8") if output.exists() else ""
        if not _structural_equal(existing, artifact):
            print(
                f"catalog drift: {output} differs from a fresh generation "
                "(re-run scripts/generate_model_catalog.py)",
                file=sys.stderr,
            )
            return 1
        if not args.no_keel and keel_output.parent.exists():
            keel_existing = (
                keel_output.read_text(encoding="utf-8") if keel_output.exists() else ""
            )
            if keel_existing != existing:
                print(
                    f"catalog drift: {keel_output} differs from {output}",
                    file=sys.stderr,
                )
                return 1
        print(f"catalog up to date: {output}")
        return 0

    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(artifact, encoding="utf-8")
    msg = (
        f"wrote {output}: {len(models)} models, {len(providers)} providers, "
        f"{skipped} skipped, {applied} overlay corrections"
    )
    if not args.no_keel and keel_output.parent.exists():
        keel_output.parent.mkdir(parents=True, exist_ok=True)
        keel_output.write_text(artifact, encoding="utf-8")
        msg += f" (synced {keel_output})"
    print(msg)
    return 0


if __name__ == "__main__":
    sys.exit(main())
