"""Phase 26 empty-turn writer/reducer parity, manual-retry projection, and history kind tests."""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from typing import Any

import pytest
from steerable_agent_protocol.generated import ToolCall
from steerable_agent_runtime import (
    REDUCED_TRACE_SCHEMA_VERSION,
    AntiHallucinationConfig,
    AntiHallucinationHooks,
    ChainHooks,
    CoreLoop,
    HarnessExecutionState,
    HistoryItem,
    RouterToolExecutor,
    ToolRouter,
    load_history_transcript,
    prepare_manual_retry_transcript,
    reduce_execution_state,
)
from steerable_agent_runtime.history import entry_to_dict
from steerable_agent_runtime.llm import LLMMessage, LLMStreamChunk
from steerable_agent_runtime.storage import InMemoryStorage


def _provider(script: list[dict[str, Any]]) -> Any:
    class _Scripted:
        name = "phase26"
        model = "phase26-model"

        def __init__(self) -> None:
            self.calls: list[list[LLMMessage]] = []
            self._idx = 0

        async def complete(self, *args: Any, **kwargs: Any) -> Any:
            raise NotImplementedError

        def stream(
            self, messages: list[LLMMessage], *, tools: Any = None, **kwargs: Any
        ) -> AsyncIterator[LLMStreamChunk]:
            self.calls.append(list(messages))
            entry = script[min(self._idx, len(script) - 1)]
            self._idx += 1

            async def _gen() -> AsyncIterator[LLMStreamChunk]:
                if entry.get("empty_stream"):
                    return
                if entry.get("reasoning"):
                    yield LLMStreamChunk(reasoning_delta=str(entry["reasoning"]))
                if entry.get("content"):
                    yield LLMStreamChunk(content_delta=str(entry["content"]))
                if entry.get("raw_tool_call_seen") and not entry.get("tool_calls"):
                    yield LLMStreamChunk(raw_tool_call_seen=True)
                has_valid_tool = False
                for call in entry.get("tool_calls", []):
                    if str(call.name).strip():
                        has_valid_tool = True
                    yield LLMStreamChunk(tool_call_delta=call, raw_tool_call_seen=True)
                yield LLMStreamChunk(
                    finish_reason=entry.get(
                        "finish_reason", "tool_calls" if has_valid_tool else "stop"
                    )
                )

            return _gen()

    return _Scripted()


@pytest.mark.asyncio
async def test_writer_and_reducer_cover_all_five_empty_turn_scenarios() -> None:
    router = ToolRouter()
    router.register(lambda: {"files": 3}, name="scan")
    tools = [
        {
            "type": "function",
            "function": {"name": "scan", "parameters": {"type": "object"}},
        }
    ]

    scenarios = [
        (
            "empty_text",
            [{"content": ""}],
            None,
            "failed",
            "empty_model_turn",
            {"responseReceived": True, "finalTextPresent": False, "reasoningPresent": False},
        ),
        (
            "reasoning_only",
            [{"reasoning": "internal chain of thought only"}],
            None,
            "failed",
            "empty_model_turn",
            {"responseReceived": True, "finalTextPresent": False, "reasoningPresent": True},
        ),
        (
            "raw_tool_call_dropped",
            [{"tool_calls": [ToolCall(id="c_bad", name="   ", arguments={"k": "secret"})]}],
            None,
            "failed",
            "provider_tool_call_normalization",
            {
                "rawToolCallsPresent": True,
                "normalizedToolCallsPresent": False,
                "parseFailed": True,
            },
        ),
        (
            "provider_empty_stream",
            [{"empty_stream": True}],
            None,
            "failed",
            "provider_empty_stream",
            {"responseReceived": False, "finalTextPresent": False},
        ),
        (
            "narration_after_failure",
            [
                {"tool_calls": [ToolCall(id="c1", name="scan", arguments={})]},
                {"content": ""},
                {"content": ""},
                {"content": ""},
                {"content": "已完成文件扫描，尚未产出最终修复。"},
            ],
            "检查项目中的测试失败原因并修复",
            "failed",
            "empty_model_turn",
            {"responseReceived": True, "finalTextPresent": True},
        ),
    ]

    for name, script, hook_question, expected_status, expected_kind, expected_ev in scenarios:
        prov = _provider(script)
        hooks = (
            ChainHooks(
                AntiHallucinationHooks(
                    prov,
                    AntiHallucinationConfig(
                        user_question=hook_question,
                        enable_routing=False,
                        enable_grounding=False,
                    ),
                )
            )
            if hook_question
            else None
        )
        loop = CoreLoop(prov, RouterToolExecutor(router), hooks=hooks)
        events = [
            e
            async for e in loop.run(
                [LLMMessage.text_of("user", hook_question or "go")], tools=tools
            )
        ]
        terminal = [e for e in events if e.kind == "completion"][-1]
        assert terminal.data["status"] == expected_status, name
        assert terminal.data["failureKind"] == expected_kind, name
        raw_traj = json.loads(json.dumps([e.to_dict() for e in loop.trajectory]))
        reduced = reduce_execution_state(HarnessExecutionState.new(), raw_traj)
        reduced_dict = reduced.to_dict()
        assert reduced_dict["schemaVersion"] == REDUCED_TRACE_SCHEMA_VERSION == 2
        assert reduced.status == expected_status, name
        assert reduced.last_decision is not None
        assert reduced.last_decision["failureKind"] == expected_kind, name
        turn_ev = reduced.last_decision["turnEvidence"]
        for k, v in expected_ev.items():
            assert turn_ev[k] == v, f"{name}: turnEvidence[{k}]"
        if name == "narration_after_failure":
            assert terminal.data["originalRound"] == 1
            assert reduced.last_decision["originalRound"] == 1


@pytest.mark.asyncio
async def test_manual_retry_projection_keeps_successful_tools_and_strips_reasoning_and_scaffolding() -> None:
    storage = InMemoryStorage()
    router = ToolRouter()
    calls: list[str] = []

    async def scan(target: str = "repo") -> dict[str, Any]:
        calls.append(target)
        return {"scanned": target}

    router.register(scan, name="scan")
    tools = [
        {
            "type": "function",
            "function": {"name": "scan", "parameters": {"type": "object"}},
        }
    ]
    prov = _provider(
        [
            {"tool_calls": [ToolCall(id="c1", name="scan", arguments={"target": "src"})]},
            {"reasoning": "private reasoning that must not enter retry user/assistant text"},
            {"reasoning": "still empty"},
            {"reasoning": "third empty"},
            {"content": "已扫描 src，但尚未完成修复。", "reasoning": "narration reasoning"},
        ]
    )
    hooks = AntiHallucinationHooks(
        prov,
        AntiHallucinationConfig(
            user_question="检查项目中的测试失败原因并修复",
            enable_routing=False,
            enable_grounding=False,
        ),
    )
    loop = CoreLoop(
        prov,
        RouterToolExecutor(router),
        hooks=hooks,
        history_store=storage,
        record_id="chat-retry-1",
    )
    events = [
        e
        async for e in loop.run(
            [LLMMessage.text_of("user", "检查项目中的测试失败原因并修复")],
            tools=tools,
            chat_id="chat-retry-1",
        )
    ]
    assert [e for e in events if e.kind == "completion"][-1].data["status"] == "failed"
    assert calls == ["src"]

    # Durable record classified internal retry & narration notices properly
    stored_entries = await storage.list_history("chat-retry-1")
    stored_kinds = [entry["kind"] for entry in stored_entries if entry.get("entry") == "item"]
    assert "loop.discipline_retry_notice" in stored_kinds
    assert "loop.narration_request" in stored_kinds

    # Manual retry projection keeps original user + tool call + tool result,
    # drops trailing retry/narration scaffolding and strips non-tool reasoning.
    resumed = await load_history_transcript(
        storage, "chat-retry-1", for_manual_retry=True
    )
    assert resumed is not None
    assert [m.role for m in resumed] == ["user", "assistant", "tool"]
    assert resumed[0].content_text == "检查项目中的测试失败原因并修复"
    assert resumed[1].tool_calls is not None and resumed[1].tool_calls[0].name == "scan"
    assert "src" in resumed[2].content_text
    for msg in resumed:
        assert "private reasoning" not in msg.content_text
        assert "Do NOT call any tools" not in msg.content_text

    # Direct unit check for non-tool assistant reasoning stripping
    extra_items = [
        HistoryItem(
            seq=1,
            kind="user",
            message=LLMMessage.text_of("user", "hi"),
            token_estimate=1,
        ),
        HistoryItem(
            seq=2,
            kind="assistant",
            message=LLMMessage.text_of(
                "assistant",
                "first answer",
                reasoning="hidden thought",
                reasoning_details=[{"type": "thinking", "thinking": "secret"}],
            ),
            token_estimate=2,
        ),
    ]
    await storage.append_history("chat-strip", [entry_to_dict(it) for it in extra_items])
    cleaned = prepare_manual_retry_transcript(extra_items)
    assert len(cleaned) == 2
    assert cleaned[1].reasoning is None
    assert cleaned[1].reasoning_details is None
