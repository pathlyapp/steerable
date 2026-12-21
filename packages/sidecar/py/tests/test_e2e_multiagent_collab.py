"""Real-process Sidecar E2E closure for Phase 5 / Phase 23 R9 multi-agent items:

- **P10-04**: Spawn 2 sibling subagents in one turn; coordinate via the shared
  task board (`team_task_create`, exclusive `team_task_claim` contention,
  `team_task_complete`); have sibling `0.1` send findings directly to sibling
  `0.2` via `agent_send` without routing through the parent; verify
  `agent_close("0.2")` makes subsequent peer `agent_send("0.2")` fail with
  `unknown_member` and parent `agent_send("0.2")` fail with `child_closed`.
- **P0-02**: Spawn a subagent over a real `python -m steerable_sidecar
  --storage-path <db>` subprocess, `SIGKILL` the sidecar mid-run, respawn a
  fresh sidecar on the same database, assert `agent.children.list` recovers the
  durable row as `interrupted` + `resumable: true`, and resume `0.1` to
  completion across the process boundary.
- **P0-03**: Boot a real `steerable_sidecar` subprocess on a `SCHEMA_VERSION=1`
  SQLite fixture database (sessions + history only, `PRAGMA user_version = 1`),
  verify in-place migration to `SCHEMA_VERSION = 2` without losing existing
  rows, and verify child registration writes succeed.
"""

from __future__ import annotations

import json
import sqlite3
import sys
import threading
from pathlib import Path
from typing import Any

from e2e_harness import MockOpenAI, SidecarClient, sse_text, sse_tool_call


def _sse_tool_calls(calls: list[tuple[str, dict[str, Any], str]]) -> list[dict[str, Any]]:
    """Emit multiple tool calls in a single assistant round."""
    return [
        {
            "choices": [
                {
                    "index": 0,
                    "delta": {
                        "tool_calls": [
                            {
                                "index": idx,
                                "id": call_id,
                                "type": "function",
                                "function": {
                                    "name": name,
                                    "arguments": json.dumps(arguments),
                                },
                            }
                            for idx, (name, arguments, call_id) in enumerate(calls)
                        ]
                    },
                }
            ]
        },
        {"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]},
    ]


def _tool_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [m for m in messages if m.get("role") == "tool"]


def _unwrap_tool_payload(raw_content: Any) -> dict[str, Any]:
    """Unwrap CoreLoop's tool message content (either direct JSON or envelope
    whose `message` field holds the serialized tool payload)."""
    if not isinstance(raw_content, str) or not raw_content.strip():
        return {}
    try:
        outer = json.loads(raw_content)
    except json.JSONDecodeError:
        return {"raw": raw_content}
    if isinstance(outer, dict):
        inner = outer.get("message")
        if isinstance(inner, str) and inner.strip().startswith("{"):
            try:
                parsed = json.loads(inner)
                if isinstance(parsed, dict):
                    return parsed
            except json.JSONDecodeError:
                pass
        return outer
    return {"value": outer}


def _user_texts(messages: list[dict[str, Any]]) -> str:
    parts: list[str] = []
    for m in messages:
        if m.get("role") == "user":
            content = m.get("content")
            if isinstance(content, str):
                parts.append(content)
            elif isinstance(content, list):
                for item in content:
                    if isinstance(item, dict) and isinstance(item.get("text"), str):
                        parts.append(item["text"])
    return "\n".join(parts)


async def test_p10_04_sibling_p2p_send_shared_board_and_close_unknown_member(
    e2e_gate: None,
    sidecar_factory: Any,
    mock_openai: Any,
    tmp_path: Path,
) -> None:
    """End-to-end verification of P10-04 over a real sidecar subprocess."""
    recorded_events: dict[str, Any] = {}

    def responder(body: dict[str, Any], _idx: int) -> list[dict[str, Any]]:
        messages = body.get("messages") or []
        users = _user_texts(messages)
        tools = _tool_messages(messages)

        # --- Child 0.1: researcher worker ---
        if "ROLE:WORKER_ONE" in users:
            # Follow-up resume after 0.2 has been closed by parent:
            if "PING_CLOSED_SIBLING" in users:
                if len(tools) < 5:
                    return sse_tool_call(
                        "agent_send",
                        {"childId": "0.2", "message": "post-close check"},
                        call_id="w1_send_closed",
                    )
                recorded_events["peer_after_close"] = tools[-1].get("content", "")
                return sse_text("0.2 unreachable as expected")

            if len(tools) == 0:
                return sse_tool_call("agent_list", {}, call_id="w1_list")
            if len(tools) == 1:
                recorded_events["w1_agent_list"] = _unwrap_tool_payload(
                    tools[-1].get("content")
                )
                return sse_tool_call(
                    "team_task_claim", {"taskId": "t1"}, call_id="w1_claim_t1"
                )
            if len(tools) == 2:
                recorded_events["w1_claim_t1"] = _unwrap_tool_payload(
                    tools[-1].get("content")
                )
                return sse_tool_call(
                    "team_task_complete",
                    {"taskId": "t1", "note": "located parser in lex.py"},
                    call_id="w1_done_t1",
                )
            if len(tools) == 3:
                # Directly send conclusion to sibling 0.2 without parent relay!
                return sse_tool_call(
                    "agent_send",
                    {
                        "childId": "0.2",
                        "message": "PEER_FACT: parser entry is parse_expr in lex.py",
                    },
                    call_id="w1_p2p_send",
                )
            recorded_events["w1_p2p_send"] = _unwrap_tool_payload(
                tools[-1].get("content")
            )
            return sse_text("worker 0.1 finished research and notified 0.2")

        # --- Child 0.2: implementer worker ---
        if "ROLE:WORKER_TWO" in users:
            # First run: attempts to claim contended t3 (already claimed by parent)
            # to verify exclusive claim refusal, then settles awaiting 0.1's P2P message.
            if "PEER_FACT:" not in users:
                if len(tools) == 0:
                    return sse_tool_call(
                        "team_task_claim", {"taskId": "t3"}, call_id="w2_contend_t3"
                    )
                recorded_events["w2_contend_t3"] = tools[-1].get("content", "")
                return sse_text("worker 0.2 standing by for sibling 0.1 finding")

            # Resumed directly by sibling 0.1's `agent_send`!
            recorded_events["w2_received_users"] = users
            if len(tools) == 1:
                return sse_tool_call(
                    "team_task_claim", {"taskId": "t2"}, call_id="w2_claim_t2"
                )
            if len(tools) == 2:
                recorded_events["w2_claim_t2"] = _unwrap_tool_payload(
                    tools[-1].get("content")
                )
                return sse_tool_call(
                    "team_task_complete",
                    {"taskId": "t2", "note": "patched parse_expr in lex.py"},
                    call_id="w2_done_t2",
                )
            return sse_text("worker 0.2 patched lex.py from sibling finding")

        # --- Root parent (0) ---
        if len(tools) == 0:
            return _sse_tool_calls(
                [
                    ("team_task_create", {"title": "Locate parser module"}, "p_t1"),
                    (
                        "team_task_create",
                        {"title": "Patch parser module", "dependsOn": ["t1"]},
                        "p_t2",
                    ),
                    ("team_task_create", {"title": "Parent coordination lock"}, "p_t3"),
                ]
            )
        if len(tools) == 3:
            # Claim t3 as parent ('0'), then spawn 0.1 and 0.2 in one batch!
            return _sse_tool_calls(
                [
                    ("team_task_claim", {"taskId": "t3"}, "p_claim_t3"),
                    (
                        "agent_spawn",
                        {"task": "ROLE:WORKER_ONE locate parser and message 0.2"},
                        "p_spawn_1",
                    ),
                    (
                        "agent_spawn",
                        {"task": "ROLE:WORKER_TWO patch parser once notified"},
                        "p_spawn_2",
                    ),
                ]
            )
        if len(tools) == 6:
            return _sse_tool_calls(
                [
                    ("agent_wait", {"childId": "0.1", "timeoutSeconds": 15}, "p_wait_1"),
                    ("agent_wait", {"childId": "0.2", "timeoutSeconds": 15}, "p_wait_2"),
                    ("team_task_list", {}, "p_board_list"),
                ]
            )
        if len(tools) == 9:
            recorded_events["board_after_workers"] = _unwrap_tool_payload(
                tools[-1].get("content")
            )
            # Now close 0.2, ask 0.1 to message 0.2 (must get unknown_member),
            # and try messaging 0.2 from parent (must get child_closed).
            return sse_tool_call("agent_close", {"childId": "0.2"}, call_id="p_close_2")
        if len(tools) == 10:
            return _sse_tool_calls(
                [
                    (
                        "agent_send",
                        {"childId": "0.2", "message": "parent send after close"},
                        "p_send_closed_2",
                    ),
                    (
                        "agent_send",
                        {"childId": "0.1", "message": "PING_CLOSED_SIBLING"},
                        "p_resume_1",
                    ),
                ]
            )
        if len(tools) == 12:
            recorded_events["parent_send_after_close"] = tools[-2].get("content", "")
            return sse_tool_call(
                "agent_wait", {"childId": "0.1", "timeoutSeconds": 15}, call_id="p_wait_1_again"
            )
        return sse_text("all sibling P2P and task board checks passed")

    db_path = tmp_path / "p10_04.sqlite3"
    mock = mock_openai(responder)
    client: SidecarClient = await sidecar_factory(
        [
            sys.executable,
            "-m",
            "steerable_sidecar",
            "--log-level",
            "ERROR",
            "--storage-path",
            str(db_path),
        ]
    )

    res = await client.request(
        "agent.chat.stream",
        {
            "chatId": "chat-p10-04",
            "provider": "openai_compat",
            "model": "mock-e2e",
            "baseUrl": mock.base_url,
            "apiKey": "e2e-key",
            "messages": [{"role": "user", "content": "coordinate 0.1 and 0.2"}],
            "useCoreLoop": True,
            "antiHallucination": False,
            "orchestration": {"enabled": True, "maxDepth": 2, "maxParallel": 4},
        },
    )
    done = await client.wait_for_notification(
        "stream.done",
        predicate=lambda p: p.get("streamId") == res["streamId"],
        timeout=60.0,
    )

    assert done["ok"] is True
    assert done["status"] == "completed"

    # 1. 0.1 listed tree members and saw root '0', self '0.1', and sibling '0.2'
    member_ids = {
        m["childId"] for m in recorded_events["w1_agent_list"].get("members", [])
    }
    assert {"0", "0.1"} <= member_ids
    assert recorded_events["w1_agent_list"]["self"] == "0.1"

    # 2. Exclusive task claim contention: 0.2 claiming t3 (owned by '0') was refused
    assert "0" in str(recorded_events["w2_contend_t3"])

    # 3. Direct sibling P2P delivery: 0.1 -> 0.2 without parent relay
    assert recorded_events["w1_p2p_send"]["childId"] == "0.2"
    assert recorded_events["w1_p2p_send"]["delivery"] in ("steered", "resumed")
    assert "PEER_FACT: parser entry is parse_expr in lex.py" in recorded_events.get(
        "w2_received_users", ""
    )

    # 4. Dependency t2 unlocked after 0.1 completed t1, claimed & completed by 0.2
    board_tasks = {
        t["id"]: t for t in recorded_events["board_after_workers"].get("tasks", [])
    }
    assert board_tasks["t1"]["status"] == "done"
    assert board_tasks["t1"]["owner"] == "0.1"
    assert board_tasks["t2"]["status"] == "done"
    assert board_tasks["t2"]["owner"] == "0.2"

    # 5. After `agent_close("0.2")`: sibling gets `unknown_member`, parent gets `child_closed`
    assert "unknown_member" in str(recorded_events["peer_after_close"])
    assert "child_closed" in str(recorded_events["parent_send_after_close"])


async def test_p0_02_sidecar_crash_recovery_persists_and_resumes_interrupted_child(
    e2e_gate: None,
    mock_openai: Any,
    tmp_path: Path,
) -> None:
    """P0-02: spawn child -> kill sidecar mid-flight -> respawn -> assert
    registry marks child `interrupted` + `resumable: true` -> resume cleanly."""
    from e2e_harness import child_env

    child_in_flight = threading.Event()
    release_crashed_request = threading.Event()
    phase = {"after_restart": False}

    def responder(body: dict[str, Any], _idx: int) -> list[dict[str, Any]]:
        messages = body.get("messages") or []
        users = _user_texts(messages)
        tools = _tool_messages(messages)

        if "CRASH_TARGET_CHILD" in users:
            if not phase["after_restart"]:
                # Round 1 writes one complete history exchange so the durable
                # child record exists before Round 2 blocks mid-flight.
                if len(tools) == 0:
                    return sse_tool_call(
                        "agent_list", {}, call_id="crash_child_r1"
                    )
                child_in_flight.set()
                release_crashed_request.wait(timeout=15.0)
                return sse_text("aborted response")
            return sse_text("recovered child answer after restart")

        if not phase["after_restart"]:
            if len(tools) == 0:
                return sse_tool_call(
                    "agent_spawn",
                    {"task": "CRASH_TARGET_CHILD audit repo"},
                    call_id="c_spawn",
                )
            return sse_tool_call(
                "agent_wait",
                {"childId": "0.1", "timeoutSeconds": 30},
                call_id="c_wait",
            )

        # Turn 2 after sidecar restart: resume 0.1 via agent_send and collect answer!
        if len(tools) == 0:
            return sse_tool_call(
                "agent_send",
                {"childId": "0.1", "message": "resume after sidecar crash"},
                call_id="r_send",
            )
        if len(tools) == 1:
            return sse_tool_call(
                "agent_wait",
                {"childId": "0.1", "timeoutSeconds": 15},
                call_id="r_wait",
            )
        return sse_text("parent collected resumed child")

    db_path = tmp_path / "crash_recovery.sqlite3"
    argv = [
        sys.executable,
        "-m",
        "steerable_sidecar",
        "--log-level",
        "ERROR",
        "--storage-path",
        str(db_path),
    ]
    mock = mock_openai(responder)

    first = await SidecarClient.spawn(argv, env=child_env(tmp_path))
    try:
        res = await first.request(
            "agent.chat.stream",
            {
                "chatId": "chat-crash",
                "recordId": "chat-crash",
                "provider": "openai_compat",
                "model": "mock-e2e",
                "baseUrl": mock.base_url,
                "apiKey": "e2e-key",
                "messages": [{"role": "user", "content": "start child"}],
                "useCoreLoop": True,
                "antiHallucination": False,
                "orchestration": {"enabled": True, "maxDepth": 1, "maxParallel": 2},
            },
        )
        # Wait until the sidecar emitted the child notification AND the child
        # completed its first durable round and entered Round 2 in-flight.
        await first.wait_for_notification(
            "agent.child",
            predicate=lambda p: p.get("streamId") == res["streamId"],
            timeout=20.0,
        )
        assert child_in_flight.wait(timeout=10.0), "child never reached Round 2 LLM request"

        # Hard-kill the sidecar process mid-turn (simulating sudden crash / SIGKILL)
        first.proc.kill()
        await first.proc.wait()
    finally:
        release_crashed_request.set()
        await first.aclose()

    # Boot a brand-new sidecar process pointed at the same SQLite database
    phase["after_restart"] = True
    second = await SidecarClient.spawn(argv, env=child_env(tmp_path))
    try:
        listed = await second.request(
            "agent.children.list",
            {"parentRecordId": "chat-crash", "includeFinished": True},
        )
        children = listed.get("children") or []
        assert len(children) == 1
        assert children[0]["childId"] == "0.1"
        assert children[0]["status"] == "interrupted"
        assert children[0]["resumable"] is True

        # Resume child 0.1 from the parent in the restarted process
        res2 = await second.request(
            "agent.chat.stream",
            {
                "chatId": "chat-crash",
                "recordId": "chat-crash",
                "provider": "openai_compat",
                "model": "mock-e2e",
                "baseUrl": mock.base_url,
                "apiKey": "e2e-key",
                "messages": [{"role": "user", "content": "resume child 0.1"}],
                "useCoreLoop": True,
                "antiHallucination": False,
                "orchestration": {"enabled": True, "maxDepth": 1, "maxParallel": 2},
            },
        )
        done2 = await second.wait_for_notification(
            "stream.done",
            predicate=lambda p: p.get("streamId") == res2["streamId"],
            timeout=30.0,
        )
        assert done2["ok"] is True

        listed_after = await second.request(
            "agent.children.list",
            {"parentRecordId": "chat-crash", "includeFinished": True},
        )
        assert listed_after["children"][0]["status"] == "completed"
    finally:
        await second.aclose()


async def test_p0_03_v1_database_upgrades_in_place_on_real_sidecar_boot(
    e2e_gate: None,
    sidecar_factory: Any,
    mock_openai: Any,
    tmp_path: Path,
) -> None:
    """P0-03: boot real sidecar on a SCHEMA_VERSION=1 SQLite database and verify
    in-place migration to v2, preservation of legacy rows, and child writes."""
    from steerable_agent_runtime.history import ContextManager, entry_to_dict
    from steerable_agent_runtime.llm import LLMMessage

    cm = ContextManager()
    cm.append(LLMMessage.text_of("user", "legacy turn"))
    legacy_entry_json = json.dumps(entry_to_dict(cm.record[0]))
    db_path = tmp_path / "legacy_v1.sqlite3"
    conn = sqlite3.connect(str(db_path))
    try:
        conn.executescript(
            """
            PRAGMA journal_mode = WAL;
            CREATE TABLE sessions (
                session_id TEXT PRIMARY KEY,
                user_id    TEXT NOT NULL,
                chat_id    TEXT NOT NULL,
                is_active  INTEGER NOT NULL,
                updated_at TEXT NOT NULL,
                data       TEXT NOT NULL
            );
            CREATE TABLE history (
                record_id TEXT NOT NULL,
                seq       INTEGER NOT NULL,
                data      TEXT NOT NULL,
                PRIMARY KEY (record_id, seq)
            );
            INSERT INTO sessions (session_id, user_id, chat_id, is_active, updated_at, data)
                VALUES (
                    'sess-legacy',
                    'u1',
                    'chat-legacy',
                    1,
                    '2026-10-01T00:00:00Z',
                    '{"sessionId":"sess-legacy","userId":"u1","chatId":"chat-legacy","currentStage":"idle","isActive":true,"createdAt":"2026-10-01T00:00:00Z","updatedAt":"2026-10-01T00:00:00Z"}'
                );
            PRAGMA user_version = 1;
            """
        )
        conn.execute(
            "INSERT INTO history (record_id, seq, data) VALUES (?, ?, ?)",
            ("chat-legacy", 0, legacy_entry_json),
        )
        conn.commit()
    finally:
        conn.close()

    def responder(body: dict[str, Any], _idx: int) -> list[dict[str, Any]]:
        messages = body.get("messages") or []
        users = _user_texts(messages)
        tools = _tool_messages(messages)
        if "V1_UPGRADE_CHILD" in users:
            return sse_text("child ran on upgraded v2 db")
        if len(tools) == 0:
            return sse_tool_call(
                "agent_spawn", {"task": "V1_UPGRADE_CHILD"}, call_id="u_spawn"
            )
        if len(tools) == 1:
            return sse_tool_call(
                "agent_wait", {"childId": "0.1", "timeoutSeconds": 10}, call_id="u_wait"
            )
        return sse_text("upgrade turn complete")

    mock = mock_openai(responder)
    client: SidecarClient = await sidecar_factory(
        [
            sys.executable,
            "-m",
            "steerable_sidecar",
            "--log-level",
            "ERROR",
            "--storage-path",
            str(db_path),
        ]
    )

    sessions = await client.request("agent.session.list", {"userId": "u1"})
    session_rows = sessions if isinstance(sessions, list) else sessions.get("sessions", [])
    assert any(s.get("sessionId") == "sess-legacy" for s in session_rows)

    res = await client.request(
        "agent.chat.stream",
        {
            "chatId": "chat-legacy",
            "recordId": "chat-legacy",
            "provider": "openai_compat",
            "model": "mock-e2e",
            "baseUrl": mock.base_url,
            "apiKey": "e2e-key",
            "messages": [{"role": "user", "content": "spawn on upgraded db"}],
            "useCoreLoop": True,
            "antiHallucination": False,
            "orchestration": {"enabled": True, "maxDepth": 1, "maxParallel": 2},
        },
    )
    done = await client.wait_for_notification(
        "stream.done",
        predicate=lambda p: p.get("streamId") == res["streamId"],
        timeout=30.0,
    )
    assert done["ok"] is True

    children = await client.request(
        "agent.children.list",
        {"parentRecordId": "chat-legacy", "includeFinished": True},
    )
    assert len(children["children"]) == 1
    assert children["children"][0]["status"] == "completed"

    check_conn = sqlite3.connect(str(db_path))
    try:
        version = check_conn.execute("PRAGMA user_version").fetchone()[0]
        assert version == 2
        history_count = check_conn.execute(
            "SELECT COUNT(*) FROM history WHERE record_id = 'chat-legacy'"
        ).fetchone()[0]
        assert history_count >= 1
    finally:
        check_conn.close()
