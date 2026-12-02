"""Approval policy rules: pattern-matched auto-decisions orthogonal to the
8-variant lattice (W2.4).

Reference: codex execpolicy — durable rules mapping command patterns to
allow/deny verdicts, consulted before the interactive prompt. The lattice's
category caches answer "this KIND of call, decided before"; policy rules
answer "calls matching this PATTERN, decided in advance" — a shell category
covers every command, while a rule can carve out ``git status`` precisely.

Resolution order inside ``ApprovalExecutor`` is unchanged (durable store →
session cache → approver); ``PolicyApprover`` sits at the approver seam, so
rules are consulted after the lattice's own caches and before the host
prompt. Rule hits return request-scoped variants (``allow_once`` /
``deny_once``): the rule itself is the durable grant, so the lattice must
not double-record it into a category cache.

Amendments (W2.4.2): a host approval reply may carry an ``amendment``
payload — "allow, and keep allowing commands like this". The sidecar turns
it into a rule in the durable policy store; the user is not re-asked.
"""

from __future__ import annotations

import json
import logging
import os
import re
import shlex
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from .approval import ApprovalDecision, ApprovalRequest, Approver
from .dangerous_commands import classify_dangerous_prompt

logger = logging.getLogger(__name__)

__all__ = [
    "ApprovalPolicy",
    "ApprovalRule",
    "BANNED_COMMAND_PREFIXES",
    "JsonApprovalPolicyStore",
    "PolicyApprover",
    "is_banned_command_prefix",
    "rule_from_amendment",
    "split_simple_shell_segments",
    "suggest_safe_command_prefix",
]

RuleDecision = Literal["allow", "deny"]
_RULE_DECISIONS = frozenset({"allow", "deny"})

#: Conventional arguments key holding the shell command string (mirrors the
#: sidecar's default ``commandArg``).
_DEFAULT_COMMAND_ARG = "command"

#: Broad interpreter, shell-wrapper, and destructive prefixes that must never
#: be persisted as reusable ``allow`` prefix amendments (modeled on Codex
#: ``BANNED_PREFIX_SUGGESTIONS``).
BANNED_COMMAND_PREFIXES: frozenset[tuple[str, ...]] = frozenset(
    {
        ("sh",),
        ("sh", "-c"),
        ("sh", "-lc"),
        ("bash",),
        ("bash", "-c"),
        ("bash", "-lc"),
        ("zsh",),
        ("zsh", "-c"),
        ("zsh", "-lc"),
        ("dash",),
        ("dash", "-c"),
        ("ksh",),
        ("ksh", "-c"),
        ("fish",),
        ("fish", "-c"),
        ("cmd",),
        ("cmd", "/c"),
        ("cmd", "/k"),
        ("powershell",),
        ("powershell", "-c"),
        ("powershell", "-command"),
        ("pwsh",),
        ("pwsh", "-c"),
        ("pwsh", "-command"),
        ("env",),
        ("sudo",),
        ("su",),
        ("rm",),
        ("del",),
        ("erase",),
        ("rd",),
        ("rmdir",),
        ("remove-item",),
        ("python",),
        ("python", "-c"),
        ("python", "-"),
        ("python3",),
        ("python3", "-c"),
        ("python3", "-"),
        ("py",),
        ("pypy",),
        ("pypy3",),
        ("node",),
        ("node", "-e"),
        ("nodejs",),
        ("nodejs", "-e"),
        ("deno",),
        ("deno", "eval"),
        ("bun",),
        ("bun", "-e"),
        ("bun", "run"),
        ("npm", "run"),
        ("pnpm", "run"),
        ("yarn", "run"),
        ("ruby",),
        ("ruby", "-e"),
        ("perl",),
        ("perl", "-e"),
        ("php",),
        ("php", "-r"),
        ("lua",),
        ("lua", "-e"),
        ("osascript",),
    }
)

_SUBCOMMAND_BINARIES = frozenset(
    {
        "git",
        "gh",
        "npm",
        "pnpm",
        "yarn",
        "pip",
        "pip3",
        "uv",
        "cargo",
        "poetry",
        "docker",
        "kubectl",
        "brew",
        "apt",
        "apt-get",
        "go",
    }
)


def _normalize_exe_token(raw: str) -> str:
    token = raw.strip()
    if not token:
        return ""
    name = re.split(r"[/\\]", token)[-1]
    if len(name) >= 2 and name[1] == ":" and name[0].isalpha():
        name = name[2:]
    lower = name.lower()
    for suffix in (".exe", ".cmd", ".bat", ".com"):
        if lower.endswith(suffix):
            lower = lower[: -len(suffix)]
            break
    return lower


def is_banned_command_prefix(prefix: tuple[str, ...] | list[str]) -> bool:
    """True when ``prefix`` is an overly broad interpreter/shell/destructive prefix."""
    tokens = [t.strip() for t in prefix if isinstance(t, str) and t.strip()]
    if not tokens:
        return False
    norm = (_normalize_exe_token(tokens[0]), *(t.lower() for t in tokens[1:]))
    if norm in BANNED_COMMAND_PREFIXES:
        return True
    if (norm[0],) in BANNED_COMMAND_PREFIXES and norm[0] not in ("npm", "pnpm", "yarn"):
        # e.g. ("python3", "anything.py") or ("bash", "-x", "foo.sh") or ("rm", "-rf")
        if norm[0] in {
            "sh",
            "bash",
            "zsh",
            "dash",
            "ksh",
            "fish",
            "cmd",
            "powershell",
            "pwsh",
            "env",
            "sudo",
            "su",
            "rm",
            "del",
            "erase",
            "rd",
            "rmdir",
            "remove-item",
            "osascript",
        }:
            return True
        if norm[0] in {"python", "python3", "py", "node", "nodejs"} and len(norm) >= 2 and norm[1].startswith("-"):
            return True
    return False


def split_simple_shell_segments(command: str) -> list[list[str]] | None:
    """Split a shell command into independent simple argv segments.

    Follows Codex's execpolicy segmentation rule:
    - Splits on top-level ``&&``, ``||``, ``;``, and ``|``.
    - Rejects (returns ``None``, failing closed) commands containing newlines,
      redirections (``>``, ``<``), command/process substitutions (``$(...)``,
      backticks), background ``&``, subshell parens, wildcard globs, or
      leading ``VAR=val`` assignments.
    """
    if not isinstance(command, str) or not command.strip():
        return None
    if "\n" in command or "\r" in command:
        return None

    segments_raw: list[str] = []
    buf: list[str] = []
    in_single = False
    in_double = False
    i = 0
    n = len(command)
    while i < n:
        ch = command[i]
        if ch == "\\" and not in_single and i + 1 < n:
            buf.append(ch)
            buf.append(command[i + 1])
            i += 2
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            buf.append(ch)
            i += 1
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            buf.append(ch)
            i += 1
            continue
        if not in_single and ch == "`":
            return None
        if not in_single and ch == "$" and i + 1 < n and command[i + 1] in ("(", "{"):
            return None
        if not in_single and not in_double:
            if ch in (">", "<", "(", ")", "*", "?"):
                return None
            if ch == ";":
                piece = "".join(buf).strip()
                if not piece:
                    return None
                segments_raw.append(piece)
                buf = []
                i += 1
                continue
            if ch == "|":
                piece = "".join(buf).strip()
                if not piece:
                    return None
                segments_raw.append(piece)
                buf = []
                if i + 1 < n and command[i + 1] == "|":
                    i += 2
                else:
                    i += 1
                continue
            if ch == "&":
                if i + 1 < n and command[i + 1] == "&":
                    piece = "".join(buf).strip()
                    if not piece:
                        return None
                    segments_raw.append(piece)
                    buf = []
                    i += 2
                    continue
                # Single background `&` is not simple-segment safe.
                return None
        buf.append(ch)
        i += 1

    if in_single or in_double:
        return None
    tail = "".join(buf).strip()
    if not tail:
        return None
    segments_raw.append(tail)

    parsed: list[list[str]] = []
    for seg in segments_raw:
        try:
            argv = shlex.split(seg, posix=True)
        except ValueError:
            return None
        if not argv:
            return None
        # Leading environment variable assignment FOO=bar can hijack PATH/LD_PRELOAD.
        first = argv[0]
        if "=" in first and not first.startswith("-") and first.split("=", 1)[0].isidentifier():
            return None
        parsed.append(argv)
    return parsed


def suggest_safe_command_prefix(
    tool_name: str,
    arguments: dict[str, Any] | None,
    *,
    command_arg: str = _DEFAULT_COMMAND_ARG,
) -> list[str] | None:
    """Suggest a categorical, non-banned command prefix for an approval menu."""
    if tool_name not in {"bash", "shell", "local_exec_shell", "pwsh"}:
        return None
    args = arguments if isinstance(arguments, dict) else {}
    raw = args.get(command_arg)
    if not isinstance(raw, str) or not raw.strip():
        return None
    if classify_dangerous_prompt(tool_name, args) is not None:
        return None
    segments = split_simple_shell_segments(raw)
    if not segments or len(segments) != 1:
        return None
    argv = segments[0]
    exe_base = _normalize_exe_token(argv[0])
    if not exe_base:
        return None

    # Pick [cmd, subcmd] for multi-command CLIs (git status, gh pr, pip install),
    # or [cmd] for single-purpose tools when safe.
    if exe_base in _SUBCOMMAND_BINARIES:
        sub_idx = 1
        while sub_idx < len(argv) and argv[sub_idx].startswith("-"):
            sub_idx += 1
        if sub_idx >= len(argv):
            return None
        candidate = [argv[0], argv[sub_idx]]
    elif len(argv) >= 2 and not argv[1].startswith("-") and exe_base in {"uv"}:
        candidate = argv[:2]
    else:
        candidate = [argv[0]]

    if is_banned_command_prefix(candidate):
        return None
    return candidate


@dataclass(frozen=True, slots=True)
class ApprovalRule:
    """One pattern → verdict rule.

    ``tool`` is an exact tool name. ``command_prefix`` is an argv token
    prefix matched against the call's command string (shlex-split); empty
    means "every call of this tool". A rule with a prefix never matches a
    call whose command is missing or unparseable — fail closed, the inner
    approver decides instead.
    """

    tool: str
    decision: RuleDecision
    command_prefix: tuple[str, ...] = ()
    command_arg: str = _DEFAULT_COMMAND_ARG

    def __post_init__(self) -> None:
        if not self.tool:
            raise ValueError("rule tool must be non-empty")
        if not isinstance(self.decision, str) or self.decision not in _RULE_DECISIONS:
            raise ValueError(f"rule decision must be allow|deny, got {self.decision!r}")

    def matches_argv(self, argv: list[str]) -> bool:
        if not self.command_prefix:
            return True
        prefix = list(self.command_prefix)
        if argv[: len(prefix)] == prefix:
            return True
        # Basename fallback for absolute executable paths (e.g. /usr/bin/git -> git).
        if (
            len(argv) >= len(prefix)
            and "/" in argv[0]
            and "/" not in prefix[0]
            and os.path.basename(argv[0]) == prefix[0]
            and argv[1 : len(prefix)] == prefix[1:]
        ):
            return True
        return False

    def matches(self, request: ApprovalRequest) -> bool:
        if request.tool_name != self.tool:
            return False
        if not self.command_prefix:
            return True
        raw = request.arguments.get(self.command_arg)
        if not isinstance(raw, str) or not raw.strip():
            return False
        segments = split_simple_shell_segments(raw)
        if segments is None:
            if self.decision == "deny":
                try:
                    argv = shlex.split(raw)
                except ValueError:
                    return False
                return self.matches_argv(argv)
            return False
        if self.decision == "deny":
            return any(self.matches_argv(seg) for seg in segments)
        return all(self.matches_argv(seg) for seg in segments)

    def to_dict(self) -> dict[str, Any]:
        return {
            "tool": self.tool,
            "decision": self.decision,
            "commandPrefix": list(self.command_prefix),
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ApprovalRule:
        tool = data.get("tool")
        decision = data.get("decision")
        prefix = data.get("commandPrefix") or []
        if not isinstance(tool, str) or not isinstance(prefix, list):
            raise ValueError(f"invalid rule entry: {data!r}")
        return cls(
            tool=tool,
            decision=decision,  # validated in __post_init__
            command_prefix=tuple(str(token) for token in prefix),
        )


@dataclass(slots=True)
class ApprovalPolicy:
    """Ordered rule list; across compound commands, any deny wins and every
    segment must be covered by an allow rule for an automatic allow."""

    rules: list[ApprovalRule] = field(default_factory=list)

    def _decide_single_argv(
        self, tool_name: str, argv: list[str]
    ) -> tuple[RuleDecision, ApprovalRule] | None:
        for rule in self.rules:
            if rule.tool != tool_name:
                continue
            if rule.matches_argv(argv):
                return (rule.decision, rule)
        return None

    def decide(self, request: ApprovalRequest) -> ApprovalDecision | None:
        relevant = [r for r in self.rules if r.tool == request.tool_name]
        if not relevant:
            return None

        dangerous = classify_dangerous_prompt(request.tool_name, request.arguments)
        raw = request.arguments.get(_DEFAULT_COMMAND_ARG)

        # Compound-segment evaluation when command string is present.
        if isinstance(raw, str) and raw.strip():
            segments = split_simple_shell_segments(raw)
            if segments is not None and len(segments) > 1:
                matched_patterns: list[str] = []
                for seg in segments:
                    verdict = self._decide_single_argv(request.tool_name, seg)
                    if verdict is None:
                        # Still check if a later segment hits an explicit deny.
                        for tail_seg in segments:
                            tail_verdict = self._decide_single_argv(
                                request.tool_name, tail_seg
                            )
                            if tail_verdict is not None and tail_verdict[0] == "deny":
                                r = tail_verdict[1]
                                pat = " ".join(r.command_prefix) if r.command_prefix else "*"
                                return ApprovalDecision(
                                    "deny_once",
                                    f"policy rule: {r.tool} {pat} → deny",
                                )
                        return None
                    dec, r = verdict
                    pat = " ".join(r.command_prefix) if r.command_prefix else "*"
                    if dec == "deny":
                        return ApprovalDecision(
                            "deny_once",
                            f"policy rule: {r.tool} {pat} → deny",
                        )
                    matched_patterns.append(pat)
                if dangerous is not None:
                    return None
                return ApprovalDecision(
                    "allow_once",
                    f"policy rule: {request.tool_name} ({', '.join(matched_patterns)}) → allow",
                )

        for rule in relevant:
            if rule.matches(request):
                pattern = (
                    " ".join(rule.command_prefix) if rule.command_prefix else "*"
                )
                if rule.decision == "deny":
                    return ApprovalDecision(
                        "deny_once",
                        f"policy rule: {rule.tool} {pattern} → deny",
                    )
                # Never let an allow rule bypass a dangerous command confirmation.
                if dangerous is not None:
                    return None
                return ApprovalDecision(
                    "allow_once",
                    f"policy rule: {rule.tool} {pattern} → allow",
                )
        return None

    def add(self, rule: ApprovalRule) -> None:
        """Append a rule. An identical existing rule is a no-op (amendments
        are idempotent — re-approving the same pattern must not grow the
        file)."""
        if rule not in self.rules:
            self.rules.append(rule)


class JsonApprovalPolicyStore:
    """File-backed durable policy: one JSON object ``{"version", "rules"}``.

    Writes are atomic (tmp file + rename), mirroring ``JsonApprovalStore`` —
    a crash mid-write must not corrupt the policy every future run loads.
    """

    def __init__(self, path: str | Path) -> None:
        self._path = Path(path)

    def load(self) -> ApprovalPolicy:
        if not self._path.exists():
            return ApprovalPolicy()
        try:
            data = json.loads(self._path.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                raise ValueError("approval policy root must be an object")
            raw_rules = data.get("rules") or []
            if not isinstance(raw_rules, list):
                raise ValueError("approval policy rules must be a list")
            rules = [
                ApprovalRule.from_dict(r)
                for r in raw_rules
                if isinstance(r, dict)
            ]
        except (ValueError, TypeError, KeyError, AttributeError, OSError) as exc:
            # A corrupt policy fails closed: no rules, so every call falls
            # through to the interactive approver — never an auto-allow.
            logger.warning("ignoring unreadable approval policy %s: %s", self._path, exc)
            return ApprovalPolicy()
        return ApprovalPolicy(rules)

    def save(self, policy: ApprovalPolicy) -> None:
        payload = {
            "version": 1,
            "rules": [rule.to_dict() for rule in policy.rules],
        }
        self._path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(
            dir=str(self._path.parent), prefix=self._path.name, suffix=".tmp"
        )
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(payload, handle, ensure_ascii=False, indent=2)
                handle.write("\n")
            os.replace(tmp, self._path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    def add_rule(self, rule: ApprovalRule) -> None:
        """Load → add → save. The policy is small (user-authored rules), so
        read-modify-write per amendment is fine and keeps the file the single
        source of truth across processes."""
        policy = self.load()
        policy.add(rule)
        self.save(policy)


class PolicyApprover:
    """``Approver`` decorator consulting the policy before the inner approver.

    A rule hit short-circuits (no host round-trip); a miss delegates. The
    inner approver is typically ``HostApprover`` (interactive) or
    ``AutoApprover`` (headless) — the policy composes with either.
    """

    def __init__(self, inner: Approver, policy: ApprovalPolicy) -> None:
        self._inner = inner
        self._policy = policy

    async def approve(self, request: ApprovalRequest) -> ApprovalDecision:
        if request.checkpoint == "outward":
            return await self._inner.approve(request)
        decision = self._policy.decide(request)
        if decision is not None:
            return decision
        return await self._inner.approve(request)


def rule_from_amendment(
    request: ApprovalRequest, amendment: Any
) -> ApprovalRule | None:
    """Decode a host reply's ``amendment`` payload into a rule (W2.4.2).

    Wire shape::

        {"decision": "allow" | "deny", "commandPrefix": ["git", "status"]?}

    The rule's tool is the approved call's tool — an amendment can only
    widen/narrow the pattern, never retarget another tool. Invalid or banned
    allow prefixes return ``None`` (the decision itself still stands; only
    the persistence is dropped), never raise into the approval path.
    """
    if request.checkpoint == "outward":
        return None
    if not isinstance(amendment, dict):
        return None
    decision = amendment.get("decision")
    if not isinstance(decision, str) or decision not in _RULE_DECISIONS:
        logger.warning("ignoring approval amendment with bad decision: %r", amendment)
        return None
    prefix_raw = amendment.get("commandPrefix") or []
    if not isinstance(prefix_raw, list) or not all(
        isinstance(t, str) for t in prefix_raw
    ):
        logger.warning("ignoring approval amendment with bad commandPrefix: %r", amendment)
        return None
    cleaned_prefix = tuple(t.strip() for t in prefix_raw if t.strip())
    if len(cleaned_prefix) != len(prefix_raw):
        return None
    if decision == "allow":
        if classify_dangerous_prompt(request.tool_name, request.arguments) is not None:
            logger.warning("refusing allow amendment on dangerous command: %r", amendment)
            return None
        if cleaned_prefix and is_banned_command_prefix(cleaned_prefix):
            logger.warning("refusing banned allow commandPrefix amendment: %r", cleaned_prefix)
            return None
    try:
        return ApprovalRule(
            tool=request.tool_name,
            decision=decision,
            command_prefix=cleaned_prefix,
        )
    except ValueError:
        return None
