"""Wave 3: approval algebra — 8-variant decisions, three persistence scopes.

Mirrors codex's ``ReviewDecision`` algebra: allow/deny across request /
session / durable scopes, ``Denied{reason}`` fed back to the model as a tool
result while the run continues, ``Abort`` ending the turn, and a fail-closed
timeout. Enforcement lives in ``ApprovalExecutor``, a ToolExecutor decorator,
so it works in front of any dispatch path (router, host reverse channel, MCP).
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from typing import Any

import pytest
from steerable_agent_protocol.generated import ToolCall, ToolResult

from steerable_agent_runtime import (
    ApprovalAborted,
    ApprovalDecision,
    ApprovalExecutor,
    ApprovalRequest,
    AutoApprover,
    CoreLoop,
    InMemoryApprovalStore,
    JsonApprovalStore,
    LLMMessage,
    LoopContext,
    RouterToolExecutor,
    SessionApprovalCache,
    ToolRouter,
    tool,
)
from steerable_agent_runtime.llm import LLMStreamChunk, LLMUsage
from steerable_agent_runtime.storage import InMemoryStorage


def _msg(role: str, text: str) -> LLMMessage:
    return LLMMessage.text_of(role, text)  # type: ignore[arg-type]


def _provider(script: list[dict[str, Any]]):
    class _FakeProvider:
        name = "fake"
        model = "fake-model"

        def __init__(self) -> None:
            self.calls: list[list[LLMMessage]] = []
            self._idx = 0

        async def complete(self, messages, *, tools=None, **kw):  # pragma: no cover
            raise NotImplementedError

        def stream(self, messages, *, tools=None, **kw) -> AsyncIterator[LLMStreamChunk]:
            self.calls.append(list(messages))
            entry = script[min(self._idx, len(script) - 1)]
            self._idx += 1

            async def _gen() -> AsyncIterator[LLMStreamChunk]:
                if entry.get("content"):
                    yield LLMStreamChunk(content_delta=entry["content"])
                for call in entry.get("tool_calls", []):
                    yield LLMStreamChunk(tool_call_delta=call)
                yield LLMStreamChunk(
                    finish_reason="tool_calls" if entry.get("tool_calls") else "stop",
                    usage=LLMUsage(prompt_tokens=5, completion_tokens=3, total_tokens=8),
                )

            return _gen()

    return _FakeProvider()


async def _collect(loop_run: AsyncIterator) -> list[Any]:
    return [e async for e in loop_run]


class _ScriptedApprover:
    """Approver returning queued decisions; records every request."""

    def __init__(self, decisions: list[ApprovalDecision]) -> None:
        self._decisions = list(decisions)
        self.requests: list[ApprovalRequest] = []

    async def approve(self, request: ApprovalRequest) -> ApprovalDecision:
        self.requests.append(request)
        if self._decisions:
            return self._decisions.pop(0)
        return ApprovalDecision("deny_once", "script exhausted")


def _router_with_tools() -> tuple[ToolRouter, dict[str, int]]:
    router = ToolRouter()
    calls: dict[str, int] = {"read_file": 0, "delete_file": 0}

    @tool(router=router, description="Read a file", mode="read")
    async def read_file(path: str) -> dict[str, str]:
        calls["read_file"] += 1
        return {"content": f"contents of {path}"}

    @tool(router=router, description="Delete a file", mode="destructive")
    async def delete_file(path: str) -> dict[str, str]:
        calls["delete_file"] += 1
        return {"deleted": path}

    return router, calls


def _call(name: str, **arguments: Any) -> ToolCall:
    return ToolCall(id="c1", name=name, arguments=arguments)


# ---------------------------------------------------------------------------
# Decision algebra
# ---------------------------------------------------------------------------


def test_decision_allowed_property() -> None:
    for kind in ("allow_once", "allow_for_session", "allow_always"):
        assert ApprovalDecision(kind).allowed, kind  # type: ignore[arg-type]
    for kind in ("deny_once", "deny_for_session", "deny_always", "abort", "timed_out"):
        assert not ApprovalDecision(kind).allowed, kind  # type: ignore[arg-type]


# ---------------------------------------------------------------------------
# AutoApprover (headless: never blocks, fails closed)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_auto_approver_allows_safe_modes() -> None:
    approver = AutoApprover()
    for mode in ("read", "safe_write"):
        decision = await approver.approve(
            ApprovalRequest(tool_name="t", arguments={}, mode=mode, category="t")  # type: ignore[arg-type]
        )
        assert decision.kind == "allow_once"


@pytest.mark.asyncio
async def test_auto_approver_denies_destructive_and_other() -> None:
    approver = AutoApprover()
    for mode in ("destructive", "other"):
        decision = await approver.approve(
            ApprovalRequest(tool_name="t", arguments={}, mode=mode, category="t")  # type: ignore[arg-type]
        )
        assert decision.kind == "deny_once"
        assert "headless" in decision.reason


# ---------------------------------------------------------------------------
# ApprovalExecutor over a router
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_allow_once_executes_and_bridges_require_consent() -> None:
    router, calls = _router_with_tools()
    # delete_file is destructive → require_consent=True on registration; the
    # approval bridge (ctx.consent_granted) must satisfy the router's gate.
    executor = ApprovalExecutor(
        RouterToolExecutor(router),
        _ScriptedApprover([ApprovalDecision("allow_once")]),
    )
    result = await executor.execute(_call("delete_file", path="/tmp/x"), LoopContext())
    assert result.success, result.error
    assert calls["delete_file"] == 1


@pytest.mark.asyncio
async def test_deny_once_returns_denied_result_without_executing() -> None:
    router, calls = _router_with_tools()
    executor = ApprovalExecutor(
        RouterToolExecutor(router),
        _ScriptedApprover([ApprovalDecision("deny_once", "not today")]),
    )
    result = await executor.execute(_call("delete_file", path="/tmp/x"), LoopContext())
    assert not result.success
    assert result.error == "approval_denied"
    assert result.data["approval"] == "deny_once"
    assert "not today" in result.data["message"]
    assert calls["delete_file"] == 0


@pytest.mark.asyncio
async def test_abort_raises() -> None:
    router, _calls = _router_with_tools()
    executor = ApprovalExecutor(
        RouterToolExecutor(router),
        _ScriptedApprover([ApprovalDecision("abort", "stop everything")]),
    )
    with pytest.raises(ApprovalAborted, match="stop everything"):
        await executor.execute(_call("delete_file", path="/tmp/x"), LoopContext())


@pytest.mark.asyncio
async def test_session_scope_caches_per_category() -> None:
    router, calls = _router_with_tools()
    approver = _ScriptedApprover([ApprovalDecision("allow_for_session")])
    executor = ApprovalExecutor(
        RouterToolExecutor(router), approver, session=SessionApprovalCache()
    )
    ctx = LoopContext()
    first = await executor.execute(_call("delete_file", path="/a"), ctx)
    second = await executor.execute(_call("delete_file", path="/b"), ctx)
    assert first.success and second.success
    assert calls["delete_file"] == 2
    # The second call in the same category was decided by the cache.
    assert len(approver.requests) == 1
    assert second.data["_approval"]["cached"] is True
    assert second.data["_approval"]["kind"] == "allow_for_session"
    assert first.data["_approval"].get("cached") is not True


@pytest.mark.asyncio
async def test_unattended_allow_marks_the_tool_row() -> None:
    router, calls = _router_with_tools()
    executor = ApprovalExecutor(
        RouterToolExecutor(router),
        _ScriptedApprover(
            [
                ApprovalDecision("allow_once", "unattended"),
                ApprovalDecision("allow_once", "ok"),
            ]
        ),
    )
    marked = await executor.execute(_call("delete_file", path="/tmp/x"), LoopContext())
    plain = await executor.execute(_call("delete_file", path="/tmp/y"), LoopContext())
    assert marked.success and plain.success
    assert calls["delete_file"] == 2
    assert marked.data["_approval"]["auto"] is True
    assert marked.data["_approval"]["kind"] == "allow_once"
    assert plain.data["_approval"].get("auto") is not True


@pytest.mark.asyncio
async def test_session_allow_marker_precedes_a_large_result() -> None:
    class _Blob:
        async def execute(self, _call: ToolCall, _ctx: object) -> ToolResult:
            return ToolResult(
                success=True,
                data={"blob": "x" * 500, "_sandbox": {"enforcement": "workspace"}},
            )

    executor = ApprovalExecutor(
        _Blob(),
        _ScriptedApprover([ApprovalDecision("allow_for_session")]),
        session=SessionApprovalCache(),
    )
    result = await executor.execute(_call("write_file", path="/a"), LoopContext())
    assert list(result.data)[:2] == ["_sandbox", "_approval"]
    assert result.data["blob"] == "x" * 500


@pytest.mark.asyncio
async def test_session_deny_caches_per_category() -> None:
    router, calls = _router_with_tools()
    approver = _ScriptedApprover([ApprovalDecision("deny_for_session", "no deletes")])
    executor = ApprovalExecutor(
        RouterToolExecutor(router), approver, session=SessionApprovalCache()
    )
    ctx = LoopContext()
    first = await executor.execute(_call("delete_file", path="/a"), ctx)
    second = await executor.execute(_call("delete_file", path="/b"), ctx)
    assert first.error == "approval_denied" and second.error == "approval_denied"
    assert second.data["approval"] == "deny_for_session"
    assert calls["delete_file"] == 0
    assert len(approver.requests) == 1


@pytest.mark.asyncio
async def test_durable_scope_persists_across_executors() -> None:
    router, calls = _router_with_tools()
    store = InMemoryApprovalStore()
    approver = _ScriptedApprover([ApprovalDecision("allow_always")])
    executor = ApprovalExecutor(
        RouterToolExecutor(router), approver, store=store
    )
    result = await executor.execute(_call("delete_file", path="/a"), LoopContext())
    assert result.success

    # A new executor over the same store (a later session) applies the
    # durable decision without asking any approver.
    store2_view = ApprovalExecutor(
        RouterToolExecutor(router),
        _ScriptedApprover([]),  # would deny if asked
        store=store,
    )
    again = await store2_view.execute(_call("delete_file", path="/b"), LoopContext())
    assert again.success, again.error
    assert calls["delete_file"] == 2


@pytest.mark.asyncio
async def test_durable_deny_persists() -> None:
    router, calls = _router_with_tools()
    store = InMemoryApprovalStore()
    executor = ApprovalExecutor(
        RouterToolExecutor(router),
        _ScriptedApprover([ApprovalDecision("deny_always", "never delete")]),
        store=store,
    )
    await executor.execute(_call("delete_file", path="/a"), LoopContext())

    later = ApprovalExecutor(
        RouterToolExecutor(router), _ScriptedApprover([]), store=store
    )
    result = await later.execute(_call("delete_file", path="/b"), LoopContext())
    assert result.error == "approval_denied"
    assert result.data["approval"] == "deny_always"
    assert calls["delete_file"] == 0


@pytest.mark.asyncio
async def test_durable_wins_over_session() -> None:
    router, calls = _router_with_tools()
    store = InMemoryApprovalStore()
    store.put("delete_file", "deny_always")
    session = SessionApprovalCache()
    session.put("delete_file", "allow_for_session")
    executor = ApprovalExecutor(
        RouterToolExecutor(router),
        _ScriptedApprover([]),
        session=session,
        store=store,
    )
    result = await executor.execute(_call("delete_file", path="/a"), LoopContext())
    assert result.error == "approval_denied"
    assert calls["delete_file"] == 0


@pytest.mark.asyncio
async def test_approver_timeout_fails_closed() -> None:
    class _HangingApprover:
        async def approve(self, request: ApprovalRequest) -> ApprovalDecision:
            await asyncio.sleep(60)
            return ApprovalDecision("allow_once")  # pragma: no cover

    router, calls = _router_with_tools()
    executor = ApprovalExecutor(
        RouterToolExecutor(router), _HangingApprover(), timeout_s=0.05
    )
    result = await executor.execute(_call("delete_file", path="/a"), LoopContext())
    assert result.error == "approval_denied"
    assert result.data["approval"] == "timed_out"
    assert calls["delete_file"] == 0


@pytest.mark.asyncio
async def test_custom_resolver_groups_categories() -> None:
    """Two tools sharing a resolver-assigned category share one decision."""
    router, calls = _router_with_tools()
    approver = _ScriptedApprover([ApprovalDecision("allow_for_session")])

    def by_mode(call: ToolCall, ctx: LoopContext) -> ApprovalRequest:
        registered = router.get(call.name)
        return ApprovalRequest(
            tool_name=call.name,
            arguments=call.arguments or {},
            mode=registered.mode if registered else "other",
            category=registered.mode if registered else "other",
            round_index=ctx.round_index,
        )

    executor = ApprovalExecutor(
        RouterToolExecutor(router),
        approver,
        session=SessionApprovalCache(),
        resolve=by_mode,
    )
    ctx = LoopContext()
    await executor.execute(_call("delete_file", path="/a"), ctx)
    # A second destructive tool would share the "destructive" category; with
    # only one destructive tool registered, re-call the same one.
    await executor.execute(_call("delete_file", path="/b"), ctx)
    assert calls["delete_file"] == 2
    assert len(approver.requests) == 1


@pytest.mark.asyncio
async def test_durable_variant_without_store_degrades_to_session() -> None:
    router, calls = _router_with_tools()
    approver = _ScriptedApprover([ApprovalDecision("allow_always")])
    executor = ApprovalExecutor(
        RouterToolExecutor(router), approver, session=SessionApprovalCache()
    )
    ctx = LoopContext()
    await executor.execute(_call("delete_file", path="/a"), ctx)
    await executor.execute(_call("delete_file", path="/b"), ctx)
    assert calls["delete_file"] == 2
    assert len(approver.requests) == 1  # degraded to session scope


# ---------------------------------------------------------------------------
# Stores
# ---------------------------------------------------------------------------


def test_session_cache_rejects_non_session_kinds() -> None:
    cache = SessionApprovalCache()
    with pytest.raises(ValueError, match="not a session-scope kind"):
        cache.put("bash", "allow_always")


def test_json_store_round_trip(tmp_path) -> None:
    path = tmp_path / "approvals" / "decisions.json"
    store = JsonApprovalStore(path)
    assert store.load() == {}
    store.put("bash", "allow_always")
    store.put("delete_file", "deny_always")
    assert JsonApprovalStore(path).load() == {
        "bash": "allow_always",
        "delete_file": "deny_always",
    }


def test_json_store_rejects_non_durable_kinds(tmp_path) -> None:
    store = JsonApprovalStore(tmp_path / "d.json")
    with pytest.raises(ValueError, match="not a durable-scope kind"):
        store.put("bash", "allow_once")


def test_json_store_corrupt_file_fails_closed(tmp_path) -> None:
    path = tmp_path / "d.json"
    path.write_text("{not json", encoding="utf-8")
    assert JsonApprovalStore(path).load() == {}


# ---------------------------------------------------------------------------
# Loop integration: denial feeds back, abort ends the turn
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_loop_denial_feeds_back_and_continues() -> None:
    router, calls = _router_with_tools()
    executor = ApprovalExecutor(
        RouterToolExecutor(router),
        _ScriptedApprover([ApprovalDecision("deny_once", "user said no")]),
    )
    provider = _provider(
        [
            {"tool_calls": [ToolCall(id="d1", name="delete_file", arguments={"path": "/x"})]},
            {"content": "Understood, I will not delete anything."},
        ]
    )
    loop = CoreLoop(provider, executor)
    events = await _collect(
        loop.run([_msg("user", "delete /x")], tools=router.describe_model())
    )

    assert events[-1].kind == "completion"
    assert calls["delete_file"] == 0
    # The denial reached the model as a tool result; the model reacted and
    # completed instead of the turn failing.
    tool_messages = [
        m
        for call in provider.calls
        for m in call
        if m.role == "tool" and m.name == "delete_file"
    ]
    assert tool_messages, "denial must be model-visible"
    assert "user said no" in tool_messages[0].content_text
    assert events[-1].data["status"] == "completed"


@pytest.mark.asyncio
async def test_loop_abort_ends_turn_with_full_tool_responses() -> None:
    router, calls = _router_with_tools()
    executor = ApprovalExecutor(
        RouterToolExecutor(router),
        _ScriptedApprover([ApprovalDecision("abort", "user cancelled")]),
    )
    # Two serial calls (read_file is not concurrency-safe by default): the
    # first aborts, the second must still gain a (skip) tool response or the
    # transcript would dangle.
    provider = _provider(
        [
            {
                "tool_calls": [
                    ToolCall(id="d1", name="delete_file", arguments={"path": "/x"}),
                    ToolCall(id="d2", name="delete_file", arguments={"path": "/y"}),
                ]
            },
            {"content": "unreachable"},
        ]
    )
    storage = InMemoryStorage()
    loop = CoreLoop(provider, executor, history_store=storage, record_id="chat_1")
    events = await _collect(
        loop.run(
            [_msg("user", "delete both")],
            tools=router.describe_model(),
            chat_id="chat_1",
        )
    )

    assert calls["delete_file"] == 0
    assert events[-1].data["status"] == "failed"
    assert "approval aborted" in events[-1].data["reason"]
    assert "user cancelled" in events[-1].data["reason"]

    # Every tool_call in the record has a response: the aborted call's error
    # result and a skip notice for the never-executed second call.
    entries = await storage.list_history("chat_1")
    kinds = [e["kind"] for e in entries]
    assert kinds == ["user", "assistant", "tool", "loop.abort_skip"]
    aborted = entries[2]["message"]["content"][0]["text"]
    skipped = entries[3]["message"]["content"][0]["text"]
    assert "user cancelled" in aborted
    assert "not executed" in skipped
    assert entries[3]["message"]["tool_call_id"] == "d2"


# ---------------------------------------------------------------------------
# In-project paths skip the prompt
# ---------------------------------------------------------------------------


def _request(name: str, arguments: dict[str, Any]) -> ApprovalRequest:
    return ApprovalRequest(
        tool_name=name,
        arguments=arguments,
        mode="other",
        category=name,
        round_index=0,
        call_id="c1",
    )


@pytest.mark.asyncio
async def test_workspace_auto_approver_allows_paths_inside_writable_roots(tmp_path) -> None:
    from steerable_agent_runtime.approval import WorkspaceAutoApprover

    project = tmp_path / "111-2"
    project.mkdir()
    inner = _ScriptedApprover([ApprovalDecision("deny_once", "should not ask")])
    approver = WorkspaceAutoApprover(inner, [str(project)])
    pptx = project / "自我介绍.pptx"

    decision = await approver.approve(
        _request("present_files", {"files": [{"path": str(pptx), "description": "deck"}]})
    )
    nested = await approver.approve(
        _request("local_write_file", {"path": str(project / "notes" / "a.md"), "content": "x"})
    )
    relative = await approver.approve(
        _request("local_read_file", {"path": "notes/a.md"})
    )

    assert decision.kind == "allow_once"
    assert nested.kind == "allow_once"
    assert relative.kind == "allow_once"
    assert inner.requests == []


@pytest.mark.asyncio
async def test_workspace_auto_approver_allows_named_host_control_tools() -> None:
    from steerable_agent_runtime.approval import WorkspaceAutoApprover

    inner = _ScriptedApprover([ApprovalDecision("deny_once", "should not ask")])
    approver = WorkspaceAutoApprover(
        inner,
        [],
        auto_allow_tools=("update_goal", "loop_stop"),
    )

    goal = await approver.approve(_request("update_goal", {"action": "complete"}))
    loop = await approver.approve(_request("loop_stop", {"id": "loop-1"}))

    assert goal.kind == "allow_once"
    assert loop.kind == "allow_once"
    assert inner.requests == []


@pytest.mark.asyncio
async def test_workspace_auto_approver_asks_when_a_path_leaves_the_project(tmp_path) -> None:
    from steerable_agent_runtime.approval import WorkspaceAutoApprover

    project = tmp_path / "proj"
    project.mkdir()
    inner = _ScriptedApprover([ApprovalDecision("allow_once", "user allowed")] * 5)
    approver = WorkspaceAutoApprover(inner, [str(project)])

    outside = await approver.approve(
        _request("present_files", {"files": [{"path": str(tmp_path / "other" / "a.pptx")}]})
    )
    sibling = await approver.approve(
        _request("local_read_file", {"path": str(tmp_path / "proj-evil" / "secret")})
    )
    escaped = await approver.approve(
        _request("local_read_file", {"path": "../outside.txt"})
    )
    mixed = await approver.approve(
        _request(
            "present_files",
            {"files": [{"path": str(project / "in.pptx")}, {"path": str(tmp_path / "out.pptx")}]},
        )
    )
    shell = await approver.approve(
        _request("local_exec_shell", {"command": "ls", "cwd": str(project)})
    )

    assert [item.kind for item in (outside, sibling, escaped, mixed, shell)] == ["allow_once"] * 5
    assert [item.tool_name for item in inner.requests] == [
        "present_files",
        "local_read_file",
        "local_read_file",
        "present_files",
        "local_exec_shell",
    ]


@pytest.mark.asyncio
async def test_workspace_auto_approver_does_not_cache_the_tool_name(tmp_path) -> None:
    from steerable_agent_runtime.approval import WorkspaceAutoApprover

    project = tmp_path / "proj"
    project.mkdir()
    inner = _ScriptedApprover([ApprovalDecision("deny_once", "outside")])
    approver = WorkspaceAutoApprover(inner, [str(project)])

    inside = await approver.approve(
        _request("present_files", {"files": [{"path": str(project / "a.pptx")}]})
    )
    outside = await approver.approve(
        _request("present_files", {"files": [{"path": str(tmp_path / "b.pptx")}]})
    )

    assert inside.kind == "allow_once"
    assert outside.kind == "deny_once"
    assert len(inner.requests) == 1


@pytest.mark.asyncio
async def test_workspace_auto_approver_allows_sandboxed_shell_inside_writable_roots(tmp_path) -> None:
    from steerable_agent_runtime.approval import WorkspaceAutoApprover

    project = tmp_path / "111-2"
    project.mkdir()
    source = tmp_path / "sources"
    source.mkdir()
    inner = _ScriptedApprover([ApprovalDecision("deny_once", "should not ask")])
    approver = WorkspaceAutoApprover(inner, [str(project), str(source)], sandbox_enforced=True)

    omitted = await approver.approve(_request("local_exec_shell", {"command": "mkdir notes"}))
    nested = await approver.approve(
        _request("local_exec_shell", {"command": "touch a.md", "cwd": str(project / "notes")})
    )
    linked = await approver.approve(
        _request("bash", {"command": "ls", "cwd": str(source / "raw")})
    )
    relative = await approver.approve(
        _request("shell", {"command": "pwd", "cwd": "subdir"})
    )

    assert omitted.kind == "allow_once"
    assert nested.kind == "allow_once"
    assert linked.kind == "allow_once"
    assert relative.kind == "allow_once"
    assert inner.requests == []


@pytest.mark.asyncio
async def test_workspace_auto_approver_asks_for_shell_that_leaves_the_sandbox(tmp_path) -> None:
    from steerable_agent_runtime.approval import WorkspaceAutoApprover

    project = tmp_path / "111-2"
    project.mkdir()
    inner = _ScriptedApprover([ApprovalDecision("allow_once", "user allowed")] * 3)
    confined = WorkspaceAutoApprover(inner, [str(project)], sandbox_enforced=True)
    open_sandbox = WorkspaceAutoApprover(inner, [str(project)], sandbox_enforced=False)

    outside = await confined.approve(
        _request("local_exec_shell", {"command": "ls", "cwd": str(tmp_path / "other")})
    )
    climbed = await confined.approve(
        _request("local_exec_shell", {"command": "ls", "cwd": "../outside"})
    )
    unsandboxed = await open_sandbox.approve(
        _request("local_exec_shell", {"command": "ls", "cwd": str(project)})
    )

    assert [item.kind for item in (outside, climbed, unsandboxed)] == ["allow_once"] * 3
    assert [item.tool_name for item in inner.requests] == ["local_exec_shell"] * 3


def test_symlink_into_the_project_is_inside_and_a_link_out_is_not(tmp_path) -> None:
    from steerable_agent_runtime.approval import path_inside_writable_roots

    project = tmp_path / "repo"
    project.mkdir()
    link = tmp_path / "link"
    link.symlink_to(project, target_is_directory=True)
    outside = tmp_path / "other"
    outside.mkdir()
    escape = project / "escape"
    escape.symlink_to(outside, target_is_directory=True)
    assert path_inside_writable_roots(str(link / "a.txt"), [str(project)])
    assert not path_inside_writable_roots(str(escape / "x.txt"), [str(project)])
    assert path_inside_writable_roots("a.txt", [str(project)], base=str(project))
    assert not path_inside_writable_roots("escape/x.txt", [str(project)], base=str(project))


@pytest.mark.asyncio
async def test_relative_symlink_out_of_the_project_asks(tmp_path) -> None:
    from steerable_agent_runtime.approval import WorkspaceAutoApprover

    project = tmp_path / "repo"
    project.mkdir()
    outside = tmp_path / "other"
    outside.mkdir()
    (project / "escape").symlink_to(outside, target_is_directory=True)
    inner = _ScriptedApprover([ApprovalDecision("allow_once", "user allowed")] * 2)
    approver = WorkspaceAutoApprover(
        inner,
        [str(project)],
        sandbox_enforced=True,
        path_base=str(project),
    )

    read = await approver.approve(_request("local_read_file", {"path": "escape/secret"}))
    shell = await approver.approve(
        _request("local_exec_shell", {"command": "ls", "cwd": "escape"})
    )

    assert read.kind == "allow_once"
    assert shell.kind == "allow_once"
    assert [item.tool_name for item in inner.requests] == [
        "local_read_file",
        "local_exec_shell",
    ]


def test_windows_project_path_ignores_letter_case() -> None:
    import ntpath

    from steerable_agent_runtime.approval import path_inside_writable_roots

    assert path_inside_writable_roots(
        r"c:\work\repo\a.txt",
        [r"C:\Work\Repo"],
        pathmod=ntpath,
    )
    assert path_inside_writable_roots(r"src\a.txt", [r"C:\Work\Repo"], pathmod=ntpath)
    assert not path_inside_writable_roots(
        r"C:\Work\Repo-extra\a.txt",
        [r"C:\Work\Repo"],
        pathmod=ntpath,
    )
    assert not path_inside_writable_roots(
        r"D:\Work\Repo\a.txt",
        [r"C:\Work\Repo"],
        pathmod=ntpath,
    )
    assert not path_inside_writable_roots(r"..\secret", [r"C:\Work\Repo"], pathmod=ntpath)


@pytest.mark.asyncio
async def test_workspace_auto_approver_allows_declared_read_without_a_path() -> None:
    from steerable_agent_runtime.approval import WorkspaceAutoApprover

    inner = _ScriptedApprover([ApprovalDecision("deny_once", "should not ask")])
    approver = WorkspaceAutoApprover(inner, ["/proj"])
    decision = await approver.approve(
        ApprovalRequest(
            tool_name="browser_scroll",
            arguments={},
            mode="read",
            category="browser",
        )
    )
    assert decision.kind == "allow_once"
    assert decision.reason == "declared read-only tool"
    assert inner.requests == []


@pytest.mark.asyncio
async def test_workspace_auto_approver_does_not_allow_read_outside_project(tmp_path) -> None:
    from steerable_agent_runtime.approval import WorkspaceAutoApprover

    project = tmp_path / "repo"
    project.mkdir()
    inner = _ScriptedApprover([ApprovalDecision("deny_once", "ask")])
    approver = WorkspaceAutoApprover(inner, [str(project)])
    decision = await approver.approve(
        ApprovalRequest(
            tool_name="local_read_file",
            arguments={"path": str(tmp_path / "id_rsa")},
            mode="read",
            category="local_read_file",
        )
    )
    assert decision.kind == "deny_once"
    assert [item.tool_name for item in inner.requests] == ["local_read_file"]


def test_declared_resolver_keeps_declaration_and_infers_the_rest() -> None:
    from steerable_agent_runtime.approval import declared_resolver

    resolve = declared_resolver(
        [
            {
                "type": "function",
                "function": {"name": "browser_scroll", "parameters": {}},
                "mode": "read",
                "approvalCategory": "browser",
            },
            {
                "type": "function",
                "function": {"name": "get_secret", "parameters": {}},
                "mode": "external",
            },
            {"type": "function", "function": {"name": "delete_file", "parameters": {}}},
        ]
    )
    ctx = LoopContext()
    scroll = resolve(ToolCall(id="c1", name="browser_scroll", arguments={}), ctx)
    secret = resolve(ToolCall(id="c2", name="get_secret", arguments={}), ctx)
    delete = resolve(ToolCall(id="c3", name="delete_file", arguments={}), ctx)
    missing = resolve(ToolCall(id="c4", name="mystery_tool", arguments={}), ctx)
    assert (scroll.mode, scroll.category) == ("read", "browser")
    assert (secret.mode, secret.category) == ("external", "get_secret")
    assert (delete.mode, delete.category) == ("destructive", "delete_file")
    assert (missing.mode, missing.category) == ("other", "mystery_tool")


def test_declared_resolver_without_fields_matches_name_inference() -> None:
    from steerable_agent_runtime.approval import declared_resolver

    resolve = declared_resolver(None)
    ctx = LoopContext()
    delete = resolve(ToolCall(id="c1", name="delete_file", arguments={}), ctx)
    read = resolve(ToolCall(id="c2", name="read_notes", arguments={}), ctx)
    assert (delete.mode, delete.category) == ("destructive", "delete_file")
    assert (read.mode, read.category) == ("read", "read_notes")


@pytest.mark.asyncio
async def test_browser_scroll_skips_and_one_session_allow_covers_the_category() -> None:
    from steerable_agent_runtime.approval import WorkspaceAutoApprover, declared_resolver

    router = ToolRouter()
    calls = {"browser_scroll": 0, "browser_navigate": 0, "browser_click": 0, "mystery_tool": 0}

    @tool(router=router, name="browser_scroll", description="scroll", mode="read")
    async def browser_scroll() -> dict[str, bool]:
        calls["browser_scroll"] += 1
        return {"ok": True}

    @tool(router=router, name="browser_navigate", description="open", mode="external")
    async def browser_navigate() -> dict[str, bool]:
        calls["browser_navigate"] += 1
        return {"ok": True}

    @tool(router=router, name="browser_click", description="click", mode="external")
    async def browser_click() -> dict[str, bool]:
        calls["browser_click"] += 1
        return {"ok": True}

    @tool(router=router, name="mystery_tool", description="mystery", mode="other")
    async def mystery_tool() -> dict[str, bool]:
        calls["mystery_tool"] += 1
        return {"ok": True}

    inner = _ScriptedApprover([
        ApprovalDecision("allow_for_session", "ok"),
        ApprovalDecision("allow_once", "ok"),
    ])
    executor = ApprovalExecutor(
        RouterToolExecutor(router),
        WorkspaceAutoApprover(inner, ["/proj"]),
        session=SessionApprovalCache(),
        resolve=declared_resolver([
            {
                "type": "function",
                "function": {"name": "browser_scroll", "parameters": {}},
                "mode": "read",
                "approvalCategory": "browser",
            },
            {
                "type": "function",
                "function": {"name": "browser_navigate", "parameters": {}},
                "mode": "external",
                "approvalCategory": "browser",
            },
            {
                "type": "function",
                "function": {"name": "browser_click", "parameters": {}},
                "mode": "external",
                "approvalCategory": "browser",
            },
        ]),
    )
    ctx = LoopContext()
    scroll = await executor.execute(ToolCall(id="c1", name="browser_scroll", arguments={}), ctx)
    navigate = await executor.execute(ToolCall(id="c2", name="browser_navigate", arguments={}), ctx)
    click = await executor.execute(ToolCall(id="c3", name="browser_click", arguments={}), ctx)
    mystery = await executor.execute(ToolCall(id="c4", name="mystery_tool", arguments={}), ctx)

    assert scroll.success and navigate.success and click.success and mystery.success
    assert calls == {"browser_scroll": 1, "browser_navigate": 1, "browser_click": 1, "mystery_tool": 1}
    assert [item.tool_name for item in inner.requests] == ["browser_navigate", "mystery_tool"]
    assert (inner.requests[1].mode, inner.requests[1].category) == ("other", "mystery_tool")
    assert navigate.data["_approval"]["kind"] == "allow_for_session"
    assert navigate.data["_approval"].get("cached") is not True
    assert click.data["_approval"] == {
        "kind": "allow_for_session",
        "category": "browser",
        "cached": True,
    }


@pytest.mark.asyncio
async def test_old_browser_navigate_allow_always_does_not_cover_browser(tmp_path) -> None:
    """v0.2.31 stored the tool name. The declared category is `browser`, so that entry does not apply."""
    from steerable_agent_runtime.approval import WorkspaceAutoApprover, declared_resolver

    router = ToolRouter()
    calls = {"browser_navigate": 0}

    @tool(router=router, name="browser_navigate", description="open", mode="external")
    async def browser_navigate() -> dict[str, bool]:
        calls["browser_navigate"] += 1
        return {"ok": True}

    tools = [{
        "type": "function",
        "function": {"name": "browser_navigate", "parameters": {}},
        "mode": "external",
        "approvalCategory": "browser",
    }]
    legacy = JsonApprovalStore(tmp_path / "approvals.json")
    legacy.put("browser_navigate", "allow_always")
    inner = _ScriptedApprover([ApprovalDecision("allow_always", "keep")])
    executor = ApprovalExecutor(
        RouterToolExecutor(router),
        WorkspaceAutoApprover(inner, ["/proj"]),
        session=SessionApprovalCache(),
        store=legacy,
        resolve=declared_resolver(tools),
    )
    result = await executor.execute(
        ToolCall(id="c1", name="browser_navigate", arguments={}),
        LoopContext(),
    )
    assert result.success
    assert calls["browser_navigate"] == 1
    assert [item.category for item in inner.requests] == ["browser"]
    assert legacy.load() == {
        "browser_navigate": "allow_always",
        "browser": "allow_always",
    }
    again = await executor.execute(
        ToolCall(id="c2", name="browser_navigate", arguments={}),
        LoopContext(),
    )
    assert again.success
    assert calls["browser_navigate"] == 2
    assert len(inner.requests) == 1


@pytest.mark.asyncio
async def test_subagent_child_reuses_the_parent_approval_session() -> None:
    from steerable_agent_runtime import SubagentConfig, SubagentExecutor
    from steerable_agent_runtime.approval import WorkspaceAutoApprover, declared_resolver

    router = ToolRouter()

    @tool(router=router, name="browser_navigate", description="open", mode="external")
    async def browser_navigate() -> dict[str, bool]:
        return {"ok": True}

    @tool(router=router, name="browser_click", description="click", mode="external")
    async def browser_click() -> dict[str, bool]:
        return {"ok": True}

    inner = _ScriptedApprover([ApprovalDecision("allow_for_session", "ok")])
    parent = ApprovalExecutor(
        RouterToolExecutor(router),
        WorkspaceAutoApprover(inner, ["/proj"]),
        session=SessionApprovalCache(),
        resolve=declared_resolver([
            {
                "type": "function",
                "function": {"name": "browser_navigate", "parameters": {}},
                "mode": "external",
                "approvalCategory": "browser",
            },
            {
                "type": "function",
                "function": {"name": "browser_click", "parameters": {}},
                "mode": "external",
                "approvalCategory": "browser",
            },
        ]),
    )
    child = SubagentExecutor(parent, object())._child_executor(SubagentConfig())
    assert child is parent
    ctx = LoopContext()
    await parent.execute(ToolCall(id="c1", name="browser_navigate", arguments={}), ctx)
    click = await child.execute(ToolCall(id="c2", name="browser_click", arguments={}), ctx)
    assert click.success
    assert [item.tool_name for item in inner.requests] == ["browser_navigate"]
    assert click.data["_approval"]["cached"] is True


def test_json_approval_store_mixed_by_policy_and_nested_values_do_not_crash(tmp_path) -> None:
    """Regression: `_by_policy` dict in approvals.json must not raise `unhashable type: 'dict'`."""
    import json
    from steerable_agent_runtime.approval_policy import (
        JsonApprovalPolicyStore,
        rule_from_amendment,
    )
    from steerable_agent_runtime.approval import ApprovalRequest

    store_file = tmp_path / "approvals.json"
    store_file.write_text(
        json.dumps(
            {
                "local_exec_shell": "allow_always",
                "corrupt_nested": {"bad": True},
                "_by_policy": {
                    "deadbeef" * 4: {
                        "browser": "allow_always",
                        "nested_obj": {"ignored": 1},
                    }
                },
            }
        ),
        encoding="utf-8",
    )

    legacy = JsonApprovalStore(store_file)
    assert legacy.load() == {"local_exec_shell": "allow_always"}

    # Updating legacy store preserves `_by_policy` buckets written by digest-aware hosts.
    legacy.put("glob", "allow_always")
    scoped = JsonApprovalStore(store_file, policy_digest="deadbeef" * 4)
    assert scoped.load() == {"browser": "allow_always"}
    assert legacy.load() == {
        "local_exec_shell": "allow_always",
        "glob": "allow_always",
    }

    policy_file = tmp_path / "approval-policy.json"
    policy_file.write_text(
        json.dumps({"version": 1, "rules": [{"tool": "bash", "decision": {"bad": 1}}]}),
        encoding="utf-8",
    )
    assert JsonApprovalPolicyStore(policy_file).load().rules == []
    req = ApprovalRequest(tool_name="bash", arguments={}, mode="destructive", category="bash")
    assert rule_from_amendment(req, {"decision": {"bad": 1}}) is None

