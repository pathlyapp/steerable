"""Headless delivery discipline: stop inspect-only loops and force artifacts.

Overnight Terminal-Bench remainder failed several scored tasks with hidden
pytest `FileNotFoundError` on the named output (`eval.scm`, `program.py`,
`re.json`, …) after tens of bash/read_file calls and zero writes.
"""

from __future__ import annotations

import os
import re
import time
from collections.abc import Callable, Iterable
from pathlib import Path

from steerable_agent_protocol.generated import ToolCall, ToolResult
from steerable_agent_runtime.hooks import (
    CompletionAction,
    CompletionDraft,
    NoopHooks,
    PreStepAction,
    TranscriptAppend,
)
from steerable_agent_runtime.llm import LLMMessage
from steerable_agent_runtime.loop import LoopContext

from .delivery_paths import (  # noqa: F401
    _BASH_BUILDS, _BASH_MUTATE_FILE, _BASH_NO_RUN, _BASH_RUN_ENTRYPOINT,
    _BASH_RUN_PYTHON, _BASH_RUN_SHELL_SCRIPT, _BASH_VIEW_FILE, _BASH_WRITES,
    _CHECKER_FILENAMES, _CHECKER_NAME, _EXPLORE, _GIT_REWRITE,
    _GIT_REWRITE_BLOCKED, _HISTORY_REWRITE_ALLOWED, _IMAGE_SUFFIXES,
    _INSPECT_BLOCKED, _MUTATING, _SIDE_EFFECT_SUFFIXES, _SOCKET_SUFFIXES,
    _SOURCE_SUFFIXES, _bash_command, _bash_delivers_required,
    _bash_reads_existing, _bash_runs_existing_named_script,
    _bash_runs_helper_writing_missing, _bash_runs_something,
    _bash_viewed_file, _bash_writes, _entrypoint_needs_missing_input,
    _file_ready, _invoked_script_paths, _invoked_script_rewrites_history,
    _named_side_effect_scripts, _python_script_paths, _read_file_on_disk,
    _resolve_run_script, _run_command_argv, check_git_rewrite_block,
    check_inspect_block, instruction_example_commands, named_entrypoint_pairs,
    named_output_paths, named_side_effect_output_paths, named_socket_paths,
    source_resolutions,
)
from .delivery_probes import (  # noqa: F401
    _CPU_ONLY_INSTRUCTION, _CPU_ONLY_RETRY, _LISTEN_RETRY, _LISTEN_ST,
    _MAX_CPU_ONLY_RETRIES, _MAX_LISTEN_RETRIES, _MAX_SOCKET_RETRIES,
    _PROC_TCP, _PROC_TCP6, _SCRIPT_LISTEN_COMM, _SOCKET_RETRY,
    _TELNET_PROXY_RETRY, _TELNET_RETRY, _cpu_only_meta_files,
    _instruction_listen_targets, _is_script_listener, _proc_tcp_listen_inodes,
    _proc_tcp_listening, _socket_ready, _tcp_accepts, _tcp_listen_comm,
    _telnet_status, build_cpu_only_retry, build_listen_retry,
    build_socket_retry, find_cpu_only_failing_path, listen_unsatisfied,
)
from .delivery_syntax import (  # noqa: F401
    _CHECKER_FAIL, _CHECKER_RETRY, _CHECKER_TIMEOUT, _CHECKER_TIMEOUT_SEC,
    _CLEAN_ENTRY_FAIL, _CLEAN_ENTRY_TIMEOUT, _EMPTY_RETRY, _ENTRY_FAIL,
    _ENTRY_STILL_MISSING, _ENTRY_TIMEOUT, _ENTRY_TIMEOUT_SEC,
    _EXAMPLE_COMPILE_TIMEOUT_SEC, _EXAMPLE_MISMATCH, _EXAMPLE_TIMEOUT,
    _EXAMPLE_TIMEOUT_SEC, _MAKE_TIMEOUT_SEC, _MAX_BYTES_RETRIES,
    _MAX_CHECKER_RUNS, _MAX_ENTRY_RUNS, _MAX_EXAMPLE_TIMEOUTS,
    _MAX_JSON_RETRIES, _MAX_MAKE_RUNS, _MAX_SHOWN_TEXT_BYTES,
    _MAX_SIZE_RETRIES, _MAX_VALIDATE_RETRIES, _PREFIX_ONLY_RETRY,
    _PREFIX_RETRY, _SHOWN_PLACEHOLDER_RETRY, _SHOWN_RASTER_RETRY,
    _SHOWN_TEXT_RETRY, _SYNTAX_RETRY, _SYNTAX_TIMEOUT_SEC, _UTF8_RETRY,
    _child_dirs, _find_makefile, _json_has_blank_split_row, _make_targets,
    _makefiles_at_depth, _promote_make_artifacts, _run_cmd, _run_stdout,
    _syntax_check_js, _syntax_check_python, check_named_artifact,
    check_named_bytes_cap, check_named_gzip_cap, check_named_image_size,
    check_named_json_blank, check_named_mb_cap, discover_workspace_checkers,
    ensure_example_binary, evaluate_examples_wrong,
    execute_clean_named_entrypoint, execute_named_entrypoint,
    execute_named_make, find_named_prefix_mismatch, find_named_stub_path,
    find_shown_text_raster_paths, run_workspace_checkers,
)

_COMPACT_MARKER = "[context compacted: earlier conversation summarized]"
_EXPLORE_NUDGE = (
    "You have inspected the workspace for many steps without creating the "
    "required output files. If you already know contents that satisfy every "
    "constraint the instruction states (path, length, format, metric), write "
    "those files now with write_file, edit_file, or bash "
    "(`cat > path <<'EOF'`). Do not paste the "
    "whole program only in reasoning or chat. Do not write placeholders, "
    "decoys, guesses, or a prose description of a rendering."
)
_EXPLORE_NUDGE_MISSING = _EXPLORE_NUDGE + " Still missing: {paths}."
_NO_ARTIFACT_RETRY = (
    "The turn is ending without a write to the named output files. Hidden "
    "tests look for those paths. If you already drafted the contents in "
    "this chat, write them now with bash `cat > path <<'EOF'` or "
    "write_file; do not only describe a plan, dump a placeholder, or "
    "truncate an existing file."
)
_MISSING_NAMED_RETRY = (
    "The turn is ending but these instruction-named output files still "
    "do not exist: {paths}. Hidden tests look for those paths. Emit a "
    "bash tool call now: `cat > {first} <<'EOF'` (or write_file). "
    "Pasting the program only in chat does not create the file."
)
_WRAP_UP_MARKER = "The time budget for this task is"
_LIVELOCK_WRITE_NOW = (
    "[system notice] Forced tool rounds produced no calls. Stop empty "
    "reasoning: emit a bash tool call that writes the required files now."
)
_WRAP_UP_NAMED = (
    "Time is almost up. These instruction-named output files still do "
    "not exist: {paths}. Emit a bash tool call now: "
    "`cat > {first} <<'EOF'` (or write_file). Do not keep exploring or "
    "only reason in chat."
)
_WRAP_UP_SHOWN = (
    "Time is almost up. {path} is a rendering dump, not the text a print "
    "shows. Write the short string the print would display: "
    "`cat > {path} <<'EOF'` (or write_file). Do not keep dumping a raster."
)
_WRAP_UP_EXAMPLE = (
    "Time is almost up. {detail} Write the scored outputs now; do not "
    "keep reasoning without changing them."
)
_WRAP_UP_PREFIX = (
    "Time is almost up. {path} does not start with {prefix}, which the "
    "instruction states as a prefix of the answer. Write the full "
    "value: `cat > {path} <<'EOF'` (or write_file)."
)
_WRAP_UP_PREFIX_ONLY = (
    "Time is almost up. {path} is only the stated prefix {prefix}, not "
    "the full value. Write the complete result: `cat > {path} <<'EOF'`."
)
_WRAP_UP_STUB = (
    "Time is almost up. {path} is still {got}. Write the required value: "
    "`cat > {path} <<'EOF'` (or write_file)."
)
_EMPTY_ROUND_RETRY = (
    "You produced no tool call and no final answer (reasoning only). "
    "Continue the task now with bash, read_file, write_file, or edit_file. "
    "Do not stop until the required output files exist."
)
_LENGTH_FINISH_REASONS = frozenset({"length", "max_tokens", "max_output_tokens"})
_TRUNCATED_REASONING_TAIL_CHARS = 1500
_MAX_TOTAL_EMPTY_ROUND_RETRIES = 16
_LENGTH_EMPTY_ROUND_RETRY = (
    "Output token limit hit during reasoning before emitting a tool call "
    "or answer; your previous reasoning was truncated and discarded. "
    "Resume directly — no apology, no recap, and do not re-derive from "
    "scratch. Break remaining work into smaller pieces: keep your next "
    "thinking brief and immediately call bash, write_file, or edit_file "
    "to test a small step or write partial code."
)
_LENGTH_EMPTY_ROUND_RETRY_WITH_TAIL = (
    _LENGTH_EMPTY_ROUND_RETRY
    + "\n\nTail of your truncated reasoning right before the cutoff:\n"
    "---\n{tail}\n---"
)
_UNVERIFIED_RETRY = (
    "The turn is ending with nothing having run against the output since it "
    "was last written — viewing it does not count. Do not rewrite or delete "
    "the scored files. Run one independent check that would fail if they "
    "were already wrong, and fix only what that check reports. Re-running "
    "the generator that wrote the file is not a check. If the check "
    "passes, say so and stop."
)
_MAX_UNVERIFIED_RETRIES = 1
_MAX_DANGLING_INTENT_RETRIES = 2
_MAX_DANGLING_INTENT_CHARS = 600
_DANGLING_INTENT_RETRY = (
    "You stated you are about to take the next action without issuing a tool "
    "call. Execute that step right now using bash, write_file, or edit_file — "
    "do not narrate intent without acting."
)
_DANGLING_INTENT_RE = re.compile(
    r"(?:"
    r"\blet\s+me\s+(?:now\s+)?(?:build|write|create|implement|edit|fix|run|test|start|generate|compile|update|patch|draft)\b[^.\n]{0,120}"
    r"|\b(?:i['’]ll|i\s+will)\s+(?:now\s+)?(?:build|write|create|implement|edit|fix|run|test|start|generate|compile|update|patch)\b[^.\n]{0,120}\b(?:now|first|next)\b[^.\n]{0,60}"
    r"|\bnow\s+(?:let\s+me|i['’]ll|i\s+will)\s+(?:build|write|create|implement|edit|fix|run|test|start|generate|compile|update|patch)\b[^.\n]{0,120}"
    r")[.!…:]*\s*$",
    re.IGNORECASE,
)


def _looks_like_dangling_intent(text: str) -> bool:
    """Return True when a short no-tool reply ends with an unexecuted promise to act now."""
    stripped = (text or "").strip()
    if not stripped or len(stripped) > _MAX_DANGLING_INTENT_CHARS:
        return False
    return bool(_DANGLING_INTENT_RE.search(stripped))


_CLOCK_ANCHOR_INTERVAL_SEC = 600.0
_MIN_REMAINING_FOR_SURRENDER_RETRY_SEC = 1800.0
_MAX_PREMATURE_SURRENDER_RETRIES = 2
_PREMATURE_SURRENDER_RE = re.compile(
    r"(?:"
    r"\b(?:could\s+not|couldn't|did\s+not|didn't)\s+(?:close|finish|complete|add|fix|resolve|reach|achieve|meet)\b[^.\n]{0,60}\bin\s+time\b"
    r"|\b(?:did\s+not|didn't|don't|do\s+not)\s+have\s+(?:enough\s+)?time\s+to\b"
    r"|\b(?:ran\s+out\s+of|out\s+of|not\s+enough)\s+time\b"
    r"|\btime\s+is\s+(?:very\s+|too\s+)?tight\b"
    r"|\bgiven\s+the\s+remaining\s+time\b"
    r"|\bbelow\s+the\s+[^.\n]{0,40}\b(?:aim|target|threshold|requirement|goal)\b"
    r"|\b(?:gaps?|issues?)\s+I\s+(?:could\s+not|couldn't)\s+(?:close|fix|resolve)\b"
    r")",
    re.IGNORECASE,
)
_PREMATURE_SURRENDER_RETRY = (
    "You still have {remaining} left in the time budget "
    "(elapsed {elapsed} of {budget}). Do not give up early or summarize "
    "unfinished work — continue implementing, debugging, and verifying "
    "with tools until every requirement, correctness test, and performance "
    "target passes."
)


def _format_duration(seconds: float) -> str:
    """Format non-negative seconds as a compact human duration (e.g. ``2h45m``)."""
    total_mins = max(0, int(seconds // 60))
    hours, mins = divmod(total_mins, 60)
    if hours > 0:
        return f"{hours}h{mins:02d}m"
    return f"{mins}m"


def _looks_like_premature_surrender(text: str) -> bool:
    """Return True when a no-tool reply explicitly gives up due to time or unmet targets."""
    stripped = (text or "").strip()
    if not stripped:
        return False
    return bool(_PREMATURE_SURRENDER_RE.search(stripped))


_MAX_CLEAN_ENTRY_RETRIES = 2
_MAX_MISSING_NAMED_RETRIES = 32
_MAX_NAMED_EXPLORE_NUDGES = 16
_BLOCK_EXPLORE_AFTER_NUDGES = 2
_EXPLORE_BEFORE_NUDGE_NAMED = 4


def _env_flag(name: str, *, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or not str(raw).strip():
        return default
    return str(raw).strip().lower() not in {"0", "false", "no", "off"}


def _delivery_verify_enabled() -> bool:
    """Post-write verification gate (20a854d). ``STEERABLE_DELIVERY_VERIFY=0`` disables."""
    return _env_flag("STEERABLE_DELIVERY_VERIFY", default=True)


def _livelock_empty_streak() -> int:
    """Consecutive forced-empty ``tool_choice=required`` rounds with no tool call."""
    raw = os.environ.get("STEERABLE_LIVELOCK_EMPTY_STREAK")
    if raw is None or not str(raw).strip():
        return 0
    return max(0, int(raw))


def _telnet_port_ready(host: str, port: int) -> bool:
    """True if the VM serial (not a userspace proxy) is listening."""
    status, _comm = _telnet_status(host, port)
    return status == "ready"


class DeliveryHooks(NoopHooks):
    """Nudge, then veto completion, when a coding turn never mutates files."""

    def __init__(
        self,
        *,
        explore_before_nudge: int = 8,
        max_nudges: int = 3,
        min_tools_for_completion_retry: int = 2,
        max_empty_round_retries: int = 6,
        instruction: str = "",
        named_outputs: Iterable[str] | None = None,
        soft_timeout_ms: int | None = None,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self._explore_before_nudge = explore_before_nudge
        self._max_nudges = max_nudges
        self._min_tools_for_completion_retry = min_tools_for_completion_retry
        self._max_empty_round_retries = max_empty_round_retries
        self._soft_timeout_sec: float | None = (
            float(soft_timeout_ms) / 1000.0
            if soft_timeout_ms is not None and soft_timeout_ms > 0
            else None
        )
        self._clock: Callable[[], float] = clock or time.monotonic
        self._started_at: float = self._clock()
        self._last_clock_anchor_at: float = self._started_at
        self._premature_surrender_retries = 0
        raw = (
            tuple(named_outputs)
            if named_outputs is not None
            else named_output_paths(instruction)
        )
        self._instruction = instruction
        self._named = tuple(raw)
        self._required = tuple(p for p in raw if not Path(p).exists())
        self._delivered = 0
        self.writes = 0
        self.consecutive_explore = 0
        self.ran_since_write = False
        self.nudges = 0
        self.completion_retries = 0
        self.empty_round_retries = 0
        self._total_empty_round_retries = 0
        self.length_truncated_recoveries = 0
        self._dangling_intent_retries = 0
        self._round_reasoning_tail = ""
        self._size_retries = 0
        self._bytes_retries = 0
        self._json_retries = 0
        self._check_retries = 0
        self._example_timeouts = 0
        self._example_compiled: set[str] = set()
        self._example_wrong: bool | None = None
        self._validate_retries = 0
        self._entry_runs = 0
        self._clean_entry_runs = 0
        self._clean_entry_retries = 0
        self._clean_entry_verified = False
        self._clean_entry_failure: str | None = None
        self._make_runs = 0
        self._verify_retries = 0
        self._wrapping = False
        self._compact_nudges = 0
        self._wrap_up_named_nudges = 0
        self._wrap_up_shown_nudges = 0
        self._wrap_up_prefix_nudges = 0
        self._wrap_up_example_nudges = 0
        self._wrap_up_clean_nudges = 0
        self._force_tool = False
        self._forced_empty_streak = 0
        self._livelock_nudged = False
        self._listen_retries = 0
        self._socket_retries = 0
        self._sockets = named_socket_paths(instruction)
        self._cpu_only_retries = 0

    def git_rewrite_block_result(self, call: ToolCall) -> ToolResult | None:
        return check_git_rewrite_block(self._instruction, call)

    def inspect_block_result(self, call: ToolCall) -> ToolResult | None:
        example_named = (
            tuple(p for p in self._named if Path(p).is_file())
            if self._wrap_up_example_nudges >= 1
            else ()
        )
        prefix_named = (
            tuple(p for p in self._named if Path(p).is_file())
            if self._wrap_up_prefix_nudges >= 1
            else ()
        )
        gated = (
            self.nudges >= _BLOCK_EXPLORE_AFTER_NUDGES
            or self._wrap_up_named_nudges >= 1
            or self._wrap_up_shown_nudges >= 1
            or self._wrap_up_prefix_nudges >= 1
            or self._wrap_up_example_nudges >= 1
            or (self._livelock_nudged and self.writes == 0)
        )
        return check_inspect_block(
            call,
            named=self._named,
            scored=self._scored_missing(),
            raster=self._shown_text_raster_paths(),
            example_named=example_named,
            prefix_named=prefix_named,
            gated=gated,
            wrap_up_example_nudges=self._wrap_up_example_nudges,
            wrap_up_prefix_nudges=self._wrap_up_prefix_nudges,
            wrap_up_shown_nudges=self._wrap_up_shown_nudges,
        )

    def tool_made_progress(self, result: ToolResult, call: ToolCall) -> bool:
        if not result.success:
            return False
        if call.name in _MUTATING:
            return True
        return call.name == "bash" and _bash_writes(call)

    def wrap_up_may_drop_tools(self) -> bool:
        if self._delivery_missing():
            return False
        if self._shown_text_raster_paths():
            return False
        if self._named_stub_path() is not None:
            return False
        if self._named_prefix_mismatch() is not None:
            return False
        if self._example_is_wrong():
            return False
        if (
            self._clean_entry_failure is not None
            and self._clean_entry_retries < _MAX_CLEAN_ENTRY_RETRIES
        ):
            return False
        if self._livelock_nudged and self.writes == 0:
            return False
        if (
            self._listen_retries < _MAX_LISTEN_RETRIES
            and self._listen_unsatisfied()
        ):
            return False
        if (
            self._socket_retries < _MAX_SOCKET_RETRIES
            and self._socket_unsatisfied()
        ):
            return False
        if (
            self._cpu_only_retries < _MAX_CPU_ONLY_RETRIES
            and self._cpu_only_unsatisfied()
        ):
            return False
        return True

    def _delivery_missing(self) -> tuple[str, ...]:
        required = set(self._required)
        missing: list[str] = []
        for path in self._named:
            if path in required:
                if not _file_ready(path):
                    missing.append(path)
            elif not Path(path).exists():
                missing.append(path)
        return tuple(missing)

    def _scored_missing(self) -> tuple[str, ...]:
        return tuple(
            p for p in self._delivery_missing() if "." in Path(p).name
        )

    def _output_files(self) -> tuple[str, ...]:
        created = tuple(p for p in self._required if Path(p).is_file())
        if created:
            return created
        return tuple(p for p in self._named if Path(p).is_file())

    def _veto_validate(self, message: str, reason: str) -> CompletionAction:
        self._validate_retries += 1
        self._force_tool = True
        return CompletionAction(kind="retry", message=message, reason=reason)

    async def pre_step(
        self, transcript: list[LLMMessage], ctx: LoopContext
    ) -> PreStepAction:
        self._round_reasoning_tail = ""
        appends = None
        append_action = None
        reason = None
        n_compacts = sum(
            1 for m in transcript if _COMPACT_MARKER in (m.content_text or "")
        )
        new_compact = n_compacts > self._compact_nudges
        missing = self._delivery_missing()
        named_missing = bool(missing)
        wrapping = any(
            _WRAP_UP_MARKER in (m.content_text or "") for m in transcript
        )
        self._wrapping = self._wrapping or wrapping
        if wrapping and missing and self._wrap_up_named_nudges < 1:
            self._wrap_up_named_nudges += 1
            self._force_tool = True
            return PreStepAction(
                kind="proceed",
                appends=[
                    TranscriptAppend(
                        message=LLMMessage.text_of(
                            "user",
                            _WRAP_UP_NAMED.format(
                                paths=", ".join(missing[:8]),
                                first=missing[0],
                            ),
                        ),
                        kind="delivery.wrap_up_named",
                    )
                ],
                reason="wrap_up_named_output",
                tool_choice="required",
                append_action="delivery_nudge",
            )
        if wrapping and self._wrap_up_shown_nudges < 1:
            raster = self._shown_text_raster_paths()
            if raster:
                self._wrap_up_shown_nudges += 1
                self._force_tool = True
                path = raster[0]
                return PreStepAction(
                    kind="proceed",
                    appends=[
                        TranscriptAppend(
                            message=LLMMessage.text_of(
                                "user",
                                _WRAP_UP_SHOWN.format(path=path),
                            ),
                            kind="delivery.wrap_up_shown",
                        )
                    ],
                    reason="wrap_up_shown_text",
                    tool_choice="required",
                    append_action="delivery_nudge",
                )
        if wrapping and self._wrap_up_prefix_nudges < 1:
            stub = self._named_stub_path()
            prefix = self._named_prefix_mismatch()
            if stub is not None or prefix is not None:
                self._wrap_up_prefix_nudges += 1
                self._force_tool = True
                if stub is not None:
                    path, got = stub
                    text = _WRAP_UP_STUB.format(path=path, got=got)
                else:
                    assert prefix is not None
                    path, pref, only = prefix
                    text = (
                        _WRAP_UP_PREFIX_ONLY if only else _WRAP_UP_PREFIX
                    ).format(path=path, prefix=pref)
                return PreStepAction(
                    kind="proceed",
                    appends=[
                        TranscriptAppend(
                            message=LLMMessage.text_of("user", text),
                            kind="delivery.wrap_up_prefix",
                        )
                    ],
                    reason="wrap_up_named_prefix",
                    tool_choice="required",
                    append_action="delivery_nudge",
                )
        if wrapping and self._wrap_up_example_nudges < 1:
            example = self._instruction_example_retry()
            if example is not None:
                self._wrap_up_example_nudges += 1
                self._force_tool = True
                detail = (example.message or "").strip()
                return PreStepAction(
                    kind="proceed",
                    appends=[
                        TranscriptAppend(
                            message=LLMMessage.text_of(
                                "user",
                                _WRAP_UP_EXAMPLE.format(detail=detail),
                            ),
                            kind="delivery.wrap_up_example",
                        )
                    ],
                    reason="wrap_up_instruction_example",
                    tool_choice="required",
                    append_action="delivery_nudge",
                )
        if wrapping and self._wrap_up_clean_nudges < 1:
            clean = self._run_clean_named_entrypoint()
            if clean is not None:
                self._wrap_up_clean_nudges += 1
                return PreStepAction(
                    kind="proceed",
                    appends=[
                        TranscriptAppend(
                            message=LLMMessage.text_of(
                                "user",
                                clean.message or _NO_ARTIFACT_RETRY,
                            ),
                            kind="delivery.wrap_up_clean_entrypoint",
                        )
                    ],
                    reason="wrap_up_clean_entrypoint",
                    tool_choice="required",
                    append_action="delivery_nudge",
                )
        keep_wrap_tools = wrapping and not self.wrap_up_may_drop_tools()
        if keep_wrap_tools:
            self._force_tool = True
        elif wrapping:
            self._force_tool = False
            if self._livelock_nudged:
                return PreStepAction(kind="proceed")
        nudge_limit = (
            _MAX_NAMED_EXPLORE_NUDGES if named_missing else self._max_nudges
        )
        explore_gate = self._explore_before_nudge
        if named_missing and explore_gate > _EXPLORE_BEFORE_NUDGE_NAMED:
            explore_gate = _EXPLORE_BEFORE_NUDGE_NAMED
        if (
            self.writes == 0
            and self.nudges < nudge_limit
            and (
                self.consecutive_explore >= explore_gate
                or new_compact
            )
        ):
            self.nudges += 1
            self.consecutive_explore = 0
            if new_compact:
                self._compact_nudges = n_compacts
            text = (
                _EXPLORE_NUDGE_MISSING.format(paths=", ".join(missing[:8]))
                if missing
                else _EXPLORE_NUDGE
            )
            appends = [
                TranscriptAppend(
                    message=LLMMessage.text_of("user", text),
                    kind="delivery.explore_nudge",
                )
            ]
            reason = "explore_without_write"
            append_action = "delivery_nudge"
        tool_choice = (
            "required"
            if self._force_tool or self.writes == 0
            else None
        )
        cap = _livelock_empty_streak()
        idle = wrapping or (self.writes == 0 and self._force_tool)
        if (
            idle
            and cap > 0
            and tool_choice == "required"
            and not self._livelock_nudged
        ):
            self._forced_empty_streak += 1
            if self._forced_empty_streak >= cap:
                self._livelock_nudged = True
                return PreStepAction(
                    kind="proceed",
                    appends=[
                        TranscriptAppend(
                            message=LLMMessage.text_of("user", _LIVELOCK_WRITE_NOW),
                            kind="delivery.forced_empty_livelock",
                        )
                    ],
                    reason="forced_empty_livelock",
                    tool_choice="required",
                    append_action="delivery_nudge",
                )
        if tool_choice and reason is None:
            reason = (
                "empty_round_force_tool"
                if self._force_tool
                else "no_write_force_tool"
            )
        if appends or tool_choice:
            return PreStepAction(
                kind="proceed",
                appends=appends,
                reason=reason,
                tool_choice=tool_choice,
                append_action=append_action,
            )
        return PreStepAction(kind="proceed")

    def on_stream_chunk(self, chunk: object, ctx: LoopContext) -> None:
        delta = getattr(chunk, "reasoning_delta", None)
        if isinstance(delta, str) and delta:
            combined = self._round_reasoning_tail + delta
            if len(combined) > _TRUNCATED_REASONING_TAIL_CHARS * 2:
                combined = combined[-_TRUNCATED_REASONING_TAIL_CHARS:]
            self._round_reasoning_tail = combined

    async def post_tool_result(
        self, result: ToolResult, call: ToolCall, ctx: LoopContext
    ) -> ToolResult:
        self._force_tool = False
        self._forced_empty_streak = 0
        self.empty_round_retries = 0
        self._round_reasoning_tail = ""
        name = call.name
        if call.name in _MUTATING or (name == "bash" and _bash_writes(call)):
            self._example_wrong = None
            self._clean_entry_runs = 0
            self._clean_entry_verified = False
            self._clean_entry_failure = None
        if (
            name == "bash"
            and result.success
            and _bash_runs_something(_bash_command(call))
        ):
            self.ran_since_write = True
        if self._required:
            delivered = sum(1 for p in self._required if _file_ready(p))
            if delivered > self._delivered:
                self.writes += delivered - self._delivered
                self.consecutive_explore = 0
                self.ran_since_write = False
            elif name in _EXPLORE or name in _MUTATING:
                self.consecutive_explore += 1
            self._delivered = delivered
        elif result.success and (
            name in _MUTATING or (name == "bash" and _bash_writes(call))
        ):
            self.writes += 1
            self.consecutive_explore = 0
            self.ran_since_write = False
        elif name in _EXPLORE:
            self.consecutive_explore += 1
        return result

    def _unverified_retry(self) -> CompletionAction | None:
        if not _delivery_verify_enabled():
            return None
        if self._wrapping or self._verify_retries >= _MAX_UNVERIFIED_RETRIES:
            return None
        if self.writes == 0 or self.ran_since_write:
            return None
        self._verify_retries += 1
        self._force_tool = True
        return CompletionAction(
            kind="retry",
            message=_UNVERIFIED_RETRY,
            reason="unverified_output",
        )

    def _named_image_size_retry(self) -> CompletionAction | None:
        if self._size_retries >= _MAX_SIZE_RETRIES:
            return None
        action = check_named_image_size(
            self._instruction, self._named, self._output_files()
        )
        if action is not None:
            self._size_retries += 1
            self._force_tool = True
        return action

    def _named_bytes_cap_retry(self) -> CompletionAction | None:
        if self._bytes_retries >= _MAX_BYTES_RETRIES:
            return None
        action = check_named_bytes_cap(self._instruction, self._output_files())
        if action is not None:
            self._bytes_retries += 1
            self._force_tool = True
        return action

    def _named_mb_cap_retry(self) -> CompletionAction | None:
        if self._bytes_retries >= _MAX_BYTES_RETRIES:
            return None
        action = check_named_mb_cap(self._instruction, self._output_files())
        if action is not None:
            self._bytes_retries += 1
            self._force_tool = True
        return action

    def _named_stub_path(self) -> tuple[str, str] | None:
        return find_named_stub_path(self._output_files())

    def _named_prefix_mismatch(self) -> tuple[str, str, bool] | None:
        return find_named_prefix_mismatch(
            self._instruction, self._output_files()
        )

    def _named_stub_retry(self) -> CompletionAction | None:
        stub = self._named_stub_path()
        if stub is None:
            return None
        path, got = stub
        self._force_tool = True
        return CompletionAction(
            kind="retry",
            message=_SHOWN_PLACEHOLDER_RETRY.format(path=path, got=got),
            reason="named_stub",
        )

    def _named_prefix_retry(self) -> CompletionAction | None:
        mismatch = self._named_prefix_mismatch()
        if mismatch is None:
            return None
        path, prefix, only = mismatch
        self._force_tool = True
        message = (
            _PREFIX_ONLY_RETRY if only else _PREFIX_RETRY
        ).format(path=path, prefix=prefix)
        return CompletionAction(
            kind="retry",
            message=message,
            reason="named_prefix",
        )

    def _shown_text_raster_paths(self) -> tuple[str, ...]:
        return find_shown_text_raster_paths(
            self._instruction, self._output_files()
        )

    def _named_shown_text_retry(self) -> CompletionAction | None:
        paths = self._shown_text_raster_paths()
        if not paths:
            return None
        path = paths[0]
        got = Path(path).stat().st_size
        self._force_tool = True
        return CompletionAction(
            kind="retry",
            message=(
                _SHOWN_TEXT_RETRY.format(path=path, got=got)
                if got > _MAX_SHOWN_TEXT_BYTES
                else _SHOWN_RASTER_RETRY.format(path=path)
            ),
            reason="named_shown_text",
        )

    def _named_gzip_cap_retry(self) -> CompletionAction | None:
        if self._bytes_retries >= _MAX_BYTES_RETRIES:
            return None
        action = check_named_gzip_cap(self._instruction, self._output_files())
        if action is not None:
            self._bytes_retries += 1
            self._force_tool = True
        return action

    def _named_json_blank_retry(self) -> CompletionAction | None:
        if self._json_retries >= _MAX_JSON_RETRIES:
            return None
        action = check_named_json_blank(self._instruction, self._output_files())
        if action is not None:
            self._json_retries += 1
            self._force_tool = True
        return action

    def _named_artifact_retry(self) -> CompletionAction | None:
        if self._validate_retries >= _MAX_VALIDATE_RETRIES:
            return None
        found = check_named_artifact(
            self._output_files(),
            set(self._required),
            syntax_check_python_fn=_syntax_check_python,
            syntax_check_js_fn=_syntax_check_js,
        )
        if found is None:
            return None
        message, reason = found
        return self._veto_validate(message, reason)

    def _workspace_checkers(self) -> list[Path]:
        return discover_workspace_checkers(
            self._instruction, self._named, self._required
        )

    def _named_checker_retry(self) -> CompletionAction | None:
        if self._check_retries >= _MAX_CHECKER_RUNS:
            return None
        if any(not Path(path).exists() for path in self._required):
            return None
        action = run_workspace_checkers(self._workspace_checkers())
        if action is not None:
            self._check_retries += 1
            self._force_tool = True
        return action

    def _ensure_example_binary(self, argv0: str) -> bool:
        return ensure_example_binary(argv0, self._example_compiled)

    def _example_is_wrong(self) -> bool:
        if self._example_wrong is not None:
            return self._example_wrong
        self._example_wrong = evaluate_examples_wrong(
            self._instruction, self._example_compiled
        )
        return self._example_wrong

    def _instruction_example_retry(self) -> CompletionAction | None:
        for argv, expected in instruction_example_commands(self._instruction):
            if not Path(argv[0]).is_file() and not self._ensure_example_binary(
                argv[0]
            ):
                continue
            code, stdout = _run_stdout(
                list(argv),
                cwd=str(Path(argv[0]).parent),
                timeout=_EXAMPLE_TIMEOUT_SEC,
            )
            cmd = " ".join(argv)
            if code is None:
                if self._example_timeouts >= _MAX_EXAMPLE_TIMEOUTS:
                    continue
                self._example_timeouts += 1
                self._force_tool = True
                self._example_wrong = True
                return CompletionAction(
                    kind="retry",
                    message=_EXAMPLE_TIMEOUT.format(
                        cmd=cmd, sec=_EXAMPLE_TIMEOUT_SEC
                    ),
                    reason="instruction_example",
                )
            got = stdout.strip()
            if got == expected:
                continue
            self._force_tool = True
            self._example_wrong = True
            return CompletionAction(
                kind="retry",
                message=_EXAMPLE_MISMATCH.format(
                    cmd=cmd, expected=expected, got=got
                ),
                reason="instruction_example",
            )
        self._example_wrong = False
        return None

    def _run_named_make(self, missing: tuple[str, ...]) -> CompletionAction | None:
        if self._make_runs >= _MAX_MAKE_RUNS or not missing:
            return None
        attempted, action = execute_named_make(
            self._named, self._required, missing
        )
        if attempted:
            self._make_runs += 1
        if action is not None:
            self._force_tool = True
        return action

    def _run_named_entrypoint(self, missing: tuple[str, ...]) -> CompletionAction | None:
        if self._entry_runs >= _MAX_ENTRY_RUNS or not missing:
            return None
        attempted, action = execute_named_entrypoint(
            self._instruction, self._named, self._required, missing
        )
        if attempted:
            self._entry_runs += 1
        if action is not None:
            self._force_tool = True
        return action

    def _named_entrypoint_pairs(
        self, side_effects: tuple[str, ...]
    ) -> list[tuple[str, Path]]:
        return named_entrypoint_pairs(
            self._instruction, self._named, self._required, side_effects
        )

    def _run_clean_named_entrypoint(self) -> CompletionAction | None:
        if self._clean_entry_verified:
            return None
        if self._clean_entry_retries >= _MAX_CLEAN_ENTRY_RETRIES:
            return None
        if self._clean_entry_failure is not None:
            self._clean_entry_retries += 1
            self._force_tool = True
            return CompletionAction(
                kind="retry",
                message=self._clean_entry_failure,
                reason="named_entrypoint_clean",
            )
        if self._clean_entry_runs >= _MAX_ENTRY_RUNS:
            return None
        attempted, verified, failure_message = execute_clean_named_entrypoint(
            self._instruction, self._named, self._required
        )
        if attempted:
            self._clean_entry_runs += 1
        if verified:
            self._clean_entry_verified = True
            self.ran_since_write = True
            return None
        if failure_message is not None:
            self._clean_entry_failure = failure_message
            self._clean_entry_retries += 1
            self._force_tool = True
            return CompletionAction(
                kind="retry",
                message=failure_message,
                reason="named_entrypoint_clean",
            )
        return None

    def _listen_unsatisfied(self) -> bool:
        return listen_unsatisfied(
            self._instruction,
            telnet_status_fn=_telnet_status,
            tcp_accepts_fn=_tcp_accepts,
        )

    def _socket_unsatisfied(self) -> bool:
        return any(not _socket_ready(path) for path in self._sockets)

    def _instruction_socket_retry(self) -> CompletionAction | None:
        if self._socket_retries >= _MAX_SOCKET_RETRIES:
            return None
        action = build_socket_retry(
            self._sockets, socket_ready_fn=_socket_ready
        )
        if action is not None:
            self._socket_retries += 1
            self._force_tool = True
        return action

    def _cpu_only_failing_path(self) -> Path | None:
        return find_cpu_only_failing_path(self._instruction)

    def _cpu_only_unsatisfied(self) -> bool:
        return self._cpu_only_failing_path() is not None

    def _instruction_listen_retry(self) -> CompletionAction | None:
        if self._listen_retries >= _MAX_LISTEN_RETRIES:
            return None
        action = build_listen_retry(
            self._instruction,
            telnet_status_fn=_telnet_status,
            tcp_accepts_fn=_tcp_accepts,
        )
        if action is not None:
            self._listen_retries += 1
            self._force_tool = True
        return action

    def _instruction_cpu_only_retry(self) -> CompletionAction | None:
        if self._cpu_only_retries >= _MAX_CPU_ONLY_RETRIES:
            return None
        action = build_cpu_only_retry(self._cpu_only_failing_path())
        if action is not None:
            self._cpu_only_retries += 1
            self._force_tool = True
        return action

    async def before_completion(
        self, draft: CompletionDraft, ctx: LoopContext
    ) -> CompletionAction:
        unready = tuple(p for p in self._required if not _file_ready(p))
        if unready:
            ran = self._run_named_make(unready)
            if ran is not None:
                return ran
            unready = tuple(p for p in self._required if not _file_ready(p))
        if unready:
            ran = self._run_named_entrypoint(unready)
            if ran is not None:
                return ran
        missing = tuple(p for p in self._named if not Path(p).exists())
        if missing and self.completion_retries < _MAX_MISSING_NAMED_RETRIES:
            self.completion_retries += 1
            self._force_tool = True
            listed = ", ".join(missing[:8])
            return CompletionAction(
                kind="retry",
                message=_MISSING_NAMED_RETRY.format(
                    paths=listed, first=missing[0]
                ),
                reason="missing_named_output",
            )
        for check in (
            self._named_image_size_retry,
            self._named_bytes_cap_retry,
            self._named_mb_cap_retry,
            self._named_gzip_cap_retry,
            self._named_json_blank_retry,
            self._named_stub_retry,
            self._named_prefix_retry,
            self._named_shown_text_retry,
            self._named_artifact_retry,
            self._run_clean_named_entrypoint,
            self._named_checker_retry,
            self._instruction_example_retry,
            self._instruction_listen_retry,
            self._instruction_socket_retry,
            self._instruction_cpu_only_retry,
        ):
            retry = check()
            if retry is not None:
                return retry
        empty = not (draft.content or "").strip() and not draft.had_tool_calls
        total_cap = max(
            self._max_empty_round_retries, _MAX_TOTAL_EMPTY_ROUND_RETRIES
        )
        if (
            empty
            and self.empty_round_retries < self._max_empty_round_retries
            and self._total_empty_round_retries < total_cap
        ):
            self.empty_round_retries += 1
            self._total_empty_round_retries += 1
            self._force_tool = True
            finish_reason = (
                (draft.evidence.provider_finish_reason or "").strip().lower()
            )
            if finish_reason in _LENGTH_FINISH_REASONS:
                self.length_truncated_recoveries += 1
                tail = self._round_reasoning_tail[
                    -_TRUNCATED_REASONING_TAIL_CHARS:
                ].strip()
                message = (
                    _LENGTH_EMPTY_ROUND_RETRY_WITH_TAIL.format(tail=tail)
                    if tail
                    else _LENGTH_EMPTY_ROUND_RETRY
                )
            else:
                message = _EMPTY_ROUND_RETRY
            return CompletionAction(
                kind="retry",
                message=message,
                reason="empty_round",
            )
        if (
            not empty
            and not draft.had_tool_calls
            and self._dangling_intent_retries < _MAX_DANGLING_INTENT_RETRIES
            and _looks_like_dangling_intent(draft.content or "")
        ):
            self._dangling_intent_retries += 1
            self._force_tool = True
            return CompletionAction(
                kind="retry",
                message=_DANGLING_INTENT_RETRY,
                reason="dangling_intent",
            )
        if (
            not empty
            and not draft.had_tool_calls
            and not self._wrapping
            and self._soft_timeout_sec is not None
            and self._premature_surrender_retries < _MAX_PREMATURE_SURRENDER_RETRIES
            and _looks_like_premature_surrender(draft.content or "")
        ):
            elapsed_sec = max(0.0, self._clock() - self._started_at)
            remaining_sec = self._soft_timeout_sec - elapsed_sec
            if remaining_sec >= _MIN_REMAINING_FOR_SURRENDER_RETRY_SEC:
                self._premature_surrender_retries += 1
                self._force_tool = True
                return CompletionAction(
                    kind="retry",
                    message=_PREMATURE_SURRENDER_RETRY.format(
                        remaining=_format_duration(remaining_sec),
                        elapsed=_format_duration(elapsed_sec),
                        budget=_format_duration(self._soft_timeout_sec),
                    ),
                    reason="premature_surrender",
                )
        unverified = self._unverified_retry()
        if unverified is not None:
            return unverified
        if (
            not self._named
            and self.writes == 0
            and draft.tool_calls_used >= self._min_tools_for_completion_retry
            and self.completion_retries < 1
        ):
            self.completion_retries += 1
            self._force_tool = True
            return CompletionAction(
                kind="retry",
                message=_NO_ARTIFACT_RETRY,
                reason="no_artifact",
            )
        return CompletionAction(kind="accept")


    def maybe_append_clock_anchor(self, result: ToolResult) -> ToolResult:
        """Append a 1-line real wall-clock trailer to tool output at most every 10 minutes.

        Tool results sit at the append-only tail of the transcript, so this
        prevents models from hallucinating time pressure on multi-hour tasks
        without invalidating the prompt cache prefix.
        """
        if self._soft_timeout_sec is None or self._wrapping:
            return result
        now = self._clock()
        if now - self._last_clock_anchor_at < _CLOCK_ANCHOR_INTERVAL_SEC:
            return result
        self._last_clock_anchor_at = now
        elapsed_sec = max(0.0, now - self._started_at)
        remaining_sec = max(0.0, self._soft_timeout_sec - elapsed_sec)
        trailer = (
            f"[clock: elapsed {_format_duration(elapsed_sec)} / "
            f"soft-budget {_format_duration(self._soft_timeout_sec)}, "
            f"remaining {_format_duration(remaining_sec)}]"
        )
        new_message = f"{result.message}\n{trailer}" if result.message else trailer
        return result.model_copy(update={"message": new_message})


class DeliveryGatedExecutor:
    """Run inspect-only tools only while named outputs can still wait."""

    def __init__(self, inner: object, hooks: DeliveryHooks) -> None:
        self._inner = inner
        self._hooks = hooks

    async def execute(self, call: ToolCall, ctx: LoopContext) -> ToolResult:
        blocked = self._hooks.git_rewrite_block_result(call)
        if blocked is not None:
            return blocked
        blocked = self._hooks.inspect_block_result(call)
        if blocked is not None:
            return blocked
        result = await self._inner.execute(call, ctx)  # type: ignore[union-attr]
        return self._hooks.maybe_append_clock_anchor(result)

    def concurrency_safe(self, call: ToolCall) -> bool:
        check = getattr(self._inner, "concurrency_safe", None)
        return bool(check(call)) if check is not None else False
