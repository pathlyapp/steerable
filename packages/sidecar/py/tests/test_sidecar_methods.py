"""Direct unit tests for the JSON-RPC method handlers (no real stdio)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from steerable_sidecar import Sidecar
from steerable_sidecar.sidecar import PROTOCOL_VERSION, SIDECAR_VERSION


@pytest.fixture
def sidecar() -> Sidecar:
    return Sidecar()


async def _call(sidecar: Sidecar, method: str, params: dict | None = None, request_id: int = 1):
    raw = json.dumps({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params})
    return await sidecar.server.handle_frame(raw)


async def test_system_ping_returns_health(sidecar: Sidecar) -> None:
    response = await _call(sidecar, "system.ping")
    assert response["result"]["version"] == SIDECAR_VERSION
    assert response["result"]["protocolVersion"] == PROTOCOL_VERSION
    assert response["result"]["loadedTools"] == 0


async def test_session_create_then_resume(sidecar: Sidecar) -> None:
    create = await _call(
        sidecar,
        "agent.session.create",
        {"chatId": "chat-1", "userId": "user-1"},
    )
    session_id = create["result"]["sessionId"]
    resume = await _call(sidecar, "agent.session.resume", {"sessionId": session_id})
    assert resume["result"]["sessionId"] == session_id
    assert resume["result"]["chatId"] == "chat-1"


async def test_session_list_filters_by_user(sidecar: Sidecar) -> None:
    await _call(sidecar, "agent.session.create", {"chatId": "c1", "userId": "u1"})
    await _call(sidecar, "agent.session.create", {"chatId": "c2", "userId": "u2"})
    listed = await _call(sidecar, "agent.session.list", {"userId": "u1"})
    assert len(listed["result"]) == 1
    assert listed["result"][0]["userId"] == "u1"


async def test_tool_invoke_runs_registered_handler(sidecar: Sidecar) -> None:
    async def echo(value: str = "default") -> dict:
        return {"echoed": value}

    sidecar.tools.register(echo)
    response = await _call(
        sidecar,
        "tool.invoke",
        {"name": "echo", "arguments": {"value": "hi"}},
    )
    assert response["result"]["success"] is True
    assert response["result"]["data"]["value"] == {"echoed": "hi"}


async def test_tool_invoke_missing_tool_returns_failure() -> None:
    sidecar = Sidecar()
    response = await _call(
        sidecar,
        "tool.invoke",
        {"name": "missing"},
    )
    # Unknown tool is reported as ToolResult success=False, not as JSON-RPC error.
    assert response["result"]["success"] is False


async def test_tool_invoke_destructive_requires_consent() -> None:
    sidecar = Sidecar()

    async def delete_thing() -> None:
        return None

    sidecar.tools.register(delete_thing)
    denied = await _call(sidecar, "tool.invoke", {"name": "delete_thing"})
    assert denied["error"]["kind"] == "policy_denied"
    granted = await _call(
        sidecar,
        "tool.invoke",
        {"name": "delete_thing", "consentGranted": True},
    )
    assert granted["result"]["success"] is True


async def test_unknown_method_returns_not_found(sidecar: Sidecar) -> None:
    response = await _call(sidecar, "agent.nope")
    assert response["error"]["kind"] == "method_not_found"


async def test_invalid_params_object_returns_invalid_params(sidecar: Sidecar) -> None:
    response = await _call(sidecar, "agent.session.create", None)
    assert response["error"]["kind"] == "invalid_params"


async def test_resume_unknown_session_returns_invalid_request(sidecar: Sidecar) -> None:
    response = await _call(sidecar, "agent.session.resume", {"sessionId": "nope"})
    assert response["error"]["kind"] == "invalid_request"


async def test_config_get_set_round_trip(sidecar: Sidecar) -> None:
    initial = await _call(sidecar, "config.get")
    assert initial["result"]["logLevel"] == "INFO"
    await _call(sidecar, "config.set", {"logLevel": "DEBUG"})
    after = await _call(sidecar, "config.get")
    assert after["result"]["logLevel"] == "DEBUG"


async def test_config_get_merged_previews_layered_config(
    sidecar: Sidecar, tmp_path, monkeypatch
) -> None:
    """``config.get {merged:true}`` reports each key's value and source."""
    import json as _json

    from steerable_agent_runtime import config as config_mod

    cfg = tmp_path / "config.json"
    cfg.write_text(_json.dumps({"log_level": "DEBUG"}), encoding="utf-8")
    monkeypatch.setattr(config_mod, "DEFAULT_CONFIG_PATH", cfg)
    monkeypatch.setenv("STEERABLE_GRACE_PERIOD_SECONDS", "9")

    response = await _call(sidecar, "config.get", {"merged": True})
    merged = response["result"]["merged"]
    assert merged["log_level"] == {"value": "DEBUG", "source": "file"}
    # Schema enforcement: env strings coerce to the declared default's type.
    assert merged["grace_period_seconds"] == {"value": 9.0, "source": "env"}
    assert merged["storage_path"]["source"] == "default"


async def test_compat_describe_serves_the_framework_flag_vocabulary(
    sidecar: Sidecar,
) -> None:
    # The host settings UI renders from this payload; every wire key must
    # round-trip through OpenAICompatFlags.from_dict (unknown keys fail
    # loud there, so a describe/from_dict skew cannot pass silently).
    from steerable_agent_runtime.llm import OpenAICompatFlags

    response = await _call(sidecar, "compat.describe")
    flags = response["result"]["flags"]
    assert {f["key"] for f in flags} == {
        "supportsUsageInStreaming",
        "maxTokensField",
        "supportsReasoningEffort",
        "supportsTemperature",
        "reasoningDeltaFields",
        "reasoningEchoField",
        "supportsForcedToolChoice",
        "supportsPromptCacheKey",
        "echoEmptyReasoningForToolCalls",
        "cachedTokensFields",
    }
    for f in flags:
        assert f["kind"] in ("bool", "string", "string-list") or f["kind"].startswith("enum:")
        # Every described key builds flags without raising.
        value = (
            f["default"]
            if f["kind"] != "string-list"
            else list(f["default"])
        )
        OpenAICompatFlags.from_dict({f["key"]: value})


async def test_presets_describe_serves_the_framework_table(
    sidecar: Sidecar,
) -> None:
    # The host settings UI renders its preset picker from this payload;
    # every row must round-trip through ProviderPreset.from_dict (unknown
    # keys fail loud there, so a describe/from_dict skew cannot pass).
    from steerable_agent_runtime.llm import PROVIDER_PRESETS, ProviderPreset

    response = await _call(sidecar, "presets.describe")
    presets = response["result"]["presets"]
    assert len(presets) == len(PROVIDER_PRESETS)
    for row in presets:
        assert row["host"] or row["modelPrefix"]
        ProviderPreset.from_dict(
            {k: v for k, v in row.items() if k not in ("host", "modelPrefix") and v is not None}
        )


async def test_presets_resolve_reports_the_auto_match(sidecar: Sidecar) -> None:
    response = await _call(
        sidecar,
        "presets.resolve",
        {"baseUrl": "https://api.deepseek.com/v1", "model": "deepseek-chat"},
    )
    assert response["result"]["preset"] == {"temperature": 0.0}
    # No registry entry matches → null, so the UI can show "no preset applies".
    response = await _call(
        sidecar, "presets.resolve", {"baseUrl": "http://x/v1", "model": "m"}
    )
    assert response["result"]["preset"] is None


async def test_catalog_describe_serves_the_bundled_provider_table(
    sidecar: Sidecar,
) -> None:
    from steerable_agent_runtime.model_resolve import describe_catalog_providers

    response = await _call(sidecar, "catalog.describe")
    providers = response["result"]["providers"]
    expected = describe_catalog_providers()
    assert len(providers) == len(expected)
    by_id = {row["id"]: row for row in providers}
    assert by_id["deepseek"]["apiBaseUrl"] == "https://api.deepseek.com"
    assert by_id["anthropic"]["wireKind"] == "anthropic"
    assert "deepseek-v4-flash" in by_id["deepseek"]["models"]


def test_resolve_preset_param_mapping() -> None:
    from steerable_agent_runtime.llm import ProviderPreset
    from steerable_sidecar.sidecar import _resolve_preset_param

    assert _resolve_preset_param({}) == "auto"
    assert _resolve_preset_param({"presets": {"enabled": True}}) == "auto"
    assert _resolve_preset_param({"presets": {"enabled": False}}) == "off"
    pinned = _resolve_preset_param({"presets": {"override": {"temperature": 0.3}}})
    assert pinned == ProviderPreset(temperature=0.3)
    with pytest.raises(TypeError, match="presets param must be an object"):
        _resolve_preset_param({"presets": "off"})
    with pytest.raises(TypeError, match="presets.override must be an object"):
        _resolve_preset_param({"presets": {"override": 1}})
    with pytest.raises(ValueError, match="unknown provider-preset keys"):
        _resolve_preset_param({"presets": {"override": {"bogus": 1}}})


async def test_models_list_requires_a_base_url(sidecar: Sidecar, monkeypatch) -> None:
    monkeypatch.delenv("STEERABLE_BASE_URL", raising=False)
    response = await _call(sidecar, "models.list")
    assert response["error"]["kind"] == "invalid_params"
    assert "baseUrl" in response["error"]["message"]


async def test_models_list_offline_is_a_200_not_an_rpc_error(
    sidecar: Sidecar, monkeypatch
) -> None:
    # An unreachable gateway must not break the host's settings screen.
    from steerable_agent_runtime.gateway_catalog import (
        GatewayCatalogError,
        clear_gateway_cache,
    )

    clear_gateway_cache()

    async def _fail(base_url, api_key=None, **kwargs):
        raise GatewayCatalogError(base_url, "connection refused")

    monkeypatch.setattr(
        "steerable_agent_runtime.gateway_catalog.fetch_gateway_models", _fail
    )
    response = await _call(sidecar, "models.list", {"baseUrl": "http://x/v1"})
    result = response["result"]
    assert result["catalogStatus"] == "offline"
    assert result["models"] == []
    assert "connection refused" in result["error"]


async def test_models_list_refresh_bypasses_ttl(sidecar: Sidecar, monkeypatch) -> None:
    from steerable_agent_runtime.gateway_catalog import GatewayListing, parse_models_listing

    seen: list[dict] = []

    async def _live(base_url, api_key=None, **kwargs):
        import time

        seen.append(kwargs)
        return GatewayListing(
            entries=tuple(parse_models_listing({"data": [{"id": "live-1"}]})),
            fetched_at=time.time(),
            stale=False,
        )

    monkeypatch.setattr(
        "steerable_agent_runtime.gateway_catalog.fetch_gateway_models", _live
    )
    response = await _call(
        sidecar, "models.list", {"baseUrl": "http://gw/v1", "refresh": True}
    )
    assert response["result"]["catalogStatus"] == "live"
    assert seen[0].get("ttl_sec") == 0


async def test_models_list_forwards_provider_to_gateway_fetch(
    sidecar: Sidecar, monkeypatch
) -> None:
    seen: list[dict] = []

    async def _live(base_url, api_key=None, **kwargs):
        import time

        from steerable_agent_runtime.gateway_catalog import GatewayListing, parse_models_listing

        seen.append({"base_url": base_url, "api_key": api_key, **kwargs})
        return GatewayListing(
            entries=tuple(parse_models_listing({"data": [{"id": "claude-sonnet-4-6"}]})),
            fetched_at=time.time(),
            stale=False,
        )

    monkeypatch.setattr(
        "steerable_agent_runtime.gateway_catalog.fetch_gateway_models", _live
    )
    response = await _call(
        sidecar,
        "models.list",
        {
            "baseUrl": "https://api.anthropic.com",
            "apiKey": "sk-ant",
            "provider": "anthropic",
            "refresh": True,
        },
    )
    assert response["result"]["catalogStatus"] == "live"
    assert seen[0]["provider"] == "anthropic"
    assert seen[0]["ttl_sec"] == 0


async def test_models_list_serializes_joined_rows_and_registers_them(
    sidecar: Sidecar, monkeypatch
) -> None:
    from steerable_agent_runtime import resolve_model_info
    from steerable_agent_runtime.gateway_catalog import (
        GatewayListing,
        clear_gateway_cache,
        parse_models_listing,
    )
    clear_gateway_cache()

    async def _live(base_url, api_key=None, **kwargs):
        import time

        return GatewayListing(
            entries=tuple(
                parse_models_listing(
                    {
                        "data": [
                            {
                                "id": "openai/qwen/qwen3.8-27b",
                                "name": "Qwen 3.8 27B",
                                "context_length": 500_000,
                                "pricing": {
                                    "prompt": "0.0000002",
                                    "completion": "0.0000008",
                                },
                            },
                            {"id": "acme/internal-9"},
                        ]
                    }
                )
            ),
            fetched_at=time.time(),
            stale=False,
        )

    monkeypatch.setattr(
        "steerable_agent_runtime.gateway_catalog.fetch_gateway_models", _live
    )
    response = await _call(sidecar, "models.list", {"baseUrl": "http://gw/v1"})
    result = response["result"]
    assert result["catalogStatus"] == "live"
    qwen, acme = result["models"]
    # Catalog join: levels from the leaf match, window from the gateway.
    assert qwen["joinedFrom"].lower().endswith("qwen3.8-27b")
    assert qwen["reasoningLevels"] == ["low", "medium", "xhigh"]
    assert qwen["window"] == 500_000
    assert qwen["pricing"] == {
        "promptPerMtok": pytest.approx(0.2),
        "completionPerMtok": pytest.approx(0.8),
    }
    assert qwen["capabilities"] == "known"
    # Unknown id: listed (discovery, not whitelist), marked unknown.
    assert acme["joinedFrom"] is None
    assert acme["capabilities"] == "unknown"
    # The fetch installed the listing into the runtime resolution path.
    assert resolve_model_info("openai/qwen/qwen3.8-27b").context_window == 500_000


def test_factory_validates_reasoning_effort_strict() -> None:
    from steerable_sidecar.sidecar import default_llm_provider_factory

    # A level the model supports passes construction…
    provider = default_llm_provider_factory(
        {
            "provider": "openai",
            "model": "deepseek-reasoner",
            "baseUrl": "http://x/v1",
            "reasoningEffort": "low",
        }
    )
    assert provider is not None
    # …a level it cannot honor fails at construction (RPC invalid_params),
    # not mid-stream.
    with pytest.raises(ValueError, match="no reasoning-effort knob"):
        default_llm_provider_factory(
            {
                "provider": "openai",
                "model": "deepseek-chat",
                "baseUrl": "http://x/v1",
                "reasoningEffort": "low",
            }
        )
    # An uncatalogued gateway model (e.g. newly released kimi/k3.1-pro) accepts
    # recognized levels and forwards reasoning_effort to the gateway.
    uncatalogued = default_llm_provider_factory(
        {
            "provider": "openai",
            "model": "kimi/k3.1-pro",
            "baseUrl": "http://x/v1",
            "reasoningEffort": "high",
        }
    )
    inner = getattr(uncatalogued, "inner", uncatalogued)
    inner = getattr(inner, "inner", inner)
    body = inner._build_body(
        messages=[], tools=None, temperature=None, max_tokens=None, stream=True, extra={}
    )
    assert body["reasoning_effort"] == "high"


async def test_harness_describe_serves_registry_and_default(
    sidecar: Sidecar,
) -> None:    # W1.2.2: hosts render harness pickers from this payload; every impl it
    # advertises must be loadable through the registry (a describe/registry
    # skew fails loud here).
    from steerable_agent_runtime.harness import STRATEGY_REGISTRY

    response = await _call(sidecar, "harness.describe")
    result = response["result"]
    assert set(result["available"]) == set(STRATEGY_REGISTRY)
    for dimension, impls in result["available"].items():
        assert {i["impl"] for i in impls} == set(STRATEGY_REGISTRY[dimension])
        for i in impls:
            assert i["assumes"]  # every strategy carries its contract
    default = result["default"]
    assert default["orchestration"]["impl"] == "single"
    # validator is a hooks-producing dimension: list form.
    assert [v["impl"] for v in default["validator"]] == ["null"]
    assert {c["impl"] for c in default["context"]} == {
        "pressure_compaction",
        "spill",
    }


async def test_workspace_apply_edits_returns_content_diff_and_matches(
    sidecar: Sidecar,
) -> None:
    content = "alpha\nbeta\ngamma\n"
    response = await _call(
        sidecar,
        "workspace.apply_edits",
        {
            "content": content,
            "filePath": "note.txt",
            "edits": [{"oldText": "beta", "newText": "BETA"}],
        },
    )
    result = response["result"]
    assert result["content"] == "alpha\nBETA\ngamma\n"
    assert result["applied"] == 1
    assert result["matches"] == [{"level": "exact", "startLine": 1, "oldLineCount": 1}]
    assert "--- a/note.txt" in result["diff"]
    assert "-beta" in result["diff"]
    assert "+BETA" in result["diff"]


async def test_workspace_apply_edits_batches_in_reverse_order(sidecar: Sidecar) -> None:
    content = "one\ntwo\nthree\n"
    response = await _call(
        sidecar,
        "workspace.apply_edits",
        {
            "content": content,
            "edits": [
                {"oldText": "one", "newText": "1"},
                {"oldText": "three", "newText": "3"},
            ],
        },
    )
    assert response["result"]["content"] == "1\ntwo\n3\n"
    assert response["result"]["applied"] == 2


async def test_workspace_apply_edits_edit_failure_carries_code(sidecar: Sidecar) -> None:
    response = await _call(
        sidecar,
        "workspace.apply_edits",
        {"content": "alpha\n", "edits": [{"oldText": "missing", "newText": "x"}]},
    )
    assert response["error"]["kind"] == "edit_failed"
    assert response["error"]["data"]["code"] == "not_found"


async def test_workspace_apply_edits_requires_content_and_edits(
    sidecar: Sidecar,
) -> None:
    missing_content = await _call(
        sidecar, "workspace.apply_edits", {"edits": [{"oldText": "a", "newText": "b"}]}
    )
    assert missing_content["error"]["kind"] == "invalid_params"
    missing_edits = await _call(sidecar, "workspace.apply_edits", {"content": "a\n"})
    assert missing_edits["error"]["kind"] == "invalid_params"


def _write_skill(root: Path, dir_name: str, frontmatter: str, body: str) -> None:
    skill_dir = root / dir_name
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(f"---\n{frontmatter}---\n\n{body}\n", encoding="utf-8")


async def test_skills_list_parses_both_layers_with_body_and_tags(
    sidecar: Sidecar, tmp_path: Path
) -> None:
    root = tmp_path / "skills"
    _write_skill(
        root,
        "00-identity",
        "name: identity\ndescription: Who am I\npriority: 1000\ntags: [base, core]\n",
        "# Identity\nAlways eager.",
    )
    _write_skill(
        root,
        "85-local-exec",
        "name: local-exec\ndescription: Run shell\npriority: 700\n",
        "# Local exec\nCatalog body.",
    )
    response = await _call(sidecar, "skills.list", {"roots": [str(root)]})
    skills = {s["name"]: s for s in response["result"]["skills"]}
    assert skills["identity"]["layer"] == "eager"  # priority >= 850
    assert skills["identity"]["tags"] == ["base", "core"]
    assert "Always eager." in skills["identity"]["content"]
    assert skills["identity"]["dirName"] == "00-identity"
    assert skills["identity"]["skillsDir"] == str(root)
    assert skills["local-exec"]["layer"] == "catalog"


async def test_skills_list_applies_conditions_and_exclude(
    sidecar: Sidecar, tmp_path: Path
) -> None:
    root = tmp_path / "skills"
    _write_skill(
        root,
        "85-local-exec",
        "name: local-exec\ndescription: x\npriority: 700\nconditions: [tool:local_exec_shell]\n",
        "body",
    )
    _write_skill(root, "90-csv-tools", "name: csv-tools\ndescription: y\npriority: 600\n", "body")
    # No conditions → only the unconditional skill matches.
    gated = await _call(sidecar, "skills.list", {"roots": [str(root)]})
    assert {s["name"] for s in gated["result"]["skills"]} == {"csv-tools"}
    # Matching condition → both.
    matched = await _call(
        sidecar,
        "skills.list",
        {"roots": [str(root)], "conditions": ["tool:local_exec_shell"]},
    )
    assert {s["name"] for s in matched["result"]["skills"]} == {"local-exec", "csv-tools"}
    # Exclusion drops csv-tools even though it matches.
    excluded = await _call(
        sidecar,
        "skills.list",
        {"roots": [str(root)], "conditions": ["tool:local_exec_shell"], "exclude": ["csv-tools"]},
    )
    assert {s["name"] for s in excluded["result"]["skills"]} == {"local-exec"}
    # ignoreConditions lists everything.
    all_skills = await _call(
        sidecar, "skills.list", {"roots": [str(root)], "ignoreConditions": True}
    )
    assert {s["name"] for s in all_skills["result"]["skills"]} == {"local-exec", "csv-tools"}


async def test_skills_list_requires_roots(sidecar: Sidecar) -> None:
    response = await _call(sidecar, "skills.list", {})
    assert response["error"]["kind"] == "invalid_params"


async def test_health_snapshot_includes_pid_and_python(sidecar: Sidecar) -> None:
    health = await sidecar.snapshot_health()
    assert health.pid is not None
    assert health.pythonVersion is not None
    assert health.platform is not None


# ---------------------------------------------------------------------------
# agent.chat.stream
# ---------------------------------------------------------------------------


class _FakeProvider:
    """Pure-Python LLMProvider used by the chat-stream tests.

    Implements just enough of the Protocol surface (``stream``) and feeds a
    deterministic sequence of chunks so we can assert the sidecar transport
    behavior without touching a real network."""

    name = "fake"
    model = "fake-model"

    def __init__(self, *, chunks=None, raise_on=None):
        from steerable_agent_runtime.llm import LLMStreamChunk, LLMUsage

        self._chunks = chunks or [
            LLMStreamChunk(content_delta="Hello "),
            LLMStreamChunk(content_delta="world"),
            LLMStreamChunk(
                finish_reason="stop",
                usage=LLMUsage(prompt_tokens=10, completion_tokens=2, total_tokens=12),
            ),
        ]
        self._raise_on = raise_on

    async def complete(self, *args, **kwargs):
        raise NotImplementedError

    def stream(self, messages, **kwargs):
        async def _gen():
            for i, chunk in enumerate(self._chunks):
                if self._raise_on is not None and i == self._raise_on:
                    raise RuntimeError("upstream blew up")
                yield chunk

        return _gen()


class _CapturingTransport:
    """Drop-in for StdioJsonRpcTransport that just buffers notifications."""

    def __init__(self):
        self.events: list[tuple[str, dict]] = []

    async def emit_notification(self, method: str, params: dict | None = None) -> None:
        self.events.append((method, params or {}))

    async def aclose(self) -> None:
        return None


@pytest.fixture
def sidecar_with_fake_llm():
    sidecar = Sidecar(llm_provider_factory=lambda params: _FakeProvider())
    transport = _CapturingTransport()
    sidecar._transport = transport  # type: ignore[attr-defined]
    return sidecar, transport


async def test_chat_stream_emits_chunks_then_done(sidecar_with_fake_llm) -> None:
    sidecar, transport = sidecar_with_fake_llm
    response = await _call(
        sidecar,
        "agent.chat.stream",
        {
            "provider": "openai_compat",
            "model": "fake-model",
            "messages": [{"role": "user", "content": "hi"}],
        },
    )
    stream_id = response["result"]["streamId"]
    assert stream_id.startswith("str_")

    # Wait for the stream task to finish so all notifications are flushed.
    task = sidecar._streams.get(stream_id) or next(iter(sidecar._streams.values()), None)
    if task is not None:
        await task

    methods = [name for name, _ in transport.events]
    assert methods.count("stream.chunk") == 3
    assert methods.count("stream.done") == 1
    assert methods[-1] == "stream.done"
    assert transport.events[-1][1] == {"streamId": stream_id, "ok": True}
    # finish_reason / usage propagate on the last chunk.
    last_chunk = transport.events[-2][1]
    assert last_chunk["finishReason"] == "stop"
    assert last_chunk["usage"]["totalTokens"] == 12


async def test_chat_stream_invalid_provider_returns_invalid_params() -> None:
    def factory(_params):
        raise ValueError("nope")

    sidecar = Sidecar(llm_provider_factory=factory)
    sidecar._transport = _CapturingTransport()  # type: ignore[attr-defined]
    response = await _call(
        sidecar,
        "agent.chat.stream",
        {"provider": "bogus", "model": "x", "messages": []},
    )
    assert response["error"]["kind"] == "invalid_params"


async def test_chat_stream_invalid_message_role_rejected() -> None:
    sidecar = Sidecar(llm_provider_factory=lambda params: _FakeProvider())
    sidecar._transport = _CapturingTransport()  # type: ignore[attr-defined]
    response = await _call(
        sidecar,
        "agent.chat.stream",
        {
            "provider": "openai_compat",
            "model": "x",
            "messages": [{"role": "wizard", "content": "spell"}],
        },
    )
    assert response["error"]["kind"] == "invalid_params"


async def test_chat_stream_emits_error_on_provider_failure() -> None:
    sidecar = Sidecar(
        llm_provider_factory=lambda params: _FakeProvider(raise_on=1),
    )
    transport = _CapturingTransport()
    sidecar._transport = transport  # type: ignore[attr-defined]
    response = await _call(
        sidecar,
        "agent.chat.stream",
        {
            "provider": "openai_compat",
            "model": "fake-model",
            "messages": [{"role": "user", "content": "hi"}],
        },
    )
    stream_id = response["result"]["streamId"]
    task = sidecar._streams.get(stream_id) or next(iter(sidecar._streams.values()), None)
    if task is not None:
        await task

    methods = [name for name, _ in transport.events]
    assert "stream.error" in methods
    err_payload = next(p for n, p in transport.events if n == "stream.error")
    assert err_payload["streamId"] == stream_id
    assert err_payload["kind"] == "RuntimeError"


async def test_chat_cancel_terminates_in_flight_stream() -> None:
    import asyncio as _asyncio

    from steerable_agent_runtime.llm import LLMStreamChunk

    class _SlowProvider:
        name = "slow"
        model = "slow-model"

        async def complete(self, *a, **k):
            raise NotImplementedError

        def stream(self, messages, **kwargs):
            async def _gen():
                yield LLMStreamChunk(content_delta="first")
                # Block long enough that cancel can land.
                await _asyncio.sleep(5.0)
                yield LLMStreamChunk(content_delta="never")

            return _gen()

    sidecar = Sidecar(llm_provider_factory=lambda params: _SlowProvider())
    transport = _CapturingTransport()
    sidecar._transport = transport  # type: ignore[attr-defined]

    response = await _call(
        sidecar,
        "agent.chat.stream",
        {
            "provider": "openai_compat",
            "model": "slow-model",
            "messages": [{"role": "user", "content": "hi"}],
        },
    )
    stream_id = response["result"]["streamId"]
    # Give the task one tick to start streaming.
    await _asyncio.sleep(0)

    cancel_response = await _call(sidecar, "agent.chat.cancel", {"streamId": stream_id})
    # Successful void calls drop the `result` key via model_dump(exclude_none=True).
    assert "error" not in cancel_response

    # Drain any leftover task (it should have been cancelled).
    leftover = sidecar._streams.get(stream_id)
    if leftover is not None:
        with pytest.raises(_asyncio.CancelledError):
            await leftover

    cancel_done = next(
        (p for n, p in transport.events if n == "stream.done" and p.get("cancelled")),
        None,
    )
    # Either a cancelled-stream.done was emitted, or the task was cancelled
    # before the finally block ran. Both are acceptable; we just ensure no
    # `never` chunk leaked.
    chunk_deltas = [p.get("delta") for n, p in transport.events if n == "stream.chunk"]
    assert "never" not in chunk_deltas
    if cancel_done is not None:
        assert cancel_done["streamId"] == stream_id


@pytest.mark.asyncio
async def test_executing_completion_forwards_round_end_notice() -> None:
    from steerable_agent_runtime.loop import LoopEvent
    from steerable_sidecar.sidecar import Sidecar as SidecarCls

    class Capture:
        def __init__(self) -> None:
            self.events: list[tuple[str, dict]] = []

        async def emit_notification(self, method: str, params: dict | None = None) -> None:
            self.events.append((method, params or {}))

    transport = Capture()
    await SidecarCls._emit_loop_event(
        transport,  # type: ignore[arg-type]
        "s1",
        LoopEvent("completion", {"status": "executing", "round": 1}),
    )
    assert transport.events == [
        (
            "stream.chunk",
            {
                "streamId": "s1",
                "notice": {"kind": "round_end", "status": "executing", "round": 1},
            },
        )
    ]


class _WallHooks:
    """Minimal stand-in for AntiHallucinationHooks.wall_status / wall_failure_kind."""

    def __init__(self, status: str | None, failure_kind: str | None = None) -> None:
        self._status = status
        self._failure_kind = failure_kind

    def wall_status(self) -> str | None:
        return self._status

    def wall_failure_kind(self) -> str | None:
        return self._failure_kind


@pytest.mark.asyncio
async def test_terminal_keeps_wall_failure_kind_when_narration_swallowed_it() -> None:
    """Narration round produces text with failureKind=None, so sidecar must
    restore wall_failure_kind alongside wall_status to avoid unknown cards."""
    from steerable_agent_runtime.loop import LoopEvent
    from steerable_sidecar.sidecar import Sidecar as SidecarCls

    class Capture:
        def __init__(self) -> None:
            self.events: list[tuple[str, dict]] = []

        async def emit_notification(self, method: str, params: dict | None = None) -> None:
            self.events.append((method, params or {}))

    transport = Capture()
    await SidecarCls._emit_loop_event(
        transport,  # type: ignore[arg-type]
        "s1",
        LoopEvent(
            "completion",
            {
                "status": "completed",
                "reason": "assistant produced final response with no pending tools",
                "failureKind": None,
            },
        ),
        hooks=_WallHooks("failed", failure_kind="empty_model_turn"),
    )

    method, done = transport.events[-1]
    assert method == "stream.done"
    assert done["status"] == "failed"
    assert done["ok"] is False
    assert done["failure"] == {"errorKind": "empty_model_turn"}
    assert "wall=failed" in done["reason"]


@pytest.mark.asyncio
@pytest.mark.parametrize("wall", ["budget_exhausted", "failed"])
async def test_terminal_keeps_wall_status_when_narration_swallowed_it(wall: str) -> None:
    """撞墙后由 narration 兜底轮收尾时，终态必须还原成墙本身。

    兜底轮会产出一段自然语言总结，loop 因此报 completed；但任务并没有做完。
    若把 completed 透给 host，`shouldAutoContinue` 就不再接力（它只认
    budget_exhausted），于是半成品任务静默停止——这正是实测事故的成因。
    """
    from steerable_agent_runtime.loop import LoopEvent
    from steerable_sidecar.sidecar import Sidecar as SidecarCls

    class Capture:
        def __init__(self) -> None:
            self.events: list[tuple[str, dict]] = []

        async def emit_notification(self, method: str, params: dict | None = None) -> None:
            self.events.append((method, params or {}))

    transport = Capture()
    await SidecarCls._emit_loop_event(
        transport,  # type: ignore[arg-type]
        "s1",
        LoopEvent(
            "completion",
            {
                "status": "completed",
                "reason": "assistant produced final response with no pending tools",
            },
        ),
        hooks=_WallHooks(wall),
    )

    method, done = transport.events[-1]
    assert method == "stream.done"
    assert done["status"] == wall
    assert done["ok"] is False
    assert f"wall={wall}" in done["reason"]


@pytest.mark.asyncio
async def test_terminal_completed_untouched_without_wrap_up() -> None:
    """没有兜底轮时 completed 必须原样透传（不误伤正常完成）。"""
    from steerable_agent_runtime.loop import LoopEvent
    from steerable_sidecar.sidecar import Sidecar as SidecarCls

    class Capture:
        def __init__(self) -> None:
            self.events: list[tuple[str, dict]] = []

        async def emit_notification(self, method: str, params: dict | None = None) -> None:
            self.events.append((method, params or {}))

    for hooks in (None, _WallHooks(None)):
        transport = Capture()
        await SidecarCls._emit_loop_event(
            transport,  # type: ignore[arg-type]
            "s1",
            LoopEvent("completion", {"status": "completed", "reason": "done"}),
            hooks=hooks,
        )
        method, done = transport.events[-1]
        assert method == "stream.done"
        assert done["status"] == "completed"
        assert done["ok"] is True
        assert done["reason"] == "done"


async def test_children_interrupt_reports_no_live_turn(sidecar: Sidecar) -> None:
    """No turn for the chat → nothing to stop, and that is not an error.

    The panel pressed stop on a row that may have settled between the render
    and the click; an RPC error there would surface as a failure for something
    that already succeeded.
    """
    response = await _call(
        sidecar,
        "agent.children.interrupt",
        {"chatId": "chat-none", "childId": "0.1"},
    )

    assert response["result"] == {
        "interrupted": False,
        "reason": "no live turn for this chat",
    }


async def test_children_interrupt_requires_both_ids(sidecar: Sidecar) -> None:
    response = await _call(
        sidecar, "agent.children.interrupt", {"chatId": "chat-1"}
    )

    assert "error" in response
    assert "childId" in response["error"]["message"]


async def test_children_interrupt_reaches_the_live_pool(
    sidecar: Sidecar,
) -> None:
    """The pool indexed for the chat is the one asked to interrupt."""

    class _Pool:
        def __init__(self) -> None:
            self.asked: list[str] = []

        def interrupt(self, child_id: str) -> bool:
            self.asked.append(child_id)
            return child_id == "0.2"

    pool = _Pool()
    sidecar._pools["chat-9"] = pool

    hit = await _call(
        sidecar, "agent.children.interrupt", {"chatId": "chat-9", "childId": "0.2"}
    )
    miss = await _call(
        sidecar, "agent.children.interrupt", {"chatId": "chat-9", "childId": "0.7"}
    )

    assert hit["result"] == {"interrupted": True}
    assert miss["result"] == {"interrupted": False, "reason": "not running"}
    assert pool.asked == ["0.2", "0.7"]


def test_acp_profile_requires_a_supported_kind() -> None:
    """`kind: "codex-exec"` fails at load, not by running something else.

    A profile naming an engine this build cannot run must not silently execute
    locally — the user asked for a *different* agent to do the work.
    """
    from steerable_sidecar.sidecar import _acp_engine_from_profile

    with pytest.raises(Exception) as excinfo:
        _acp_engine_from_profile("codex-exec", {"kind": "codex-exec", "command": "x"})

    message = str(excinfo.value)
    assert "unsupported_engine" in message
    assert "acp" in message


def test_acp_profile_requires_a_command() -> None:
    from steerable_sidecar.sidecar import _acp_engine_from_profile

    with pytest.raises(Exception) as excinfo:
        _acp_engine_from_profile("x", {"kind": "acp"})

    assert "command" in str(excinfo.value)


def test_acp_profile_carries_args_env_and_timeout() -> None:
    from steerable_sidecar.sidecar import _acp_engine_from_profile

    spec, policy = _acp_engine_from_profile(
        "x",
        {
            "kind": "acp",
            "command": "codex-acp",
            "args": ["--stdio"],
            "env": {"A": "1"},
            "cwd": "/tmp",
            "timeoutSeconds": 60,
            "permission": "allow",
        },
    )

    assert spec is not None
    assert spec.command == "codex-acp"
    assert spec.args == ("--stdio",)
    assert spec.env == {"A": "1"}
    assert spec.cwd == "/tmp"
    assert spec.timeout_s == 60.0
    assert policy is not None
    assert policy.default == "allow"


def test_a_local_profile_has_no_engine() -> None:
    """No `engine` block means the local loop, unchanged."""
    from steerable_sidecar.sidecar import _acp_engine_from_profile

    assert _acp_engine_from_profile("plain", None) == (None, None)


def test_acp_permission_rejects_an_unknown_decision() -> None:
    """`"maybe"` is not a decision; failing closed beats granting by typo."""
    from steerable_sidecar.sidecar import _acp_permission_from_profile

    with pytest.raises(Exception) as excinfo:
        _acp_permission_from_profile("x", {"default": "maybe"})

    assert "allow" in str(excinfo.value)


def test_acp_permission_accepts_a_bare_decision() -> None:
    """The short form `permission: "allow"` is the whole-engine default."""
    from steerable_sidecar.sidecar import _acp_permission_from_profile

    policy = _acp_permission_from_profile("x", "allow")

    assert policy.default == "allow"
    assert policy.decide("execute") == "allow"


def test_acp_permission_by_kind_narrows_a_permissive_default() -> None:
    from steerable_sidecar.sidecar import _acp_permission_from_profile

    policy = _acp_permission_from_profile(
        "x", {"default": "allow", "byKind": {"execute": "reject"}}
    )

    assert policy.decide("read") == "allow"
    assert policy.decide("execute") == "reject"
    assert policy.matched_by("execute") == "kind"


@pytest.mark.asyncio
async def test_diagnostics_empty_turn_returns_sanitized_summary_and_counts() -> None:
    """P2-03 & T-UNIT-R1-06: diagnostics.empty_turn exposes classification,
    counts, round, retryCount, and traceId while omitting prompts, tool args,
    and credentials."""
    import json
    from steerable_agent_protocol.generated import HarnessTrace, TraceEvent
    from steerable_agent_runtime.loop import LoopEvent
    from steerable_sidecar.sidecar import Sidecar as SidecarCls

    app = SidecarCls()

    class Capture:
        def __init__(self) -> None:
            self.events: list[tuple[str, dict]] = []

        async def emit_notification(
            self, method: str, params: dict | None = None
        ) -> None:
            self.events.append((method, params or {}))

    transport = Capture()
    await SidecarCls._emit_loop_event(
        transport,  # type: ignore[arg-type]
        "s-empty",
        LoopEvent(
            "completion",
            {
                "round": 2,
                "originalRound": 0,
                "finishReason": "stop",
                "status": "failed",
                "reason": "no tool calls and no final response",
                "failureKind": "empty_model_turn",
                "evidence": {
                    "responseReceived": True,
                    "finalTextPresent": False,
                    "reasoningPresent": True,
                    "toolCallsPresent": False,
                    "rawToolCallsPresent": False,
                    "normalizedToolCallsPresent": False,
                    "finishReason": "stop",
                    "transportInterrupted": False,
                    "parseFailed": False,
                    "leakedPrompt": "SECRET_PROMPT_SHOULD_BE_DROPPED",
                },
            },
        ),
        trace_id="trace_p26_1",
        model="claude-sonnet",
        provider="anthropic",
        chat_id="chat-p26",
        empty_turn_retries=2,
        on_empty_turn_diagnostic=app._record_empty_turn_diagnostic,
    )

    _, done = transport.events[-1]
    assert done["failure"]["errorKind"] == "empty_model_turn"
    assert done["failure"]["retryCount"] == 2
    assert done["failure"]["originalRound"] == 0
    assert "leakedPrompt" not in json.dumps(done)

    by_chat = await app._handle_diagnostics_empty_turn({"chatId": "chat-p26"})
    assert by_chat["latest"]["traceId"] == "trace_p26_1"
    assert by_chat["latest"]["failureKind"] == "empty_model_turn"
    assert by_chat["latest"]["retryCount"] == 2
    assert by_chat["latest"]["round"] == 2
    assert by_chat["countsByKind"] == {"empty_model_turn": 1}
    assert "SECRET_PROMPT_SHOULD_BE_DROPPED" not in json.dumps(by_chat)

    await app.storage.upsert_trace(
        HarnessTrace(
            traceId="trace_stored_1",
            sessionId="s1",
            status="failed",
            durationMs=10,
            hadError=True,
            eventCount=2,
            spanCount=0,
            createdAt="2026-12-22T00:00:00Z",
            updatedAt="2026-12-22T00:00:00Z",
        )
    )
    await app.storage.append_events(
        "trace_stored_1",
        [
            TraceEvent(
                traceId="trace_stored_1",
                sequence=1,
                timestampMs=1,
                kind="hook_action",
                name="hook_action",
                payload={
                    "action": "retry",
                    "reason": "empty_turn_recovery",
                    "retryIndex": 1,
                    "round": 0,
                },
            ),
            TraceEvent(
                traceId="trace_stored_1",
                sequence=2,
                timestampMs=2,
                kind="completion",
                name="completion",
                payload={
                    "round": 1,
                    "status": "failed",
                    "failureKind": "provider_tool_call_normalization",
                    "finishReason": "stop",
                    "evidence": {
                        "responseReceived": True,
                        "rawToolCallsPresent": True,
                        "normalizedToolCallsPresent": False,
                        "parseFailed": True,
                        "secretApiKey": "sk-secret-must-not-appear",
                    },
                },
            ),
        ],
    )
    by_trace = await app._handle_diagnostics_empty_turn({"traceId": "trace_stored_1"})
    assert by_trace["latest"]["failureKind"] == "provider_tool_call_normalization"
    assert by_trace["latest"]["retryCount"] == 1
    assert by_trace["latest"]["evidence"]["rawToolCallsPresent"] is True
    assert by_trace["latest"]["evidence"]["normalizedToolCallsPresent"] is False
    assert "sk-secret-must-not-appear" not in json.dumps(by_trace)
