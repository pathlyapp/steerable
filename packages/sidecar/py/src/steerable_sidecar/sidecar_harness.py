"""Default harness spec assembly, loop config builder, and turn-tree spend helpers."""

from __future__ import annotations

import importlib.util
import math
import os
import sys
from functools import lru_cache
from pathlib import Path
from typing import Any

from steerable_agent_harness import DEFAULT_CACHED_TOKEN_WEIGHT, BudgetLimit
from steerable_agent_runtime import (
    CoreLoop,
    LoopConfig,
    LoopHooks,
    TreeSpend,
    is_large_window,
    resolve_compaction_policy,
)

from .loop_limits import UNLIMITED_LOOP_LIMIT, resolve_loop_limits

_DEFAULT_HARNESS_SPEC_PATH = (
    Path(importlib.util.find_spec("steerable_agent_runtime").origin).resolve().parent
    / "default.harness.json"
)


@lru_cache(maxsize=1)
def _default_harness_spec():
    """Load the bundled default spec once per process."""
    from steerable_agent_runtime.harness_spec import load_harness_spec

    return load_harness_spec(_DEFAULT_HARNESS_SPEC_PATH)


def _resolve_default_harness_spec():
    sidecar_mod = sys.modules.get("steerable_sidecar.sidecar")
    fn = getattr(sidecar_mod, "_default_harness_spec", _default_harness_spec)
    return fn()


def _summarizer_for(provider: Any) -> Any | None:
    """Wire the turn's provider as the compaction summarizer."""
    flag = os.environ.get("STEERABLE_SIDECAR_SUMMARIZER", "1").strip().lower()
    if flag in {"0", "false", "no", "off"}:
        return None
    return provider


def _retry_params_from_env() -> dict[str, int]:
    """STEERABLE_RETRY_* deployment overrides for the spec's simple retry."""
    params: dict[str, int] = {}
    for env_name, param in (
        ("STEERABLE_RETRY_MAX_ATTEMPTS", "max_attempts"),
        ("STEERABLE_RETRY_BASE_DELAY_MS", "base_delay_ms"),
        ("STEERABLE_RETRY_MAX_DELAY_MS", "max_delay_ms"),
        ("STEERABLE_RETRY_TRANSPORT_ATTEMPTS", "transport_max_attempts"),
        ("STEERABLE_RETRY_TRANSPORT_BASE_DELAY_MS", "transport_base_delay_ms"),
        ("STEERABLE_RETRY_TRANSPORT_MAX_DELAY_MS", "transport_max_delay_ms"),
        ("STEERABLE_RETRY_TRANSPORT_DEADLINE_MS", "transport_deadline_ms"),
    ):
        raw = os.environ.get(env_name, "").strip()
        if not raw:
            continue
        try:
            value = int(raw)
        except ValueError:
            continue
        if value > 0:
            params[param] = value
    return params


def _spill_directory() -> str:
    """Stable per-host spill dir, overridable with STEERABLE_SPILL_DIR."""
    import tempfile

    override = os.environ.get("STEERABLE_SPILL_DIR")
    if override:
        return override
    try:
        base = tempfile.gettempdir()
    except FileNotFoundError:
        base = os.path.join(Path.home(), ".steerable")
    return os.path.join(base, "steerable-spill")


def _assemble_default_harness(
    params: dict[str, Any], summarizer: Any | None = None
) -> Any:
    """Assemble the bundled ``default.harness.yaml`` into the loop's seams."""
    from dataclasses import replace

    from steerable_agent_runtime.harness_spec import assemble_harness
    from steerable_agent_runtime.tokens import (
        resolve_context_window,
        resolve_max_request_bytes,
    )

    max_ctx = resolve_context_window(
        params.get("model"),
        explicit=int(params.get("maxContextTokens") or 0) or None,
        provider=params.get("provider"),
        base_url=params.get("baseUrl"),
    )
    max_req_bytes = resolve_max_request_bytes(
        int(params.get("maxRequestBytes") or 0) or None
    )
    spec = _resolve_default_harness_spec()
    flag = os.environ.get("STEERABLE_SIDECAR_SPILL", "1").strip().lower()
    if flag in {"0", "false", "no", "off"}:
        spec = replace(spec, context=[c for c in spec.context if c.impl != "spill"])
    retry_params = _retry_params_from_env()
    if retry_params:
        spec = replace(
            spec,
            retry=[
                replace(c, params={**c.params, **retry_params})
                if c.impl == "simple"
                else c
                for c in spec.retry
            ],
        )
    model = params.get("model")
    policy = resolve_compaction_policy(model=model, max_context_tokens=max_ctx)
    large = is_large_window(max_ctx)
    return assemble_harness(
        spec,
        provider=summarizer,
        runtime_params={
            "pressure_compaction": {
                "max_context_tokens": max_ctx,
                "max_request_bytes": max_req_bytes,
                "model": model,
                **policy.as_params(),
            },
            "informed_backtrack": {
                "max_context_tokens": max_ctx,
                "max_request_bytes": max_req_bytes,
                "model": model,
                **policy.as_params(),
            },
            "spill": {
                "directory": _spill_directory(),
                "max_inline_bytes": 100_000 if large else 16_000,
                "preview_bytes": 8_000 if large else 2_000,
            },
        },
    )


def _default_loop_hooks(
    params: dict[str, Any], summarizer: Any | None = None
) -> LoopHooks:
    """The default harness's hook chain."""
    return _assemble_default_harness(params, summarizer).hooks


def _tree_report_of(spend: TreeSpend) -> dict[str, Any]:
    """The whole tree's spend as the wire object ``stream.done`` carries."""
    report = spend.report()
    return {"spent": report.spent, "byAgent": dict(report.by_agent)}


async def _deliver_to_loop(loop: CoreLoop, message: str) -> str:
    """Deliver a peer message to the turn's own parent loop."""
    loop.steer(message)
    return "steered"


def _tree_spend() -> TreeSpend:
    """One accounting object for the turn tree's spend."""
    return TreeSpend()


def _build_loop_config(params: dict[str, Any]) -> LoopConfig:
    resolved = resolve_loop_limits(
        _resolve_default_harness_spec().loop,
        max_rounds=(
            int(params["maxRounds"]) if params.get("maxRounds") is not None else None
        ),
        max_tool_errors=(
            int(params["maxToolErrors"])
            if params.get("maxToolErrors") is not None
            else None
        ),
    )
    max_rounds = resolved.max_rounds
    max_tool_errors = resolved.max_tool_errors
    budget = None
    if (budget_tokens := params.get("budgetTokens")) is not None:
        budget = BudgetLimit(
            max_tokens=int(budget_tokens),
            max_steps=max_rounds,
            max_tool_calls=int(params.get("budgetMaxToolCalls", 10_000)),
        )
    else:
        from steerable_agent_runtime.tokens import resolve_context_window

        if max_rounds >= UNLIMITED_LOOP_LIMIT:
            budget = None
        else:
            window = resolve_context_window(
                params.get("model"),
                explicit=int(params.get("maxContextTokens") or 0) or None,
                provider=params.get("provider"),
                base_url=params.get("baseUrl"),
            )
            budget = BudgetLimit(
                max_tokens=max(
                    2 * window,
                    math.floor(max_rounds * window * DEFAULT_CACHED_TOKEN_WEIGHT),
                ),
                max_steps=max_rounds,
                max_tool_calls=10_000,
            )
    return LoopConfig(
        max_rounds=max_rounds,
        max_tool_errors=max_tool_errors,
        budget=budget,
        tool_dedup=resolved.tool_dedup,
        temperature=(
            float(params["temperature"])
            if params.get("temperature") is not None
            else None
        ),
        max_tokens=(
            int(params["maxTokens"]) if params.get("maxTokens") is not None else None
        ),
        soft_timeout_ms=(
            int(params["softTimeoutMs"])
            if params.get("softTimeoutMs") is not None
            else None
        ),
        **(
            {"tool_timeout_ms": int(params["toolTimeoutMs"])}
            if params.get("toolTimeoutMs") is not None
            else {}
        ),
        **(
            {"steer_mode": params["steerMode"]}
            if params.get("steerMode") in ("boundary", "interrupt")
            else {}
        ),
    )
