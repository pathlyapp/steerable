"""Phase 32 R2 tests: Compaction v2 (file-ops inheritance, on_pre_compress,
reasoning_tokens + online image learning, and summarizer exponential backoff).
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass

import pytest

from steerable_agent_runtime.compaction import CompactionHooks, _SUMMARY_MARKER
from steerable_agent_runtime.llm import ImagePart, LLMMessage, LLMUsage, TextPart, ToolCall
from steerable_agent_runtime.tokens import (
    estimate_tokens,
    learned_image_tokens_for,
    record_observed_image_tokens,
    reset_learned_image_tokens,
)


class _Ctx:
    def __init__(self, round_index: int = 1) -> None:
        self.round_index = round_index
        self.last_prompt_tokens = None
        self.last_prompt_transcript_len = 0


def _assistant_tool(name: str, path: str, call_id: str) -> list[LLMMessage]:
    return [
        LLMMessage(
            role="assistant",
            content=[TextPart(text=f"calling {name} on {path}")],
            tool_calls=[ToolCall(id=call_id, name=name, arguments={"path": path})],
        ),
        LLMMessage.text_of("tool", f"ok {path} " + ("x" * 600), name=name, tool_call_id=call_id),
    ]


@pytest.mark.asyncio
async def test_file_ops_extracted_and_inherited_across_multiple_compactions() -> None:
    """T-R2-01, T-R2-02 & T-R2-03: deterministic <workspace_file_state> survives
    multiple compactions even in drop-middle / no-summarizer mode."""
    hooks = CompactionHooks(
        max_context_tokens=400,
        threshold_ratio=0.5,
        keep_last_messages=2,
        keep_last_tool_results=0,
        recompact_margin_ratio=0.0,
    )

    transcript = [
        LLMMessage.text_of("system", "You are a coding agent."),
        LLMMessage.text_of("user", "Refactor compaction and tokens."),
        *_assistant_tool("read_file", "src/compaction.py", "c1"),
        *_assistant_tool("edit_file", "src/compaction.py", "c2"),
        *_assistant_tool("read_file", "src/tokens.py", "c3"),
        LLMMessage.text_of("user", "Next step?"),
        LLMMessage.text_of("assistant", "Working on it."),
    ]

    act1 = await hooks.compact_now(transcript, _Ctx(1))
    assert act1.rewrite is not None
    summary1 = next(m for m in act1.rewrite.messages if _SUMMARY_MARKER in m.content_text)
    assert "<workspace_file_state>" in summary1.content_text
    # src/compaction.py was both read and edited -> appears ONLY under Modified files
    assert "Modified files:\n- src/compaction.py" in summary1.content_text
    assert "Read-only files:\n- src/tokens.py" in summary1.content_text

    # Second compaction after editing another file inherits src/compaction.py
    transcript2 = [
        *act1.rewrite.messages,
        *_assistant_tool("write_file", "tests/test_compaction_v2.py", "c4"),
        LLMMessage.text_of("user", "Continue"),
        LLMMessage.text_of("assistant", "Continuing"),
    ]
    act2 = await hooks.compact_now(transcript2, _Ctx(2))
    assert act2.rewrite is not None
    summary2 = next(m for m in act2.rewrite.messages if _SUMMARY_MARKER in m.content_text)
    assert "- src/compaction.py" in summary2.content_text
    assert "- tests/test_compaction_v2.py" in summary2.content_text
    assert "- src/tokens.py" in summary2.content_text


@pytest.mark.asyncio
async def test_on_pre_compress_runs_and_fail_open_isolates_timeout() -> None:
    """T-R2-04: on_pre_compress receives the middle span and fail-open isolates timeouts."""
    seen_spans: list[int] = []

    async def _slow_hook(span, _ctx) -> None:
        seen_spans.append(len(span))
        await asyncio.sleep(0.5)

    hooks = CompactionHooks(
        max_context_tokens=400,
        threshold_ratio=0.5,
        keep_last_messages=2,
        on_pre_compress=_slow_hook,
        pre_compress_timeout_s=0.05,
        pre_compress_fail_open=True,
    )
    transcript = [
        LLMMessage.text_of("system", "sys"),
        LLMMessage.text_of("user", "goal"),
        LLMMessage.text_of("assistant", "step 1 " + ("a" * 500)),
        LLMMessage.text_of("user", "step 2 " + ("b" * 500)),
        LLMMessage.text_of("assistant", "recent 1"),
        LLMMessage.text_of("user", "recent 2"),
    ]
    action = await hooks.compact_now(transcript, _Ctx(1))
    assert action.rewrite is not None
    assert hooks.pre_compress_runs == 1
    assert hooks.pre_compress_errors == 1
    assert seen_spans == [2]


def test_reasoning_tokens_and_online_image_learning() -> None:
    """T-R2-05: estimate_tokens counts reasoning_tokens and learned model@host image cost."""
    reset_learned_image_tokens()
    try:
        msg = LLMMessage.text_of("assistant", "short answer")
        base = estimate_tokens([msg])
        msg_with_rt = LLMMessage.text_of(
            "assistant", "short answer", reasoning_tokens=4000
        )
        with_rt = estimate_tokens([msg_with_rt])
        assert with_rt >= base + 3900

        # Online image token learning per model@host
        assert learned_image_tokens_for("vision-pro", "api.example.com") is None
        learned = record_observed_image_tokens(
            "vision-pro",
            "api.example.com",
            prompt_tokens=6200,
            non_image_tokens=200,
            image_count=2,
        )
        assert learned == pytest.approx(3000.0)
        img_msg = LLMMessage(
            role="user",
            content=[
                TextPart(text="describe"),
                ImagePart.from_base64("AAAA", media_type="image/png"),
            ],
        )
        est = estimate_tokens([img_msg], model="vision-pro", host="api.example.com")
        assert est >= 3000
    finally:
        reset_learned_image_tokens()


@pytest.mark.asyncio
async def test_summarizer_exponential_backoff_and_manual_reset() -> None:
    """T-R2-06: failing summarizer enters 60s -> 300s -> 900s cooldown; compact_now resets."""
    now = [1000.0]

    @dataclass
    class _FailingSummarizer:
        calls: int = 0
        should_fail: bool = True
        name: str = "test"
        model: str = "test-model"

        async def complete(self, messages, **_kwargs):
            self.calls += 1
            if self.should_fail:
                raise ConnectionError("backend timeout")
            return LLMMessage.text_of("assistant", "Clean summary."), LLMUsage()

        async def stream(self, messages, **_kwargs):
            raise NotImplementedError

    summarizer = _FailingSummarizer()
    hooks = CompactionHooks(
        max_context_tokens=200,
        threshold_ratio=0.5,
        keep_last_messages=2,
        keep_last_tool_results=0,
        summarizer=summarizer,
        clock=lambda: now[0],
    )
    head = [LLMMessage.text_of("system", "sys"), LLMMessage.text_of("user", "goal")]
    middle = [LLMMessage.text_of("assistant", "work " * 80)]

    # 1st failure -> 60s cooldown
    _, ok1 = await hooks._summarize_with_status(head, middle)
    assert not ok1
    assert summarizer.calls == 1
    assert hooks.summary_cooldown_remaining_s == pytest.approx(60.0)

    # During cooldown -> skipped without calling summarizer
    now[0] += 30.0
    _, ok_skip = await hooks._summarize_with_status(head, middle)
    assert not ok_skip
    assert summarizer.calls == 1
    assert hooks.summary_cooldown_skips == 1

    # After 60s -> 2nd failure -> 300s cooldown
    now[0] += 31.0
    _, ok2 = await hooks._summarize_with_status(head, middle)
    assert not ok2
    assert summarizer.calls == 2
    assert hooks.summary_cooldown_remaining_s == pytest.approx(300.0)

    # After 300s -> 3rd failure -> 900s cooldown
    now[0] += 301.0
    _, ok3 = await hooks._summarize_with_status(head, middle)
    assert not ok3
    assert summarizer.calls == 3
    assert hooks.summary_cooldown_remaining_s == pytest.approx(900.0)

    # Manual compact_now immediately clears cooldown and retries summarizer
    summarizer.should_fail = False
    transcript = [
        *head,
        *middle,
        LLMMessage.text_of("user", "tail 1"),
        LLMMessage.text_of("assistant", "tail 2"),
    ]
    action = await hooks.compact_now(transcript, _Ctx(5))
    assert action.rewrite is not None
    assert summarizer.calls == 4
    assert hooks.summary_cooldown_remaining_s == 0.0
    assert any("Clean summary." in m.content_text for m in action.rewrite.messages)
